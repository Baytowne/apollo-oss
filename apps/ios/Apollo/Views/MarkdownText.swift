import SwiftUI

/// Assistant Markdown as blocks: headings, paragraphs, bullet, numbered and task lists with hanging indents, quotes,
/// tables, rules, fenced code and local images. Inline emphasis, code spans and links go through Foundation's parser.
enum MarkdownBlock: Equatable {
    enum Marker: Equatable {
        case bullet
        case number(String)
        case task(done: Bool)
    }

    case paragraph(AttributedString)
    case heading(level: Int, text: AttributedString)
    case item(marker: Marker, depth: Int, text: AttributedString)
    case quote(AttributedString)
    case code(language: String, text: String)
    case table(header: [AttributedString], rows: [[AttributedString]])
    case rule
    /// A picture on the core's filesystem, shown as its own block.
    case image(alt: String, path: String)
    /// Display math (`$$…$$` or `\[…\]` on their own lines), drawn with the bundled KaTeX.
    case math(String)
    /// A finished ```mermaid fence, drawn with the bundled Mermaid; a fence still streaming stays `code`.
    case diagram(String)
    /// A finished ```chart fence, drawn natively with Swift Charts from its JSON (`ChartSpec`).
    case chart(String)
    /// A finished ```widget fence: the agent's HTML/JS, run only when the owner taps Run, sandboxed with no network.
    case widget(String)

    static func parse(_ source: String) -> [MarkdownBlock] {
        let lines = spaceSafeLinks(source).split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        var blocks: [MarkdownBlock] = []
        var paragraph: [Substring] = []
        func flush() {
            guard !paragraph.isEmpty else { return }
            blocks.append(contentsOf: pieceBlocks(segments(paragraph.joined(separator: "\n"))))
            paragraph = []
        }
        var i = 0
        while i < lines.count {
            let line = lines[i]
            let prefix = line.prefix(while: { $0 == " " || $0 == "\t" })
            let indent = prefix.reduce(0) { $1 == "\t" ? $0 + (4 - $0 % 4) : $0 + 1 }
            let body = line.dropFirst(prefix.count)
            i += 1
            if body.hasPrefix("```") || body.hasPrefix("~~~") {
                flush()
                let fence = body.prefix(while: { $0 == body.first })
                var code: [Substring] = []
                var closed = false
                // An unterminated fence is still streaming; everything after it is code so far.
                while i < lines.count {
                    let next = lines[i]
                    i += 1
                    if next.drop(while: { $0 == " " }).hasPrefix(fence) { closed = true; break }
                    code.append(next)
                }
                let language = body.dropFirst(fence.count).trimmingCharacters(in: .whitespaces)
                let text = code.joined(separator: "\n")
                switch (closed, language.lowercased()) {
                case (true, "mermaid"): blocks.append(.diagram(text))
                case (true, "chart"): blocks.append(.chart(text))
                case (true, "widget"): blocks.append(.widget(text))
                default: blocks.append(.code(language: language, text: text))
                }
            } else if let (math, next) = displayMath(lines, at: i - 1) {
                flush()
                i = next
                blocks.append(math)
            } else if body.isEmpty {
                flush()
            } else if let level = headingLevel(body) {
                flush()
                blocks.append(.heading(level: level, text: inline(body.dropFirst(level).trimmingCharacters(in: .whitespaces))))
            } else if isRule(body) {
                flush()
                blocks.append(.rule)
            } else if body.contains("|"), i < lines.count, isTableDelimiter(lines[i], columns: cells(body).count) {
                flush()
                let header = cells(body)
                var rows: [[AttributedString]] = []
                i += 1
                while i < lines.count, lines[i].contains("|") {
                    var row = cells(lines[i])
                    row = Array(row.prefix(header.count)) + Array(repeating: AttributedString(), count: max(0, header.count - row.count))
                    rows.append(row)
                    i += 1
                }
                blocks.append(.table(header: header, rows: rows))
            } else if let (marker, rest) = listItem(body) {
                flush()
                // Images in an item follow it as their own blocks, in order.
                var pieces = segments(String(rest))
                var text = AttributedString()
                if case .text(let first)? = pieces.first { text = inline(first); pieces.removeFirst() }
                blocks.append(.item(marker: marker, depth: min(indent / 2, 4), text: text))
                blocks.append(contentsOf: pieceBlocks(pieces))
            } else if indent >= 2, paragraph.isEmpty, case .item(let marker, let depth, var text)? = blocks.last {
                // An indented line under a list item continues that item.
                text.append(AttributedString("\n"))
                text.append(inline(String(body)))
                blocks[blocks.count - 1] = .item(marker: marker, depth: depth, text: text)
            } else if body.hasPrefix(">") {
                flush()
                var quoted = [body.dropFirst().drop(while: { $0 == " " })]
                while i < lines.count, case let next = lines[i].drop(while: { $0 == " " }), next.hasPrefix(">") {
                    quoted.append(next.dropFirst().drop(while: { $0 == " " }))
                    i += 1
                }
                blocks.append(.quote(inline(quoted.joined(separator: "\n"))))
            } else {
                paragraph.append(body)
            }
        }
        flush()
        return blocks
    }

