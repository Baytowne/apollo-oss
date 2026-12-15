import Foundation

/// One owner-assigned model role (`settings.modelRoles_v1`). Subagents can only run on roles that have a model.
struct ModelRole: Codable, Equatable, Identifiable, Sendable {
    var name: String
    var description: String
    var model: String?
    var thinking: ThinkingLevel
    /// Tried in order when the role's model fails before answering; empty means none.
    var fallbacks: [ModelFallback] = []

    var id: String { name }

    enum CodingKeys: String, CodingKey { case name, description, model, thinking, fallbacks }

    init(name: String, description: String, model: String? = nil, thinking: ThinkingLevel = .auto) {
        self.name = name; self.description = description; self.model = model; self.thinking = thinking
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        description = try c.decodeIfPresent(String.self, forKey: .description) ?? ""
        model = try c.decodeIfPresent(String.self, forKey: .model)
        thinking = try c.decodeIfPresent(ThinkingLevel.self, forKey: .thinking) ?? .auto
        fallbacks = try c.decodeIfPresent([ModelFallback].self, forKey: .fallbacks) ?? []
    }

    /// Always writes `model` (null when not set), as the core's validator expects.
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(name, forKey: .name)
        try c.encode(description, forKey: .description)
        try c.encode(model, forKey: .model)
        try c.encode(thinking, forKey: .thinking)
        // Sent back whole, so an edit made here never drops fallbacks set elsewhere.
        if !fallbacks.isEmpty { try c.encode(fallbacks, forKey: .fallbacks) }
    }

    /// Picks a model; an effort the new model does not offer goes back to auto. Fallbacks stay minus the new model;
    /// clearing the model clears them (web `withModel`).
    mutating func choose(model next: String?, models: [ModelInfo]) {
        model = next
        fallbacks = next.map { m in fallbacks.filter { $0.model != m } } ?? []
        if !effortChoices(model: next, models: models).contains(thinking) { thinking = .auto }
    }
}

/// `settings/get` and `settings/update`, reduced to the roles. `modelRoles_v1` is absent on older cores.
struct ModelRolesSnapshot: Decodable, Sendable {
    struct Settings: Decodable, Sendable { let modelRoles_v1: [ModelRole]? }
    let settings: Settings
}

enum ModelRoles {
    static let maxRoles = 24
    static let maxDescription = 200

    /// Why `name` cannot be a new role's name, or nil. Same rules as the core: ^[a-z][a-z0-9_]{0,31}$, unique.
    static func nameProblem(_ name: String, existing: [ModelRole]) -> String? {
        let scalars = Array(name.unicodeScalars)
        let lower = { (s: Unicode.Scalar) in s.value >= 97 && s.value <= 122 }
        let digit = { (s: Unicode.Scalar) in s.value >= 48 && s.value <= 57 }
        guard let first = scalars.first, lower(first), scalars.count <= 32,
              scalars.allSatisfy({ lower($0) || digit($0) || $0 == "_" })
        else { return "Use 1–32 characters: lowercase letters, digits and underscores, starting with a letter." }
        if existing.contains(where: { $0.name == name }) { return "A role named \(name) already exists." }
        if existing.count >= maxRoles { return "At most \(maxRoles) roles." }
        return nil
    }

    static func descriptionProblem(_ text: String) -> String? {
        text.count > maxDescription ? "Keep the description to \(maxDescription) characters." : nil
    }

    /// The `settings/update` params that replace the whole list.
    static func patch(_ roles: [ModelRole]) throws -> [String: JSONValue] {
        let data = try JSONEncoder().encode(roles)
        return ["patch": .object(["modelRoles_v1": try JSONDecoder().decode(JSONValue.self, from: data)])]
    }
}

extension ApolloStore {
    /// The roles the core has now; nil when it predates model roles.
    func loadModelRoles() async throws -> [ModelRole]? {
        let current: ModelRolesSnapshot = try await call("settings/get")
        return current.settings.modelRoles_v1
    }

    /// Replaces the whole list and returns what the core saved.
    func saveModelRoles(_ roles: [ModelRole]) async throws -> [ModelRole]? {
        let saved: ModelRolesSnapshot = try await call("settings/update", ModelRoles.patch(roles))
        return saved.settings.modelRoles_v1
    }
}
