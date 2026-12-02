import Foundation
import ImageIO
import PDFKit
import Vision
#if canImport(UIKit)
import UIKit
#else
import AppKit
private extension NSImage {
    var cgImage: CGImage? { cgImage(forProposedRect:nil,context:nil,hints:nil) }
}
#endif
import CoreImage
import CoreML
import CryptoKit
import UniformTypeIdentifiers

struct PocketReading {
    var title: String
    var body: String
    let digest: String
}

// File imports only inspect a user-selected item. PDF page numbers survive extraction and OCR.
enum PocketVision {
    static let maxBytes = 24*1024*1024
    static func read(url:URL) throws -> PocketReading {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let size = try url.resourceValues(forKeys:[.fileSizeKey,.isRegularFileKey])
        guard size.isRegularFile == true, let bytes = size.fileSize, bytes > 0, bytes <= maxBytes else { throw Notice("请选择小于 24 MB 的图片、PDF 或文本文件。") }
        return try read(data:Data(contentsOf:url,options:.mappedIfSafe),title:url.lastPathComponent)
    }

    private static func image(_ source: CGImage, classify: Bool) throws -> String {
        let text = VNRecognizeTextRequest()
        text.recognitionLevel = .accurate
        let available = (try? text.supportedRecognitionLanguages()) ?? ["en-US"]
        text.recognitionLanguages = ["zh-Hans","zh-Hant","en-US"].filter { available.contains($0) }
        text.usesLanguageCorrection = true
        let handler = VNImageRequestHandler(cgImage:source)
        var lines: [String] = []
        if (try? handler.perform([text])) != nil {
            lines = (text.results ?? []).compactMap { $0.topCandidates(1).first?.string }
        } else {
            let fallback = VNRecognizeTextRequest()
            fallback.recognitionLevel = .fast
            if let cpu = (try? fallback.supportedComputeStageDevices)?[.main]?.first(where: { if case .cpu = $0 { return true }; return false }) { fallback.setComputeDevice(cpu,for:.main) }
            if (try? handler.perform([fallback])) != nil {
                lines = (fallback.results ?? []).compactMap { $0.topCandidates(1).first?.string }
            }
        }
        var blocks = lines
        let codes = VNDetectBarcodesRequest()
        if (try? handler.perform([codes])) == nil,
           let cpu = (try? codes.supportedComputeStageDevices)?[.main]?.first(where:{ if case .cpu = $0 { return true }; return false }) {
            codes.setComputeDevice(cpu,for:.main)
            try? handler.perform([codes])
        }
        if let readings=codes.results, !readings.isEmpty {
            for code in readings.prefix(8) {
                if let value = code.payloadStringValue { blocks.append("识别码 · " + String(value.prefix(500))) }
            }
        }
        if lines.isEmpty && (codes.results ?? []).isEmpty,
           let detector=CIDetector(ofType:CIDetectorTypeQRCode,context:CIContext(options:[.useSoftwareRenderer:true]),options:[CIDetectorAccuracy:CIDetectorAccuracyHigh]) {
            for case let qr as CIQRCodeFeature in detector.features(in:CIImage(cgImage:source)).prefix(8) {
                if let payload=qr.messageString { blocks.append("识别码 · "+String(payload.prefix(500))) }
            }
        }
        if blocks.isEmpty && classify {
            let classes = VNClassifyImageRequest()
            if (try? handler.perform([classes])) != nil {
                let labels = (classes.results ?? []).filter { $0.confidence >= 0.55 }.prefix(4).map(\.identifier)
                if !labels.isEmpty { blocks.append("本机图像分类（候选）· "+labels.joined(separator:"、")) }
            }
        }
        return blocks.joined(separator:"\n")
    }

