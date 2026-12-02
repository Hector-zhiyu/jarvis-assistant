import Foundation
import Speech
import AVFoundation
import PDFKit
import CoreAudio
import CoreGraphics

let outputLock = NSLock()
func emit(_ data: [String: Any]) {
    guard let bytes = try? JSONSerialization.data(withJSONObject: data), let text = String(data: bytes, encoding: .utf8) else { return }
    outputLock.lock(); print(text); fflush(stdout); outputLock.unlock()
}
func inputDevices() -> [[String:Any]] {
    var address=AudioObjectPropertyAddress(mSelector:kAudioHardwarePropertyDevices,mScope:kAudioObjectPropertyScopeGlobal,mElement:kAudioObjectPropertyElementMain)
    var size:UInt32=0
    guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject),&address,0,nil,&size)==noErr else{return []}
    var devices=[AudioDeviceID](repeating:0,count:Int(size)/MemoryLayout<AudioDeviceID>.size)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject),&address,0,nil,&size,&devices)==noErr else{return []}
    var result:[[String:Any]]=[]
    for id in devices {
        var prop=AudioObjectPropertyAddress(mSelector:kAudioDevicePropertyStreamConfiguration,mScope:kAudioDevicePropertyScopeInput,mElement:kAudioObjectPropertyElementMain)
        var bytes:UInt32=0
        guard AudioObjectGetPropertyDataSize(id,&prop,0,nil,&bytes)==noErr,bytes>0 else{continue}
        let raw=UnsafeMutableRawPointer.allocate(byteCount:Int(bytes),alignment:MemoryLayout<AudioBufferList>.alignment)
        defer{raw.deallocate()}
        let buffer=raw.bindMemory(to:AudioBufferList.self,capacity:1)
        guard AudioObjectGetPropertyData(id,&prop,0,nil,&bytes,buffer)==noErr else{continue}
        let channels=UnsafeMutableAudioBufferListPointer(buffer).reduce(0){$0+Int($1.mNumberChannels)}
        if channels>0 {
            var name:Unmanaged<CFString>?;var nameSize=UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
            var nameProp=AudioObjectPropertyAddress(mSelector:kAudioObjectPropertyName,mScope:kAudioObjectPropertyScopeGlobal,mElement:kAudioObjectPropertyElementMain)
            _=AudioObjectGetPropertyData(id,&nameProp,0,nil,&nameSize,&name)
            let label=name?.takeRetainedValue() as String? ?? "麦克风"
            result.append(["id":id,"name":label,"channels":channels])
        }
    }
    return result
}

private func audioUInt(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> UInt32? {
    var address = AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    var value: UInt32 = 0
    var size = UInt32(MemoryLayout<UInt32>.size)
    return AudioObjectGetPropertyData(object, &address, 0, nil, &size, &value) == noErr ? value : nil
}

private struct AudioRoute: Equatable {
    let input = audioUInt(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultInputDevice) ?? 0
    let output = audioUInt(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultOutputDevice) ?? 0
    var source: UInt32?
    var headphones = false
    var builtInPair = false

    init() {
        guard input != 0, output != 0,
              audioUInt(input, kAudioDevicePropertyDeviceIsAlive) == 1,
              audioUInt(output, kAudioDevicePropertyDeviceIsAlive) == 1 else { return }
        source = audioUInt(output, kAudioDevicePropertyDataSource, kAudioDevicePropertyScopeOutput)
        // Core Audio's source ID and stream terminal type describe the hardware route, even when its name is localized.
        headphones = source == 0x6864706e // 'hdpn' (kIOAudioSelectorControlSelectionValueHeadphones)
        if !headphones {
            var address = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams, mScope: kAudioDevicePropertyScopeOutput, mElement: kAudioObjectPropertyElementMain)
            var size: UInt32 = 0
            if AudioObjectGetPropertyDataSize(output, &address, 0, nil, &size) == noErr, size > 0 {
                var streams = [AudioStreamID](repeating: 0, count: Int(size) / MemoryLayout<AudioStreamID>.size)
                if AudioObjectGetPropertyData(output, &address, 0, nil, &size, &streams) == noErr {
                    headphones = !streams.isEmpty && streams.allSatisfy { audioUInt($0, kAudioStreamPropertyTerminalType) == kAudioStreamTerminalTypeHeadphones }
                }
            }
        }
        builtInPair = audioUInt(input, kAudioDevicePropertyTransportType) == kAudioDeviceTransportTypeBuiltIn &&
            audioUInt(output, kAudioDevicePropertyTransportType) == kAudioDeviceTransportTypeBuiltIn
    }
}