    /// `$$` or `\[` opening a display formula on its own line (or one whole line `$$x$$` / `\[x\]`): the block and the
    /// index after it. An unclosed formula is still streaming and reads as code until it closes.
    private static func displayMath(_ lines: [Substring], at index: Int) -> (MarkdownBlock, Int)? {
        let line = lines[index].trimmingCharacters(in: .whitespaces)
        for (open, close) in [("$$", "$$"), ("\\[", "\\]")] where line.hasPrefix(open) {
            let rest = line.dropFirst(open.count)
            if rest.isEmpty {
                var body: [Substring] = []
                var j = index + 1
                while j < lines.count {
                    let next = lines[j].trimmingCharacters(in: .whitespaces)
                    j += 1
                    if next.hasSuffix(close) {
                        let last = next.dropLast(close.count)
                        if !last.trimmingCharacters(in: .whitespaces).isEmpty { body.append(Substring(last)) }
                        return (.math(body.joined(separator: "\n")), j)
                    }
                    body.append(lines[j - 1])
                }
                return (.code(language: "math", text: body.joined(separator: "\n")), j)
            }
            if rest.hasSuffix(close), rest.count > close.count, !rest.dropLast(close.count).contains(close) {
                return (.math(String(rest.dropLast(close.count)).trimmingCharacters(in: .whitespaces)), index + 1)
            }
        }
        return nil
    }

    private static func headingLevel(_ line: Substring) -> Int? {
        let hashes = line.prefix(while: { $0 == "#" }).count
        guard (1...6).contains(hashes), line.dropFirst(hashes).first == " " else { return nil }
        return hashes
    }

    private static func isRule(_ line: Substring) -> Bool {
        let marks = line.filter { $0 != " " }
        guard let first = marks.first, "-*_".contains(first), marks.count >= 3 else { return false }
        return marks.allSatisfy { $0 == first }
    }

