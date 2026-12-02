import Foundation
import MapKit
import UIKit
import UserNotifications
import CryptoKit

// Each explicit request holds a location manager only until its first usable fix.
@MainActor
private final class PocketPosition: NSObject, @preconcurrency CLLocationManagerDelegate {
    private let manager = CLLocationManager()
    private var answer: CheckedContinuation<CLLocationCoordinate2D, Error>?
    private var deadline: Task<Void, Never>?
    private var requesting = false

    func current() async throws -> CLLocationCoordinate2D {
        try await withTaskCancellationHandler {
            try Task.checkCancellation()
            return try await withCheckedThrowingContinuation { continuation in
                answer = continuation
                manager.delegate = self
                manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
                deadline = Task { [weak self] in
                    do { try await Task.sleep(for: .seconds(25)) } catch { return }
                    self?.finish(.failure(Notice("定位超时，请输入出发地。")))
                }
                if manager.authorizationStatus == .notDetermined { manager.requestWhenInUseAuthorization() }
                else { authorizationChanged() }
            }
        } onCancel: { Task { @MainActor in self.finish(.failure(CancellationError())) } }
    }

    private func authorizationChanged() {
        guard answer != nil else { return }
        switch manager.authorizationStatus {
        case .authorizedWhenInUse, .authorizedAlways:
            if !requesting { requesting = true; manager.requestLocation() }
        case .denied, .restricted: finish(.failure(Notice("无法取得定位权限，请输入出发地。")))
        default: break
        }
    }
    private func finish(_ result: Result<CLLocationCoordinate2D, Error>) {
        guard let pending = answer else { return }
        answer = nil
        deadline?.cancel()
        manager.stopUpdatingLocation()
        manager.delegate = nil
        pending.resume(with: result)
    }
    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) { authorizationChanged() }
    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        if let point = locations.last(where: { $0.horizontalAccuracy >= 0 && abs($0.timestamp.timeIntervalSinceNow) <= 120 }) {
            finish(.success(point.coordinate))
        } else { finish(.failure(Notice("没有取得近期定位，请输入出发地。"))) }
    }
    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) { finish(.failure(error)) }
}

enum PocketTravel {
    @MainActor static var authorizedOrigin: String {
        let status = CLLocationManager().authorizationStatus
        return status == .authorizedAlways || status == .authorizedWhenInUse ? "当前位置" : ""
    }
    struct Journey {
        let text: String
        let link: URL
        let verified: Bool
        var leaveBy: Date? = nil
    }
    static let modes = ["步行":"w","驾车":"d","公交":"r"]
    static func maps(from:String,to:String,mode:String) throws -> URL {
        let destination = to.trimmingCharacters(in:.whitespacesAndNewlines)
        guard !destination.isEmpty, destination.count <= 300, from.count <= 300, let flag = modes[mode] else { throw Notice("请填写目的地并选择步行、驾车或公交。") }
        var url = URLComponents(string:"https://maps.apple.com/")!
        var args = [URLQueryItem(name:"daddr",value:destination),.init(name:"dirflg",value:flag)]
        if !from.isEmpty && from != "当前位置" { args.append(.init(name:"saddr",value:from)) }
        url.queryItems = args
        guard let link = url.url else { throw Notice("无法创建地图路线。") }
        return link
    }
    static func coordinate(_ text:String) -> CLLocationCoordinate2D? {
        let parts = text.split(separator:",")
        guard parts.count == 2, let lat = Double(parts[0].trimmingCharacters(in:.whitespaces)), let lon = Double(parts[1].trimmingCharacters(in:.whitespaces)),
              lat.isFinite,lon.isFinite,abs(lat)<=90,abs(lon)<=180 else { return nil }
        return CLLocationCoordinate2D(latitude:lat,longitude:lon)
    }

    @MainActor private static func find(_ name:String) async throws -> MKMapItem {
        if let c = coordinate(name) { return MKMapItem(placemark:MKPlacemark(coordinate:c)) }
        let req = MKLocalSearch.Request(); req.naturalLanguageQuery = name
        let search = MKLocalSearch(request:req)
        let found = try await withTaskCancellationHandler { try await search.start().mapItems } onCancel: { search.cancel() }
        guard let item = found.first else { throw Notice("地图未找到「\(name)」。") }
        if found.count > 1 {
            let exact = found.filter { $0.name?.caseInsensitiveCompare(name) == .orderedSame || $0.placemark.title?.caseInsensitiveCompare(name) == .orderedSame }
            if exact.count == 1 { return exact[0] }
            let places = found.prefix(3).compactMap { $0.placemark.title ?? $0.name }.joined(separator:" / ")
            throw Notice("「\(name)」可能对应多处，请补充城市或街道。候选：\(places)")
        }
        return item
    }

