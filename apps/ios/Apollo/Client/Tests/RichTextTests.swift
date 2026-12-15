import Foundation
import Testing
@testable import Apollo

struct RichTextTests {
    @Test func chartJsonIsCheckedLikeTheWeb() throws {
        let bar = try ChartSpec.parse(#"{"type":"bar","title":"Scores","unit":"%","labels":["A","B"],"series":[{"name":"Fix","values":[83,85]},{"name":"Explain","values":[80,82.5]}]}"#).get()
        #expect(bar.kind == .bar && bar.title == "Scores" && bar.unit == "%")
        #expect(bar.series.map(\.name) == ["Fix", "Explain"] && bar.series[1].values == [80, 82.5])
        let pie = try ChartSpec.parse(#"{"type":"pie","labels":["Core","Web"],"values":[676,503]}"#).get()
        #expect(pie.kind == .pie && pie.series.count == 1 && pie.series[0].values == [676, 503])
        #expect(try ChartSpec.parse(#"{"labels":["x"],"values":[1]}"#).get().kind == .bar, "type defaults to bar")
        let failures: [(String, String)] = [
            ("{nope", "the block is not valid JSON"),
            ("[1]", "expected an object"),
            (#"{"type":"radar","labels":["a"],"values":[1]}"#, "type must be bar, line or pie"),
            (#"{"labels":[],"values":[]}"#, "labels must be 1–200 items"),
            (#"{"labels":["a","b"],"series":[{"values":[1]}]}"#, "each series needs one finite number per label"),
            (#"{"labels":["a"],"values":[true]}"#, "each series needs one finite number per label"),
            (#"{"labels":["a"],"values":["1"]}"#, "each series needs one finite number per label"),
            (#"{"type":"pie","labels":["a","b"],"values":[3,-1]}"#, "a pie takes one series of non-negative numbers"),
        ]
        for (json, message) in failures {
            #expect(throws: ChartError(message)) { try ChartSpec.parse(json).get() }
        }
    }

    @Test func fileChipsNameTheFileAndLine() {
        func label(_ text: String, _ href: String, _ path: String) -> String? {
            FileChip.label(text: text, href: href, path: path)?.replacingOccurrences(of: "\u{00A0}", with: " ")
        }
        #expect(FileChip.lineHint("/a/Row.tsx:973") == "L973")
        #expect(FileChip.lineHint("/a/Row.tsx:973:5") == "L973")
        #expect(FileChip.lineHint("/a/Row.tsx#L10-L20") == "L10–20")
        #expect(FileChip.lineHint(#"D:\Projects\x.ts"#) == nil)
        #expect(label("SidebarThreadRow.tsx", "/src/SidebarThreadRow.tsx:973", "/src/SidebarThreadRow.tsx") == "SidebarThreadRow.tsx · L973")
        #expect(label("/src/agent.ts", "/src/agent.ts", "/src/agent.ts") == "agent.ts", "a path as text shows its name")
        #expect(label("agent.ts", "/src/agent.ts", "/src/agent.ts") == "agent.ts")
        #expect(label("the review", "/docs/review.md", "/docs/review.md") == nil, "prose stays a link")
        #expect(label("this line", "/src/a.ts#L5", "/src/a.ts") == "this line · L5")
    }

    @Test func inlineMathBecomesUnicodeAndUnknownCommandsStayAsWritten() {
        #expect(InlineMath.unicode("E = mc^2") == "E = mc²")
        #expect(InlineMath.unicode(#"\frac{1}{3}"#) == "1/3")
        #expect(InlineMath.unicode(#"\frac{a+b}{2}"#) == "(a+b)/2")
        #expect(InlineMath.unicode(#"\alpha \le \beta \times 2"#) == "α ≤ β × 2")
        #expect(InlineMath.unicode("x_{i}^{2}") == "xᵢ²")
        #expect(InlineMath.unicode(#"\sqrt{x+1}"#) == "√(x+1)")
        #expect(InlineMath.unicode(#"\text{rate} = \Delta y"#) == "rate = Δ y")
        #expect(InlineMath.unicode("e^{q}") == "e^q", "no superscript q: kept readable")
        #expect(InlineMath.unicode(#"\weird{x}"#) == #"\weirdx"#)
    }

    @Test func inlineMathSpansSkipMoneyAndCode() {
        #expect(InlineMath.extract("costs $5 or $10").spans.isEmpty)
        #expect(InlineMath.extract(#"`\(x\)` and ``$$y$$``"#).spans.isEmpty)
        let found = InlineMath.extract(#"Energy \(E = mc^2\) and $$a_1$$."#)
        #expect(found.spans == ["E = mc^2", "a_1"])
        #expect(found.text == "Energy \u{E000}0\u{E001} and \u{E000}1\u{E001}.")
    }

    @Test func parserMakesRichBlocksOnlyForFinishedBlocks() {
        #expect(MarkdownBlock.parse("$$\n\\int_0^1 x\\,dx\n$$") == [.math("\\int_0^1 x\\,dx")])
        #expect(MarkdownBlock.parse("\\[\n\\frac12\n\\]") == [.math("\\frac12")])
        #expect(MarkdownBlock.parse("$$x^2$$") == [.math("x^2")])
        #expect(MarkdownBlock.parse("$$\nx^2") == [.code(language: "math", text: "x^2")], "still streaming")
        #expect(MarkdownBlock.parse("```chart\n{\"values\":[1],\"labels\":[\"a\"]}\n```") == [.chart("{\"values\":[1],\"labels\":[\"a\"]}")])
        #expect(MarkdownBlock.parse("```mermaid\nflowchart LR\n  A --> B\n```") == [.diagram("flowchart LR\n  A --> B")])
        #expect(MarkdownBlock.parse("```mermaid\nflowchart LR") == [.code(language: "mermaid", text: "flowchart LR")], "still streaming")
        #expect(MarkdownBlock.parse("```json\n{}\n```") == [.code(language: "json", text: "{}")])
        #expect(MarkdownBlock.parse("```widget\n<b>hi</b>\n```") == [.widget("<b>hi</b>")])
        #expect(MarkdownBlock.parse("```widget\n<b>hi") == [.code(language: "widget", text: "<b>hi")], "still streaming")
    }

    @Test func inlineTextCarriesMathAndChips() {
        guard case .paragraph(let math)? = MarkdownBlock.parse(#"Einstein: \(E = mc^2\). It costs $5 or $10."#).first else { Issue.record("no paragraph"); return }
        #expect(String(math.characters) == "Einstein: E = mc². It costs $5 or $10.")
        guard case .paragraph(let chips)? = MarkdownBlock.parse("See [rich.tsx](/src/views/rich.tsx:84) and [the guide](/docs/guide.md).").first else { Issue.record("no paragraph"); return }
        #expect(String(chips.characters).replacingOccurrences(of: "\u{00A0}", with: " ") == "See  rich.tsx · L84  and the guide.")
        let links = chips.runs.compactMap(\.link)
        #expect(links.count == 2 && links[0].absoluteString == "/src/views/rich.tsx:84", "the chip still opens its file")
    }
}
