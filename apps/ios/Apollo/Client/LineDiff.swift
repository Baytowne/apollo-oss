import Foundation

struct DiffLine: Hashable, Sendable {
    enum Op: Sendable {
        case same
        case added
        case removed
        /// A folded run of unchanged lines; `text` says how many.
        case skipped
    }

    let op: Op
    let text: String
}

/// Line diffs over the standard library's Myers difference.
enum LineDiff {
    static func diff(old: String, new: String) -> [DiffLine] {
        let a = lines(old)
        let b = lines(new)
        var removed = Set<Int>()
        var inserted = Set<Int>()
        for change in b.difference(from: a) {
            switch change {
            case .remove(let offset, _, _): removed.insert(offset)
            case .insert(let offset, _, _): inserted.insert(offset)
            }
        }
        var out: [DiffLine] = []
        out.reserveCapacity(max(a.count, b.count))
        var i = 0
        var j = 0
        while i < a.count || j < b.count {
            if i < a.count, removed.contains(i) {
                out.append(DiffLine(op: .removed, text: String(a[i])))
                i += 1
            } else if j < b.count, inserted.contains(j) {
                out.append(DiffLine(op: .added, text: String(b[j])))
                j += 1
            } else if i < a.count, j < b.count {
                out.append(DiffLine(op: .same, text: String(b[j])))
                i += 1
                j += 1
            } else {
                break
            }
        }
        return out
    }

    /// Keeps `context` unchanged lines around each change and folds longer unchanged runs.
    static func hunks(_ lines: [DiffLine], context: Int = 3) -> [DiffLine] {
        let changed = lines.indices.filter { lines[$0].op != .same }
        guard !changed.isEmpty else { return [] }
        var keep = Set<Int>()
        for index in changed {
            for k in max(0, index - context)...min(lines.count - 1, index + context) { keep.insert(k) }
        }
        var out: [DiffLine] = []
        var skipped = 0
        func flush() {
            guard skipped > 0 else { return }
            out.append(DiffLine(op: .skipped, text: skipped == 1 ? "1 unchanged line" : "\(skipped) unchanged lines"))
            skipped = 0
        }
        for index in lines.indices {
            if keep.contains(index) {
                flush()
                out.append(lines[index])
            } else {
                skipped += 1
            }
        }
        flush()
        return out
    }

    static func counts(_ lines: [DiffLine]) -> (added: Int, removed: Int) {
        lines.reduce(into: (0, 0)) { total, line in
            if line.op == .added { total.0 += 1 } else if line.op == .removed { total.1 += 1 }
        }
    }

    /// Splits on every newline grapheme, CRLF included.
    private static func lines(_ text: String) -> [Substring] {
        text.isEmpty ? [] : text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
    }
}