    static func departure(arrive:Date, seconds:TimeInterval, buffer:Int = 10) -> Date {
        arrive.addingTimeInterval(-seconds-Double(buffer*60))
    }
    @MainActor static func journey(from:String,to:String,mode:String,arrive:Date?) async throws -> Journey {
        let origin = from.trimmingCharacters(in:.whitespacesAndNewlines)
        let link = try maps(from:origin,to:to,mode:mode)
        let target = "目的地 · \(to)\n方式 · \(mode)" + (arrive.map { "\n约定到达 · \($0.formatted())" } ?? "")
        guard !origin.isEmpty else {
            return Journey(text:target+"\n打开苹果地图可从当前位置导航。要在 JARVIS 内估算出发时间，请提供出发地。",link:link,verified:false)
        }
        do {
            let lookupOrigin: String
            if origin == "当前位置" {
                let fix = try await PocketPosition().current()
                lookupOrigin = "\(fix.latitude),\(fix.longitude)"
            } else { lookupOrigin = origin }
            let pair = try await withThrowingTaskGroup(of:[Double].self) { group in
                group.addTask { @MainActor in
                    async let a = find(lookupOrigin)
                    async let b = find(to)
                    let (start,end) = try await (a,b)
                    let req = MKDirections.Request()
                    req.source=start; req.destination=end
                    req.transportType = mode == "驾车" ? .automobile : mode == "公交" ? .transit : .walking
                    if let arrive,arrive > Date.now { req.arrivalDate = arrive }
                    let directions = MKDirections(request:req)
                    let eta = try await withTaskCancellationHandler { try await directions.calculateETA() } onCancel:{ directions.cancel() }
                    guard eta.expectedTravelTime > 0 else { throw Notice("地图暂未给出行程时间。") }
                    return [eta.expectedTravelTime,eta.distance]
                }
                group.addTask { try await Task.sleep(for:.seconds(12)); throw Notice("地图查询超时。") }
                defer { group.cancelAll() }
                guard let response = try await group.next() else { throw Notice("没有路线结果。") }
                return response
            }
            var lines = [target,"出发地 · "+origin,"苹果地图估算 · \(Int(ceil(pair[0]/60))) 分钟，\(String(format:"%.1f",pair[1]/1000)) 公里"]
            if let arrive {
                let depart = departure(arrive:arrive,seconds:pair[0])
                lines.append("建议出发 · \(depart.formatted())（预留 10 分钟）" + (depart < .now ? "；建议时间已过。" : ""))
            }
            return Journey(text:lines.joined(separator:"\n"),link:link,verified:true,leaveBy:arrive.map { departure(arrive:$0,seconds:pair[0]) })
        } catch is CancellationError { throw CancellationError() }
        catch {
            try Task.checkCancellation()
            return Journey(text:target+"\n出发地 · \(origin)\n未取得行程估时：\(error.localizedDescription)\n可打开苹果地图核对地点和路线。",link:link,verified:false)
        }
    }
    struct Departure {
        let projectID: String
        let destination: String
        let time: Date
        var id: String { Self.identifier(projectID:projectID,destination:destination) }
        static func identifier(projectID:String,destination:String) -> String {
            let digest = SHA256.hash(data:Data((projectID+"|"+destination.trimmingCharacters(in:.whitespacesAndNewlines).lowercased()).utf8))
            return "jarvis.departure."+digest.prefix(16).map { String(format:"%02x",$0) }.joined()
        }
        func notification(now:Date) throws -> UNNotificationRequest {
            guard time.timeIntervalSince(now) >= 1 else { throw Notice("建议出发时间已到，请重新规划。") }
            let content=UNMutableNotificationContent()
            content.title="该出发了"
            content.body="这是你为本次路线设置的出发提醒。"
            var cal=Calendar(identifier:.gregorian)
            cal.timeZone=TimeZone(secondsFromGMT:0)!
            let parts=cal.dateComponents([.calendar,.timeZone,.year,.month,.day,.hour,.minute,.second],from:time)
            return UNNotificationRequest(identifier:id,content:content,trigger:UNCalendarNotificationTrigger(dateMatching:parts,repeats:false))
        }
    }

    static let zones = ["新加坡":"Asia/Singapore","北京":"Asia/Shanghai","上海":"Asia/Shanghai","香港":"Asia/Hong_Kong","东京":"Asia/Tokyo","伦敦":"Europe/London","巴黎":"Europe/Paris","柏林":"Europe/Berlin","纽约":"America/New_York","洛杉矶":"America/Los_Angeles","悉尼":"Australia/Sydney","迪拜":"Asia/Dubai"]
    static func convert(_ wall:String, from:String,to:String) throws -> String {
        func zone(_ name:String) throws -> TimeZone {
            guard let z = TimeZone(identifier:zones[name] ?? name) else { throw Notice("时区无法识别，请填写城市或 IANA 时区名。") }
            return z
        }
        let a = try zone(from), b = try zone(to)
        let f = DateFormatter(); f.locale = Locale(identifier:"en_US_POSIX"); f.timeZone = a
        f.dateFormat = "yyyy-MM-dd HH:mm"; f.isLenient = false
        guard let date = f.date(from:wall), f.string(from:date) == wall else { throw Notice("当地时间无效，请使用 YYYY-MM-DD HH:mm。") }
        // Repeated clock times during a daylight-saving transition are ambiguous.
        for delta in [-7200,-3600,-1800,1800,3600,7200] where f.string(from:date.addingTimeInterval(Double(delta))) == wall {
            throw Notice("该当地时间在夏令时回拨时出现两次，请选一个明确的时间。")
        }
        f.timeZone = b
        return "\(from) \(wall) = \(to) \(f.string(from:date))（\(b.identifier)）"
    }

    @MainActor static func device() -> String {
        let phone = UIDevice.current, previous = phone.isBatteryMonitoringEnabled
        phone.isBatteryMonitoringEnabled = true
        defer { phone.isBatteryMonitoringEnabled = previous }
        let level = phone.batteryLevel < 0 ? "系统未提供" : "\(Int(round(phone.batteryLevel*100)))%"
        let charge = phone.batteryState == .charging || phone.batteryState == .full ? "已接电" : "使用电池或状态未知"
        let thermal: String
        switch ProcessInfo.processInfo.thermalState { case .nominal: thermal="正常"; case .fair: thermal="略高"; case .serious: thermal="较高"; case .critical: thermal="很高"; @unknown default: thermal="未知" }
        return "电量 · \(level)（\(charge)）\n低电量模式 · \(ProcessInfo.processInfo.isLowPowerModeEnabled ? "开启" : "关闭")\n系统热状态 · \(thermal)\n设备时区 · \(TimeZone.current.identifier)"
    }
}
