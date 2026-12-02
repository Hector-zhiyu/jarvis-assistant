import SwiftUI
import PhotosUI
import UniformTypeIdentifiers
import UIKit
import QuickLook

private struct PocketPhoto: Transferable {
    let reading: PocketReading
    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType:.image) { file in
            Self(reading:try PocketVision.read(url:file.file))
        }
    }
}
private struct PocketCamera: UIViewControllerRepresentable {
    let finish: (UIImage?) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIViewController(context:Context) -> UIImagePickerController {
        let picker=UIImagePickerController(); picker.sourceType = .camera; picker.delegate=context.coordinator; return picker
    }
    func updateUIViewController(_ controller:UIImagePickerController,context:Context) {}
    final class Coordinator:NSObject,UIImagePickerControllerDelegate,UINavigationControllerDelegate {
        let parent:PocketCamera
        init(_ parent:PocketCamera){ self.parent=parent }
        func imagePickerControllerDidCancel(_ picker:UIImagePickerController) { parent.finish(nil) }
        func imagePickerController(_ picker:UIImagePickerController,didFinishPickingMediaWithInfo info:[UIImagePickerController.InfoKey:Any]) {
            parent.finish(info[.originalImage] as? UIImage)
        }
    }
}

private struct PocketRecordView: View {
    let card: PocketCard
    let project: PocketProject
    let desk: PocketDesk
    @State private var draft: PocketExpense?
    @State private var status = ""

    var body: some View {
        ScrollView {
            VStack(alignment:.leading, spacing:18) {
                Text(card.title).font(.headline)
                Text(card.kind == "expense" ? card.currency+" "+PocketMoney.display(card.cents,code:card.currency) : card.text)
                    .textSelection(.enabled)
                if card.kind == "source" {
                    let hints = PocketVision.clues(card.text)
                    ForEach(Array(hints.amounts.enumerated()),id:\.offset) { _, value in
                        Button("核对支出 · "+value.0+" "+value.1) {
                            do { draft = try desk.expense(project:project,merchant:String(card.title.prefix(100)),amount:value.1,code:value.0,source:card.id) }
                            catch { status=error.localizedDescription }
                        }
                    }
                    ForEach(Array(hints.addresses.prefix(4)),id:\.self) { address in
                        if let map=try? PocketTravel.maps(from:"",to:address,mode:"步行") {
                            Link("地图查看 · "+address,destination:map)
                        }
                    }
                }
                if !status.isEmpty { Text(status).foregroundStyle(.secondary) }
            }.frame(maxWidth:.infinity,alignment:.leading).padding()
        }.navigationTitle("原始记录")
        .alert("保存这笔支出？",isPresented:Binding(get:{draft != nil},set:{if !$0 {draft=nil}}),presenting:draft) { item in
            Button("取消",role:.cancel) {}
            Button("确认入账") {
                do { status=try desk.record(item) } catch { status=error.localizedDescription }
            }
        } message:{Text($0.label)}
    }
}