    static func read(data:Data,title:String) throws -> PocketReading {
        guard !data.isEmpty, data.count <= maxBytes else { throw Notice("单个文件需要在 24 MB 以内。") }
        let hash = SHA256.hash(data:data).map { String(format:"%02x",$0) }.joined()
        let body: String
        if data.starts(with:Data("%PDF-".utf8)) {
            guard let pdf = PDFDocument(data:data), !pdf.isLocked, pdf.pageCount > 0 else { throw Notice("PDF 无法读取，请先解锁文件。") }
            var pages = [String](), count = 0
            for i in 0..<min(24,pdf.pageCount) {
                try Task.checkCancellation()
                guard let page = pdf.page(at:i) else { continue }
                var value = (page.string ?? "").trimmingCharacters(in:.whitespacesAndNewlines)
                if value.count < 8 {
                    let size = page.bounds(for:.cropBox).size
                    if size.width > 0 && size.height > 0 {
                        let scale = 1500/max(size.width,size.height)
                        if let bitmap = page.thumbnail(of:CGSize(width:size.width*scale,height:size.height*scale),for:.cropBox).cgImage {
                            let ocr = try image(bitmap,classify:false)
                            if ocr.count > value.count { value = ocr }
                        }
                    }
                }
                if !value.isEmpty { pages.append("第 \(i+1) 页\n"+value); count += value.count }
                if count >= 19_000 { break }
            }
            guard !pages.isEmpty else { throw Notice("这些 PDF 页面没有识别到可读内容。") }
            body = pages.joined(separator:"\n\n") + (pdf.pageCount > 24 ? "\n（只处理前 24 页）" : "")
        } else if let source = CGImageSourceCreateWithData(data as CFData,nil),
                  let bitmap = CGImageSourceCreateThumbnailAtIndex(source,0,[
                    kCGImageSourceCreateThumbnailFromImageAlways:true,kCGImageSourceCreateThumbnailWithTransform:true,
                    kCGImageSourceThumbnailMaxPixelSize:2500] as CFDictionary) {
            body = try image(bitmap,classify:true)
        } else if ["txt","md","csv"].contains((title as NSString).pathExtension.lowercased()),
                  let value = String(data:data,encoding:.utf8), !value.contains("\0") {
            body = value.trimmingCharacters(in:.whitespacesAndNewlines)
        } else { throw Notice("可读取 JPG、PNG、HEIC、PDF 和 UTF-8 文本。") }
        guard !body.isEmpty else { throw Notice("未能识别文字、条码或可靠的图像类别，可以换张清晰的图片。") }
        let bounded = body.count > 19_700 ? String(body.prefix(19_650))+"\n（已达到单份摘录长度上限）" : body
        return PocketReading(title:String(title.prefix(200)),body:bounded,digest:hash)
    }

    struct Clues {
        var addresses = [String]()
        var dates = [String]()
        var urls = [String]()
        var phones = [String]()
        var amounts = [(String,String)]()
    }
    static func clues(_ text:String) -> Clues {
        var result = Clues()
        let kinds: NSTextCheckingResult.CheckingType = [.address,.date,.link,.phoneNumber]
        if let detector = try? NSDataDetector(types:kinds.rawValue) {
            for match in detector.matches(in:text,range:NSRange(text.startIndex...,in:text)).prefix(120) {
                guard let range = Range(match.range,in:text) else { continue }
                let literal = String(text[range])
                switch match.resultType {
                case .address: result.addresses.append(literal)
                case .date: result.dates.append(literal)
                case .link: result.urls.append(literal)
                case .phoneNumber: result.phones.append(literal)
                default: break
                }
            }
        }
        for line in text.components(separatedBy:.newlines) {
            let trimmed = line.trimmingCharacters(in:.whitespaces)
            if let range = trimmed.range(of:#"(?i)^(?:地点|地址|venue|location|address)\s*[:：]\s*"#,options:.regularExpression) {
                let value = String(trimmed[range.upperBound...].prefix(280))
                if !value.isEmpty && !result.addresses.contains(value) { result.addresses.insert(value,at:0) }
            }
            guard let regex = try? NSRegularExpression(pattern:#"(?i)(?:^|[^A-Z])((?:SGD|USD|CNY|RMB|HKD|EUR|GBP|AUD|CAD|MYR|JPY|KRW)|S\$|US\$|人民币)\s*([0-9]{1,9}(?:\.[0-9]{1,2})?)(?![0-9.,]\d)"#) else { continue }
            for m in regex.matches(in:trimmed,range:NSRange(trimmed.startIndex...,in:trimmed)) {
                guard let a = Range(m.range(at:1),in:trimmed), let b = Range(m.range(at:2),in:trimmed) else { continue }
                let token = String(trimmed[a]).uppercased()
                let code = ["RMB":"CNY","人民币":"CNY","S$":"SGD","US$":"USD"][token] ?? token
                let amount = String(trimmed[b])
                if (try? PocketMoney.minor(amount,code:code)) != nil && !result.amounts.contains(where:{ $0.0 == code && $0.1 == amount }) {
                    result.amounts.append((code,amount))
                }
            }
        }
        return result
    }
}
