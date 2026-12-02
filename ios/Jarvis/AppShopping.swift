import Foundation
import WebKit

struct ShopOffer: Identifiable, Codable, Equatable {
    let title:String, variant:String, amount:String, currency:String, url:URL, sku:String, gtin:String
    var manufacturer:String? = nil, modelNumber:String? = nil
    let shopID:String?
    let checked:Date
    var id:String { url.absoluteString+"|"+(shopID ?? (variant+"|"+sku+"|"+gtin+"|"+currency)) }
    var label:String { "\(title) \(variant) · \(currency) \(amount)" }
}
struct CartChoice {
    let offer:ShopOffer
    let page:UUID
    let ticket=UUID()
    var readback:String { "\(offer.url.host ?? "")，\(offer.label)，数量一件" }
}
@MainActor final class AppShopping:NSObject,ObservableObject,WKNavigationDelegate {
    @Published private(set) var current=[ShopOffer]()
    @Published private(set) var saved=[ShopOffer]()
    @Published private(set) var page=UUID()
    @Published private(set) var info=""
    @Published private(set) var loading=false
    private var used=Set<UUID>()
    private var adding=false
    private let store:URL
    private let readOnly:Bool
    lazy var browser:WKWebView = {
        let config=WKWebViewConfiguration()
        config.mediaTypesRequiringUserActionForPlayback = .all
        if readOnly {config.websiteDataStore = .nonPersistent();config.defaultWebpagePreferences.allowsContentJavaScript=false}
        let w=WKWebView(frame:.zero,configuration:config);w.navigationDelegate=self;w.allowsBackForwardNavigationGestures=true;return w
    }()
    init(storage:URL?=nil,readOnly:Bool=false) {
        self.readOnly=readOnly
        store=storage ?? FileManager.default.urls(for:.applicationSupportDirectory,in:.userDomainMask)[0].appendingPathComponent("JarvisShop/offers.json")
        super.init()
        saved=(try? JSONDecoder().decode([ShopOffer].self,from:Data(contentsOf:store))) ?? []
    }
    static func address(_ input:String) throws -> URL {
        guard let url=URL(string:input.trimmingCharacters(in:.whitespacesAndNewlines)),url.scheme?.lowercased()=="https",url.host?.contains(".")==true,url.user==nil,url.password==nil else {throw Notice("请输入完整的 HTTPS 商家商品网址。")}
        return url
    }
    func open(_ url:URL) {
        current=[];page=UUID();info="正在打开网页";loading=true;browser.load(URLRequest(url:url))
    }
    func search(_ term:String) throws {
        var u=URLComponents(string:"https://www.google.com/search")!
        u.queryItems=[.init(name:"tbm",value:"shop"),.init(name:"q",value:term)]
        guard !term.isEmpty,let url=u.formQueryURL else {throw Notice("请输入商品关键词。")};open(url)
    }
    func webView(_ webView:WKWebView,decidePolicyFor action:WKNavigationAction,decisionHandler:@escaping(WKNavigationActionPolicy)->Void) {
        guard let url=action.request.url,["https","about"].contains(url.scheme?.lowercased() ?? "") else {decisionHandler(.cancel);return}
        if action.targetFrame==nil {decisionHandler(.cancel);if url.scheme=="https"{open(url)};return}
        decisionHandler(.allow)
    }
    func webView(_ webView:WKWebView,didStartProvisionalNavigation navigation:WKNavigation!) {page=UUID();current=[];loading=true;info="正在打开网页"}
    func webView(_ webView:WKWebView,didFinish navigation:WKNavigation!) {loading=false;info=webView.url?.host ?? ""}
    func webView(_ webView:WKWebView,didFailProvisionalNavigation navigation:WKNavigation!,withError error:Error) {loading=false;info=error.localizedDescription}
    func webView(_ webView:WKWebView,didFail navigation:WKNavigation!,withError error:Error) {loading=false;info=error.localizedDescription}
    // Isolated-world reads use public structured product information and Shopify's same-origin Ajax API.
    static let readScript = #"""
    const rows=[];
    const rootNode=document.documentElement;
    const u=new URL(location.href);
    const path=u.pathname.match(/^(.*?\/)products\/([^/]+)\/?$/);
    const fetchJSON=async(path,options={})=>{
      const r=await fetch(path,{credentials:'same-origin',redirect:'error',signal:AbortSignal.timeout(8500),...options});
      if(!r.ok) throw Error('HTTP '+r.status);
      return await r.json();
    };
    const gt = x => String(x.gtin13 || x.gtin14 || x.gtin12 || x.gtin8 || x.gtin || '');
    if(path){
      try {
        const [p,c]=await Promise.all([fetchJSON(path[1]+'products/'+path[2]+'.js'),fetchJSON(path[1]+'cart.js')]);
        if(Array.isArray(p.variants) && /^[A-Z]{3}$/.test(c.currency)){
          for(const v of p.variants.slice(0,100)){
            if(!Number.isSafeInteger(v.id)||!Number.isSafeInteger(v.price)||v.available!==true)continue;
            rows.push({title:p.title,variant:v.title==='Default Title'?'':v.title,amount:(v.price/100).toFixed(2),currency:c.currency,
              sku:String(v.sku||''),gtin:String(v.barcode||''),shopID:String(v.id)});
          }
          if(rows.length)return rows;
        }
      } catch(e) {}
    }
    const visit=(x)=>{
      if(!x||typeof x!=='object'||rows.length>=100)return;
      if(Array.isArray(x)){for(const e of x)visit(e);return}
      if(x['@graph'])visit(x['@graph']);
      if(![x['@type']].flat().some(t=>String(t).split('/').pop()==='Product'))return;
      for(const o of [x.offers].flat()){
        if(!o||!['Offer','https://schema.org/Offer','http://schema.org/Offer'].includes(o['@type']))continue;
        if(/OutOfStock|Discontinued|SoldOut/i.test(String(o.availability||'')))continue;
        const spec=o.priceSpecification||{}, price=String(o.price??spec.price??''), currency=String(o.priceCurrency||spec.priceCurrency||'').toUpperCase();
        if(!x.name||!/^\d{1,12}(\.\d{1,4})?$/.test(price)||!/^[A-Z]{3}$/.test(currency))continue;
        rows.push({title:x.name,variant:String(o.name||''),amount:price,currency,sku:String(o.sku||x.sku||''),gtin:gt(o)||(Array.isArray(x.offers)&&x.offers.length>1?'':gt(x)),manufacturer:String(x.brand?.name || (typeof x.brand==='string'?x.brand:'')),modelNumber:String(x.mpn||''),shopID:null});
      }
    };
    for(const s of [...document.querySelectorAll('script[type="application/ld+json"]')].slice(0,80)){
      if(s.textContent.length<=1500000){try{visit(JSON.parse(s.textContent))}catch(e){}}
    }
    // Read explicitly labelled product microdata as well when a retailer omits JSON-LD.
    for(const product of [...document.querySelectorAll('[itemscope][itemtype$="/Product"]')].slice(0,12)){
      const value=(node,key)=>{const e=node?.querySelector('[itemprop="'+key+'"]');return String(e?.getAttribute('content')||e?.textContent||'').trim()};
      const offers=[...product.querySelectorAll('[itemprop="offers"]')].filter(n=>n.matches('[itemtype$="/Offer"]'));
      for(const offer of offers){
        const title=value(product,'name'), amount=value(offer,'price'),currency=value(offer,'priceCurrency');
        if(!title||!/^\d{1,12}(\.\d{1,4})?$/.test(amount)||!/^[A-Z]{3}$/.test(currency)||/OutOfStock|Discontinued|SoldOut/i.test(offer.querySelector('[itemprop="availability"]')?.getAttribute('href')||''))continue;
        const gtin=['gtin14','gtin13','gtin12','gtin8','gtin'].map(k=>value(offer,k)||(offers.length===1?value(product,k):'')).find(Boolean)||'';
        rows.push({title,variant:value(offer,'name'),amount,currency,gtin,manufacturer:value(product,'brand'),modelNumber:value(product,'mpn'),sku:value(offer,'sku'),shopID:null});
      }
    }
    return rows.slice(0,100);
    """#
    static let cartScript = #"""
    const u=new URL(location.href), p=u.pathname.match(/^(.*?\/)products\/([^/]+)\/?$/);
    if(!p||u.href!==expectedURL)throw Error('页面已改变，请重读报价');
    const get=async path=>{const r=await fetch(path,{credentials:'same-origin',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(8000)});if(!r.ok)throw Error('无法复核商品');return await r.json()};
    const [product,cart]=await Promise.all([get(p[1]+'products/'+p[2]+'.js'),get(p[1]+'cart.js')]);
    const v=product.variants.find(x=>String(x.id)===variantID);
    if(!v||v.available!==true||product.title!==title||cart.currency!==currency||(v.price/100).toFixed(2)!==amount)throw Error('商品、库存或价格已变化，请重新读取并确认');
    const response=await fetch(p[1]+'cart/add.js',{method:'POST',credentials:'same-origin',redirect:'error',
      headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({items:[{id:v.id,quantity:1}]}),signal:AbortSignal.timeout(9000)});
    if(!response.ok)throw Error('商家未确认加入购物车（HTTP '+response.status+'）');
    const added=await response.json();
    if(!Array.isArray(added.items)||!added.items.some(x=>String(x.variant_id||x.id)===variantID && x.quantity>=1))throw Error('未取得对应规格的购物车回执');
    return true;
    """#
    func read() async throws -> [ShopOffer] {
        guard !loading,let url=browser.url,url.scheme=="https" else {throw Notice("请先打开商品详情页，等页面载入。")}
        let ref=page
        let result=try await browser.callAsyncJavaScript(Self.readScript,arguments:[:],in:nil,contentWorld:.defaultClient)
        let values = result as? [[String:Any]] ?? []
        guard ref==page,url==browser.url else {throw Notice("页面已经切换，请重新读取。")}
        let offers=values.compactMap { x -> ShopOffer? in
            guard let name=x["title"] as? String,!name.isEmpty,let price=x["amount"] as? String,Decimal(string:price,locale:Locale(identifier:"en_US_POSIX")) != nil,let code=x["currency"] as? String else{return nil}
            return ShopOffer(title:String(name.prefix(200)),variant:String((x["variant"] as? String ?? "").prefix(150)),amount:price,currency:code,url:url,sku:String((x["sku"] as? String ?? "").prefix(100)),gtin:String((x["gtin"] as? String ?? "").prefix(30)),shopID:x["shopID"] as? String,checked:.now)
        }
        current=offers
        guard !offers.isEmpty else {throw Notice("商家未提供可核实的商品报价，请在网页查看价格和购物车。")}
        return offers
    }
    func keep(_ offer:ShopOffer) throws {
        try save(Array(([offer]+saved.filter{$0.id != offer.id}).prefix(60)))
    }
    func forget(_ id:String) throws {try save(saved.filter{$0.id != id})}
    private func save(_ list:[ShopOffer]) throws {
        var dir=store.deletingLastPathComponent()
        try FileManager.default.createDirectory(at:dir,withIntermediateDirectories:true,attributes:[.protectionKey:FileProtectionType.complete])
        var a=URLResourceValues();a.isExcludedFromBackup=true;try dir.setResourceValues(a)
        try JSONEncoder().encode(list).write(to:store,options:[.atomic,.completeFileProtection]);saved=list
    }
    static func links(_ input:String) throws -> [URL] {
        let matcher=try NSRegularExpression(pattern:#"https://[^\s，。；、<>「」“”]+"#,options:.caseInsensitive)
        var urls=[URL]()
        for m in matcher.matches(in:input,range:NSRange(input.startIndex...,in:input)){
            guard let r=Range(m.range,in:input) else {continue}
            let url=try address(String(input[r]))
            if !urls.contains(url){urls.append(url)}
        }
        guard urls.count==2 else {throw Notice("请提供两个不同的 HTTPS 商品详情页链接。")}
        return urls
    }
    private static func quotePage(_ url:URL) async -> (URL,[ShopOffer],String?) {
        let reader=AppShopping(readOnly:true)
        defer {reader.browser.stopLoading()}
        reader.open(url)
        do {
            for _ in 0..<100 {
                try Task.checkCancellation()
                if !reader.loading {break}
                try await Task.sleep(for:.milliseconds(100))
            }
            let rows=try await reader.read()
            return (url,rows,nil)
        } catch {return (url,[],error.localizedDescription)}
    }
    static func tradeCode(_ raw:String) -> String? {
        guard [8,12,13,14].contains(raw.count),raw.utf8.allSatisfy({(48...57).contains($0)}) else {return nil}
        let digits=raw.utf8.reversed().map{Int($0)-48}
        guard digits.contains(where:{$0 != 0}),digits.enumerated().reduce(0,{ $0 + $1.element * ($1.offset%2==0 ? 1:3) })%10==0 else {return nil}
        return String(repeating:"0",count:14-raw.count)+raw
    }
    static func same(_ a:ShopOffer,_ b:ShopOffer) -> Bool {
        guard a.currency==b.currency else {return false}
        let va=VoiceAppDirectory.key(a.variant),vb=VoiceAppDirectory.key(b.variant)
        guard va==vb else {return false}
        if let x=tradeCode(a.gtin),let y=tradeCode(b.gtin) {return x==y}
        // MPN alone cannot distinguish bundles or capacities. Require exact title and variant too.
        guard !va.isEmpty,let brand=a.manufacturer,!brand.isEmpty,let other=b.manufacturer,
              VoiceAppDirectory.key(brand)==VoiceAppDirectory.key(other),
              let mpn=a.modelNumber,mpn.count>=3,mpn==b.modelNumber,
              VoiceAppDirectory.key(a.title)==VoiceAppDirectory.key(b.title) else {return false}
        return true
    }

    static func twoLinks(_ input:String) async throws -> String {
        let links=try links(input)
        async let first=quotePage(links[0])
        async let second=quotePage(links[1])
        let batches=await [first,second]
        try Task.checkCancellation()
        var lines=[String](), single=[ShopOffer]()
        for (url,rows,error) in batches {
            if let error {lines.append("\(url.absoluteString)\n未取得可核价报价 · \(error)");continue}
            lines.append(url.absoluteString+"\n"+rows.prefix(8).map(\.label).joined(separator:"\n")+(rows.count>8 ? "\n另有其他规格。":""))
            if rows.count==1 {single.append(rows[0])}
        }
        if single.count==2,Self.same(single[0],single[1]),
           let a=Decimal(string:single[0].amount),let b=Decimal(string:single[1].amount) {
            let difference=abs(a-b)
            lines.append("已核实同规格，两页标价相差 \(single[0].currency) \(difference)。请核对规格、运费和优惠。")
        } else {lines.append("尚未核实两页的商品身份、规格和币种一致，暂不计算差价。")}
        return lines.joined(separator:"\n\n")
    }
    func compare() throws -> String {
        guard saved.count>=2 else {throw Notice("请先从两个商品详情页把要比较的规格加入比价单。")}
        let groups=Dictionary(grouping:saved,by:\.currency)
        return groups.keys.sorted().map { code in
            let rows=groups[code]!.sorted{(Decimal(string:$0.amount) ?? 0)<(Decimal(string:$1.amount) ?? 0)}
            return code+" · 页面标价\n"+rows.map { "\($0.amount) · \($0.title) \($0.variant) · \($0.url.host ?? "") · \($0.checked.formatted())" }.joined(separator:"\n")
        }.joined(separator:"\n\n")+"\n请核对规格、包装数量、运费和优惠。价格取自各页记录时间。"
    }
    func choice(_ key:String) throws -> CartChoice {
        let rows=current.filter{ key.isEmpty || $0.shopID==key || (!$0.variant.isEmpty && $0.variant.caseInsensitiveCompare(key)==(.orderedSame)) }
        guard rows.count==1,let row=rows.first else {throw Notice("请先读取商品，并选定一个具体规格。")}
        guard row.shopID != nil else {throw Notice("这家店需要在商家页面使用加购按钮。")}
        return .init(offer:row,page:page)
    }
    func add(_ choice:CartChoice) async throws -> String {
        let o=choice.offer
        guard !adding,choice.page==page,current.contains(o),o.url==browser.url,let variant=o.shopID,Date().timeIntervalSince(o.checked)<300 else {throw Notice("请重新读取商品价格和规格再确认。")}
        guard used.insert(choice.ticket).inserted else {throw Notice("这一请求已提交，请先核对购物车。")}
        adding=true;defer{adding=false}
        do {
            let result=try await browser.callAsyncJavaScript(Self.cartScript,arguments:["expectedURL":o.url.absoluteString,"variantID":variant,"amount":o.amount,"currency":o.currency,"title":o.title],in:nil,contentWorld:.defaultClient)
            guard result as? Bool==true else {throw Notice("商家未返回确认。")}
            return "商家已确认加购一件「"+o.label+"」。购物车属于 JARVIS 内的本次商店会话。"
        } catch {throw Notice("未取得加购成功回执，请先在商家购物车核对。"+error.localizedDescription)}
    }
}