if CommandLine.arguments.contains("--request-screen-access") {
    emit(["granted":CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess()])
    exit(0)
}
if let i=CommandLine.arguments.firstIndex(of:"--extract-pdf"),CommandLine.arguments.count>i+1 {
    if let pdf=PDFDocument(url:URL(fileURLWithPath:CommandLine.arguments[i+1])) {
        var text="";for page in 0..<min(pdf.pageCount,200){text += (pdf.page(at:page)?.string ?? "") + "\n";if text.count>100000{break}}
        emit(["text":text,"pages":pdf.pageCount]);exit(0)
    } else {emit(["error":"无法读取 PDF，可能已加密或损坏。"]);exit(1)}
}
if CommandLine.arguments.contains("--audio-check") {
    guard !inputDevices().isEmpty else{emit(["aec":false,"reason":"no_input_device","inputDevices":[]]);exit(0)}
    guard AVCaptureDevice.authorizationStatus(for:.audio) == .authorized else {emit(["aec":false,"reason":"microphone_permission"]);exit(0)}
    let check=VoiceBridge()
    do {try check.configureInput();emit(["aec":check.aec,"engineRunning":check.engine.isRunning]);check.stopListening();exit(0)}
    catch{emit(["aec":false,"error":error.localizedDescription]);exit(1)}
}
let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN"))
func voiceList() -> [[String: Any]] {
    AVSpeechSynthesisVoice.speechVoices().filter { $0.language.hasPrefix("zh") || $0.language == "en-GB" }.map {
        ["id": $0.identifier, "name": $0.name, "language": $0.language, "quality": $0.quality.rawValue]
    }
}
func permissionStatus() -> [String: Any] {
    ["available": recognizer?.isAvailable ?? false, "onDevice": recognizer?.supportsOnDeviceRecognition ?? false,
     "speechPermission": SFSpeechRecognizer.authorizationStatus().rawValue,
     "microphonePermission": AVCaptureDevice.authorizationStatus(for: .audio).rawValue, "inputDevices":inputDevices(), "cameraAvailable":AVCaptureDevice.default(for:.video) != nil, "voices": voiceList()]
}
if CommandLine.arguments.contains("--status") { emit(permissionStatus()); exit(0) }

