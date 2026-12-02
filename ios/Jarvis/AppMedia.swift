import Foundation
import UIKit
import Photos
import MediaPlayer
import Vision

struct LibraryPhoto: Identifiable {
    let asset: PHAsset
    let filename:String
    var id:String {asset.localIdentifier}
}
struct LibraryPhotoResults { let rows:[LibraryPhoto]; let note:String }

enum PhonePhotos {
    static func window(_ text:String, now:Date=Date(), calendar:Calendar = .current) -> DateInterval? {
        let today=calendar.startOfDay(for:now)
        if text.contains("昨天"),let start=calendar.date(byAdding:.day,value:-1,to:today){return .init(start:start,end:today)}
        if text.contains("今天"),let end=calendar.date(byAdding:.day,value:1,to:today){return .init(start:today,end:end)}
        for (label,unit) in [("周",Calendar.Component.weekOfYear),("月",.month)] {
            if let current=calendar.dateInterval(of:unit,for:now) {
                if text.contains("上"+label) || text.contains("上个"+label),let previous=calendar.date(byAdding:unit,value:-1,to:current.start){return .init(start:previous,end:current.start)}
                if text.contains("本"+label) || text.contains("这"+label) || text.contains("这个"+label) {return current}
            }
        }
        let n=text.contains("30天") || text.contains("三十天") ? 30 : text.contains("七天") || text.contains("7天") ? 7 : 0
        if n>0,let start=calendar.date(byAdding:.day,value:1-n,to:today),let end=calendar.date(byAdding:.day,value:1,to:today){return .init(start:start,end:end)}
        return nil
    }
    static func bitmap(_ asset:PHAsset,size:CGSize,network:Bool=false) async -> UIImage? {
        let opts=PHImageRequestOptions();opts.deliveryMode = .highQualityFormat;opts.isNetworkAccessAllowed=network;opts.resizeMode = .fast
        return await withCheckedContinuation { cont in
            let lock=NSLock();var ended=false
            PHImageManager.default().requestImage(for:asset,targetSize:size,contentMode:.aspectFit,options:opts) { img,info in
                if (info?[PHImageResultIsDegradedKey] as? Bool)==true {return}
                lock.lock();defer{lock.unlock()};guard !ended else{return};ended=true;cont.resume(returning:img)
            }
        }
    }
    static let subjects=["猫":["cat","kitten"],"狗":["dog","puppy"],"美食":["food","meal","dish"],"花朵":["flower","blossom"],"海滩":["beach","seashore"],"日落":["sunset"]]
    static func search(_ query:String) async throws -> LibraryPhotoResults {
        var status=PHPhotoLibrary.authorizationStatus(for:.readWrite)
        if status == .notDetermined {status=await PHPhotoLibrary.requestAuthorization(for:.readWrite)}
        guard status == .authorized || status == .limited else {throw Notice("请在设置中允许 JARVIS 访问选定照片或整个图库。")}
        let options=PHFetchOptions(); options.sortDescriptors=[NSSortDescriptor(key:"creationDate",ascending:false)]
        var predicates=[NSPredicate(format:"mediaType == %d",PHAssetMediaType.image.rawValue)]
        // A quoted album or filename may itself contain words such as 今天, 截图 or 的.
        var filters=query
        var literal:String?
        if let range=query.range(of:#"[「“《"]([^」”》"]+)[」”》"]"#,options:.regularExpression) {
            literal=String(query[range].dropFirst().dropLast())
            filters.removeSubrange(range)
        } else if let range=query.range(of:#"^[^\s/]+\.(?:jpe?g|heic|heif|png|gif|tiff?|webp|dng|avif)$"#,options:[.regularExpression,.caseInsensitive]) {
            literal=String(query[range]);filters=""
        }
        let range=window(filters)
        if let range {predicates.append(NSPredicate(format:"creationDate >= %@ AND creationDate < %@",range.start as NSDate,range.end as NSDate))}
        if filters.contains("截图") || filters.contains("截屏"){predicates.append(NSPredicate(format:"(mediaSubtype & %d) != 0",PHAssetMediaSubtype.photoScreenshot.rawValue))}
        if filters.contains("收藏"){predicates.append(NSPredicate(format:"favorite == YES"))}
        if filters.contains("实况"){predicates.append(NSPredicate(format:"(mediaSubtype & %d) != 0",PHAssetMediaSubtype.photoLive.rawValue))}
        options.predicate=NSCompoundPredicate(andPredicateWithSubpredicates:predicates)
        var keyword=filters
        for token in ["最近保存的","最近拍的","上个月","这个月","上个周","这个周","帮我","查找","找找","搜索","请","上周","本周","这周","今天","昨天","上月","本月","这月","最近","七天","7天","30天","三十天","所有","全部","收藏","实况","截图","截屏","照片","图片","我的","的","相册","：",":"] { keyword=keyword.replacingOccurrences(of:token,with:"") }
        keyword=literal ?? keyword.trimmingCharacters(in:.whitespacesAndNewlines)
        let albumMatches=PHAssetCollection.fetchAssetCollections(with:.album,subtype:.any,options:nil)
        var album:PHAssetCollection?
        if !keyword.isEmpty {albumMatches.enumerateObjects { item,_,stop in if item.localizedTitle?.caseInsensitiveCompare(keyword) == .orderedSame {album=item;stop.pointee=true} } }
        let fetched=album.map{PHAsset.fetchAssets(in:$0,options:options)} ?? PHAsset.fetchAssets(with:options)
        let aliases=["猫咪":"猫","小猫":"猫","有猫":"猫","小狗":"狗","狗狗":"狗","有狗":"狗","海边":"海滩","沙滩":"海滩","花":"花朵","夕阳":"日落","食物":"美食"]
        let tags=album == nil ? subjects[aliases[keyword] ?? keyword] : nil
        let cap=min(fetched.count,tags == nil ? 2500 : 36)
        var rows=[LibraryPhoto](), scanned=0, skipped=0
        for i in 0..<cap {
            try Task.checkCancellation()
            let asset=fetched.object(at:i)
            let filename=PHAssetResource.assetResources(for:asset).first?.originalFilename ?? "照片"
            scanned+=1
            if !keyword.isEmpty, album == nil,!filename.localizedCaseInsensitiveContains(keyword) {
                guard let tags else {continue}
                guard let img=await bitmap(asset,size:CGSize(width:340,height:340)),let cg=img.cgImage else {skipped+=1;continue}
                let request=VNClassifyImageRequest()
                guard (try? VNImageRequestHandler(cgImage:cg).perform([request])) != nil else {skipped+=1;continue}
                let match=(request.results ?? []).contains { item in
                    let words=item.identifier.lowercased().split(whereSeparator:{!$0.isLetter}).map(String.init)
                    return item.confidence >= 0.40 && tags.contains(where:words.contains)
                }
                if !match {continue}
            }
            rows.append(.init(asset:asset,filename:filename))
            if rows.count>=40 {break}
        }
        let scope=status == .limited ? "限已授权照片" : "已授权图库"
        var note="\(scope) · 按拍摄/创建日期，检查 \(scanned) 张，显示 \(rows.count) 张"
        if scanned<fetched.count {note += "（还有未检查照片）"}
        if skipped>0 {note += "；\(skipped) 张无本机预览或分类不可用"}
        return .init(rows:rows,note:note)
    }
}

