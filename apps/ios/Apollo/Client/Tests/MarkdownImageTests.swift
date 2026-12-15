import Foundation
import Testing
@testable import Apollo

struct MarkdownSpaceSafeLinkTests {
    @Test func wrapsAbsoluteLocalDestinationsWithSpaces() {
        #expect(MarkdownBlock.spaceSafeLinks("![B](/Volumes/Samsung SSD/Projects/Pompeii/captures/lvlcrop_ZZ_LB.png)")
            == "![B](</Volumes/Samsung SSD/Projects/Pompeii/captures/lvlcrop_ZZ_LB.png>)")
        #expect(MarkdownBlock.spaceSafeLinks("See [file](/Volumes/Samsung SSD/x.md) and [home](~/My Notes/a.md).")
            == "See [file](</Volumes/Samsung SSD/x.md>) and [home](<~/My Notes/a.md>).")
        #expect(MarkdownBlock.spaceSafeLinks(#"[w](C:\Users\Alex Dev\Plan.md) [v](D:/My Files/a.png)"#)
            == #"[w](<C:\Users\Alex Dev\Plan.md>) [v](<D:/My Files/a.png>)"#)
    }

    @Test func leavesCodeWrappedRemoteAndUnspacedDestinationsAlone() {
        for source in [
            "`[file](/Volumes/Samsung SSD/x.md)`",
            "``a ` [file](/Volumes/Samsung SSD/x.md)``",
            "```\n![B](/Volumes/Samsung SSD/a.png)\n```",
            "~~~md\n[file](/Volumes/Samsung SSD/x.md)\n~~~",
            "[file](</Volumes/Samsung SSD/x.md>)",
            "[site](https://example.test/a b)",
            "![remote](https://example.test/my image.png)",
            "[file](/tmp/plain.md)",
            "[file](relative path/x.md)",
            #"[file](/Volumes/Samsung SSD/x.md "Title")"#,
            "[file](/Volumes/Samsung SSD/x(1).md)",
            "[file]( /Volumes/Samsung SSD/x.md )",
            "plain text with ] (parens) and /paths with spaces",
        ] {
            #expect(MarkdownBlock.spaceSafeLinks(source) == source, "\(source)")
        }
        // Only prose outside the fence changes.
        #expect(MarkdownBlock.spaceSafeLinks("[a](/A B/x.md)\n```\n[b](/A B/y.md)\n```\n[c](/A B/z.md)")
            == "[a](</A B/x.md>)\n```\n[b](/A B/y.md)\n```\n[c](</A B/z.md>)")
        #expect(MarkdownBlock.spaceSafeLinks("`[a](/A B/x.md)` [b](/A B/y.md)") == "`[a](/A B/x.md)` [b](</A B/y.md>)")
    }

    @Test func spacedLocalLinksBecomeDocumentLinks() {
        for (markdown, label, path) in [
            ("[file](/Volumes/Samsung SSD/x.md)", "file", "/Volumes/Samsung SSD/x.md"),
            (#"[w](C:\Users\Alex Dev\Plan.md)"#, "w", #"C:\Users\Alex Dev\Plan.md"#),
        ] {
            let text = MarkdownBlock.inline(markdown)
            let links = text.runs.compactMap(\.link)
            #expect(String(text.characters) == label, "\(markdown)")
            #expect(links.count == 1)
            #expect(links.first.flatMap { DocumentLink.parse($0.absoluteString) }?.path == path)
        }
        guard case .paragraph(let text)? = MarkdownBlock.parse("Open [file](/Volumes/Samsung SSD/x.md) now").first else {
            Issue.record("expected a paragraph")
            return
        }
        #expect(String(text.characters) == "Open file now")
    }
}

