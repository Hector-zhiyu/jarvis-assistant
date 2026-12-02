import SwiftUI

enum JarvisPalette {
    static let ink = Color(red: 0.031, green: 0.071, blue: 0.11)
    static let steel = Color(red: 0.075, green: 0.139, blue: 0.195)
    static let line = Color(red: 0.22, green: 0.35, blue: 0.43)
    static let aqua = Color(red: 0.55, green: 0.95, blue: 0.90)
    static let cloud = Color(red: 0.90, green: 0.95, blue: 0.97)
    static let muted = Color(red: 0.64, green: 0.73, blue: 0.79)
    static let amber = Color(red: 1.0, green: 0.78, blue: 0.54)
}

enum VoiceDisplay: Equatable {
    case idle
    case standby
    case connecting
    case listening
    case speaking
    case interrupted
    case failed

    var label: String {
        switch self {
        case .idle: "语音就绪"
        case .failed: "语音连接失败"
        case .standby: "等待唤醒"
        case .connecting: "正在建立连接"
        case .listening: "正在听"
        case .speaking: "正在回复"
        case .interrupted: "已打断，请继续说"
        }
    }

    var active: Bool {
        self != .idle && self != .standby && self != .failed
    }

    var period: TimeInterval {
        switch self {
        case .idle, .failed: 42
        case .standby: 18
        case .connecting: 3.0
        case .listening: 8
        case .speaking: 3.6
        case .interrupted: 6
        }
    }

    var color: Color {
        switch self {
        case .connecting, .failed: JarvisPalette.amber
        case .speaking: Color(red: 0.60, green: 0.80, blue: 1)
        default: JarvisPalette.aqua
        }
    }

    var symbol: String {
        switch self {
        case .idle, .standby: "waveform"
        case .failed: "exclamationmark"
        case .connecting: "link"
        case .listening: "mic.fill"
        case .interrupted: "ear"
        case .speaking: "waveform"
        }
    }
}

