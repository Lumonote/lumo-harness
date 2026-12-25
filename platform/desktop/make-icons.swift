// Crop the checked-in original neural artwork PNG for app, tray and Web surfaces.
// swift make-icons.swift icons/lumo-neural.png icons/icon.png icons/tray.png [lumo-logo.png]
import Foundation
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

let args = CommandLine.arguments
guard args.count == 4 || args.count == 5,
      let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: args[1]) as CFURL, nil),
      let artwork = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
    fatalError("Usage: make-icons <source.png> <icon.png> <tray.png> [web.png]")
}
func render(_ size: Int, inset: CGFloat, radius: CGFloat, path: String, shadow: Bool = false) {
    let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: size * 4,
        space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    ctx.interpolationQuality = .high
    let rect = CGRect(x: inset, y: inset, width: CGFloat(size) - inset * 2, height: CGFloat(size) - inset * 2)
    let shape = CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)
    if shadow {
        ctx.saveGState(); ctx.setShadow(offset: CGSize(width:0,height:-12), blur:28, color:CGColor(srgbRed:0,green:0,blue:0,alpha:0.25))
        ctx.addPath(shape); ctx.setFillColor(CGColor(srgbRed:0.2,green:0.3,blue:0.4,alpha:1)); ctx.fillPath(); ctx.restoreGState()
    }
    ctx.saveGState(); ctx.addPath(shape); ctx.clip(); ctx.draw(artwork, in:rect); ctx.restoreGState()
    let output = CGImageDestinationCreateWithURL(URL(fileURLWithPath:path) as CFURL, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(output, ctx.makeImage()!, nil)
    guard CGImageDestinationFinalize(output) else { fatalError("Unable to write \(path)") }
    print("Generated \(path)")
}
render(1024, inset:100, radius:185, path:args[2], shadow:true)
render(44, inset:2, radius:12, path:args[3])
if args.count == 5 { render(512, inset:0, radius:256, path:args[4]) }