    private static func isTableDelimiter(_ line: Substring, columns: Int) -> Bool {
        let parts = rawCells(line)
        return line.contains("|") && parts.count == columns && parts.allSatisfy {
            $0.trimmingCharacters(in: .whitespaces).range(of: #"^:?-{3,}:?$"#, options: .regularExpression) != nil
        }
    }

    /// Pipes inside code spans and escaped pipes belong to a cell, not a new column.
    private static func rawCells(_ line: Substring) -> [String] {
        let row = Array(line.trimmingCharacters(in: .whitespaces))
        var cells: [String] = []
        var cell = ""
        var codeWidth = 0
        var i = 0
        while i < row.count {
            if row[i] == "\\", i + 1 < row.count, row[i + 1] == "|", codeWidth == 0 {
                cell.append("|")
                i += 2
            } else if row[i] == "`" {
                var end = i
                while end < row.count && row[end] == "`" { end += 1 }
                let width = end - i
                if codeWidth == 0 { codeWidth = width }
                else if codeWidth == width { codeWidth = 0 }
                cell.append(contentsOf: row[i..<end])
                i = end
            } else if row[i] == "|" && codeWidth == 0 {
                cells.append(cell)
                cell = ""
                i += 1
            } else {
                cell.append(row[i])
                i += 1
            }
        }
        cells.append(cell)
        if row.first == "|" { cells.removeFirst() }
        if row.last == "|" && cells.last == "" { cells.removeLast() }
        return cells
    }

    private static func cells(_ line: Substring) -> [AttributedString] {
        rawCells(line).map { inline($0.trimmingCharacters(in: .whitespaces)) }
    }

    private static func listItem(_ line: Substring) -> (Marker, Substring)? {
        if let bullet = line.first, "-*+".contains(bullet), line.dropFirst().first == " " {
            let rest = line.dropFirst(2)
            for (box, done) in [("[ ] ", false), ("[x] ", true), ("[X] ", true)] where rest.hasPrefix(box) {
                return (.task(done: done), rest.dropFirst(box.count))
            }
            return (.bullet, rest)
        }
        let digits = line.prefix(while: \.isNumber)
        guard (1...9).contains(digits.count), let close = line.dropFirst(digits.count).first, close == "." || close == ")",
              line.dropFirst(digits.count + 1).first == " " else { return nil }
        return (.number("\(digits)."), line.dropFirst(digits.count + 2))
    }

    /// Inline Markdown. Code spans get an inset tone and links an underline, so neither needs color to read.
    /// An image left inline (remote, or inside a heading, quote or table) reads as a link to it; nothing is fetched.
    /// Inline math (`$$x$$`, `\(x\)`) becomes Unicode in a serif run; local file links that name a file or a line
    /// become chips (monospaced, inset, no underline) reading `name · L973`, like the web.
    static func inline(_ text: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace, failurePolicy: .returnPartiallyParsedIfPossible)
        let (source, maths) = InlineMath.extract(spaceSafeLinks(text))
        var result = (try? AttributedString(markdown: source, options: options)) ?? AttributedString(source)
        for run in result.runs where run.link == nil {
            if let image = run.imageURL { result[run.range].link = image }
        }
        let code = result.runs.filter { $0.inlinePresentationIntent?.contains(.code) == true }.map(\.range)
        let links = result.runs.filter { $0.link != nil }.map(\.range)
        // Inset and a step smaller, like file chips, so code sits quietly in prose instead of reading as a bubble.
        for range in code { result[range][AttributeScopes.SwiftUIAttributes.BackgroundColorAttribute.self] = Palette.inset }
        for range in code { result[range][AttributeScopes.SwiftUIAttributes.FontAttribute.self] = .subheadline.monospaced() }
        for range in links { result[range][AttributeScopes.SwiftUIAttributes.UnderlineStyleAttribute.self] = .single }
        // Chips last to first, so earlier ranges stay valid while text is replaced.
        let chips = result.runs.compactMap { run -> (Range<AttributedString.Index>, URL, String)? in
            guard let url = run.link, let target = DocumentLink.parse(url.absoluteString),
                  let label = FileChip.label(text: String(result[run.range].characters), href: url.absoluteString, path: target.path) else { return nil }
            return (run.range, url, label)
        }
        for (range, url, label) in chips.reversed() {
            var chip = AttributedString("\u{00A0}\(label)\u{00A0}")
            chip.link = url
            chip[AttributeScopes.SwiftUIAttributes.FontAttribute.self] = .subheadline.monospaced()
            chip[AttributeScopes.SwiftUIAttributes.BackgroundColorAttribute.self] = Palette.inset
            result.replaceSubrange(range, with: chip)
        }
        for (index, latex) in maths.enumerated().reversed() {
            guard let range = result.range(of: "\u{E000}\(index)\u{E001}") else { continue }
            var math = AttributedString(InlineMath.unicode(latex))
            math[AttributeScopes.SwiftUIAttributes.FontAttribute.self] = .system(.body, design: .serif)
            result.replaceSubrange(range, with: math)
        }
        return result
    }

    // MARK: - Local paths with spaces, and local images

    /// One piece of inline source: prose, or a local image that becomes its own block.
    enum InlinePiece: Equatable {
        case text(String)
        case image(alt: String, path: String)
    }

    /// CommonMark forbids spaces in a bare link destination, so `[f](/Volumes/Samsung SSD/f.md)` would show as literal
    /// text. Wrap an absolute local destination (`/`, `~/` or a drive) containing spaces as `](<dest>)`, outside
    /// fenced code and code spans. Already wrapped, titled, remote and space-free destinations stay as written.
    /// Mirrors the web's `spaceSafeLinks` in apps/web/src/views/file-links.ts.
    static func spaceSafeLinks(_ source: String) -> String {
        guard source.contains("](") else { return source }
        var output: [String] = []
        var prose: [Substring] = []
        var fence: Substring?
        func flushProse() {
            guard !prose.isEmpty else { return }
            output.append(wrapSpacedDestinations(prose.joined(separator: "\n")))
            prose = []
        }
        for line in source.split(separator: "\n", omittingEmptySubsequences: false) {
            let body = line.drop(while: { $0 == " " || $0 == "\t" })
            if let open = fence {
                output.append(String(line))
                if body.hasPrefix(open) { fence = nil }
            } else if body.hasPrefix("```") || body.hasPrefix("~~~") {
                flushProse()
                fence = body.prefix(while: { $0 == body.first })
                output.append(String(line))
            } else {
                prose.append(line)
            }
        }
        flushProse()
        return output.joined(separator: "\n")
    }