struct PocketDeskView: View {
    let tools: PhoneDailyTools
    @ObservedObject var desk:PocketDesk
    @State private var projects=[PocketProject]()
    @State private var project=PocketProject(id:"personal",title:"随手记")
    @State private var cards=[PocketCard]()
    @State private var scenes=[PocketScene]()
    @State private var projectName=""
    @State private var note=""
    @State private var query=""
    @State private var expenseTitle=""
    @State private var amount=""
    @State private var currency = Locale.current.currency.flatMap { PocketMoney.precision[$0.identifier] == nil ? nil : $0.identifier } ?? "USD"
    @State private var origin=""
    @State private var destination=""
    @State private var mode="步行"
    @State private var alias=""
    @State private var shortcut=""
    @State private var zoneA = TimeZone.current.identifier
    @State private var zoneB = "UTC"
    @State private var wall=""
    @State private var arrive=Date.now.addingTimeInterval(3600)
    @State private var useArrival=false
    @State private var pane="资料"
    @State private var status=""
    @State private var result=""
    @State private var busy=false
    @State private var showFiles=false
    @State private var showCamera=false
    @State private var photo:PhotosPickerItem?
    @State private var sourceID=""
    @State private var deletion:PocketCard?
    @State private var previewURL:URL?
    @State private var expenseDraft:PocketExpense?
    @State private var sceneDraft:PocketScene?
    @State private var cameraProject:PocketProject?
    @State private var fileProject:PocketProject?
    @Environment(\.openURL) var openURL
    var body: some View {
        Form {
            Section {
                Picker("当前档案",selection: Binding(get:{project.title},set:{ name in run { _ = try desk.select(name); return "已切换到「\(name)」。" } })) {
                    ForEach(projects) { Text($0.title).tag($0.title) }
                }
                HStack {
                    TextField("新档案名称",text:$projectName)
                    Button("建立") { run { let p=try desk.select(projectName); projectName=""; return "已打开「\(p.title)」。" } }.disabled(projectName.isEmpty)
                }
            }
            Picker("工作区",selection:$pane) { ForEach(["资料","出行","账本","场景"],id:\.self){Text($0)} }.pickerStyle(.segmented)
            switch pane {
            case "资料": library
            case "出行": travel
            case "账本": ledger
            default: routines
            }
            if !desk.exports.isEmpty {
                Section("生成文件") { ForEach(desk.exports,id:\.self) { url in
                    HStack { Button(url.lastPathComponent) { previewURL=url }; Spacer(); ShareLink(item:url) { Image(systemName:"square.and.arrow.up") } }
                    .buttonStyle(.borderless)
                } }
            }
            if busy { ProgressView(status) }
            if !result.isEmpty { Section("结果") { Text(result).textSelection(.enabled) } }
        }
        .navigationTitle("随身行动台")
        .task { reload(); acceptPending() }
        .onChange(of:desk.revision) { _,_ in reload() }
        .onChange(of:desk.requestedExpense?.id) { _,_ in acceptPending() }
        .onChange(of:desk.requestedScene?.name) { _,_ in acceptPending() }
        .quickLookPreview($previewURL)
        .fileImporter(isPresented:$showFiles,allowedContentTypes:[.pdf,.image,.plainText,.commaSeparatedText,.init(filenameExtension:"md") ?? .plainText]) { selected in
            let target=fileProject ?? project
            switch selected {
            case .success(let url): run("读取文件") {
                let reading=try await Task.detached(priority:.userInitiated){try PocketVision.read(url:url)}.value
                return try desk.addReading(reading,project:target)
            }
            case .failure(let error): if (error as NSError).code != NSUserCancelledError { result=error.localizedDescription }
            }
        }
        .onChange(of:photo) { _,item in
            guard let item else { return }; let target=project
            run("识别照片") {
                defer { photo=nil }
                guard var reading=try await item.loadTransferable(type:PocketPhoto.self)?.reading else { throw Notice("照片无法读取。") }
                reading.title="照片 "+String(reading.digest.prefix(7)); return try desk.addReading(reading,project:target)
            }
        }
        .sheet(isPresented:$showCamera) { PocketCamera { img in
            showCamera=false; let target=cameraProject ?? project
            guard let img else { return }
            run("识别拍摄内容") {
                guard let bytes=img.jpegData(compressionQuality:0.82) else { throw Notice("照片编码失败。") }
                var reading=try await Task.detached(priority:.userInitiated){ try PocketVision.read(data:bytes,title:"现场照片") }.value
                reading.title="现场照片 "+String(reading.digest.prefix(7)); return try desk.addReading(reading,project:target)
            }
        } }
        .alert("保存这笔支出？",isPresented:Binding(get:{expenseDraft != nil},set:{if !$0 {expenseDraft=nil}}),presenting:expenseDraft) { item in
            Button("取消",role:.cancel) {}
            Button("确认入账") { run { let response=try desk.record(item); amount=""; sourceID=""; return response } }
        } message:{Text($0.label)}
        .alert("运行已绑定的快捷指令？",isPresented:Binding(get:{sceneDraft != nil},set:{if !$0 {sceneDraft=nil}}),presenting:sceneDraft) { scene in
            Button("取消",role:.cancel) {}
            Button("运行") { run {
                guard await UIApplication.shared.open(try desk.sceneURL(scene)) else { throw Notice("系统没有接受请求，请检查快捷指令名称或解锁。") }
                return "已打开快捷指令「\(scene.shortcut)」。"
            } }
        } message:{Text($0.readback)}
        .alert("从本档案移除？",isPresented:Binding(get:{deletion != nil},set:{if !$0 {deletion=nil}}),presenting:deletion) { item in
            Button("取消",role:.cancel) {}
            Button("移除",role:.destructive) { run { try desk.store.remove(item.id,project:project.id); desk.changed(); return "已移除。" } }
        } message:{Text($0.title)}
    }

