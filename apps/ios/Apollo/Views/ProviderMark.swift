import SwiftUI
import UIKit

/// A provider's mark at `size` points: the core's glyph (drawn as paths) or image, else a monogram tile, the first letter
/// of `name` on a colour from the name, the same one the web app draws. Never blank.
struct ProviderMarkView: View {
    @Environment(ApolloStore.self) private var store
    let provider: String?
    let name: String
    var size: CGFloat = 20

    var body: some View {
        let logo = provider.flatMap { store.providerLogos[$0] }
        Group {
            if let glyph = logo?.glyph {
                GlyphView(glyph: glyph)
            } else if let image = logo?.image, let data = Data(base64Encoded: image.dataBase64), let picture = UIImage(data: data) {
                Image(uiImage: picture).resizable().interpolation(.high).scaledToFit()
                    .clipShape(.rect(cornerRadius: size * 0.2))
            } else {
                MonogramTile(name: name, size: size)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// The letter tile for a provider with no mark.
struct MonogramTile: View {
    let name: String
    let size: CGFloat

    var body: some View {
        RoundedRectangle(cornerRadius: size * 0.26, style: .continuous)
            .fill(Color(hue: Monogram.hue(name) / 360, saturation: 0.42, brightness: 0.46))
            .overlay {
                Text(Monogram.letter(name))
                    .font(.system(size: size * 0.58, weight: .semibold, design: .rounded))
                    .foregroundStyle(.white)
            }
    }
}

/// A glyph's checked path data, fitted to the frame; currentColor follows the text colour.
private struct GlyphView: View {
    let glyph: ProviderGlyph

    var body: some View {
        Canvas { context, size in
            guard glyph.viewBox.count == 4 else { return }
            let (x, y, w, h) = (glyph.viewBox[0], glyph.viewBox[1], glyph.viewBox[2], glyph.viewBox[3])
            let scale = min(size.width / w, size.height / h)
            let dx = (size.width - w * scale) / 2 - x * scale, dy = (size.height - h * scale) / 2 - y * scale
            for shape in glyph.paths {
                guard let segments = GlyphPath.parse(shape.d) else { continue }
                var path = Path()
                for s in segments {
                    switch s {
                    case let .move(a, b): path.move(to: CGPoint(x: a * scale + dx, y: b * scale + dy))
                    case let .line(a, b): path.addLine(to: CGPoint(x: a * scale + dx, y: b * scale + dy))
                    case let .curve(a, b, c, d, e, f):
                        path.addCurve(to: CGPoint(x: e * scale + dx, y: f * scale + dy), control1: CGPoint(x: a * scale + dx, y: b * scale + dy), control2: CGPoint(x: c * scale + dx, y: d * scale + dy))
                    case .close: path.closeSubpath()
                    }
                }
                var layer = context
                layer.opacity = shape.opacity ?? 1
                if let fill = paint(shape.fill ?? "currentColor") {
                    layer.fill(path, with: .color(fill), style: FillStyle(eoFill: shape.evenOdd == true))
                }
                if let strokeName = shape.stroke, let stroke = paint(strokeName) {
                    layer.stroke(path, with: .color(stroke), lineWidth: (shape.strokeWidth ?? 1) * scale)
                }
            }
        }
    }

    private func paint(_ value: String) -> Color? {
        if value == "none" { return nil }
        if value == "currentColor" { return Palette.primary }
        guard value.count == 7, let v = UInt32(value.dropFirst(), radix: 16) else { return Palette.primary }
        return Color(red: Double((v >> 16) & 255) / 255, green: Double((v >> 8) & 255) / 255, blue: Double(v & 255) / 255)
    }
}

/// A list row's name with its provider's mark in front.
struct ProviderNameLabel: View {
    let provider: String?
    let name: String
    var size: CGFloat = 20

    var body: some View {
        HStack(spacing: 8) {
            ProviderMarkView(provider: provider, name: name, size: size)
            Text(name)
        }
    }
}