    private static func wrapSpacedDestinations(_ text: String) -> String {
        let chars = Array(text)
        var output = ""
        output.reserveCapacity(text.utf8.count + 8)
        var i = 0
        while i < chars.count {
            if chars[i] == "`" {
                let span = codeSpanEnd(chars, from: i)
                output.append(contentsOf: chars[i..<span])
                i = span
                continue
            }
            if chars[i] == "]", i + 1 < chars.count, chars[i + 1] == "(", let (destination, close) = spacedLocalDestination(chars, from: i + 2) {
                output += "](<" + destination + ">)"
                i = close + 1
                continue
            }
            output.append(chars[i])
            i += 1
        }
        return output
    }

    /// The index just past a code span starting at `start`, or past an unmatched backtick run, which is literal.
    private static func codeSpanEnd(_ chars: [Character], from start: Int) -> Int {
        var open = start
        while open < chars.count, chars[open] == "`" { open += 1 }
        let width = open - start
        var j = open
        while j < chars.count {
            guard chars[j] == "`" else { j += 1; continue }
            var run = j
            while run < chars.count, chars[run] == "`" { run += 1 }
            if run - j == width { return run }
            j = run
        }
        return open
    }

    /// The destination and its closing `)` index when it needs wrapping.
    private static func spacedLocalDestination(_ chars: [Character], from start: Int) -> (String, Int)? {
        var j = start
        while j < chars.count, chars[j] != ")" {
            if chars[j].isNewline || "\"<>(".contains(chars[j]) { return nil }
            j += 1
        }
        guard j < chars.count else { return nil }
        // Like the web helper: a destination padded with whitespace is left as written.
        let destination = String(chars[start..<j])
        guard destination.contains(where: \.isWhitespace), destination.trimmingCharacters(in: .whitespaces) == destination,
              isLocalAbsolute(destination) else { return nil }
        return (destination, j)
    }

