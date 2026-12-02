import SwiftUI
import Photos
import PhotosUI
import QuickLook
import WebKit
import UniformTypeIdentifiers

private struct ShopBrowser:UIViewRepresentable {
    let shop:AppShopping
    func makeUIView(context:Context)->WKWebView {shop.browser}
    func updateUIView(_ uiView:WKWebView,context:Context) {}
}
private struct PhotoTile:View {
    let photo:LibraryPhoto
    let large:Bool
    @State private var image:UIImage?
    var body:some View {
        Group {
            if let image { Image(uiImage:image).resizable().scaledToFit() }
            else {Image(systemName:"photo").foregroundStyle(.secondary)}
        }.task(id:photo.id) { image=await PhonePhotos.bitmap(photo.asset,size:CGSize(width:large ? 1400:230,height:large ? 1400:230),network:large) }
    }
}

struct AppLibraryView:View {
    @ObservedObject var apps:AppLibrary
    @ObservedObject var shop:AppShopping
    @State private var q=""
    @State private var note=""
    @State private var chatName=""
    @State private var source="其他"
    @State private var folderSource="其他"
    @State private var pick=""
    @State private var showPicker=false
    @State private var status=""
    @State private var busy=false
    @State private var preview:URL?
    @State private var previewCopy:URL?
    @State private var chosenPhoto:LibraryPhoto?
    @State private var cart:CartChoice?
    @State private var clear=false
    @State private var showDirectory=false
    private let labels=["其他","微信","Telegram"]
    var body:some View {
        List {
            Section {
                Picker("应用",selection:$apps.lane){ForEach(AppLane.allCases){Text($0.rawValue).tag($0)}}.pickerStyle(.segmented)
                HStack {
                    TextField(prompt,text:$q).autocorrectionDisabled().onSubmit(search)
                    Button("搜索",action:search).disabled(busy || (q.isEmpty && apps.lane != .photos && apps.lane != .chats))
                }
            }
            Button("手机应用目录",systemImage:"square.grid.2x2"){showDirectory=true}.accessibilityIdentifier("apps.directory")
            switch apps.lane {
            case .photos: photoPane
            case .files: filePane
            case .chats: chatPane
            case .music: musicPane
            case .shop: shoppingPane
            }
            if busy {ProgressView()}
            if !status.isEmpty {Text(status).textSelection(.enabled)}
        }
        .navigationTitle("应用中心")
        .onAppear{source=apps.source;status=apps.report;acceptCart();acceptResult()}
        .onChange(of:apps.report){_,value in status=value}
        .onChange(of:apps.source){_,value in source=value}
        .onChange(of:apps.lane){_,_ in q="";status=""}
        .onChange(of:apps.selectedPhoto?.id){_,_ in acceptResult()}
        .onChange(of:apps.selectedFile?.id){_,_ in acceptResult()}
        .onChange(of:apps.cartDraft?.ticket){_,_ in acceptCart()}
        .sheet(isPresented:$showDirectory) { VoiceAppDirectoryView(apps:apps) }
        .quickLookPreview($preview)
        .onChange(of:preview) { _,value in if value==nil{cleanPreview()} }
        .onDisappear {if preview==nil{cleanPreview()}}
        .sheet(item:$chosenPhoto){ p in NavigationStack{PhotoTile(photo:p,large:true).navigationTitle(p.filename).navigationBarTitleDisplayMode(.inline)
            .toolbar{Button("完成"){chosenPhoto=nil}}} }
        .fileImporter(isPresented:$showPicker,allowedContentTypes:pick=="folder" ? [.folder] : pick=="telegram" ? [.json] : [.item]) { result in
            guard case let .success(url)=result else {return}
            let job=pick,tag=source,name=chatName
            run {
                if job=="folder"{try apps.updateFolders(AppFiles.add(url,source:folderSource,to:apps.folders));return "已连接文件夹。"}
                if job=="telegram"{let n=try await AppChatArchive.shared.importTelegram(url);return "已新增或更新 \(n) 条 Telegram 消息。"}
                return try await SharedAppItem.saveFile(url,source:tag,chat:name)
            }
        }
        .alert("加入购物车？",isPresented:Binding(get:{cart != nil},set:{if !$0{cart=nil}}),presenting:cart) { proposal in
            Button("取消",role:.cancel){}
            Button("确认加购"){run { try await shop.add(proposal) }}
        } message:{ Text($0.readback) }
        .alert("清空已导入的\(source)消息？",isPresented:$clear) {
            Button("取消",role:.cancel){}
            Button("清空消息",role:.destructive){let tag=source;run { try await AppChatArchive.shared.clear(source:tag);apps.chats=[];return "已清空消息索引。收存文件仍保留。" }}
        }
    }
    private var prompt:String { switch apps.lane {
    case .photos:"例如：上周截图、收藏、相册名";case .files:"文件名或扩展名";case .chats:"消息、发件人或附件名";case .music:"歌名、歌手或专辑";case .shop:"商品关键词或 HTTPS 链接" } }
    private func acceptResult(){
        if let p=apps.selectedPhoto {chosenPhoto=p;apps.selectedPhoto=nil}
        if let f=apps.selectedFile {apps.selectedFile=nil;Task {do{let u=try await Task.detached{try AppFiles.preview(f)}.value;cleanPreview();previewCopy=u;preview=u}catch{status=error.localizedDescription}}}
    }
    private func acceptCart(){if let c=apps.cartDraft{cart=c;apps.cartDraft=nil}}
    private func cleanPreview() {if let u=previewCopy{try? FileManager.default.removeItem(at:u.deletingLastPathComponent());previewCopy=nil}}
    private func picker(_ name:String){pick=name;showPicker=true}
    private func run(_ action:@escaping @MainActor() async throws ->String) {
        guard !busy else{return};busy=true
        Task{ @MainActor in defer{busy=false};do{status=try await action()}catch{status=error.localizedDescription} }
    }
    private func search(){
        let target=apps.lane, query=q, tag=source
        run {
            let service:String
            switch target {
            case .photos:service="photo_find"
            case .files:service="file_find"
            case .chats:service=AppLibrary.archiveSearch(for: tag)
            case .music:service="music_find"
            case .shop:service=(try? AppShopping.links(query)) != nil ? "shop_links" : query.lowercased().hasPrefix("https://") ? "shop_open":"shop_search"
            }
            return try await apps.execute(.init(service:service,args:["query":query]))
        }
    }
    @ViewBuilder private var photoPane:some View {
        Section {
            if PHPhotoLibrary.authorizationStatus(for:.readWrite) == .limited {
                Button("调整可访问的照片"){if let scene=UIApplication.shared.connectedScenes.compactMap({$0 as? UIWindowScene}).first(where:{$0.activationState == .foregroundActive}),
                    let root=scene.windows.first(where:\.isKeyWindow)?.rootViewController {
                    var shown=root;while let p=shown.presentedViewController {shown=p}
                    PHPhotoLibrary.shared().presentLimitedLibraryPicker(from:shown)
                }}
            }
            LazyVGrid(columns:[GridItem(.adaptive(minimum:90))]) {ForEach(apps.photos){ p in Button{chosenPhoto=p}label:{
                VStack{PhotoTile(photo:p,large:false).frame(height:78);Text(p.filename).font(.caption2).lineLimit(1)}
            }.buttonStyle(.plain)}}
        } footer:{Text("可按创建日期、收藏、截图、实况、文件名或相册名找图。找猫、狗、花朵、美食、海滩或日落时，会在近期本机照片中识别候选。")}
    }
    @ViewBuilder private var filePane:some View {
        Section("已连接文件夹") {
            Picker("文件来源",selection:$folderSource){ForEach(labels,id:\.self){Text($0)}}
            Button("选择文件夹",systemImage:"folder.badge.plus"){picker("folder")}
            ForEach(apps.folders){folder in HStack{Text(folder.name);Spacer();Text(folder.source).foregroundStyle(.secondary)}}
                .onDelete{ offsets in run{var f=apps.folders;f.remove(atOffsets:offsets);try apps.updateFolders(f);return "已解除文件夹连接。"}}
        }
        fileRows
    }
    @ViewBuilder private var fileRows:some View {
        Section("找到的文件") {ForEach(apps.files){hit in Button{
            run{let u=try await Task.detached{try AppFiles.preview(hit)}.value;cleanPreview();previewCopy=u;preview=u;return hit.path}
        }label:{VStack(alignment:.leading){Text((hit.path as NSString).lastPathComponent);Text(hit.root.name+" / "+hit.path).font(.caption).foregroundStyle(.secondary)}}}}
    }
    @ViewBuilder private var chatPane:some View {
        Section {
            Picker("消息来源",selection:$source){ForEach(labels,id:\.self){Text($0).tag($0)}}
                .onChange(of:source){_,s in if apps.source != s {apps.source=s;apps.chats=[];apps.files=[];status=""}}
            TextField("聊天名称（选填）",text:$chatName)
            TextField("粘贴要收存的消息",text:$note,axis:.vertical)
            Button("收存原文"){let text=note,tag=source,chat=chatName;run{let n=try await AppChatArchive.shared.saveText(text,source:tag,chat:chat);note="";return n==0 ? "这段原文已收存。":"已收存消息。"}}.disabled(note.isEmpty)
            Button("收存聊天附件"){picker("attachment")}
            if source=="Telegram"{Button("导入 Telegram 导出的 JSON"){picker("telegram")}}
            if source != "其他" {
                Button("去"+source+"查看最新消息"){run{try await apps.execute(.init(service:source=="微信" ? "wechat_open":"telegram_open"))}}
            }
        } footer:{Text("这里搜索你分享的原文、文件和已导入记录。微信新消息和 Telegram 实时搜索结果在原 App 中查看。")}
        Section("档案中的消息") {ForEach(apps.chats){ row in
            VStack(alignment:.leading,spacing:8) {
                Text(String(row.display.prefix(1200))).textSelection(.enabled)
                if let link=row.telegramLink {Link("在 Telegram 查看原消息",destination:link)}
                if !row.file.isEmpty {
                    Button("查找这份附件"){let name=(row.file as NSString).lastPathComponent;q=name
                        run {try await apps.execute(.init(service:AppLibrary.archiveSearch(for: source),args:["query":name]))}}
                }
            }
        }}
        fileRows
        Button("清空此来源的消息索引",role:.destructive){clear=true}
    }
    @ViewBuilder private var musicPane:some View {
        Section("系统音乐资料库") {
            Button("在 Spotify 搜索"){run{try await apps.execute(.init(service:"provider_open",args:["provider":"Spotify","query":q]))}}.disabled(q.isEmpty)
            ForEach(apps.tracks){track in Button{run{try await PhoneMusic.play(track)}}label:{Label(track.label,systemImage:"play.circle")}}
            HStack {ForEach([["暂停","music_pause"],["继续","music_resume"],["下一首","music_next"]],id:\.last){ pair in
                Button(pair[0]){run{try await PhoneMusic.transport(pair[1])}}
            }}.buttonStyle(.borderless)
        }
    }
    @ViewBuilder private var shoppingPane:some View {
        Section {
            ShopBrowser(shop:shop).frame(height:340)
            HStack{Button("返回"){if shop.browser.canGoBack{shop.browser.goBack()}};Spacer();Button("读取此页报价"){run{let list=try await shop.read();return "读取到 \(list.count) 个规格。"}}}.buttonStyle(.borderless)
            if !shop.info.isEmpty{Text(shop.info).font(.caption)}
        }
        Section("商品规格") {ForEach(Array(shop.current.enumerated()),id:\.offset){_,item in
            VStack(alignment:.leading){Text(item.label);HStack{Button("加入比价单"){run{try shop.keep(item);return "已保存报价。"}};Spacer()
                if let id=item.shopID{Button("加入购物车"){do{cart=try shop.choice(id)}catch{status=error.localizedDescription}}}
            }.buttonStyle(.borderless)}
        }}
        Section("比价单") {
            ForEach(shop.saved){item in VStack(alignment:.leading){Text(item.label);Text((item.url.host ?? "")+" · "+item.checked.formatted()).font(.caption);Button("打开来源"){shop.open(item.url)}}}
                .onDelete{offsets in let ids=offsets.map{shop.saved[$0].id};run{for id in ids {try shop.forget(id)};return "已移除报价。"}}
            Button("比较已保存的标价"){run{try shop.compare()}}
        }
    }
}