struct LibraryTrack: Identifiable {
    let item: MPMediaItem
    var id:MPMediaEntityPersistentID {item.persistentID}
    var label:String {[item.title,item.artist,item.albumTitle].compactMap{$0}.joined(separator:" · ")}
}
@MainActor enum PhoneMusic {
    static func authorize() async throws {
        let status=await withCheckedContinuation { c in MPMediaLibrary.requestAuthorization { c.resume(returning:$0) } }
        guard status == .authorized else {throw Notice("请在系统设置中允许访问「媒体与 Apple Music」。")}
    }
    static func find(_ query:String) async throws -> [LibraryTrack] {
        try await authorize()
        let words=query.split(whereSeparator:\.isWhitespace)
        guard !words.isEmpty else { throw Notice("请说歌名或歌手。") }
        return (MPMediaQuery.songs().items ?? []).lazy.map{LibraryTrack(item:$0)}.filter { row in
            words.allSatisfy{row.label.localizedCaseInsensitiveContains(String($0))}
        }.prefix(40).map{$0}
    }
    static func play(_ song:LibraryTrack) async throws -> String {
        try await authorize()
        let player=MPMusicPlayerController.systemMusicPlayer
        player.setQueue(with:MPMediaItemCollection(items:[song.item]))
        try await player.prepareToPlay()
        player.play()
        return "已向系统音乐播放器提交播放「"+song.label+"」。"
    }
    static func shuffle() async throws -> String {
        try await authorize()
        let items=Array((MPMediaQuery.songs().items ?? []).shuffled().prefix(30))
        guard !items.isEmpty else { throw Notice("系统音乐资料库还没有可点播的歌。") }
        let player=MPMusicPlayerController.systemMusicPlayer
        player.setQueue(with:MPMediaItemCollection(items:items))
        try await player.prepareToPlay();player.play()
        return "已向系统播放器提交随机播放，第一首为「"+(items[0].title ?? "资料库歌曲")+"」。"
    }
    static func transport(_ service:String) async throws -> String {
        try await authorize()
        let player=MPMusicPlayerController.systemMusicPlayer
        guard let item=player.nowPlayingItem else {throw Notice("系统音乐播放器没有当前曲目，请先点播一首歌。")}
        switch service {
        case "music_pause":player.pause();return "已请求暂停系统音乐。"
        case "music_resume":player.play();return "已请求继续播放「"+(item.title ?? "当前曲目")+"」。"
        case "music_next":player.skipToNextItem();return "已请求系统音乐切到下一首。"
        default:return "系统音乐 · "+LibraryTrack(item:item).label
        }
    }
}
