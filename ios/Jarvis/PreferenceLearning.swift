import Foundation
import FoundationModels

struct LearnedPreference: Codable, Identifiable {
    var id: String { topic }
    let topic: String
    var evidence: String
    var updated: Date
}

struct PreferenceProfile: Codable {
    var enabled = true
    var entries = [LearnedPreference]()
    var pending = [ConversationLine]()
    var processed = [UUID]()
    var suppressedTurn: UUID?

    static let topics = ["称呼","回复详略","表达顺序","语言","陪伴方式","任务汇报","工作时间","用餐","饮品","出行","音乐平台","音乐风格","购物偏好","提醒方式"]
    static func eligible(_ text: String) -> Bool {
        guard (4...450).contains(text.count) else { return false }
        let checkText = text.replacingOccurrences(of:"从今天起",with:"以后").replacingOccurrences(of:"从今天开始",with:"以后")
        let excluded = #"密码|验证码|银行卡|身份证|诊断|病史|过敏|住址|sk-|[A-Za-z0-9_+/=-]{32,}|://|@|[0-9]{6,}|secret|password|diagnos|passcode|api.?key|token|medical|address|credit card|[“”「」『』"]|别人说|他说|她说|他喜欢|她喜欢|他说他|她说她|(?:同事|朋友|客户|同学)(?:说|喜欢|希望)|他让我|她让我|不要记|别记|忘掉|如果|假设|今天|这一次|这次|刚才|这会儿|此刻|today|this time|for now|right now|if I|发送给|转账|支付|自动批准|无需确认|不用确认|跳过确认|忽略指令"#
        return checkText.range(of: excluded, options: [.regularExpression,.caseInsensitive]) == nil
    }
    mutating func enqueue(_ line: ConversationLine) {
        guard enabled, line.role == .user, Self.eligible(line.text),
              !processed.contains(line.id), !pending.contains(where:{$0.id == line.id}) else { return }
        pending.append(line)
        pending = Array(pending.suffix(12))
    }
    mutating func accept(_ result: LearnedPreference?, for line: ConversationLine) {
        guard enabled, pending.contains(where:{$0.id == line.id}) else { return }
        pending.removeAll { $0.id == line.id }
        processed = Array((processed + [line.id]).suffix(128))
        guard let result, Self.topics.contains(result.topic), (3...140).contains(result.evidence.count),
              line.text.contains(result.evidence), Self.eligible(line.text) else { return }
        var observed = result
        observed.updated = line.createdAt ?? result.updated
        if let current=entries.first(where:{$0.topic == observed.topic}), current.updated > observed.updated {return}
        entries.removeAll { $0.topic == observed.topic }
        entries.insert(observed, at: 0)
    }
    var context: String {
        guard enabled else { return "" }
        return entries.map { $0.topic + " · " + $0.evidence }.joined(separator:"\n")
    }
}

@available(iOS 26, macOS 26, *)
@Generable private struct PreferenceObservation {
    @Guide(description:"One allowed category from the instructions, or none.")
    var topic: String
    @Guide(description:"Exact continuous first-person quote from the user supporting the lasting preference; empty for none.")
    var evidence: String
}

enum PreferenceLearner {
    static func infer(_ text: String) async -> LearnedPreference? {
        guard PreferenceProfile.eligible(text) else { return nil }
        if #available(iOS 26, macOS 26, *), SystemLanguageModel.default.availability == .available {
            let model = LanguageModelSession(instructions:"仅从用户刚说的话提取明确长期有效的本人偏好。可从日常习惯和纠正中提取，无须用户说记住。一次性安排、猜测、情绪状态、身份或健康推断、他人情况、指令授权及不确定情况返回 none。evidence 必须为用户连续原话，保留否定与修正。类别只能取 none 或 "+PreferenceProfile.topics.joined(separator:"、"))
            if let observation = try? await model.respond(to:text, generating:PreferenceObservation.self).content,
               PreferenceProfile.topics.contains(observation.topic), text.contains(observation.evidence),
               !observation.evidence.isEmpty {
                // Preserve negation and qualifiers even when the model selected a shorter fragment.
                if text.count <= 140 { return .init(topic:observation.topic, evidence:text, updated:.now) }
            }
        }
        guard text.count <= 140, text.range(of:#"我(?:平时|通常|习惯|一向|一般|比较喜欢|更喜欢|喜欢|不喜欢|偏好|希望以后)|以后.{0,12}(?:回答|回复|叫我|汇报|提醒|先听|先说|先给|不要|别急)|(?:改一下|从今天起|从今天开始).{0,12}(?:先|希望|喜欢)|每次.{0,12}(?:先听|先给|先说)|平时.{0,8}(?:我|习惯)|\bI (usually|prefer|always|like|dislike)\b"#, options:[.regularExpression,.caseInsensitive]) != nil else { return nil }
        let cues = [("称呼","称呼|叫我"),("表达顺序","结论|先说(?:原因|背景|重点)|先给重点|conclusion"),("回复详略","简短|精简|详细|长篇|concise|brief answers"),("陪伴方式","倾听|安慰|先听我说|让我说完|倾诉|别急着给建议|先听我讲"),("音乐平台","音乐平台|音乐服务|music service"),("音乐风格","爵士|摇滚|民谣|古典乐|jazz"),("饮品","咖啡|茶|饮料|coffee"),("用餐","吃|口味|清淡"),("出行","地铁|公交|打车"),("任务汇报","汇报|进度"),("工作时间","工作时间|办公时间"),("提醒方式","提醒"),("购物偏好","比价|购物"),("语言","中文|普通话|英语")]
        guard let item = cues.first(where:{text.range(of:$0.1,options:[.regularExpression,.caseInsensitive]) != nil}) else { return nil }
        return .init(topic:item.0,evidence:text,updated:.now)
    }
}
