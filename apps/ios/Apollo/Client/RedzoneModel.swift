import Foundation

// Redzone: what the core's `redzone/feed` returns and which agent is on the main screen. The same rules as the web
// client's redzoneModel.ts, pure so the cut order can be tested without a screen.

struct RedzonePicture: Decodable, Identifiable, Equatable, Sendable {
    let id: String
    let agentId: String
    let agentName: String
    let caption: String
    let name: String
    let at: String
    let attachment: AttachmentInfo?
    let path: String?
}

struct RedzoneLine: Decodable, Equatable, Sendable {
    let kind: String
    let text: String
}

struct RedzoneContent: Decodable, Equatable, Sendable {
    let id: String
    let kind: String
    let caption: String
    let picture: RedzonePicture?
    let heading: String?
    let lines: [RedzoneLine]?
}

struct RedzoneAgent: Decodable, Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    let title: String
    let status: String
    let activity: String
    let needs: String?
    let done: Int?
    let total: Int?
    let startedAt: String
    let endedAt: String?
    let content: RedzoneContent?

    var isLive: Bool { ["running", "waiting", "paused", "blocked"].contains(status) }
    var statusLabel: String {
        switch status {
        case "running": "Working"
        case "waiting": "Needs you"
        case "paused": "Paused"
        case "blocked": "Blocked"
        case "failed": "Failed"
        case "done": "Finished"
        case "stopped": "Stopped"
        default: "Idle"
        }
    }
    var steps: String? { total.map { "\(done ?? 0)/\($0)" } }
    /// A message would only repeat the activity line, so its tile is text alone.
    var hasPreview: Bool { content?.picture != nil || !(content?.lines ?? []).isEmpty }
}

struct RedzoneFeedReply: Decodable, Sendable {
    let version: Int
    let unchanged: Bool?
    let agents: [RedzoneAgent]?
    let highlights: [RedzonePicture]?
}

func redzoneCounts(_ agents: [RedzoneAgent]) -> String {
    func count(_ status: String) -> Int { agents.filter { $0.status == status }.count }
    var parts = ["\(agents.filter(\.isLive).count) live"]
    if count("waiting") > 0 { parts.append("\(count("waiting")) \(count("waiting") == 1 ? "needs" : "need") you") }
    if count("failed") > 0 { parts.append("\(count("failed")) failed") }
    if count("done") > 0 { parts.append("\(count("done")) done") }
    return parts.joined(separator: " · ")
}

enum RedzoneMoment: String, Equatable, Sendable {
    case needs, failed, done

    var title: String {
        switch self {
        case .needs: "NEEDS YOU"
        case .failed: "FAILED"
        case .done: "FINISHED"
        }
    }
}

enum RedzoneCut: Int, Equatable, Sendable {
    case needs, failed, picture, done, update

    var moment: RedzoneMoment? {
        switch self {
        case .needs: .needs
        case .failed: .failed
        case .done: .done
        case .picture, .update: nil
        }
    }
}

struct RedzoneDirector: Equatable, Sendable {
    struct Seen: Equatable, Sendable {
        var status: String
        var contentId: String?
        var pictureId: String?

        init(_ agent: RedzoneAgent) {
            status = agent.status
            contentId = agent.content?.id
            pictureId = agent.content?.kind == "picture" ? agent.content?.id : nil
        }
    }

    struct Queued: Equatable, Sendable {
        var agentId: String
        var kind: RedzoneCut
        var seq: Int
    }

    static let hold: TimeInterval = 10

    private(set) var mainId: String?
    private(set) var pinned = false
    private(set) var queue: [Queued] = []
    private(set) var holdUntil = Date.distantPast
    private(set) var seen: [String: Seen] = [:]
    private(set) var seq = 0
    /// Agents with something new since the last look; their tiles flash once.
    private(set) var fresh: Set<String> = []
    private(set) var moment: (kind: RedzoneMoment, key: Int)?
    /// Moves on every cut, so the screen plays its wipe.
    private(set) var cut = 0

    static func == (a: Self, b: Self) -> Bool {
        a.mainId == b.mainId && a.pinned == b.pinned && a.queue == b.queue && a.holdUntil == b.holdUntil && a.seen == b.seen
            && a.seq == b.seq && a.fresh == b.fresh && a.moment?.key == b.moment?.key && a.cut == b.cut
    }