struct MarkdownLocalImageTests {
    @Test func boldParagraphSplitsAroundImagesInOrder() {
        let blocks = MarkdownBlock.parse("**Before** the crop ![B](/Volumes/Samsung SSD/Projects/Pompeii/captures/lvlcrop_ZZ_LB.png) and after `![x](/a b.png)`\n![C](/tmp/c.JPG)")
        guard blocks.count == 4, case .paragraph(let before) = blocks[0], case .image(let alt, let path) = blocks[1],
              case .paragraph(let after) = blocks[2], case .image("C", "/tmp/c.JPG") = blocks[3] else {
            Issue.record("unexpected blocks: \(blocks)")
            return
        }
        #expect(String(before.characters) == "Before the crop")
        #expect(before.runs.contains { $0.inlinePresentationIntent?.contains(.stronglyEmphasized) == true })
        #expect(alt == "B" && path == "/Volumes/Samsung SSD/Projects/Pompeii/captures/lvlcrop_ZZ_LB.png")
        #expect(String(after.characters) == "and after ![x](/a b.png)")
        #expect(MarkdownBlock.segments("![C](/tmp/c.JPG)") == [.image(alt: "C", path: "/tmp/c.JPG")])
        #expect(MarkdownBlock.segments("a ![one](/x/1.png)![two](</x/2 two.webp>) b") == [
            .text("a"), .image(alt: "one", path: "/x/1.png"), .image(alt: "two", path: "/x/2 two.webp"), .text("b"),
        ])
    }

    @Test func onlyLocalRasterImagesBecomeBlocks() {
        for source in [
            "![remote](https://example.test/a.png)", "![svg](/tmp/logo.svg)", "![doc](/tmp/a b.md)",
            "![rel](images/a.png)", "![net](//evil.test/a.png)", "`![code](/tmp/a.png)`", #"\![escaped](/tmp/a.png)"#,
        ] {
            #expect(MarkdownBlock.segments(source).allSatisfy { if case .text = $0 { true } else { false } }, "\(source)")
        }
        #expect(MarkdownBlock.segments("![home](~/Shots/a b.gif)") == [.image(alt: "home", path: "~/Shots/a b.gif")])
        #expect(MarkdownBlock.segments(#"![win](C:\Shots\a b.jpeg)"#) == [.image(alt: "win", path: #"C:\Shots\a b.jpeg"#)])
        // A remote image stays inline as a tappable link to itself; nothing is fetched.
        let remote = MarkdownBlock.inline("![remote](https://example.test/a.png)")
        #expect(remote.runs.compactMap(\.link).map(\.absoluteString) == ["https://example.test/a.png"])
    }

    @Test func listItemsKeepTheirTextAndFollowWithImages() {
        let blocks = MarkdownBlock.parse("- **Left** ![L](/Volumes/Samsung SSD/l.png)\n- ![R](/Volumes/Samsung SSD/r.png)")
        guard blocks.count == 4, case .item(.bullet, 0, let first) = blocks[0], case .image("L", "/Volumes/Samsung SSD/l.png") = blocks[1],
              case .item(.bullet, 0, let second) = blocks[2], case .image("R", "/Volumes/Samsung SSD/r.png") = blocks[3] else {
            Issue.record("unexpected blocks: \(blocks)")
            return
        }
        #expect(String(first.characters) == "Left")
        #expect(second.characters.isEmpty)
    }
}

private actor ChunkFixture {
    let bytes: Data
    var offsets: [Int] = []
    init(_ bytes: Data) { self.bytes = bytes }
    func chunk(_ offset: Int) -> LocalImageFile.Chunk {
        offsets.append(offset)
        let end = min(bytes.count, offset + LocalImageFile.chunkBytes)
        return LocalImageFile.Chunk(dataBase64: bytes[offset..<end].base64EncodedString())
    }
}

struct LocalImageReadTests {
    @Test func readsChunksInOrderUntilTheReportedSize() async throws {
        let bytes = Data((0..<(LocalImageFile.chunkBytes * 2 + 17)).map { UInt8($0 % 251) })
        let fixture = ChunkFixture(bytes)
        let info = LocalImageFile.Info(size: bytes.count, mimeType: "image/png", modifiedAt: 1_729_000_000_123.456)
        let data = try await LocalImageFile.read(info) { await fixture.chunk($0) }
        #expect(data == bytes)
        #expect(await fixture.offsets == [0, LocalImageFile.chunkBytes, LocalImageFile.chunkBytes * 2])
    }

    @Test func refusesWrongSizesTypesAndOversizedFiles() async {
        let bytes = Data(repeating: 7, count: 100)
        let fixture = ChunkFixture(bytes)
        await #expect(throws: LocalImageFile.Failure.sizeMismatch) {
            _ = try await LocalImageFile.read(.init(size: 50, mimeType: "image/png", modifiedAt: 1)) { await fixture.chunk($0) }
        }
        await #expect(throws: LocalImageFile.Failure.notImage) {
            _ = try await LocalImageFile.read(.init(size: 100, mimeType: "video/mp4", modifiedAt: 1)) { await fixture.chunk($0) }
        }
        await #expect(throws: LocalImageFile.Failure.tooLarge) {
            _ = try await LocalImageFile.read(.init(size: LocalImageFile.maxBytes + 1, mimeType: "image/png", modifiedAt: 1)) { await fixture.chunk($0) }
        }
        await #expect(throws: LocalImageFile.Failure.sizeMismatch) {
            _ = try await LocalImageFile.read(.init(size: 100, mimeType: "image/png", modifiedAt: 1)) { _ in LocalImageFile.Chunk(dataBase64: "") }
        }
        let decoded = try? JSONDecoder().decode(LocalImageFile.Info.self, from: Data(#"{"size":3,"mimeType":"image/webp","modifiedAt":1729000000123.456}"#.utf8))
        #expect(decoded == LocalImageFile.Info(size: 3, mimeType: "image/webp", modifiedAt: 1_729_000_000_123.456))
        for path in ["/a.png", "/a.JPG", "/a.jpeg", "/a.gif", "/a.webp", "/a.svg", "/a.mp4", "/a"] {
            #expect(MarkdownBlock.isImagePath(path) == LocalImageFile.isImagePath(path), "\(path)")
        }
    }
}
