import AppKit
import ScreenCaptureKit
import Vision

// Read file cards and the sender index in the official WeChat UI. Capture is restricted to WeChat windows.
@available(macOS 14.0, *)
enum WeChatFiles {
    struct Word {
        let text: String
        let rect: CGRect
        var x: CGFloat { rect.midX }
        var y: CGFloat { 1 - rect.midY }
    }

    static func dateMatches(_ label: String, section: String, date: Date, now: Date, calendar: Calendar) -> Bool {
        let text = label.filter { !$0.isWhitespace }
        if text.range(of:#"^(?:[01]?[0-9]|2[0-3]):[0-5][0-9]$"#,options:.regularExpression) != nil {return calendar.isDate(date,inSameDayAs:now)}
        if text == "今天" { return calendar.isDate(date, inSameDayAs:now) }
        if text == "昨天", let yesterday = calendar.date(byAdding:.day,value:-1,to:now) {
            return calendar.isDate(date,inSameDayAs:yesterday)
        }
        for pattern in ["yyyy年M月d日", "yyyy/M/d", "yyyy-MM-dd", "yyyy.MM.dd"] {
            let f = DateFormatter(); f.locale=Locale(identifier:"zh_CN"); f.calendar=calendar; f.timeZone=calendar.timeZone; f.dateFormat=pattern
            if text == f.string(from:date) {return true}
        }
        guard ["本周","上周"].contains(section), let week=calendar.dateInterval(of:.weekOfYear,for:now),
              let anchor=calendar.date(byAdding:.day,value:section=="上周" ? -7 : 0,to:week.start),
              let end=calendar.date(byAdding:.day,value:7,to:anchor), date>=anchor && date<end else {return false}
        let suffix=["日","一","二","三","四","五","六"][calendar.component(.weekday,from:date)-1]
        return ["星期"+suffix,"周"+suffix,"礼拜"+suffix].contains(text)
    }

    private static let bundle = "com.tencent.xinWeChat"

    private static func windows() async throws -> [SCWindow] {
        try await SCShareableContent.excludingDesktopWindows(true,onScreenWindowsOnly:true).windows.filter {
            $0.owningApplication?.bundleIdentifier == bundle
        }
    }

    private static func capture(_ window:SCWindow) async throws -> CGImage {
        let config=SCStreamConfiguration()
        config.width=Int(window.frame.width*2); config.height=Int(window.frame.height*2)
        config.showsCursor=false; config.ignoreShadowsSingleWindow=true
        return try await SCScreenshotManager.captureImage(contentFilter:SCContentFilter(desktopIndependentWindow:window),configuration:config)
    }

    private static func read(_ window:SCWindow) async throws -> [Word] {
        try recognize(await capture(window))
    }

    private static func recognize(_ image:CGImage) throws -> [Word] {
        let request=VNRecognizeTextRequest()
        request.recognitionLevel = .accurate; request.recognitionLanguages=["zh-Hans","en-US"];request.usesLanguageCorrection=false
        try VNImageRequestHandler(cgImage:image).perform([request])
        return (request.results ?? []).compactMap { hit -> Word? in
            guard let choice=hit.topCandidates(1).first, choice.confidence>=0.4 else {return nil}
            return Word(text:choice.string.trimmingCharacters(in:.whitespacesAndNewlines),rect:hit.boundingBox)
        }
    }

    private static func point(_ word:Word, in w:SCWindow) -> CGPoint {
        CGPoint(x:w.frame.minX+w.frame.width*word.x,y:w.frame.minY+w.frame.height*word.y)
    }

    private static func checkTarget(_ point:CGPoint, in window:SCWindow) throws {
        let info=CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements],0) as? [[String:Any]] ?? []
        let hit=info.first { row in
            guard (row[kCGWindowLayer as String] as? Int)==0 || row[kCGWindowNumber as String] as? UInt32 == window.windowID,
                  (row[kCGWindowAlpha as String] as? Double ?? 0)>0,
                  let b=row[kCGWindowBounds as String] as? NSDictionary,let rect=CGRect(dictionaryRepresentation:b) else {return false}
            return rect.contains(point)
        }
        guard let pid=window.owningApplication?.processID, NSWorkspace.shared.frontmostApplication?.processIdentifier == pid, hit?[kCGWindowOwnerPID as String] as? Int32 == pid,
              hit?[kCGWindowNumber as String] as? UInt32 == window.windowID else {try fail("WECHAT_BUSY","微信窗口被遮挡或已移动，请稍后重试。")}
    }
    private static func scroll(_ amount:Int32, at point:CGPoint, in window:SCWindow) throws {
        try checkTarget(point,in:window)
        let event=CGEvent(scrollWheelEvent2Source:nil,units:.pixel,wheelCount:1,wheel1:amount,wheel2:0,wheel3:0)
        event?.location=point;event?.post(tap:.cghidEventTap)
    }
    private static func click(_ point:CGPoint, in window:SCWindow) throws {
        try checkTarget(point,in:window)
        for type in [CGEventType.leftMouseDown,.leftMouseUp] {
            CGEvent(mouseEventSource:nil,mouseType:type,mouseCursorPosition:point,mouseButton:.left)?.post(tap:.cghidEventTap)
        }
    }

    private static func openFiles() async throws -> SCWindow {
        guard AXIsProcessTrusted() else {try fail("WECHAT_ACCESS","请在 Mac 辅助功能中允许 JARVIS 操作微信窗口。")}
        guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier:bundle) else {
            try fail("WECHAT_OFFLINE","Mac 尚未安装微信。")
        }
        let existingApp = NSRunningApplication.runningApplications(withBundleIdentifier:bundle).first
        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        let app: NSRunningApplication
        if let existingApp {app = existingApp} else {app = try await NSWorkspace.shared.openApplication(at:url,configuration:config)}
        app.unhide()
        app.activate(options:[.activateAllWindows])
        let ax = AXUIElementCreateApplication(app.processIdentifier)
        func raiseWindow(named names:[String]) {
            var raw: CFTypeRef?
            guard AXUIElementCopyAttributeValue(ax,kAXWindowsAttribute as CFString,&raw) == .success else {return}
            for window in raw as? [AXUIElement] ?? [] {
                var title: CFTypeRef?
                AXUIElementCopyAttributeValue(window,kAXTitleAttribute as CFString,&title)
                guard names.contains(title as? String ?? "") else {continue}
                AXUIElementSetAttributeValue(window,kAXMinimizedAttribute as CFString,kCFBooleanFalse)
                AXUIElementPerformAction(window,kAXRaiseAction as CFString)
                return
            }
        }
        raiseWindow(named:["聊天文件"])
        var mainWindow: SCWindow?
        for attempt in 0..<9 {
            try await Task.sleep(for:.milliseconds(210))
            let all = try await windows()
            if let files=all.first(where:{$0.title=="聊天文件"}) {return files}
            if let main=all.first(where:{["WeChat","微信"].contains($0.title ?? "") && $0.frame.width>520 && $0.frame.height>450 && $0.windowLayer==0}) {
                mainWindow=main
                break
            }
            if attempt == 0 {
                // Reopening via Launch Services also restores a closed main window.
                _ = try await NSWorkspace.shared.openApplication(at:url,configuration:config)
                raiseWindow(named:["微信","WeChat"])
            }
        }
        guard let main=mainWindow else {
            try fail("WECHAT_SESSION","微信已打开，但没有可读取的聊天主窗口。请检查 Mac 微信登录状态和屏幕锁定状态。")
        }
        // WeChat 4.x bottom-left main menu. Only select its exact file-view label.
        try click(CGPoint(x:main.frame.minX+30,y:main.frame.maxY-34),in:main)
        try await Task.sleep(for:.milliseconds(230))
        for w in try await windows() where w.frame.width<450 || w.windowID==main.windowID {
            if let item=try await read(w).first(where:{$0.text=="聊天文件"}) {
                try click(point(item,in:w),in:w)
                for _ in 0..<12 {
                    try await Task.sleep(for:.milliseconds(150))
                    if let found=try await windows().first(where:{$0.title=="聊天文件"}) {return found}
                }
                break
            }
        }
        try fail("WECHAT_VIEW","微信菜单没有返回聊天文件窗口，请检查登录状态及是否有对话框。")
    }

    private static func fileRows(words:[Word],frame:CGImage,window:SCWindow,day:String,priorSection:String) throws -> ([[String:String]],String) {
        guard let heading=words.first(where:{$0.text=="全部" && $0.y<0.105 && $0.x>0.12 && $0.x<0.45})
        else {try fail("WECHAT_VIEW","微信「聊天文件」请选左侧「全部」，清除搜索条件后再查。")}
        var cal=Calendar(identifier:.iso8601);cal.timeZone = .current
        let now=Date(), date=cal.startOfDay(for:cal.date(byAdding:.day,value:day=="昨天" ? -1 : 0,to:now)!)
        let sections=words.filter{["本周","上周","更早","本月","上月","今天","昨天"].contains($0.text) && abs($0.x-heading.x)<0.055}
        var rows=[[String:String]]()
        for stamp in words.filter({$0.x>0.81 && $0.y>heading.y+0.06}).sorted(by:{$0.y<$1.y}) {
            let section=sections.filter{$0.y<stamp.y}.max(by:{$0.y<$1.y})?.text ?? priorSection
            guard dateMatches(stamp.text,section:section,date:date,now:now,calendar:cal) else {continue}
            let line=words.filter { w in
                w.rect.minX>heading.x+0.016 && w.rect.maxX<stamp.rect.minX && abs(w.y-stamp.y)*window.frame.height<9
            }.sorted{$0.x<$1.x}.map(\.text).joined(separator:" ")
            guard !line.isEmpty else {continue}
            var below=words.filter { w in
                let dy=(w.y-stamp.y)*window.frame.height
                return w.rect.minX>heading.x+0.016 && w.rect.maxX<stamp.rect.minX && dy>13 && dy<31
            }.sorted{$0.x<$1.x}.map(\.text).joined(separator:" ")
            // Full-window OCR sometimes drops the low-contrast sender line next to the file icon.
            let scale=CGFloat(frame.width)/window.frame.width
            let left=(heading.rect.minX*window.frame.width+39)*scale
            let clip=CGRect(x:left,y:(stamp.y*window.frame.height+10)*scale,
                            width:stamp.rect.minX*CGFloat(frame.width)-left-6,height:24*scale)
            if let strip=frame.cropping(to:clip.integral) {
                let parts=(try? recognize(strip))?.sorted{$0.x<$1.x}.map(\.text) ?? []
                let subtitle=parts.joined(separator:" ")
                if subtitle.count>below.count {below=subtitle}
            }
            rows.append(["file":String(line.prefix(220)),"displayedSource":String(below.prefix(220)),"dateLabel":stamp.text])
        }
        return (rows,sections.max(by:{$0.y<$1.y})?.text ?? priorSection)
    }

    static func visible(day: String, query: String) async throws -> [String:Any] {
        guard ["昨天","今天"].contains(day) else { try fail("INVALID_ARGUMENT","目前可查今天或昨天的微信文件。") }
        guard CGPreflightScreenCaptureAccess() else {try fail("SCREEN_PERMISSION","Mac JARVIS 需要屏幕录制权限才能读取微信聊天文件。")}
        let previous=NSWorkspace.shared.frontmostApplication
        defer { if previous?.bundleIdentifier != bundle, NSWorkspace.shared.frontmostApplication?.bundleIdentifier==bundle {previous?.activate(options:[])} }
        let window=try await openFiles()
        // Select 全部 even if the previous search or sender filter is active.
        func selectAll() throws {
            try click(CGPoint(x:window.frame.minX+64,y:window.frame.minY+59),in:window)
        }
        try selectAll()
        try await Task.sleep(for:.milliseconds(180))
        let listPoint=CGPoint(x:window.frame.maxX-70,y:window.frame.minY+window.frame.height*0.66)
        try scroll(12000,at:listPoint,in:window)
        try await Task.sleep(for:.milliseconds(230))
        var rows=[[String:String]](), keys=Set<String>(), previousTitles=Set<String>()
        var section="",pages=0,words=[Word]()
        for pass in 0..<5 {
            let frame=try await capture(window)
            words=try recognize(frame)
            let titles=Set(words.filter{$0.x>0.24 && $0.x<0.83 && $0.y>0.1 && $0.text.count>=5}.map(\.text))
            if pass>0,titles==previousTitles {break}
            let batch=try fileRows(words:words,frame:frame,window:window,day:day,
                                   priorSection:titles.isDisjoint(with:previousTitles) ? "" : section)
            section=batch.1; previousTitles=titles; pages+=1
            for row in batch.0 {
                let key=[row["file"],row["dateLabel"],row["displayedSource"]].compactMap{$0}.joined(separator:"\u{1f}")
                if keys.insert(key).inserted {rows.append(row)}
            }
            if pass<4 {
                do {try scroll(-Int32(min(330,window.frame.height*0.57)),at:listPoint,in:window)} catch {break}
                try await Task.sleep(for:.milliseconds(240))
            }
        }
        try? scroll(12000,at:listPoint,in:window)
        try await Task.sleep(for:.milliseconds(180))
        if !rows.isEmpty {
            let tab=words.first { $0.x<0.15 && $0.text.replacingOccurrences(of:" ",with:"").contains("发送人") }
            if let tab, (try? click(point(tab,in:window),in:window)) != nil {
                defer {try? selectAll()}
                try await Task.sleep(for:.milliseconds(200))
                let senderPage=try await read(window)
                if senderPage.contains(where:{$0.text=="发送人" && $0.x>0.3 && $0.y<0.1}) {
                    let scrollPoint=CGPoint(x:window.frame.minX+250,y:window.frame.minY+window.frame.height*0.65)
                    var page=senderPage
                    var previousNames=[String]()
                    for pass in 0..<10 {
                        let names=page.filter{$0.rect.minX*window.frame.width>180 && $0.rect.maxX*window.frame.width<341}.map(\.text)
                        if names==previousNames {break}
                        previousNames=names
                        for i in rows.indices where rows[i]["sender"]==nil {
                            if let source=rows[i]["displayedSource"],let sender=verifiedSender(source,candidates:names) {
                                rows[i]["sender"]=sender
                            }
                        }
                        if rows.allSatisfy({$0["sender"] != nil}) || pass==9 {break}
                        do {try scroll(-280,at:scrollPoint,in:window)} catch {break}
                        try await Task.sleep(for:.milliseconds(220))
                        page=try await read(window)
                    }
                    if previousNames.count>0 { try? scroll(6000,at:scrollPoint,in:window) }
                }
            }
        }
        for i in rows.indices where rows[i]["sender"]==nil {
            let source=rows[i]["displayedSource"] ?? ""
            if let split=source.firstIndex(where:{"|｜丨".contains($0)}) {
                let label=source[..<split].trimmingCharacters(in:.whitespaces)
                if !label.isEmpty {rows[i]["senderLabel"]=label}
            }
        }
        rows=rows.filter { row in query.isEmpty || [row["file"],row["displayedSource"],row["sender"]].compactMap{$0}.joined(separator:" ").localizedCaseInsensitiveContains(query) }
        return ["scope":"微信聊天文件 · 已检查最多五屏中的 \(pages) 屏可见记录","day":day,"rows":rows,
                "note":"只有在微信发送人索引核对过的名字才标为发送人。可能包含本人发送的文件；来源或群名不能代替发送人。聊天来源是文件传输助手时，说明是设备传输。"]
    }

    static func verifiedSender(_ source:String,candidates:[String]) -> String? {
        func norm(_ s:String)->String { s.precomposedStringWithCanonicalMapping.filter{!$0.isWhitespace} }
        let origin=norm(source)
        let matches=candidates.filter { name in
            let n=norm(name)
            guard !n.isEmpty, origin.hasPrefix(n) else {return false}
            return origin.dropFirst(n.count).first.map { "|｜丨".contains($0) } == true
        }
        return matches.max { norm($0).count<norm($1).count }
    }
}