    @ViewBuilder private var library:some View {
        Section("采集") {
            Button("用相机识别",systemImage:"viewfinder") {
                if UIImagePickerController.isSourceTypeAvailable(.camera) { cameraProject=project;showCamera=true }
                else { result="此设备没有可用相机，可以导入照片。" }
            }
            PhotosPicker(selection:$photo,matching:.images) { Label("选择照片",systemImage:"photo") }
            Button("导入 PDF、图片或文本",systemImage:"doc.badge.plus") { fileProject=project;showFiles=true }
            TextField("现场记录或行动事项",text:$note,axis:.vertical)
            HStack { Button("存为记录"){ run { let msg=try await tools.execute(.init(service:"note",args:["query":note])); note=""; return msg } }
                Spacer();Button("加入清单"){ run { let msg=try await tools.execute(.init(service:"checklist",args:["query":note]));note="";return msg } }
            }.buttonStyle(.borderless).disabled(note.isEmpty)
        }.disabled(busy)
        Section("分析与交付") {
            TextField("查资料里的关键词",text:$query)
            Button("检索原文") { run { PocketDesk.evidence(query,cards:cards) } }.disabled(query.isEmpty)
            Button("提炼最近一份资料") { run("提取线索"){ try await desk.findings(cards,title:"") } }
            Button("对照最近两份资料"){ run { try PocketDesk.compare(cards) } }
            Button("生成 PDF 资料包和费用 CSV"){ run("生成文件") { try await tools.execute(.init(service:"export")) } }
        }.disabled(busy)
        Section("档案记录 · \(cards.count)") {
            ForEach(cards) { card in
                if card.kind == "todo" { Button { run { try desk.store.setDone(card.id,project:project.id,done:!card.done); desk.changed(); return "已更新清单。" } }
                    label:{Label(card.title,systemImage:card.done ? "checkmark.circle.fill":"circle")} }
                else { NavigationLink {
                    PocketRecordView(card:card,project:project,desk:desk)
                } label:{VStack(alignment:.leading){Text(card.title);Text(card.created.formatted()).font(.caption).foregroundStyle(.secondary)}} }
            }.onDelete { offsets in if let first=offsets.first {deletion=cards[first]} }
        }
    }
    @ViewBuilder private var travel:some View {
        Section("拜访与路线") {
            TextField("出发地",text:$origin)
            Button("使用我的当前位置",systemImage:"location") { origin="当前位置" }
            TextField("目的地，拜访准备可从日历或邀请函取",text:$destination)
            Picker("方式",selection:$mode){ForEach(["步行","驾车","公交"],id:\.self){ Text($0) }}
            Toggle("指定到达时间",isOn:$useArrival)
            if useArrival { DatePicker("到达",selection:$arrive) }
            Button("准备这次拜访",systemImage:"briefcase"){ travelAction("visit") }
            Button("估算路线",systemImage:"map"){ travelAction("trip") }.disabled(destination.isEmpty)
            if let departure=desk.departure { Button("提醒我出发 · "+departure.time.formatted(date:.omitted,time:.shortened),systemImage:"bell") { run {try await desk.scheduleDeparture()} } }
            if let url=desk.lastMap { Link("在苹果地图打开",destination:url) }
        }.disabled(busy)
        Section("跨时区协调") {
            TextField("原城市",text:$zoneA); TextField("目标城市",text:$zoneB)
            TextField("YYYY-MM-DD HH:mm",text:$wall)
            Button("换算当地时间") { run { try PocketTravel.convert(wall,from:zoneA,to:zoneB) } }
            Button("查看设备状态") { result=PocketTravel.device() }
        }
    }
    @ViewBuilder private var ledger:some View {
        Section("费用") {
            Text(PocketMoney.totals(cards))
            TextField("用途或商户",text:$expenseTitle)
            HStack { TextField("金额",text:$amount).keyboardType(.decimalPad);Picker("币种",selection:$currency){ForEach(PocketMoney.precision.keys.sorted(),id:\.self){Text($0)}} }
            Button("核对并入账") { do { expenseDraft=try desk.expense(project:project,merchant:expenseTitle,amount:amount,code:currency,source:sourceID) } catch {result=error.localizedDescription} }
            Button("导出费用明细"){ run { try desk.export(project:project,cards:cards) } }
            ForEach(cards.filter{$0.kind=="expense"}) { item in HStack { Text(item.title);Spacer();Text(item.currency+" "+PocketMoney.display(item.cents,code:item.currency)) } }
        }.disabled(busy)
    }
    @ViewBuilder private var routines:some View {
        Section { TextField("场景名，例如出门",text:$alias);TextField("你已安装的快捷指令名称",text:$shortcut)
            Button("绑定场景") { run { try desk.store.bind(alias,shortcut:shortcut);desk.changed();alias="";shortcut="";return "场景绑定已保存。" } }
        } header:{Text("绑定生活场景")} footer:{Text("可绑定你自己的回家、专注、睡前等快捷指令。运行前会核对名称。")}
        Section("已绑定"){ForEach(scenes,id:\.name){ scene in Button { sceneDraft=scene } label:{Text(scene.name+" → "+scene.shortcut)} }
            .onDelete { offsets in for idx in offsets { do {try desk.store.unbind(scenes[idx].name)} catch {result=error.localizedDescription} };desk.changed() }}
    }
    private func travelAction(_ action:String) {
        var args=["origin":origin,"destination":destination,"mode":mode]
        if useArrival { args["start"]=arrive.ISO8601Format() }
        run("查询路线") {try await tools.execute(.init(service:action,args:args))}
    }
    private func run(_ progress:String = "处理中",_ op:@escaping @MainActor () async throws -> String) {
        guard !busy else { return }; busy=true; status=progress
        Task { @MainActor in defer { busy=false; reload() }; do { result=try await op() } catch {result=error.localizedDescription} }
    }
    private func reload() {
        do { let current=try desk.store.current()
            if project.id != current.id { result="";sourceID="";destination="";amount="";expenseTitle="";note="";query="" }
            project=current;projects=try desk.store.projects();cards=try desk.store.cards(project.id)
            scenes=try desk.store.scenes().map { PocketScene(name:$0.0,shortcut:$0.1) }
        } catch { result=error.localizedDescription }
    }
    private func acceptPending() {
        if let value=desk.requestedExpense { expenseDraft=value;desk.requestedExpense=nil;pane="账本" }
        if let value=desk.requestedScene { sceneDraft=value;desk.requestedScene=nil;pane="场景" }
    }
}