private struct VoiceAppDirectoryView: View {
    let apps: AppLibrary
    @Environment(\.dismiss) private var dismiss
    @State private var filter = ""
    @State private var report = ""
    @State private var directory = VoiceAppDirectory.current
    @State private var entryName = ""
    @State private var shortcutName = ""
    private var entries: [VoiceAppEntry] {
        let key = VoiceAppDirectory.key(filter)
        return directory.entries.filter { entry in
            key.isEmpty || ([entry.name, entry.category] + entry.aliases).contains { VoiceAppDirectory.key($0).contains(key) }
        }
    }
    var body: some View {
        NavigationStack {
            List {
                Section("添加自己的应用") {
                    TextField("应用名称", text: $entryName).accessibilityIdentifier("directory.name")
                    TextField("系统快捷指令名称", text: $shortcutName).accessibilityIdentifier("directory.shortcut")
                    Button("添加入口") {
                        do {
                            try VoiceAppDirectory.add(name: entryName, shortcut: shortcutName)
                            directory = .current
                            entryName = ""
                            shortcutName = ""
                        } catch { report = error.localizedDescription }
                    }.accessibilityIdentifier("directory.add").disabled(entryName.isEmpty || shortcutName.isEmpty)
                    Text("先在系统「快捷指令」里创建一条「打开 App」动作并选定应用。这里填入那条指令的完整名称。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                ForEach(entries, id: \.id) { entry in
                    DisclosureGroup(entry.name) {
                        Text(entry.detail)
                        if entry.destination == .userShortcut {
                            Button("移除入口", role: .destructive) {
                                do {
                                    try VoiceAppDirectory.remove(entry.id)
                                    directory = .current
                                } catch { report = error.localizedDescription }
                            }
                        }
                        Text("可以说「" + entry.example + "」").foregroundStyle(.secondary)
                        Button("打开" + entry.name) {
                            Task { @MainActor in
                                do {
                                    let command = PhoneCommand(service:"directory_open", args:["query": entry.name])
                                    report = try await apps.execute(command)
                                } catch { report = error.localizedDescription }
                            }
                        }
                    }
                }
            }
            .alert("启动结果",isPresented:Binding(get:{!report.isEmpty},set:{if !$0 {report=""}})) {
                Button("好",role:.cancel) {}
            } message: { Text(report) }
            .navigationTitle("手机应用目录")
            .searchable(text:$filter,prompt:"应用名或类别")
            .toolbar { Button("完成") { dismiss() } }
        }
    }
}
