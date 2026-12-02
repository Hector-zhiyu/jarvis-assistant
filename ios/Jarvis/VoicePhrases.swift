import Foundation

struct LiveUserTurn {
    let session: UUID
    let index: Int
    let text: String
}

enum VoicePhrases {
    static func compact(_ text: String) -> String {
        text.lowercased().replacingOccurrences(of: "[\\s，,。.!！?？、]", with: "", options: .regularExpression)
    }

    static func isWake(_ text: String) -> Bool {
        let phrase = compact(text)
        return phrase.range(of: "^(?:(?:hi|hey|嗨|嘿|你好|喂|啊|呃))?(?:jarvis|贾维斯|甲维斯|家维斯|佳维斯|嘉维斯|查维斯|加维斯|乔尔维斯|乔维斯|贾维丝|賈維斯)(?:(?:在吗|你在吗|听得到吗|你好|啊|呀))?$", options: .regularExpression) != nil
    }

    struct Token: Sendable { let text: String; let start: TimeInterval; let duration: TimeInterval }

    static func wakeCommand(_ text: String) -> String? {
        if isWake(text) { return "" }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let pattern = "^(?:hi|hey|嗨|嘿|你好)[\\s，,。.!！]*?(?:jarvis|贾维斯|甲维斯|家维斯|佳维斯|嘉维斯|查维斯|加维斯|乔尔维斯|乔维斯|贾维丝|賈維斯)[\\s，,。.!！]*(.{1,240})$"
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]),
              let match = regex.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
              let range = Range(match.range(at: 1), in: trimmed) else { return nil }
        return String(trimmed[range]).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func wakeCommand(text: String, tokens: [Token]) -> String? {
        if let command = wakeCommand(text) { return command }
        guard !tokens.isEmpty else { return nil }
        var index = tokens.count - 1
        while index > 0, tokens[index].start - (tokens[index - 1].start + tokens[index - 1].duration) < 0.65 { index -= 1 }
        return wakeCommand(tokens[index...].map(\.text).joined(separator: " "))
            ?? wakeCommand(tokens[index...].map(\.text).joined())
    }

    static func isPromptEcho(_ text: String) -> Bool {
        compact(text) == "普通话与英语自然对话" || text.contains("常见会话指令") || (text.contains("助手名为") && text.contains("结束会话"))
    }

    static func isHangUp(_ text: String) -> Bool {
        let phrase = compact(text)
        let prefix = "(?:(?:嗯|呃|额|啊|哦|好的|好了|好|行了|行|可以了|可以|那|就是|就|先|现在|请你|请|帮我|我|我们|咱们|贾维斯|jarvis|嗨))*"
        let command = "(?:挂(?:断)?(?:(?:这次|本次|当前|这个|一下))?(?:会话|通话|电话|语音|聊天)?|(?:结束|停止|关闭)(?:(?:这次|本次|当前|这个|这段|我们的))?(?:会话|通话|对话|语音|聊天)|就这样|先这样|(?:今天)?(?:就)?到这(?:里|儿)?|(?:先)?不聊了|先去忙|进入待机|退下|再见|拜拜|结束好了|hangup|endthecall|endthisconversation|goodbye|bye)"
        let suffix = "(?:(?:吧|了|啦|呀|啊|哦|谢谢你|谢谢|辛苦了|再见|拜拜|挂了|挂断|结束会话))*"
        return phrase.range(of: "^" + prefix + command + suffix + "$", options: .regularExpression) != nil
    }

    static func allowsSemanticHangUp(_ text: String) -> Bool {
        // A completed end_session call supplies the semantic decision. Only veto unsafe contexts here.
        let phrase = compact(text)
        guard !phrase.isEmpty, !isWake(text), !isPromptEcho(text) else { return false }
        if isHangUp(text) { return true }
        if ["好","好的","嗯","行","收到","谢谢","ok","okay","sure","thanks","thankyou"].contains(phrase) {return false}
        let veto = #"别挂|别.{0,5}结束|不要.{0,6}(挂|结束|停)|不(?:用|想|能)?挂|不想结束|怎么|如何|什么意思|是什么意思|能听到|听得到|听见吗|在吗|[“”「」『』"？?]|他说|她说|引用|翻译|教我|这个词|这句话|如果|先别|继续聊|别走|让我说完|等我说完|先听我说|别打断|暂停一下|等一下|停一下|hold on|let me finish|wait a moment|继续说|还有一件|另一个问题|先帮我|帮我查|还想问|稍等|等会儿再挂|稍后再挂|之后再挂|挂断后|挂了再|结束后|挂断.{0,6}(别人|他的|她的)|(?:结束|取消|停掉|停止).{0,7}(任务|音乐|计时|播放|工作流)|\b(do not|don't|don’t|not yet|wait|how|quote|means?|translate|if|what|don't leave)\b|\bhand\s*off\s+(to|the|this|that|my|your|a)\b|交接|交给|转交|移交"#
        return text.range(of: veto, options: [.regularExpression,.caseInsensitive]) == nil

    }

    static func history(_ turns: [PhoneRelay.ChatTurn]) -> [PhoneRelay.ChatTurn] {
        turns.suffix(6).filter { turn in
            guard ["user", "assistant"].contains(turn.role), !isPromptEcho(turn.text), !isHangUp(turn.text) else { return false }
            if turn.role == "assistant", turn.text.count < 180,
               turn.text.range(of: "已挂断|先退出|静音退场|有事再叫我|需要的时候再叫我", options: .regularExpression) != nil { return false }
            return true
        }.map { PhoneRelay.ChatTurn(role: $0.role, text: String($0.text.prefix(1200))) }
    }
}