    private static func isLocalAbsolute(_ path: String) -> Bool {
        path.hasPrefix("/") || path.hasPrefix("~/")
            || path.range(of: #"^[A-Za-z]:[\\/]"#, options: .regularExpression) != nil
    }

    /// Splits inline source around local images (`![alt](/abs/path.png)`) so text before and after keeps its order.
    /// Remote and non-image destinations stay in the text; code spans are never split.
    static func segments(_ source: String) -> [InlinePiece] {
        let text = spaceSafeLinks(source)
        guard text.contains("![") else { return text.isEmpty ? [] : [.text(text)] }
        let chars = Array(text)
        var pieces: [InlinePiece] = []
        var pending = ""
        func flushText() {
            let trimmed = pending.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { pieces.append(.text(trimmed)) }
            pending = ""
        }
        var i = 0
        while i < chars.count {
            if chars[i] == "`" {
                let span = codeSpanEnd(chars, from: i)
                pending.append(contentsOf: chars[i..<span])
                i = span
                continue
            }
            if chars[i] == "!", i + 1 < chars.count, chars[i + 1] == "[", (i == 0 || chars[i - 1] != "\\"),
               let (alt, path, end) = localImage(chars, from: i) {
                flushText()
                pieces.append(.image(alt: alt, path: path))
                i = end
                continue
            }
            pending.append(chars[i])
            i += 1
        }
        flushText()
        return pieces
    }

    /// `![alt](dest)` at `start` when dest is an absolute local image path; returns the index past `)`.
    private static func localImage(_ chars: [Character], from start: Int) -> (String, String, Int)? {
        var j = start + 2
        var depth = 0
        while j < chars.count {
            if chars[j] == "\\" { j += 2; continue }
            if chars[j] == "[" { depth += 1 }
            if chars[j] == "]" { if depth == 0 { break }; depth -= 1 }
            if chars[j].isNewline && j + 1 < chars.count && chars[j + 1].isNewline { return nil }
            j += 1
        }
        guard j + 1 < chars.count, chars[j + 1] == "(" else { return nil }
        let alt = String(chars[(start + 2)..<j])
        var k = j + 2
        while k < chars.count, chars[k] == " " { k += 1 }
        let destination: String
        if k < chars.count, chars[k] == "<" {
            guard let close = chars[k...].firstIndex(of: ">") else { return nil }
            destination = String(chars[(k + 1)..<close])
            k = close + 1
        } else {
            let begin = k
            while k < chars.count, chars[k] != ")", !chars[k].isWhitespace { k += 1 }
            destination = String(chars[begin..<k])
        }
        // An optional title may follow; the image ends at the next `)` on the same line.
        while k < chars.count, chars[k] != ")" {
            if chars[k].isNewline { return nil }
            k += 1
        }
        guard k < chars.count, let path = localImagePath(destination) else { return nil }
        return (alt, path, k + 1)
    }

    /// The file path an image destination names, when it is an absolute local raster image.
    static func localImagePath(_ destination: String) -> String? {
        guard !destination.contains(where: \.isNewline) else { return nil }
        if destination.hasPrefix("~/") {
            let path = destination.removingPercentEncoding ?? destination
            return isImagePath(path) ? path : nil
        }
        guard let link = DocumentLink.parse(destination), link.line == nil, isImagePath(link.path) else { return nil }
        return link.path
    }

    /// The raster types the core's `media/*` RPCs serve; kept here so the parser stays Foundation-only
    /// (matches `LocalImageFile.extensions`).
    static func isImagePath(_ path: String) -> Bool {
        ["png", "jpg", "jpeg", "gif", "webp"].contains((path as NSString).pathExtension.lowercased())
    }

    private static func pieceBlocks(_ pieces: [InlinePiece]) -> [MarkdownBlock] {
        pieces.map { piece in
            switch piece {
            case .text(let text): .paragraph(inline(text))
            case .image(let alt, let path): .image(alt: alt, path: path)
            }
        }
    }
}

struct MarkdownText: View {
    @Environment(ApolloStore.self) private var store
    let blocks: [MarkdownBlock]
    var basePath: String?
    var onOpenDocument: ((DocumentLink) -> Void)?
    @State private var document: DocumentPresentation?
    @State private var file: LocalFileLink?
    @State private var artifact: ArtifactRef?
    @ScaledMetric(relativeTo: .body) private var listIndent: CGFloat = 18

    init(_ text: String, basePath: String? = nil, onOpenDocument: ((DocumentLink) -> Void)? = nil) {
        blocks = MarkdownBlock.parse(text)
        self.basePath = basePath
        self.onOpenDocument = onOpenDocument
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(blocks.indices, id: \.self) { index in
                block(blocks[index])
                    .padding(.top, spacing(before: index))
            }
        }
        .environment(\.openURL, OpenURLAction { url in
            // apollo://artifact/<id> opens the Artifacts sheet on that page.
            if let ref = ArtifactRef.parse(url.absoluteString) {
                artifact = ref
                return .handled
            }
            if let target = DocumentLink.parse(url.absoluteString, relativeTo: basePath) {
                // Pictures, videos, captions, archives and any other file the reader cannot show open the file sheet:
                // a preview (full size for pictures) and Save or Share with the original bytes and file name.
                if target.line == nil, !LocalFile.isReadableDocument(target.path) {
                    file = LocalFileLink(path: target.path)
                    return .handled
                }
                if let onOpenDocument { onOpenDocument(target) }
                else { document = DocumentPresentation(target: target, source: store.coreURLString) }
                return .handled
            }
            if let external = DocumentLink.externalURL(url.absoluteString) { return .systemAction(external) }
            return .discarded
        })
        .sheet(item: $document) { presentation in
            DocumentView(presentation: presentation)
        }
        .sheet(item: $file) { file in
            LocalFileSheet(path: file.path)
        }
        .sheet(item: $artifact) { ref in
            ArtifactsSheet(threadId: nil, initial: ref)
        }
    }

