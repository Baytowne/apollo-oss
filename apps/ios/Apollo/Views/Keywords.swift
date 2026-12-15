import SwiftUI

extension MagicKeyword {
    /// The keyword's hue sweep at `fraction` (0...1), as `hsl(h 90% 72%)` like the web client paints it.
    func color(at fraction: Double) -> Color {
        let degrees = (hue.0 + fraction * (hue.1 - hue.0)).truncatingRemainder(dividingBy: 360)
        // HSL 90% / 72% in HSB terms.
        return Color(hue: degrees / 360, saturation: 0.52, brightness: 0.97)
    }

    var glow: Color { color(at: 0.5).opacity(0.45) }
}

/// `text` with every magic keyword standing as prose painted letter by letter across its hue range; everything else
/// keeps the surrounding style.
func highlightKeywords(_ text: String) -> AttributedString {
    var out = AttributedString(text)
    let utf16 = text.utf16
    for match in findMagicKeywords(text) {
        let letters = max(1, match.end - match.start - 1)
        for offset in match.start..<match.end {
            guard let from = String.Index(utf16.index(utf16.startIndex, offsetBy: offset), within: text),
                  let to = String.Index(utf16.index(utf16.startIndex, offsetBy: offset + 1), within: text),
                  let range = Range(from..<to, in: out) else { continue }
            out[range].foregroundColor = match.keyword.color(at: Double(offset - match.start) / Double(letters))
            out[range].font = .body.weight(.semibold)
        }
    }
    return out
}

/// One keyword's word in its gradient with a soft glow.
struct KeywordWord: View {
    let keyword: MagicKeyword

    var body: some View {
        Text(keyword.word)
            .font(.caption.weight(.semibold))
            .foregroundStyle(LinearGradient(colors: (0..<6).map { keyword.color(at: Double($0) / 5) }, startPoint: .leading, endPoint: .trailing))
            .shadow(color: keyword.glow, radius: 6)
    }
}

/// The keywords the composer's text will trigger, as small glowing tags above the field. The field itself stays a
/// plain text field so typing, dictation and IME composition are never disturbed.
struct KeywordTags: View {
    let text: String

    var body: some View {
        let found = MagicKeyword.all.filter { keyword in findMagicKeywords(text).contains { $0.keyword == keyword } }
        if !found.isEmpty {
            HStack(spacing: 6) {
                ForEach(found, id: \.id) { keyword in
                    KeywordWord(keyword: keyword)
                        .padding(.horizontal, 8)
                        .frame(minHeight: 22)
                        .background(keyword.glow.opacity(0.25), in: .capsule)
                }
            }
            .padding(.horizontal, 14)
            .padding(.top, 10)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Keywords: \(found.map(\.word).joined(separator: ", "))")
        }
    }
}
