import Foundation
import Testing
@testable import Apollo

private actor ChunkLog {
    var offsets: [Int] = []
    func record(_ offset: Int) { offsets.append(offset) }
}

private func scratch() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("apollo-local-file-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
}

private func info(_ name: String, size: Int, mimeType: String = "video/mp4") -> LocalFile.Info {
    LocalFile.Info(path: "/Users/alex/HandyMouse/exports/\(name)", name: name, size: size, mimeType: mimeType, modifiedAt: 1_761_181_993_123.5, host: "Studio-Mac.local")
}

struct LocalFileTests {
    @Test func downloadsEveryByteInOrderUnderTheServersName() async throws {
        let bytes = Data((0..<(2 * LocalFile.chunkBytes + 4097)).map { UInt8(truncatingIfNeeded: $0 &* 7 &+ ($0 >> 9)) })
        let dir = try scratch()
        defer { try? FileManager.default.removeItem(at: dir) }
        let log = ChunkLog()
        let url = try await LocalFile.download(info("monitor-hz-mac-full.mp4", size: bytes.count), into: dir) { offset in
            await log.record(offset)
            return LocalFile.Chunk(dataBase64: bytes.subdata(in: offset..<min(offset + LocalFile.chunkBytes, bytes.count)).base64EncodedString())
        }
        #expect(url.lastPathComponent == "monitor-hz-mac-full.mp4")
        #expect(try Data(contentsOf: url) == bytes)
        #expect(await log.offsets == [0, LocalFile.chunkBytes, 2 * LocalFile.chunkBytes])
        // A second download of the same name gets its own folder, never replacing the first.
        let again = try await LocalFile.download(info("monitor-hz-mac-full.mp4", size: 1), into: dir) { _ in LocalFile.Chunk(dataBase64: "QQ==") }
        #expect(again != url && again.lastPathComponent == url.lastPathComponent)
        #expect(try Data(contentsOf: url) == bytes)
    }

    @Test func aShortOrOverlongChunkFailsAndLeavesNoPartialFile() async throws {
        let dir = try scratch()
        defer { try? FileManager.default.removeItem(at: dir) }
        for reply in ["", "!!notbase64", Data(count: 5).base64EncodedString()] {
            await #expect(throws: LocalFile.Failure.sizeMismatch) {
                _ = try await LocalFile.download(info("cover.png", size: 4, mimeType: "image/png"), into: dir) { _ in LocalFile.Chunk(dataBase64: reply) }
            }
        }
        await #expect(throws: LocalFile.Failure.tooLarge) {
            _ = try await LocalFile.download(info("huge.mov", size: LocalFile.maxBytes + 1), into: dir) { _ in LocalFile.Chunk(dataBase64: "") }
        }
        #expect(try FileManager.default.contentsOfDirectory(atPath: dir.path).isEmpty)
    }

    @Test func emptyFilesDownloadWithoutAnyChunk() async throws {
        let dir = try scratch()
        defer { try? FileManager.default.removeItem(at: dir) }
        let url = try await LocalFile.download(info("empty.srt", size: 0, mimeType: "application/x-subrip"), into: dir) { _ in
            Issue.record("no chunk for an empty file"); return LocalFile.Chunk(dataBase64: "")
        }
        #expect(try Data(contentsOf: url).isEmpty)
    }

    @Test func linksTheReaderCannotShowDownloadInstead() {
        for path in ["/x/monitor-hz-mac.mp4", "/x/captions.srt", "/x/cover.PNG", "/x/a.zip", "C:\\x\\b.mov"] {
            #expect(!LocalFile.isReadableDocument(path), "\(path)")
        }
        for path in ["/x/notes.md", "/x/description.txt", "/x/README", "/x/data.json"] {
            #expect(LocalFile.isReadableDocument(path), "\(path)")
        }
    }

    @Test func serverNamesAreMadeSafeButKeepTheirExtension() {
        #expect(LocalFile.safeName("monitor-hz-mac-full-captions.srt") == "monitor-hz-mac-full-captions.srt")
        #expect(LocalFile.safeName("../etc/passwd") == "..-etc-passwd")
        #expect(LocalFile.safeName("a\u{0}b\nc.png") == "abc.png")
        #expect(LocalFile.safeName("..") == "download")
        #expect(LocalFile.safeName("  ") == "download")
    }
}