    @ViewBuilder private func block(_ block: MarkdownBlock) -> some View {
        switch block {
        case .paragraph(let text):
            prose(text)
        case .heading(let level, let text):
            Text(text)
                .font(headingFont(level))
                .foregroundStyle(Palette.primary)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
        case .item(let marker, let depth, let text):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                markerView(marker)
                    .frame(minWidth: listIndent, alignment: .trailing)
                prose(text)
            }
            .padding(.leading, CGFloat(depth) * listIndent)
        case .quote(let text):
            prose(text, color: Palette.secondary)
                .padding(.leading, 14)
                .overlay(alignment: .leading) {
                    Rectangle().fill(Palette.secondary.opacity(0.6)).frame(width: 1)
                }
        case .code(let language, let text):
            CodeBlock(text: text, title: language.isEmpty ? "Plain text" : language, truncates: basePath == nil, language: language)
        case .table(let header, let rows):
            MarkdownTable(header: header, rows: rows)
        case .rule:
            Hairline().padding(.vertical, 6)
        case .image(let alt, let path):
            LocalImageView(alt: alt, path: path)
        case .math(let latex):
            RichWebBlock(kind: .math, source: latex)
        case .diagram(let text):
            RichWebBlock(kind: .diagram, source: text)
        case .chart(let text):
            RichChartView(source: text)
        case .widget(let text):
            RichWebBlock(kind: .widget, source: text)
        }
    }

    private func prose(_ text: AttributedString, color: Color = Palette.primary) -> some View {
        Text(text)
            .font(.callout)
            .foregroundStyle(color)
            .lineSpacing(6)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private func markerView(_ marker: MarkdownBlock.Marker) -> some View {
        switch marker {
        case .bullet:
            Text("•").font(.callout.weight(.semibold)).foregroundStyle(Palette.secondary)
        case .number(let number):
            Text(number).font(.callout.monospacedDigit()).foregroundStyle(Palette.secondary)
        case .task(let done):
            Image(systemName: done ? "checkmark.square" : "square")
                .font(.callout)
                .foregroundStyle(Palette.secondary)
                .accessibilityLabel(done ? "Done" : "To do")
        }
    }

    private func spacing(before index: Int) -> CGFloat {
        guard index > 0 else { return 0 }
        if case .heading = blocks[index] { return 24 }
        if case .heading = blocks[index - 1] { return 8 }
        if case .item = blocks[index], case .item = blocks[index - 1] { return 6 }
        return 14
    }

    private func headingFont(_ level: Int) -> Font {
        switch level {
        case 1: .title2.weight(.semibold)
        case 2: .title3.weight(.semibold)
        case 3: .headline
        default: .subheadline.weight(.semibold)
        }
    }
}

/// A Markdown table that keeps its columns and scrolls sideways on a narrow screen: a semibold header, hairlines between
/// rows, no box. Every column gets an explicit width (its longest line, clamped), so a cell wraps at exactly the width it
/// is drawn at and each row is as tall as its tallest cell. (A horizontal scroll view proposes unbounded width; a cell
/// capped only by `maxWidth` was measured one line high but drawn wrapped, and the rows overlapped.)
private struct MarkdownTable: View {
    let header: [AttributedString]
    let rows: [[AttributedString]]
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    /// The width the table sits in; columns shrink toward it (never below the minimum) before the table scrolls.
    @State private var available: CGFloat = 0

    static let minColumn: CGFloat = 70
    static let maxColumn: CGFloat = 240
    private static let gap: CGFloat = 20