    private func event(_ before: Seen?, _ agent: RedzoneAgent) -> RedzoneCut? {
        let now = Seen(agent)
        guard let before else {
            return agent.status == "waiting" ? .needs : agent.status == "failed" ? .failed : now.pictureId != nil ? .picture : .update
        }
        if now.status != before.status {
            if now.status == "waiting" { return .needs }
            if now.status == "failed" { return .failed }
            if now.status == "done" { return .done }
        }
        if let picture = now.pictureId, picture != before.pictureId { return .picture }
        return now.contentId != before.contentId ? .update : nil
    }

    /// Who opens the broadcast: someone waiting on the owner, otherwise a picture, otherwise the top of the list.
    private func opening(_ agents: [RedzoneAgent]) -> String? {
        (agents.first { $0.status == "waiting" }
            ?? agents.first { $0.status == "running" && $0.content?.kind == "picture" }
            ?? agents.first { $0.content?.kind == "picture" }
            ?? agents.first)?.id
    }

    private mutating func cut(to agentId: String, kind: RedzoneCut?, now: Date) {
        mainId = agentId
        holdUntil = now.addingTimeInterval(Self.hold)
        queue.removeAll { $0.agentId == agentId }
        fresh.remove(agentId)
        cut += 1
        seq += 1
        if let moment = kind?.moment { self.moment = (moment, seq) }
    }

    /// Takes a new feed in: notes what changed and cuts at once only for something that needs the owner.
    mutating func observe(_ agents: [RedzoneAgent], now: Date) {
        let first = mainId == nil
        let before = seen
        seen = Dictionary(uniqueKeysWithValues: agents.map { ($0.id, Seen($0)) })
        let here = Set(agents.map(\.id))
        queue.removeAll { !here.contains($0.agentId) }
        fresh.formIntersection(here)
        if mainId == nil || !here.contains(mainId!) {
            mainId = opening(agents)
            pinned = false
            holdUntil = now.addingTimeInterval(Self.hold)
            cut += 1
        }
        if first { return }
        for agent in agents {
            guard let kind = event(before[agent.id], agent) else { continue }
            if agent.id == mainId {
                // Steady updates on screen must not hold it there for ever; only a picture or a big moment earns more time.
                if !pinned && kind != .update { holdUntil = now.addingTimeInterval(Self.hold) }
                if let moment = kind.moment {
                    seq += 1
                    self.moment = (moment, seq)
                }
                continue
            }
            if kind == .needs && !pinned {
                cut(to: agent.id, kind: .needs, now: now)
                continue
            }
            let queued = queue.first { $0.agentId == agent.id }
            let stronger = queued.map { $0.kind.rawValue <= kind.rawValue ? $0.kind : kind } ?? kind
            seq += 1
            fresh.insert(agent.id)
            queue.removeAll { $0.agentId == agent.id }
            queue.append(Queued(agentId: agent.id, kind: stronger, seq: seq))
        }
    }

    /// Once the hold is over, cuts to the strongest thing waiting, newest first.
    mutating func tick(now: Date) {
        guard !pinned, now >= holdUntil else { return }
        guard let best = queue.min(by: { ($0.kind.rawValue, -$0.seq) < ($1.kind.rawValue, -$1.seq) }) else { return }
        cut(to: best.agentId, kind: best.kind, now: now)
    }

    mutating func pin(_ agentId: String, now: Date) {
        cut(to: agentId, kind: nil, now: now)
        pinned = true
    }

    mutating func togglePin(now: Date) {
        if pinned {
            pinned = false
            holdUntil = now.addingTimeInterval(1.5)
        } else {
            pinned = true
        }
    }

    /// A swipe on the main screen moves to the next or previous agent and pins it.
    mutating func swipe(_ agents: [RedzoneAgent], by step: Int, now: Date) {
        guard agents.count > 1 else { return }
        let at = agents.firstIndex { $0.id == mainId } ?? 0
        pin(agents[(at + step + agents.count) % agents.count].id, now: now)
    }

    mutating func clearMoment() { moment = nil }
}