struct JarvisHome: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ObservedObject var state: JarvisState
    @FocusState private var composerFocused: Bool

    var voice: VoiceDisplay
    var effectsVisible = true
    var partial: String
    var userPartial: String = ""
    var toggleVoice: () -> Void
    var interrupt: () -> Void
    var openConnection: () -> Void
    var openTasks: () -> Void
    var openMemory: () -> Void
    var openReminders: () -> Void
    var openServices: () -> Void
    var openPocket: () -> Void
    var openApps: () -> Void
    var stopListening: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            header
            HStack(spacing:6) {
                dock("日常","calendar", openServices)
                dock("应用","square.grid.2x2", openApps).accessibilityIdentifier("home.apps")
                dock("行动台","scope", openPocket)
                dock("记忆","quote.bubble", openMemory)
            }
            .padding(.horizontal,16).padding(.vertical,6)
            if voice == .standby {
                HStack(spacing: 8) {
                    Image(systemName: "waveform").foregroundStyle(JarvisPalette.aqua)
                    Text("本机待命 · 说 Hi Jarvis").font(.footnote)
                    Spacer()
                    Button("关闭麦克风", systemImage: "mic.slash", action: stopListening)
                        .font(.footnote).foregroundStyle(JarvisPalette.aqua)
                }
                .padding(.horizontal, 22).frame(minHeight: 44)
                .background(JarvisPalette.steel.opacity(0.5))
            }
            ScrollViewReader { scroll in
                ScrollView {
                    VStack(spacing: 22) {
                        if state.conversation.isEmpty || voice.active || voice == .standby {
                            voiceStage
                        }
                        ForEach(state.conversation) { line in
                            message(line)
                        }
                        if state.sending {
                            HStack(spacing: 10) {
                                ProgressView().controlSize(.small)
                                Text("正在回复").font(.footnote)
                                Spacer()
                            }
                            .foregroundStyle(JarvisPalette.muted)
                        }
                        if voice.active && !userPartial.isEmpty {
                            message(ConversationLine(role: .user, route: "实时语音", text: userPartial))
                        }
                        if voice.active && !partial.isEmpty {
                            message(ConversationLine(role: .assistant, route: "实时语音", text: partial))
                        }
                        Color.clear.frame(height: 1).id("latest")
                    }
                    .frame(maxWidth: 640)
                    .frame(maxWidth: .infinity)
                    .padding(.horizontal, 22)
                    .padding(.top, 24)
                    .padding(.bottom, 12)
                }
                .defaultScrollAnchor(state.conversation.isEmpty ? .center : .bottom)
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: state.conversation.last?.id) { _, _ in
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.22)) {
                        scroll.scrollTo("latest", anchor: .bottom)
                    }
                }
                .onChange(of: state.sending) { _, sending in
                    if sending { scroll.scrollTo("latest", anchor: .bottom) }
                }
            }
            if let notice = state.notice {
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: "info.circle")
                    Text(notice).frame(maxWidth: .infinity, alignment: .leading)
                    Button("关闭提示", systemImage: "xmark") { state.notice = nil }
                        .labelStyle(.iconOnly)
                }
                .font(.footnote)
                .foregroundStyle(JarvisPalette.amber)
                .padding(12)
                .background(JarvisPalette.steel, in: RoundedRectangle(cornerRadius: 14))
                .padding(.horizontal, 18)
                .padding(.bottom, 8)
            }
            composer
        }
        .foregroundStyle(JarvisPalette.cloud)
        .background {
            JarvisPalette.ink.ignoresSafeArea()
            RadialGradient(colors: [JarvisPalette.steel, JarvisPalette.ink],
                           center: UnitPoint(x: 0.54, y: 0.22), startRadius: 10, endRadius: 430)
                .ignoresSafeArea()
        }
    }

    private func dock(_ title:String,_ symbol:String,_ action:@escaping () -> Void) -> some View {
        Button(action:action) {
            Label(title,systemImage:symbol)
                .font(.subheadline.weight(.medium)).foregroundStyle(JarvisPalette.cloud)
                .lineLimit(1).minimumScaleFactor(0.75).frame(maxWidth:.infinity,minHeight:44)
                .background(JarvisPalette.steel.opacity(0.66),in:RoundedRectangle(cornerRadius:11))
                .overlay {RoundedRectangle(cornerRadius:11).stroke(JarvisPalette.line.opacity(0.45),lineWidth:0.7)}
        }.buttonStyle(.plain)
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 12) {
            PocketInsignia().fill(JarvisPalette.aqua)
                .frame(width:29,height:31).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text("JARVIS")
                    .font(.system(.title2, design: .monospaced, weight: .semibold))
                    .tracking(2)
                    .accessibilityLabel("贾维斯")
                Button(action: openConnection) {
                    HStack(spacing: 6) {
                        Circle().fill(connectionColor).frame(width: 6, height: 6)
                        Text(state.connection == .unpaired ? "Mac 未配对" : state.connection.title)
                            .font(.caption).lineLimit(1)
                        Image(systemName: "chevron.right").font(.system(size: 8, weight: .semibold))
                    }
                    .foregroundStyle(JarvisPalette.muted)
                    .padding(.vertical, 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint("管理设备连接")
                .accessibilityIdentifier("home.connection")
            }
            Spacer(minLength: 0)
            Button(action: openTasks) {
                HStack(spacing: 7) {
                    Image(systemName: "tray.full")
                    Text("任务")
                    if state.approvalCount > 0 {
                        Text(state.approvalCount.formatted())
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(JarvisPalette.ink)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 3)
                            .background(JarvisPalette.amber, in: Capsule())
                    }
                }
                .font(.subheadline.weight(.semibold))
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
                .background(.white.opacity(0.05), in: Capsule())
            }
            .buttonStyle(.plain)
            Menu {
                Section("对话模式") {
                    Picker("对话模式", selection: $state.mode) {
                        ForEach(AssistantMode.allCases) { mode in
                            Label(mode.title, systemImage: mode.symbol).tag(mode)
                        }
                    }
                }
                Button("关闭麦克风与待命", systemImage: "mic.slash", action: stopListening)
                Button("日常服务", systemImage: "square.grid.2x2", action: openServices)
                Button("记忆", systemImage: "book.closed", action: openMemory)
                Button("提醒事项", systemImage: "checklist", action: openReminders)
                Button("连接设置", systemImage: "link", action: openConnection)
            } label: {
                Image(systemName: "ellipsis")
                    .font(.headline)
                    .frame(width: 44, height: 44)
                    .background(.white.opacity(0.05), in: Circle())
            }
            .accessibilityLabel("模式和设置")
        }
        .padding(.horizontal, 20)
        .padding(.top, 8)
        .padding(.bottom, 12)
        .overlay(alignment: .bottom) {
            Rectangle().fill(JarvisPalette.line.opacity(0.50)).frame(height: 1)
        }
    }

    private var connectionColor: Color {
        switch state.connection {
        case .online: JarvisPalette.aqua
        case .offline, .unreachable, .revoked: JarvisPalette.amber
        case .checking, .unpaired: JarvisPalette.muted
        }
    }

    private var voiceButtonLabel: String {
        if voice.active { return "结束语音" }
        if state.pairing == nil { return "连接你的 Mac" }
        return voice == .failed ? "重新开始语音" : "开始语音"
    }

    private var voiceStage: some View {
        VStack(spacing: 17) {
            Button {
                composerFocused = false
                toggleVoice()
            } label: {
                VoiceOrb(voice: voice, speech: voice == .speaking ? partial : userPartial, visible: effectsVisible)
                    .aspectRatio(1, contentMode: .fit)
                    .frame(maxWidth: voice.active && !state.conversation.isEmpty ? 142 : 278)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(voiceButtonLabel)
            VStack(spacing: 7) {
                Text(voice == .idle && state.pairing == nil ? "连接你的 Mac" : voice.label)
                    .font(.title2.weight(.semibold))
                    .accessibilityAddTraits(.updatesFrequently)
                if !voice.active {
                    Text(voice == .standby ? "说 Hi Jarvis，或轻点光环开始对话" :
                             state.pairing == nil ? "轻点配对以开始语音，或在「日常」试用本机功能" :
                             voice == .failed ? "轻点光环重试" : "轻点光环，与贾维斯对话")
                        .font(.subheadline)
                        .foregroundStyle(JarvisPalette.muted)
                }
            }
            if voice.active {
                HStack(spacing: 12) {
                    if voice == .speaking {
                        Button("打断", systemImage: "hand.raised.fill", action: interrupt)
                    }
                    Button("结束", systemImage: "phone.down.fill", action: toggleVoice)
                }
                .font(.subheadline.weight(.semibold))
                .buttonStyle(.bordered)
                .tint(JarvisPalette.aqua)
                .controlSize(.large)
            }
        }
        .multilineTextAlignment(.center)
        .padding(.vertical, state.conversation.isEmpty ? 14 : 0)
        .frame(maxWidth: .infinity)
    }

    @ViewBuilder
    private func message(_ line: ConversationLine) -> some View {
        switch line.role {
        case .user:
            HStack(alignment: .top) {
                Spacer(minLength: 28)
                VStack(alignment: .trailing, spacing: 7) {
                    Text(line.route)
                        .font(.caption)
                        .foregroundStyle(JarvisPalette.muted)
                    Text(line.text)
                        .textSelection(.enabled)
                        .padding(.horizontal, 15)
                        .padding(.vertical, 12)
                        .background(JarvisPalette.steel, in: RoundedRectangle(cornerRadius: 18))
                }
            }
        case .assistant:
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "circle.hexagongrid.fill")
                    .font(.title3)
                    .foregroundStyle(JarvisPalette.aqua)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 8) {
                    Text("贾维斯").font(.caption.weight(.semibold)).foregroundStyle(JarvisPalette.muted)
                    Text(line.text).lineSpacing(5).textSelection(.enabled)
                }
                Spacer(minLength: 12)
            }
        case .status:
            Button(action: openTasks) {
                Label(line.text, systemImage: "desktopcomputer")
                    .font(.footnote)
                    .multilineTextAlignment(.leading)
                    .foregroundStyle(JarvisPalette.aqua)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 10)
            }
            .buttonStyle(.plain)
            .accessibilityHint("打开任务")
        }
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 10) {
                Menu {
                    Picker("发送到", selection: $state.route) {
                        ForEach(InputRoute.allCases) { route in
                            Label(route.title, systemImage: route.symbol).tag(route)
                        }
                    }
                } label: {
                    Label(state.route.title, systemImage: state.route.symbol)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(state.route == .mac ? JarvisPalette.amber : JarvisPalette.aqua)
                        .padding(.vertical, 5)
                        .accessibilityHint("更改消息发送对象")
                }
                Spacer()
                if state.route == .conversation {
                    Label(state.mode.title, systemImage: state.mode.symbol)
                        .font(.caption)
                        .foregroundStyle(JarvisPalette.muted)
                }
            }
            HStack(alignment: .bottom, spacing: 7) {
                TextField(state.route == .conversation ? "给贾维斯发消息" : "让 Mac 帮你做什么？",
                          text: $state.draft, axis: .vertical)
                .lineLimit(1...4)
                .focused($composerFocused)
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                if !state.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Button {
                        composerFocused = false
                        if state.pairing == nil && state.route == .mac { openConnection() }
                        else { Task { await state.sendDraft(onUnpaired:openConnection) } }
                    } label: {
                        Image(systemName: "arrow.up")
                            .font(.headline.weight(.semibold))
                            .foregroundStyle(JarvisPalette.ink)
                            .frame(width: 44, height: 44)
                            .background(JarvisPalette.aqua, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(state.sending && state.route == .conversation)
                    .opacity(state.sending && state.route == .conversation ? 0.60 : 1)
                    .accessibilityLabel("发送")
                }
                Button {
                    composerFocused = false
                    toggleVoice()
                } label: {
                    Image(systemName: voice.active ? "stop.fill" : "waveform")
                        .font(.headline)
                        .foregroundStyle(voice.active ? JarvisPalette.amber : JarvisPalette.aqua)
                        .frame(width: 44, height: 44)
                        .background(JarvisPalette.ink, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(voiceButtonLabel)
            }
            .padding(.leading, 13)
            .padding(.trailing, 5)
            .padding(.vertical, 5)
            .background(JarvisPalette.steel, in: RoundedRectangle(cornerRadius: 19))
            .overlay {
                RoundedRectangle(cornerRadius: 19)
                    .strokeBorder(composerFocused ? JarvisPalette.aqua.opacity(0.75) : JarvisPalette.line, lineWidth: 1)
            }
        }
        .frame(maxWidth: 640)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 20)
        .padding(.top, 8)
        .padding(.bottom, 8)
        .background(.ultraThinMaterial)
    }
}