    var body: some View {
        let widths = Self.fit(Self.columnWidths(header: header, rows: rows), into: available)
        let total = widths.reduce(0, +) + Self.gap * CGFloat(max(widths.count - 1, 0))
        ScrollView(.horizontal, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 0) {
                line(header, widths: widths)
                    .font(.subheadline.weight(.semibold))
                    .padding(.bottom, 8)
                ForEach(rows.indices, id: \.self) { row in
                    Rectangle().fill(Palette.hairline).frame(width: total, height: 1)
                    line(rows[row], widths: widths)
                        .font(.subheadline)
                        .padding(.vertical, 9)
                }
            }
            .foregroundStyle(Palette.primary)
            .padding(.vertical, 4)
        }
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { available = $0 }
        .id(dynamicTypeSize)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Table, \(header.count) columns, \(rows.count) rows")
    }

    private func line(_ cells: [AttributedString], widths: [CGFloat]) -> some View {
        HStack(alignment: .top, spacing: Self.gap) {
            ForEach(widths.indices, id: \.self) { column in
                Text(column < cells.count ? cells[column] : AttributedString())
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(width: widths[column], alignment: .leading)
            }
        }
    }

    /// Natural widths scaled down to fit `available` when they overflow it, each column kept at least `minColumn`.
    static func fit(_ widths: [CGFloat], into available: CGFloat) -> [CGFloat] {
        let gaps = gap * CGFloat(max(widths.count - 1, 0))
        let natural = widths.reduce(0, +)
        guard available > 0, natural + gaps > available else { return widths }
        let scale = max(0, available - gaps) / natural
        return widths.map { max(minColumn, floor($0 * scale)) }
    }

    /// Each column's widest single line in the subheadline font (the header in semibold), clamped to 70…240 pt.
    static func columnWidths(header: [AttributedString], rows: [[AttributedString]]) -> [CGFloat] {
        let body = UIFont.preferredFont(forTextStyle: .subheadline)
        let bold = UIFont.systemFont(ofSize: body.pointSize, weight: .semibold)
        let count = max(header.count, rows.map(\.count).max() ?? 0)
        func width(_ text: AttributedString, _ font: UIFont) -> CGFloat {
            String(text.characters).split(whereSeparator: \.isNewline).map { line in
                ceil((String(line) as NSString).size(withAttributes: [.font: font]).width)
            }.max() ?? 0
        }
        return (0..<count).map { column in
            var widest = column < header.count ? width(header[column], bold) : 0
            for row in rows where column < row.count { widest = max(widest, width(row[column], body)) }
            // A little slack for bold or code runs inside a cell, which measure wider than plain text.
            return min(maxColumn, max(minColumn, widest + 4))
        }
    }
}

/// Monospaced text that scrolls sideways instead of wrapping; titled blocks carry a copy control.
struct CodeBlock: View {
    let text: String
    var title: String?
    /// Tool output reads one size smaller than code in an answer.
    var compact = false
    /// Prose-like details (a provider's error body) wrap instead of scrolling sideways.
    var wraps = false
    /// Document readers show the full bounded file; chat tool output keeps its layout limit.
    var truncates = true
    /// Only Markdown fences provide a language; arbitrary tool output is never guessed.
    var language: String?

    /// Long tool output is bounded for layout; the full text stays in the core's event log.
    private static let displayLimit = 16_000

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let title {
                HStack(spacing: 0) {
                    Text(title)
                        .font(.caption.monospaced().weight(.medium))
                        .foregroundStyle(Palette.secondary)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    CopyButton(text: text, label: "Copy \(title)")
                }
                .padding(.leading, 12)
                .background(Color.white.opacity(0.02))
                Hairline()
            }
            if wraps {
                styled(Text(highlighted))
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                ScrollView(.horizontal, showsIndicators: true) {
                    styled(Text(highlighted))
                        .fixedSize(horizontal: true, vertical: true)
                }
            }
        }
        .background(Palette.inset, in: .rect(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Palette.hairline, lineWidth: 1))
        .clipShape(.rect(cornerRadius: 10))
    }

    private func styled(_ text: Text) -> some View {
        text
            .font(compact ? .footnote.monospaced() : .subheadline.monospaced())
            .foregroundStyle(Palette.primary)
            .textSelection(.enabled)
            .padding(12)
    }

    private var highlighted: AttributedString {
        var result = AttributedString()
        for token in CodeSyntax.tokens(displayed, language: language) {
            var part = AttributedString(token.text)
            switch token.kind {
            case .plain: part.foregroundColor = Palette.primary
            case .keyword: part.foregroundColor = Palette.lilac
            case .string: part.foregroundColor = Palette.added
            case .comment: part.foregroundColor = Palette.secondary
            case .number: part.foregroundColor = Palette.approval
            }
            result.append(part)
        }
        return result
    }

    /// Tabs expand to 4-column stops; proportional tab stops misalign monospaced output such as numbered file lines.
    private var displayed: String {
        let expanded = Self.expandTabs(text)
        guard truncates, expanded.count > Self.displayLimit else { return expanded }
        return String(expanded.prefix(Self.displayLimit)) + "\n… \(expanded.count - Self.displayLimit) more characters"
    }

    private static func expandTabs(_ text: String) -> String {
        guard text.contains("\t") else { return text }
        var result = ""
        result.reserveCapacity(text.utf8.count)
        var column = 0
        for character in text {
            if character == "\t" {
                let width = 4 - column % 4
                result.append(String(repeating: " ", count: width))
                column += width
            } else {
                result.append(character)
                column = character.isNewline ? 0 : column + 1
            }
        }
        return result
    }
}
