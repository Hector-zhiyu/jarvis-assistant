import Foundation

extension PhoneCommand {
    static func pocketCommand(_ raw:String) -> Self? {
        let text = raw.trimmingCharacters(in:.whitespacesAndNewlines)
        func match(_ pattern:String)->[String]? {
            let prefix = #"^(?:请|麻烦)?(?:帮我|给我)?\s*"#
            guard let regex=try? NSRegularExpression(pattern:prefix+pattern+#"[。！!？?]*$"#,options:.caseInsensitive),
                  let hit=regex.firstMatch(in:text,range:NSRange(text.startIndex...,in:text)) else { return nil }
            return (1..<hit.numberOfRanges).map { Range(hit.range(at:$0),in:text).map { String(text[$0]).trimmingCharacters(in:.whitespacesAndNewlines) } ?? "" }
        }
        if let a=match(#"(?:新建|建立|打开|切换到?)(?:行动|项目)?档案[：:\s]*「?(.+?)」?"#) { return .init(service:"project",args:["query":a[0]]) }
        if let a=match(#"(?:现场记录|记一条笔记|记下笔记|记到档案)[：:\s]+(.+)"#) { return .init(service:"note",args:["query":a[0]]) }
        if let a=match(#"(?:加入|添加到?)(?:行动)?清单[：:\s]*(.+)"#) { return .init(service:"checklist",args:["query":a[0]]) }
        if let a=match(#"(?:在)?(?:当前)?(?:档案|资料)(?:里|中)?(?:查找|查|找|搜索)[：:\s]*(.+)"#) { return .init(service:"lookup",args:["query":a[0]]) }
        if match(#"(?:分析|提炼|读一下)(?:最近|刚才|刚导入|这份|最新)(?:的|这份|一份)?(?:资料|文件|照片|票据|邀请函)"#) != nil { return .init(service:"analysis") }
        if match(#"(?:对比|比较|对照)(?:最近|最新|这)?两份(?:资料|文件|邀请函)"#) != nil { return .init(service:"compare") }
        if match(#"(?:生成|导出|打包)(?:当前|这次|这个)?(?:档案的)?(?:行动资料包|拜访资料包|项目资料包|资料包|费用明细|报销表)"#) != nil {return .init(service:"export") }
        if match(#"(?:查看|汇总|整理)(?:当前|这个|这次)?(?:行动档案|档案内容|项目档案)"#) != nil {return .init(service:"packet") }
        if match(#"(?:查|查看|汇总)?(?:这次|项目|本次|我的)?(?:支出|费用|账本)(?:一共多少|多少|合计)?"#) != nil { return .init(service:"expenses") }
        if let a=match(#"(?:把|将)?(?:刚才的|这张|刚才那张|最近的)(?:票据|收据|小票)(?:记账|入账)(?:[，,：:\s]*(SGD|CNY|USD|EUR|GBP|HKD|AUD|CAD|MYR|JPY|KRW)\s*(\d+(?:\.\d+)?))?"#) {
            return .init(service:"receipt_expense",args:["currency":a[0].uppercased(),"amount":a[1]])
        }
        if let a=match(#"(?:记账|记一笔(?:支出)?)[：:\s]*(.+?)[，,\s]+(SGD|CNY|USD|EUR|GBP|HKD|AUD|CAD|MYR|JPY|KRW|新币|人民币|美元|日元|欧元)\s*(\d+(?:\.\d+)?)"#)
            ?? match(#"(?:记账|记一笔(?:支出)?)[：:\s]*(.+?)[，,\s]+(\d+(?:\.\d+)?)\s*(SGD|CNY|USD|EUR|GBP|HKD|AUD|CAD|MYR|JPY|KRW|新币|人民币|美元|日元|欧元)"#).map({ [$0[0],$0[2],$0[1]] }) {
            let code=["新币":"SGD","人民币":"CNY","美元":"USD","日元":"JPY","欧元":"EUR"][a[1]] ?? a[1].uppercased()
            return .init(service:"expense",args:["title":a[0],"currency":code,"amount":a[2]])
        }
        if match(#"(?:按(?:这条|刚才的)路线)?(?:到点)?提醒我出发"#) != nil { return .init(service:"departure_notice") }
        if let a=match(#"(?:准备(?:这次|下一场|我的)?(?:客户)?拜访|带我去见客户)(?:[，,]\s*从(.+?)出发)?(?:[，,]\s*(步行|驾车|公交))?"#) {
            var args=["mode":a[1].isEmpty ? "步行":a[1]]; if !a[0].isEmpty{args["origin"]=a[0]}; return .init(service:"visit",args:args)
        }
        if let a=match(#"(?:规划路线[：:\s]*)?从(.+?)(?:到|去)(.+?)[，,\s]*(步行|驾车|公交)(?:怎么走|路线)?"#) { return .init(service:"trip",args:["origin":a[0],"destination":a[1],"mode":a[2]]) }
        if match(#"(?:去|导航到)下一场(?:会议|日程)"#) != nil { return .init(service:"next_trip") }
        if let a=match(#"(?:导航|带我)到(.+)"#){return .init(service:"trip",args:["destination":a[0]])}
        if let a=match(#"时差[：:\s]*(\S+)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s*(?:到|换成)\s*(.+)"#){return .init(service:"zones",args:["origin":a[0],"time":a[1],"destination":a[2]])}
        if match(#"(?:查看|检查|查一下)?(?:手机状态|手机电量|设备状态|出门设备检查)"#) != nil {return .init(service:"device")}
        if match(#"(?:查看|列出|有哪些)(?:我的|已绑定的)?生活场景"#) != nil {return .init(service:"scenes")}
        if let a=match(#"(?:运行|启动)(?:生活)?场景[：:\s]*「?(.+?)」?[，,]\s*(?:输入|传入)[：:\s]*(.+)"#) {
            return .init(service:"scene",args:["query":a[0],"input":a[1]])
        }
        if let a=match(#"(?:运行|启动)(?:生活)?场景[：:\s]*「?(.+?)」?"#){return .init(service:"scene",args:["query":a[0]])}
        return nil
    }
}
