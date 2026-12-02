import AppKit
import Foundation
// AppKit may attach a TIFF/Exif header. Commit only image and colour chunks.
func publicPNG(_ bitmap: NSBitmapImageRep) -> Data {
    let image = bitmap.representation(using: .png, properties: [:])!
    var result = Data(image.prefix(8))
    var index = 8
    while index + 12 <= image.count {
        let size = image[index..<index+4].reduce(0) { $0 * 256 + Int($1) }
        let end = index + 12 + size
        precondition(end <= image.count)
        let type = String(decoding: image[index+4..<index+8], as: UTF8.self)
        if !["eXIf", "tEXt", "iTXt", "zTXt"].contains(type) {
            result.append(image[index..<end])
        }
        index = end
    }
    return result
}
let target = CommandLine.arguments[1]
let size = 1024
let bitmap = NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:size,pixelsHigh:size,bitsPerSample:8,samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
let context = NSGraphicsContext(bitmapImageRep:bitmap)!
NSGraphicsContext.saveGraphicsState(); NSGraphicsContext.current=context
NSColor.clear.setFill();NSRect(x:0,y:0,width:size,height:size).fill()
let bg=NSBezierPath(roundedRect:NSRect(x:42,y:42,width:940,height:940),xRadius:210,yRadius:210)
NSColor(calibratedRed:0.035,green:0.083,blue:0.108,alpha:1).setFill();bg.fill()
let cyan=NSColor(calibratedRed:0.42,green:0.87,blue:0.95,alpha:1)
func ring(_ radius:Double,_ width:Double,_ alpha:Double){let p=NSBezierPath(ovalIn:NSRect(x:512-radius,y:512-radius,width:radius*2,height:radius*2));p.lineWidth=width;cyan.withAlphaComponent(alpha).setStroke();p.stroke()}
ring(352,2,0.2);ring(326,5,0.5);ring(280,2,0.3);ring(239,3,0.8)
for i in 0..<96 {let a=Double(i)/96*Double.pi*2;let r=348.0;let inner=r-(i%8==0 ? 19:7);let p=NSBezierPath();p.move(to:NSPoint(x:512+cos(a)*r,y:512+sin(a)*r));p.line(to:NSPoint(x:512+cos(a)*inner,y:512+sin(a)*inner));p.lineWidth=2;cyan.withAlphaComponent(i%8==0 ? 0.8:0.3).setStroke();p.stroke()}
for i in 0..<3 {let p=NSBezierPath();p.appendArc(withCenter:NSPoint(x:512,y:512),radius:302,startAngle:CGFloat(i*120+12),endAngle:CGFloat(i*120+91));p.lineWidth=9;cyan.setStroke();p.stroke()}
let text:NSString="J";let attrs:[NSAttributedString.Key:Any]=[.font:NSFont.monospacedSystemFont(ofSize:330,weight:.light),.foregroundColor:cyan];let textSize=text.size(withAttributes:attrs);text.draw(at:NSPoint(x:(1024-textSize.width)/2,y:(1024-textSize.height)/2+14),withAttributes:attrs)
NSGraphicsContext.restoreGraphicsState()
try publicPNG(bitmap).write(to:URL(fileURLWithPath:target))
let tray=NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:36,pixelsHigh:36,bitsPerSample:8,samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
NSGraphicsContext.saveGraphicsState();NSGraphicsContext.current=NSGraphicsContext(bitmapImageRep:tray)
NSColor.clear.setFill();NSRect(x:0,y:0,width:36,height:36).fill()
let tr=NSBezierPath(ovalIn:NSRect(x:3,y:3,width:30,height:30));NSColor.black.setStroke();tr.lineWidth=1.8;tr.stroke()
let ta:[NSAttributedString.Key:Any]=[.font:NSFont.monospacedSystemFont(ofSize:23,weight:.medium),.foregroundColor:NSColor.black]
("J" as NSString).draw(at:NSPoint(x:11,y:4),withAttributes:ta)
NSGraphicsContext.restoreGraphicsState()
let trayURL=URL(fileURLWithPath:target).deletingLastPathComponent().appendingPathComponent("tray.png")
try publicPNG(tray).write(to:trayURL)
