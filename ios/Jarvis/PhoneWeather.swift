import Foundation

// Weather is a direct read-only request; it works even when the paired Mac is offline.
enum PhoneWeather {
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 12
        config.timeoutIntervalForResource = 20
        config.httpCookieStorage = nil
        return URLSession(configuration: config, delegate: NoWeatherRedirect(), delegateQueue: nil)
    }()

    static func lookup(city: String) async throws -> String {
        let city = city.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (2...120).contains(city.count) else { throw Notice("请告诉我需要查询的城市。") }
        let geo = try await get(host: "geocoding-api.open-meteo.com", path: "/v1/search", query: [
            "name": city, "count": "5", "language": "zh", "format": "json"
        ])
        guard let locations = geo["results"] as? [[String: Any]], let place = locations.first,
              let latitude = place["latitude"] as? Double, let longitude = place["longitude"] as? Double,
              let name = place["name"] as? String else {
            throw Notice("没有找到这个城市，请补充国家或使用城市英文名。")
        }
        // Avoid silently choosing between homonymous cities in different regions.
        if locations.count > 1, let next = locations.dropFirst().first,
           (next["name"] as? String) == name,
           (next["country_code"] as? String) != (place["country_code"] as? String),
           !city.contains(","), !city.contains("，") {
            let candidates = locations.prefix(3).map {
                [$0["name"], $0["admin1"], $0["country"]].compactMap { $0 as? String }.joined(separator: "，")
            }.joined(separator: "；")
            return "找到多个同名城市，请先让用户确认国家或地区：" + candidates
        }
        let forecast = try await get(host: "api.open-meteo.com", path: "/v1/forecast", query: [
            "latitude": String(latitude), "longitude": String(longitude), "timezone": "auto",
            "current": "temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m",
            "daily": "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max",
            "hourly": "temperature_2m,precipitation_probability,weather_code",
            "forecast_days": "7"
        ])
        guard var current = forecast["current"] as? [String: Any],
              current["temperature_2m"] is NSNumber,
              let daily = forecast["daily"] as? [String: Any],
              let dates = daily["time"] as? [String] else { throw Notice("天气服务暂时没有完整数据，请稍后重试。") }
        if let code = current["weather_code"] as? Int { current["condition"] = condition(code) }
        var days: [[String: Any]] = []
        for (index, date) in dates.enumerated() {
            var day: [String: Any] = ["date": date]
            for key in ["weather_code", "temperature_2m_max", "temperature_2m_min", "precipitation_probability_max"] {
                if let values = daily[key] as? [Any], values.indices.contains(index) { day[key] = values[index] }
            }
            if let code = day["weather_code"] as? Int { day["condition"] = condition(code) }
            days.append(day)
        }
        // Include upcoming hours so "tonight" is not answered using an all-day average.
        var hours: [[String: Any]] = []
        if let hourly = forecast["hourly"] as? [String: Any], let times = hourly["time"] as? [String],
           let now = current["time"] as? String {
            for (index, time) in times.enumerated() where time >= String(now.prefix(13)) + ":00" {
                var hour: [String: Any] = ["time": time]
                for key in ["temperature_2m", "precipitation_probability", "weather_code"] {
                    if let values = hourly[key] as? [Any], values.indices.contains(index) { hour[key] = values[index] }
                }
                if let code = hour["weather_code"] as? Int { hour["condition"] = condition(code) }
                hours.append(hour)
                if hours.count == 24 { break }
            }
        }
        let result: [String: Any] = [
            "location": [name, place["admin1"] as? String, place["country"] as? String].compactMap { $0 }.joined(separator: "，"),
            "timezone": forecast["timezone"] ?? "auto", "current": current, "daily": days, "next_hours": hours,
            "units": "温度为摄氏度，降水概率为百分比，风速为千米每小时；时间均为查询城市当地时间。",
            "source": "Open-Meteo https://open-meteo.com/", "retrieved_at": ISO8601DateFormatter().string(from: Date()),
            "guidance": "这是数值天气模型的当前估算和预报，并非设备传感器观测。只回答用户所问的时段，不要朗读整份数据。"
        ]
        return String(decoding: try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]), as: UTF8.self)
    }

    private static func get(host: String, path: String, query: [String: String]) async throws -> [String: Any] {
        var url = URLComponents()
        url.scheme = "https"; url.host = host; url.path = path
        url.queryItems = query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) }
        guard let endpoint = url.url else { throw Notice("天气查询参数不正确。") }
        let (data, response) = try await session.data(from: endpoint)
        guard let response = response as? HTTPURLResponse, response.statusCode == 200, data.count < 256_000,
              let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw Notice("天气服务暂时不可用，请稍后重试。")
        }
        return json
    }

    private static func condition(_ code: Int) -> String {
        switch code {
        case 0: "晴"; case 1: "大致晴朗"; case 2: "多云"; case 3: "阴"
        case 45, 48: "雾"; case 51, 53, 55: "毛毛雨"; case 56, 57, 66, 67: "冻雨"
        case 61: "小雨"; case 63: "中雨"; case 65: "大雨"
        case 71, 73, 75, 77: "雪"; case 80, 81, 82: "阵雨"; case 85, 86: "阵雪"
        case 95: "雷雨"; case 96, 99: "雷雨伴冰雹"; default: "天气状况代码 \(code)"
        }
    }
}

private final class NoWeatherRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