final class VoiceBridge {
    let engine = AVAudioEngine()
    let player = AVAudioPlayerNode()
    let synth = AVSpeechSynthesizer()
    let format = AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 1)!
    let requestLock = NSLock()
    var request: SFSpeechAudioBufferRecognitionRequest?
    var recognitionTask: SFSpeechRecognitionTask?
    var listening = false
    var tapInstalled = false
    var aec = false
    var duplex = true
    var headphones = false
    var generation = 0
    var speechEpoch = 0
    var speechID: String?
    var speechStarted = false
    var pendingBuffers = 0
    var synthesisDone = false
    var converter: AVAudioConverter?
    var lastText = ""
    var lastTextAt = Date.distantPast
    var lastVoiceAt = Date.distantPast
    var recognitionAt = Date()
    var lastLevelAt = Date.distantPast
    var lastOutputLevelAt = Date.distantPast
    var lastRetryAt = Date.distantPast
    var retryCount = 0
    var noiseFloor: Double = 0.002
    var pauseSeconds: Double = 1.15
    var timer: Timer?
    var renderFile: AVAudioFile?
    var renderPath: String?
    var listenToken = 0
    var outputTapInstalled = false
    var forwardAudio = true
    var streamCapture = false
    private var streamDuplexRequested = false
    private var streamVoiceProcessingRequested = false
    private var streamRoute: AudioRoute?
    private var streamTapGeneration = 0
    private var streamAnnounced = false
    private var streamStartedAt = Date.distantPast
    private var lastPCMAt = Date.distantPast
    private var streamFallbackReason: String?
    private var deferredPCM = [[String:Any]]()
    var queuedLiveFrames = 0
    private var liveScheduledFrames: AVAudioFramePosition = 0
    private var liveSequence = 0
    private struct LiveSpan {
        let id: String
        let offset: AVAudioFramePosition
        let samples: Int
    }
    private var liveSpans = [Int: LiveSpan]()
    // The model can deliver audio faster than the device plays it.
    let maxQueuedLiveSeconds = 300
    let captureFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 24000, channels: 1, interleaved: true)!
    init() {
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: format)
        timer = Timer.scheduledTimer(withTimeInterval: 0.15, repeats: true) { [weak self] _ in self?.tick() }
    }
    func ensureEngine() throws {
        if !engine.isRunning { engine.prepare(); try engine.start() }
        if !outputTapInstalled {
            engine.mainMixerNode.installTap(onBus:0,bufferSize:2048,format:nil) { [weak self] buffer,_ in
                guard let self=self,let v=buffer.floatChannelData?[0] else{return}
                let now=Date();guard now.timeIntervalSince(self.lastOutputLevelAt)>0.09 else{return};self.lastOutputLevelAt=now
                var sum:Float=0;for i in 0..<Int(buffer.frameLength){sum += v[i]*v[i]}
                emit(["type":"output-level","value":min(1,sqrt(Double(sum)/Double(max(1,buffer.frameLength)))*8)])
            }
            outputTapInstalled=true
        }
    }
    func configureInput() throws {
        engine.stop()
        streamTapGeneration += 1
        let tapGeneration = streamTapGeneration
        if outputTapInstalled {engine.mainMixerNode.removeTap(onBus:0);outputTapInstalled=false}
        let input = engine.inputNode
        let output = engine.outputNode
        if tapInstalled { input.removeTap(onBus: 0); tapInstalled = false }
        aec = false
        // Setting either I/O node switches the shared unit. Read its format only after that switch.
        if input.isVoiceProcessingEnabled != duplex { try input.setVoiceProcessingEnabled(duplex) }
        if duplex {
            input.isVoiceProcessingBypassed = false
            // Do not amplify residual speaker audio in realtime capture; local dictation retains its AGC.
            input.isVoiceProcessingAGCEnabled = !streamCapture
            if #available(macOS 14.0, *) {
                input.voiceProcessingOtherAudioDuckingConfiguration = AVAudioVoiceProcessingOtherAudioDuckingConfiguration(enableAdvancedDucking: true, duckingLevel: .min)
            }
        }
        let inputFormat = input.outputFormat(forBus: 0)
        let outputFormat = duplex ? inputFormat : output.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0, outputFormat.sampleRate > 0, outputFormat.channelCount > 0 else {
            throw NSError(domain:"JARVIS",code:1,userInfo:[NSLocalizedDescriptionKey:"没有可用的麦克风或扬声器格式。"])
        }
        engine.connect(engine.mainMixerNode, to: output, format: outputFormat)
        engine.disconnectNodeOutput(player)
        engine.connect(player, to: engine.mainMixerNode, format: format)
        let streamConverter = streamCapture ? AVAudioConverter(from: inputFormat, to: captureFormat) : nil
        // VoiceProcessingIO can advertise a multichannel bundle; channel zero is the processed microphone.
        if duplex && inputFormat.channelCount > 1 { streamConverter?.channelMap = [0] }
        input.installTap(onBus:0,bufferSize:1024,format:nil) { [weak self] buffer, _ in
            guard let self = self else { return }
            if let streamConverter, let data = self.convertPCM(buffer, using: streamConverter) {
                DispatchQueue.main.async { self.streamPCM(data, generation: tapGeneration) }
            }
            self.requestLock.lock()
            if self.forwardAudio { self.request?.append(buffer) }
            self.requestLock.unlock()
            var sum: Float = 0
            if let values = buffer.floatChannelData?[0] {
                for i in 0..<Int(buffer.frameLength) { sum += values[i]*values[i] }
            }
            let rms = sqrt(Double(sum)/Double(max(1,buffer.frameLength)))
            DispatchQueue.main.async { self.inputLevel(rms) }
        }
        tapInstalled = true
        try ensureEngine()
        aec = duplex && engine.isRunning && input.isVoiceProcessingEnabled && output.isVoiceProcessingEnabled && !input.isVoiceProcessingBypassed
        if duplex && !aec { throw NSError(domain:"JARVIS",code:4,userInfo:[NSLocalizedDescriptionKey:"系统回声消除未启用。"]) }
    }
    func startListening(_ command: [String:Any]) {
        guard !inputDevices().isEmpty else{emit(["type":"error","code":"no_input_device","text":"未检测到麦克风。请连接 USB 或蓝牙麦克风，或带麦克风的耳机后重试。"]);return}
        if listening { emit(["type":"listening", "aec":aec,"duplex":aec || headphones,"headphones":headphones]); return }
        pauseSeconds = min(2.5,max(0.65,command["pauseSeconds"] as? Double ?? 1.15))
        duplex = command["duplex"] as? Bool ?? true
        headphones = duplex && (command["headphones"] as? Bool ?? false)
        listenToken += 1; let token = listenToken
        SFSpeechRecognizer.requestAuthorization { status in
            DispatchQueue.main.async {
                guard token == self.listenToken else { return }
                guard status == .authorized else { emit(["type":"error","code":"speech_permission","text":"请在系统设置 → 隐私与安全性 → 语音识别中允许 JARVIS。"]); return }
                AVCaptureDevice.requestAccess(for:.audio) { allowed in
                    DispatchQueue.main.async {
                        guard token == self.listenToken else { return }
                        guard allowed else { emit(["type":"error","code":"microphone_permission","text":"请在系统设置 → 隐私与安全性 → 麦克风中允许 JARVIS。"]); return }
                        guard let r = recognizer, r.isAvailable, r.supportsOnDeviceRecognition else { emit(["type":"error","text":"离线中文识别不可用，请先在 macOS 中下载中文听写资源。"]); return }
                        do {
                            self.stopSpeaking()
                            do { try self.configureInput() }
                            catch {
                                guard self.duplex else { throw error }
                                self.duplex = false; try self.configureInput()
                                emit(["type":"warning", "text":self.headphones ? "系统回声消除不可用，正在使用耳机双工模式。" : "当前设备无法启用回声消除，朗读时会暂停识别。"])
                            }
                            self.listening = true; self.retryCount = 0; self.beginRecognition()
                            emit(["type":"listening","aec":self.aec,"duplex":self.aec || self.headphones,"headphones":self.headphones,"onDevice":true,"pauseSeconds":self.pauseSeconds])
                        } catch { emit(["type":"error","text":error.localizedDescription]) }
                    }
                }
            }
        }
    }
    func beginRecognition() {
        guard listening else { return }
        generation += 1; let gen = generation
        requestLock.lock(); let old = request; request = nil; requestLock.unlock()
        old?.endAudio(); recognitionTask?.cancel()
        lastText = ""; lastTextAt = .distantPast; lastVoiceAt = .distantPast; recognitionAt = Date()
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true; req.requiresOnDeviceRecognition = true
        req.taskHint = .dictation; req.addsPunctuation = true
        req.contextualStrings = ["贾维斯","JARVIS","DeepSeek","停止说话","取消任务","打开文件夹","备忘录","继续说"]
        requestLock.lock(); request = req; requestLock.unlock()
        recognitionTask = recognizer?.recognitionTask(with:req) { result, error in
            DispatchQueue.main.async {
                guard self.listening, gen == self.generation else { return }
                if let result = result {
                    let text = result.bestTranscription.formattedString.trimmingCharacters(in:.whitespacesAndNewlines)
                    if text != self.lastText {
                        self.lastText = text; self.lastTextAt = Date(); self.retryCount = 0
                        let confidence = result.bestTranscription.segments.map{Double($0.confidence)}
                        emit(["type":"partial","text":text,"confidence":confidence.isEmpty ? 0 : confidence.reduce(0,+)/Double(confidence.count),"aec":self.aec,"playing":self.speechID != nil])
                    }
                    if result.isFinal { self.finishUtterance() }
                }
                if error != nil, self.listening, gen == self.generation {
                    self.retryCount += 1
                    if self.retryCount > 4 { self.stopListening(); emit(["type":"error","code":"recognition_failed","text":"中文识别连续失败，请检查麦克风或在设置中重新授权。"]); return }
                    let retryGen = self.generation
                    DispatchQueue.main.asyncAfter(deadline:.now()+0.7) {
                        if self.listening && retryGen == self.generation { self.beginRecognition() }
                    }
                }
            }
        }
    }
    func inputLevel(_ rms: Double) {
        guard listening || streamCapture else { return }
        let now = Date()
        if speechID == nil { noiseFloor = noiseFloor*0.985 + min(rms,0.008)*0.015 }
        if rms > max(0.008,noiseFloor*3) && (speechID == nil || aec || headphones) { lastVoiceAt = now }
        if now.timeIntervalSince(lastLevelAt)>0.09 {
            lastLevelAt=now;emit(["type":"level","value":min(1,rms*12),"aec":aec])
        }
    }
    func tick() {
        if streamCapture { checkStream() }
        guard listening else { return }
        let now=Date()
        if !lastText.isEmpty && now.timeIntervalSince(lastVoiceAt)>pauseSeconds && now.timeIntervalSince(lastTextAt)>pauseSeconds { finishUtterance() }
        else if now.timeIntervalSince(recognitionAt)>48 { if lastText.isEmpty {beginRecognition()} else {finishUtterance()} }
    }
    func finishUtterance() {
        let text=lastText
        if !text.isEmpty { emit(["type":"final","text":text,"aec":aec,"playing":speechID != nil]) }
        beginRecognition()
    }
    func stopListening() {
        streamCapture=false;streamTapGeneration += 1;streamAnnounced=false;deferredPCM.removeAll();streamRoute=nil
        stopSpeaking()
        listenToken += 1;listening=false;generation += 1
        requestLock.lock();let old=request;request=nil;requestLock.unlock();old?.endAudio();recognitionTask?.cancel();recognitionTask=nil
        if tapInstalled { engine.inputNode.removeTap(onBus:0);tapInstalled=false }
        // Stop the input device, not just transcription, when the user turns the mic off.
        engine.stop()
        if outputTapInstalled {engine.mainMixerNode.removeTap(onBus:0);outputTapInstalled=false}
        if engine.inputNode.isVoiceProcessingEnabled { try? engine.inputNode.setVoiceProcessingEnabled(false) }
        let hardware=engine.outputNode.outputFormat(forBus:0);if hardware.sampleRate>0 {engine.connect(engine.mainMixerNode,to:engine.outputNode,format:hardware)}
        aec=false;headphones=false;lastText="";emit(["type":"stopped"])
    }
    func stopSpeaking(_ notify:Bool=true) {
        let wasLive = speechID == "live"
        speechEpoch += 1;synth.stopSpeaking(at:.immediate);player.stop()
        if notify,let id=speechID { emit(["type":"speech-ended","id":id,"cancelled":true]) }
        speechID=nil;speechStarted=false;pendingBuffers=0;queuedLiveFrames=0;liveScheduledFrames=0;liveSpans.removeAll();converter=nil
        requestLock.lock();forwardAudio=true;requestLock.unlock()
        if wasLive { emit(["type":"live-playback","active":false]) }
        if !listening && !streamCapture {engine.stop()}
    }
    func convertPCM(_ input:AVAudioPCMBuffer, using converter:AVAudioConverter) -> Data? {
        let capacity=AVAudioFrameCount(ceil(Double(input.frameLength)*24000/input.format.sampleRate)+32)
        guard let buffer=AVAudioPCMBuffer(pcmFormat:captureFormat,frameCapacity:capacity) else{return nil}
        var supplied=false;var error:NSError?
        converter.convert(to:buffer,error:&error){_,status in
            if supplied{status.pointee = .noDataNow;return nil}
            supplied=true;status.pointee = .haveData;return input
        }
        if error == nil,buffer.frameLength>0,let samples=buffer.int16ChannelData?[0]{
            return Data(bytes:samples,count:Int(buffer.frameLength)*2)
        }
        return nil
    }
    private func openStreamGraph(_ route: AudioRoute, rawReason: String? = nil) throws {
        streamRoute = route; streamAnnounced = false; deferredPCM.removeAll(); lastPCMAt = .distantPast
        headphones = streamDuplexRequested && route.headphones
        duplex = streamVoiceProcessingRequested && route.builtInPair && !headphones && rawReason == nil
        streamFallbackReason = rawReason ?? (streamVoiceProcessingRequested && !route.builtInPair && !headphones ? "unsupported_route" : nil)
        do { try configureInput() }
        catch {
            guard duplex else { throw error }
            duplex = false; streamFallbackReason = "aec_unavailable"
            try configureInput()
        }
        streamStartedAt = Date()
    }
    private func emitStreamReady() {
        var state: [String:Any] = ["type":"stream-ready", "aec":aec, "headphones":headphones, "rate":24000]
        if let streamFallbackReason { state["fallbackReason"] = streamFallbackReason }
        emit(state)
    }
    private func streamPCM(_ data: Data, generation: Int) {
        guard streamCapture, generation == streamTapGeneration else { return }
        let frame: [String:Any] = ["type":"pcm", "audio":data.base64EncodedString(), "rate":24000]
        lastPCMAt = Date()
        if !streamAnnounced {
            // An initialized but silent voice-processing unit has failed on real Mac hardware before.
            // Ordinary quiet capture has a noise floor. Wait for some nonzero samples before trusting the graph.
            if aec && !data.contains(where: { $0 != 0 }) {
                deferredPCM.append(frame)
                if deferredPCM.count > 35 { deferredPCM.removeFirst() }
                return
            }
            streamAnnounced = true; emitStreamReady()
            for prior in deferredPCM { emit(prior) }
            deferredPCM.removeAll()
        }
        emit(frame)
    }
    private func checkStream() {
        let now = Date(), route = AudioRoute()
        let graphUnhealthy = !engine.isRunning || (aec && (!engine.inputNode.isVoiceProcessingEnabled || !engine.outputNode.isVoiceProcessingEnabled || engine.inputNode.isVoiceProcessingBypassed))
        let noPCM = !streamAnnounced ? now.timeIntervalSince(streamStartedAt) > 1.25 : now.timeIntervalSince(lastPCMAt) > 1.5
        let routeChanged = route != streamRoute
        guard routeChanged || graphUnhealthy || noPCM else { return }
        if !routeChanged && !aec {
            stopListening()
            emit(["type":"error", "code":"stream_capture_failed", "text":"麦克风没有送来可用音频。请检查当前输入设备，再重试语音。"])
            return
        }
        if streamAnnounced { emit(["type":"stream-reconfiguring"]) }
        // Save any confirmed partial frame before a route reset invalidates the player clock.
        recentRouteClear = livePartialSamples(); stopSpeaking()
        do { try openStreamGraph(route, rawReason: routeChanged ? nil : "aec_no_pcm") }
        catch {
            stopListening()
            emit(["type":"error", "code":"stream_capture_failed", "text":error.localizedDescription])
        }
    }
    func startStream(_ command: [String:Any]) {
        let useVoiceProcessing = command["voiceProcessing"] as? Bool ?? true
        let allowDuplex = command["duplex"] as? Bool ?? useVoiceProcessing
        if streamCapture && streamVoiceProcessingRequested == useVoiceProcessing && streamDuplexRequested == allowDuplex {
            if streamAnnounced { emitStreamReady() }
            return
        }
        guard !inputDevices().isEmpty else{emit(["type":"error","code":"no_input_device","text":"未检测到可用麦克风。"]);return}
        stopListening();listenToken += 1;let token=listenToken
        AVCaptureDevice.requestAccess(for:.audio){allowed in
            DispatchQueue.main.async {
                guard token==self.listenToken else{return}
                guard allowed else{emit(["type":"error","code":"microphone_permission","text":"请在系统设置中允许 JARVIS 使用麦克风。"]);return}
                do {
                    self.streamVoiceProcessingRequested = useVoiceProcessing; self.streamDuplexRequested = allowDuplex
                    self.streamCapture = true
                    try self.openStreamGraph(AudioRoute())
                } catch { self.stopListening(); emit(["type":"error", "code":"stream_capture_failed", "text":error.localizedDescription]) }
            }
        }
    }
    func playPCM(_ command:[String:Any]) {
        guard let base64=command["audio"] as? String,base64.count<=256000,let bytes=Data(base64Encoded:base64),!bytes.isEmpty,bytes.count%2==0 else{return}
        let playbackId=command["playbackId"] as? String
        let n=bytes.count/2
        let maxQueuedLiveFrames=Int(format.sampleRate)*maxQueuedLiveSeconds
        guard queuedLiveFrames+n*2<=maxQueuedLiveFrames else {
            emit(["type":"live-playback-error","text":"待播放的实时语音超出缓冲上限，这次播报已停止。"])
            return
        }
        if speechID != "live" {stopSpeaking();speechID="live"}
        let epoch=speechEpoch
        guard let buffer=AVAudioPCMBuffer(pcmFormat:format,frameCapacity:AVAudioFrameCount(n*2)),let samples=buffer.floatChannelData?[0] else {
            emit(["type":"live-playback-error","text":"无法为实时语音分配播放缓冲。"])
            return
        }
        bytes.withUnsafeBytes{raw in
            for i in 0..<n {
                let value=Float(Int16(littleEndian:raw.loadUnaligned(fromByteOffset:i*2,as:Int16.self)))/32768
                let next=i+1<n ? Float(Int16(littleEndian:raw.loadUnaligned(fromByteOffset:(i+1)*2,as:Int16.self)))/32768 : value
                samples[i*2]=value;samples[i*2+1]=(value+next)*0.5
            }
        }
        buffer.frameLength=AVAudioFrameCount(n*2)
        do{try ensureEngine()
            if pendingBuffers==0 {
                liveScheduledFrames = 0
                emit(["type":"live-playback","active":true])
            }
            liveSequence += 1
            let sequence = liveSequence
            if let playbackId { liveSpans[sequence] = LiveSpan(id: playbackId, offset: liveScheduledFrames, samples: n) }
            liveScheduledFrames += AVAudioFramePosition(n*2)
            queuedLiveFrames += n*2;pendingBuffers += 1
            player.scheduleBuffer(buffer,completionCallbackType:.dataPlayedBack){_ in DispatchQueue.main.async{
                guard epoch==self.speechEpoch else{return}; self.liveSpans.removeValue(forKey: sequence)
                self.queuedLiveFrames=max(0,self.queuedLiveFrames-n*2);self.pendingBuffers=max(0,self.pendingBuffers-1)
                if let playbackId {emit(["type":"live-audio-played","playbackId":playbackId,"samples":n])}
                if self.pendingBuffers==0 {self.player.stop();emit(["type":"live-playback","active":false])}
            }}
            if !player.isPlaying {player.play()}
        }catch{emit(["type":"live-playback-error","text":"实时语音播放失败："+error.localizedDescription])}
    }
    private var recentRouteClear = [String:Int]()
    private func livePartialSamples() -> [String:Int] {
        guard speechID == "live", let nodeTime = player.lastRenderTime,
              let time = player.playerTime(forNodeTime: nodeTime), time.isSampleTimeValid,
              time.sampleRate > 0 else { return [:] }
        // The render cursor is ahead of the speakers by the output pipeline latency.
        var seconds = Double(time.sampleTime) / time.sampleRate - player.outputPresentationLatency
        if nodeTime.isHostTimeValid {
            let now = AVAudioTime.seconds(forHostTime: mach_absolute_time())
            seconds += now - AVAudioTime.seconds(forHostTime: nodeTime.hostTime)
        }
        let presented = min(liveScheduledFrames, AVAudioFramePosition(max(0, seconds) * format.sampleRate))
        return liveSpans.values.reduce(into: [String:Int]()) { counts, span in
            counts[span.id, default: 0] += max(0, min(span.samples, Int(presented - span.offset) / 2))
        }
    }
    private func clearLive(_ command: [String:Any]) {
        let partial = livePartialSamples().merging(recentRouteClear, uniquingKeysWith: max)
        recentRouteClear.removeAll()
        stopSpeaking()
        if let interruptId = command["interruptId"] as? Int {
            emit(["type":"live-audio-cleared", "interruptId":interruptId, "partialSamples":partial])
        }
    }
    func converted(_ input: AVAudioPCMBuffer) throws -> AVAudioPCMBuffer {
        if converter == nil { converter=AVAudioConverter(from:input.format,to:format) }
        guard let converter=converter else { throw NSError(domain:"JARVIS",code:2,userInfo:[NSLocalizedDescriptionKey:"语音格式转换不可用。"]) }
        let capacity=AVAudioFrameCount(ceil(Double(input.frameLength)*format.sampleRate/input.format.sampleRate)+256)
        let out=AVAudioPCMBuffer(pcmFormat:format,frameCapacity:capacity)!
        var supplied=false;var error:NSError?
        converter.convert(to:out,error:&error){_,status in
            if supplied { status.pointee = .noDataNow;return nil }
            supplied=true;status.pointee = .haveData;return input
        }
        if let error=error { throw error };return out
    }
    func speak(_ command:[String:Any]) {
        stopSpeaking();let epoch=speechEpoch
        let text=command["text"] as? String ?? "",id=command["id"] as? String ?? UUID().uuidString
        guard !text.isEmpty,text.count<=4000 else {emit(["type":"speech-ended","id":id,"error":"朗读内容为空或过长。"]);return}
        let preferred=command["voiceID"] as? String ?? "com.apple.voice.compact.zh-CN.Tingting"
        let voice=AVSpeechSynthesisVoice(identifier:preferred) ?? AVSpeechSynthesisVoice(language:"zh-CN")
        let utterance=AVSpeechUtterance(string:text);utterance.voice=voice
        utterance.rate=Float(min(0.58,max(0.32,command["rate"] as? Double ?? 0.45)))
        utterance.pitchMultiplier=1;utterance.preUtteranceDelay=0;utterance.postUtteranceDelay=0.06
        speechID=id;synthesisDone=false;pendingBuffers=0;speechStarted=false;converter=nil
        requestLock.lock();forwardAudio=aec || headphones;requestLock.unlock()
        emit(["type":"synthesizing","id":id,"voice":voice?.name ?? "中文"])
        synth.write(utterance){ buffer in
            guard let pcm=buffer as? AVAudioPCMBuffer else {return}
            DispatchQueue.main.async {
                guard epoch==self.speechEpoch,self.speechID==id else{return}
                if pcm.frameLength==0 {self.synthesisDone=true;self.checkSpeechDone(id,epoch);return}
                do {
                    if let target=self.renderPath {
                        if self.renderFile==nil {self.renderFile=try AVAudioFile(forWriting:URL(fileURLWithPath:target),settings:pcm.format.settings)}
                        try self.renderFile?.write(from:pcm)
                        return
                    }
                    let data=try self.converted(pcm);guard data.frameLength>0 else{return}
                    try self.ensureEngine();self.pendingBuffers += 1
                    self.player.scheduleBuffer(data,completionCallbackType:.dataPlayedBack){ _ in
                        DispatchQueue.main.async {if epoch==self.speechEpoch {self.pendingBuffers -= 1;self.checkSpeechDone(id,epoch)}}
                    }
                    if !self.speechStarted {
                        self.speechStarted=true;self.player.play()
                        emit(["type":"speech-started","id":id,"text":text,"aec":self.aec,"duplex":self.aec || self.headphones,"listening":self.listening])
                    }
                } catch {self.stopSpeaking(false);emit(["type":"speech-ended","id":id,"error":error.localizedDescription]);if self.renderPath != nil {exit(1)}}
            }
        }
    }
    // Neural speech uses the same output graph as system TTS, preserving the AEC reference.
    func playFile(_ command:[String:Any]) {
        stopSpeaking();let epoch=speechEpoch
        let id=command["id"] as? String ?? UUID().uuidString
        guard let file=command["file"] as? String else{emit(["type":"speech-ended","id":id,"error":"音频文件缺失。"]);return}
        do {
            let audio=try AVAudioFile(forReading:URL(fileURLWithPath:file))
            guard audio.length>0,Double(audio.length)/audio.processingFormat.sampleRate<600 else{throw NSError(domain:"JARVIS",code:4,userInfo:[NSLocalizedDescriptionKey:"音频为空或过长。"])}
            guard let input=AVAudioPCMBuffer(pcmFormat:audio.processingFormat,frameCapacity:AVAudioFrameCount(audio.length)) else{throw NSError(domain:"JARVIS",code:5)}
            try audio.read(into:input)
            let data=try converted(input)
            guard data.frameLength>0 else{throw NSError(domain:"JARVIS",code:6)}
            speechID=id;synthesisDone=true;pendingBuffers=1;speechStarted=true
            requestLock.lock();forwardAudio=aec || headphones;requestLock.unlock()
            try ensureEngine()
            player.scheduleBuffer(data,completionCallbackType:.dataPlayedBack){_ in
                DispatchQueue.main.async {if epoch==self.speechEpoch{self.pendingBuffers=0;self.checkSpeechDone(id,epoch)}}
            }
            player.play()
            emit(["type":"speech-started","id":id,"text":command["text"] as? String ?? "","aec":aec,"duplex":aec || headphones,"listening":listening,"engine":"kokoro"])
        }catch{stopSpeaking(false);emit(["type":"speech-ended","id":id,"error":error.localizedDescription])}
    }
    func checkSpeechDone(_ id:String,_ epoch:Int) {
        guard epoch==speechEpoch,synthesisDone,pendingBuffers==0 else{return}
        speechID=nil;renderFile=nil;requestLock.lock();forwardAudio=true;requestLock.unlock();if !listening && !streamCapture {player.stop();engine.stop()};emit(["type":"speech-ended","id":id,"cancelled":false])
        if renderPath != nil {exit(0)}
    }
    func transcribeFile(_ command:[String:Any]) {
        guard let file=command["file"] as? String else{return}
        SFSpeechRecognizer.requestAuthorization { status in
            DispatchQueue.main.async {
                guard status == .authorized else {emit(["type":"transcript","error":"speech_permission"]);return}
                let req=SFSpeechURLRecognitionRequest(url:URL(fileURLWithPath:file));req.requiresOnDeviceRecognition=true;req.shouldReportPartialResults=false
                self.recognitionTask=recognizer?.recognitionTask(with:req){ result,error in
                    if let result=result,result.isFinal {emit(["type":"transcript","text":result.bestTranscription.formattedString])}
                    else if let error=error {emit(["type":"transcript","error":error.localizedDescription])}
                }
            }
        }
    }
    func command(_ c:[String:Any]) {
        switch c["action"] as? String {
        case "listen":startListening(c)
        case "stream-start":startStream(c)
        case "stream-stop":stopListening()
        case "live-audio":playPCM(c)
        case "live-clear":clearLive(c)
        case "stop-listening":stopListening()
        case "speak":speak(c)
        case "play-file":playFile(c)
        case "stop-speech":stopSpeaking()
        case "reset-recognition":if listening {beginRecognition()}
        case "status":emit(["type":"status","listening":listening,"aec":aec,"speaking":speechID != nil])
        case "transcribe-file":transcribeFile(c)
        case "quit":stopSpeaking();stopListening();exit(0)
        default:break
        }
    }
}
let bridge=VoiceBridge()
if let i=CommandLine.arguments.firstIndex(of:"--render"),CommandLine.arguments.count>i+1 {
    bridge.renderPath=CommandLine.arguments[i+1]
    let voiceIndex=CommandLine.arguments.firstIndex(of:"--voice")
    let voice=voiceIndex.map{CommandLine.arguments[$0+1]} ?? "com.apple.voice.compact.zh-CN.Tingting"
    let text=String(data:FileHandle.standardInput.readDataToEndOfFile(),encoding:.utf8) ?? ""
    bridge.speak(["text":text,"voiceID":voice,"rate":0.45,"id":"render"])
} else {
    emit(["type":"ready","protocol":2])
    DispatchQueue.global(qos:.userInitiated).async {
        while let line=readLine() {
            if let bytes=line.data(using:.utf8),let c=(try? JSONSerialization.jsonObject(with:bytes)) as? [String:Any] {
                DispatchQueue.main.async {bridge.command(c)}
            }
        }
        DispatchQueue.main.async {bridge.stopSpeaking();bridge.stopListening();exit(0)}
    }
}
RunLoop.main.run()