private struct VoiceOrb: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @State private var lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
    @State private var lastSpeechUpdate: Date?

    let voice: VoiceDisplay
    let speech: String
    let visible: Bool

    private var frozen: Bool {
        reduceMotion || !visible || scenePhase != .active || voice == .failed || (lowPower && !voice.active)
    }

    var body: some View {
        GeometryReader { geometry in
            ZStack {
                if frozen {
                    instrument(time: 0, response: 0)
                } else {
                    let rate = lowPower ? 10.0 : (voice.active ? 24.0 : 12.0)
                    TimelineView(.animation(minimumInterval: 1 / rate)) { frame in
                        // Transcription arrives in bursts. Let each new phrase briefly excite the field.
                        let elapsed = lastSpeechUpdate.map { frame.date.timeIntervalSince($0) } ?? 2
                        let response = max(0, 1 - max(0, elapsed) / 0.55)
                        instrument(time: frame.date.timeIntervalSinceReferenceDate, response: response)
                    }
                }
                Group {
                    if voice == .idle || voice == .standby {
                        PocketInsignia().fill(.linearGradient(colors: [.white, JarvisPalette.aqua],
                                                              startPoint: .top, endPoint: .bottomTrailing))
                    } else {
                        Image(systemName: voice.symbol).resizable().scaledToFit()
                            .foregroundStyle(voice.color)
                    }
                }
                .frame(width: geometry.size.width * 0.115, height: geometry.size.height * 0.115)
            }
        }
        .onChange(of: speech) { _, next in
            if !frozen, !next.isEmpty { lastSpeechUpdate = Date() }
        }
        .onChange(of: voice) { _, _ in lastSpeechUpdate = nil }
        .onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange)) { _ in
            lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
        }
        .accessibilityHidden(true)
    }

    private func instrument(time: TimeInterval, response: Double) -> some View {
        Canvas { canvas, size in
            var context = canvas
            let scale = min(size.width, size.height) / 300
            context.translateBy(x: size.width / 2, y: size.height / 2)
            context.scaleBy(x: scale, y: scale)
            let color = voice.color
            // Use closed periods so the drawing is continuous and independent of display frame rate.
            let movement = time.truncatingRemainder(dividingBy: voice.period) / voice.period * 2 * .pi
            let tide = (1 - cos(movement)) / 2
            let expansion = voice == .speaking ? 5 * tide + 6 * response : 2 * response
            context.fill(disc(.zero, 149), with: .radialGradient(
                Gradient(colors: [color.opacity(0.15), color.opacity(0.07), .clear]),
                center: .zero, startRadius: 38, endRadius: 149))
            context.fill(disc(.zero, 86 + expansion), with: .radialGradient(
                Gradient(colors: [JarvisPalette.ink, Color(red: 0.055, green: 0.18, blue: 0.23), JarvisPalette.ink]),
                center: CGPoint(x: -17, y: -25), startRadius: 5, endRadius: 101))

            drawField(in: context, movement: movement, radius: 83 + expansion)
            drawRim(in: context, movement: movement)
            drawSignals(in: context, movement: movement, response: response)

            // The hub keeps the active symbol legible over the moving surface.
            context.fill(disc(.zero, 31), with: .radialGradient(
                Gradient(colors: [JarvisPalette.ink.opacity(0.98), JarvisPalette.ink.opacity(0.93), .clear]),
                center: .zero, startRadius: 15, endRadius: 31))
        }
    }

    // Narrow, oblique bands of points describe the back and front of a rotating sphere.
    // Store their coordinates once and batch by depth to keep the canvas draw count bounded.
    private struct Sample {
        let x: Double
        let y: Double
        let z: Double
    }

    private static let samples: [Sample] = {
        var result: [Sample] = []
        for band in 0..<15 {
            let latitude = Double(band - 7) * 0.19
            let count = Int(88 * cos(latitude))
            for index in 0..<count {
                let longitude = (Double(index) + Double(band % 2) * 0.5) / Double(count) * 2 * .pi
                let folded = latitude + 0.075 * sin(3 * longitude + 2 * latitude)
                result.append(Sample(x: cos(folded) * cos(longitude), y: sin(folded),
                                     z: cos(folded) * sin(longitude)))
            }
        }
        return result
    }()

    private func drawField(in context: GraphicsContext, movement: Double, radius: Double) {
        let c = cos(movement), s = sin(movement)
        let colors = [voice.color.opacity(0.17), voice.color.opacity(0.43),
                      voice.color.opacity(0.82), Color(red: 0.82, green: 1.0, blue: 0.99)]
        let diameters = [0.80, 1.18, 1.66, 2.0]
        var bands = Array(repeating: Path(), count: colors.count)
        for sample in Self.samples {
            let x = sample.x * c - sample.z * s
            let z = sample.x * s + sample.z * c
            let y = 0.97 * sample.y - 0.24 * z
            let depth = 0.24 * sample.y + 0.97 * z
            let bucket = depth < -0.15 ? 0 : (depth < 0.30 ? 1 : (depth < 0.78 ? 2 : 3))
            let px = radius * (0.88 * x + 0.47 * y)
            let py = radius * (-0.47 * x + 0.88 * y)
            let d = diameters[bucket]
            bands[bucket].addEllipse(in: CGRect(x: px - d / 2, y: py - d / 2, width: d, height: d))
        }
        for index in bands.indices { context.fill(bands[index], with: .color(colors[index])) }
    }

    private func drawRim(in context: GraphicsContext, movement: Double) {
        let accent = voice.color
        context.stroke(disc(.zero, 92), with: .color(accent.opacity(0.27)), lineWidth: 0.7)
        context.stroke(disc(.zero, 104), with: .color(accent.opacity(0.24)), lineWidth: 0.75)
        context.stroke(disc(.zero, 119), with: .color(accent.opacity(0.13)), lineWidth: 0.7)
        var fineTicks = Path(), majorTicks = Path()
        for index in 0..<120 {
            let angle = Double(index) * .pi / 60
            if index.isMultiple(of: 10) {
                majorTicks.move(to: polar(115, angle))
                majorTicks.addLine(to: polar(123, angle))
            } else {
                fineTicks.move(to: polar(116, angle))
                fineTicks.addLine(to: polar(index.isMultiple(of: 5) ? 121 : 119, angle))
            }
        }
        context.stroke(fineTicks, with: .color(accent.opacity(0.35)), lineWidth: 0.8)
        context.stroke(majorTicks, with: .color(accent.opacity(0.76)), lineWidth: 1.3)

        let heading = movement * 180 / .pi
        let start = voice == .interrupted ? -heading : heading
        let arcs: [(Double, Double)] = voice == .connecting ? [(0, 84), (180, 18)] : [(0, 60), (92, 14), (179, 42), (253, 25)]
        for (offset, length) in arcs {
            var path = Path()
            path.addArc(center: .zero, radius: 108, startAngle: .degrees(start + offset),
                        endAngle: .degrees(start + offset + length), clockwise: false)
            context.stroke(path, with: .color(accent.opacity(0.83)), style: StrokeStyle(lineWidth: 2.4, lineCap: .round))
        }
        let marker = polar(108, movement * (voice == .interrupted ? -1 : 1))
        context.fill(disc(marker, 4.4), with: .color(JarvisPalette.amber.opacity(0.22)))
        context.fill(disc(marker, 2.0), with: .color(JarvisPalette.amber))
    }

    private func drawSignals(in context: GraphicsContext, movement: Double, response: Double) {
        let color = voice.color
        // Incoming particles converge on the microphone. Replies travel out towards the rim.
        if voice == .listening || voice == .speaking || voice == .interrupted {
            for lane in 0..<24 {
                let angle = Double(lane) * .pi / 12
                let phase = (movement / (2 * .pi) + Double((lane * 7) % 19) / 19)
                    .truncatingRemainder(dividingBy: 1)
                let progress = voice == .speaking ? phase : 1 - phase
                let distance = 87 + 17 * progress
                let length = (2.6 + 4 * response) * (voice == .speaking ? 1 : -1)
                var trail = Path()
                trail.move(to: polar(distance - length, angle))
                trail.addLine(to: polar(distance, angle))
                context.stroke(trail, with: .color(color.opacity(0.22 + sin(phase * .pi) * 0.57)),
                               style: StrokeStyle(lineWidth: 1.6, lineCap: .round))
            }
        }
        // The four fixed bearings leave a stationary frame around the rotor.
        for bearing in 0..<4 {
            let angle = Double(bearing) * .pi / 2
            var path = Path()
            path.move(to: polar(128, angle))
            path.addLine(to: polar(137, angle))
            context.stroke(path, with: .color(color.opacity(0.66)), lineWidth: 1.2)
            context.fill(disc(polar(140, angle), 1), with: .color(color.opacity(0.46)))
        }
    }

    private func disc(_ center: CGPoint, _ radius: Double) -> Path {
        Path(ellipseIn: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))
    }

    private func polar(_ radius: Double, _ radians: Double) -> CGPoint {
        CGPoint(x: radius * cos(radians), y: radius * sin(radians))
    }
}

private struct PocketInsignia: Shape {
    func path(in rect:CGRect) -> Path {
        let points:[(CGFloat,CGFloat)]=[(406,298),(727,298),(624,628),(502,724),(337,683),(284,604),(368,548),(411,609),(473,624),(530,584),(590,399),(374,399)]
        var path=Path()
        for (i,p) in points.enumerated() {
            let v=CGPoint(x:rect.minX+(p.0-284)/443*rect.width,y:rect.minY+(p.1-298)/426*rect.height)
            if i==0 {path.move(to:v)} else {path.addLine(to:v)}
        }
        path.closeSubpath()
        return path
    }
}
