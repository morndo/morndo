import Foundation

enum LaneGrant {
    /// What "Always allow" would store, in words, before the approver presses it.
    /// Every suggestion the CLI sent is said, one line each: pressing it stores them all.
    static func explain(_ suggestions: [SessionAPI.JSONValue?]?) -> String? {
        let lines = (suggestions ?? []).compactMap { $0.map(sentence) }
        guard !lines.isEmpty else { return nil }
        return lines.joined(separator: "\n")
    }

    /// What "Always allow" grants, short enough for its button: "Write notes/**", "accept edits". Nil when the
    /// suggestions say nothing a person can read, or say too much for a button (the full sentence goes beside it).
    static func short(_ suggestions: [SessionAPI.JSONValue?]?) -> String? {
        // A name that leaves out something the button also stores would hide it.
        guard (suggestions ?? []).compactMap({ $0 }).allSatisfy({ value in
            guard case .object(let fields) = value else { return false }
            return ["setMode", "addRules"].contains(text(fields["type"]) ?? "")
        }) else { return nil }
        let grants: [String] = (suggestions ?? []).compactMap { value in
            guard case .object(let fields)? = value else { return nil }
            switch text(fields["type"]) {
            case "setMode": return text(fields["mode"]).map { mode in LaneApproval.label(mode.replacingOccurrences(of: "acceptEdits", with: "accept edits")) }
            case "addRules":
                // Several rules are said as how many: the button never names one of them for all (the sentence beside it lists them).
                let listed = rules(fields["rules"])
                return listed.count > 1 ? "these \(listed.count) rules" : listed.first.map(LaneApproval.label)
            default: return nil
            }
        }
        guard grants.count == 1, let grant = grants.first, grant.count <= 28 else { return nil }
        return grant
    }

    private static func sentence(_ value: SessionAPI.JSONValue) -> String {
        guard case .object(let fields) = value else { return "Always allow also stores \(readable(value))." }
        let destination = place(text(fields["destination"]))
        let kind = text(fields["type"])
        switch kind {
        case "setMode":
            if let mode = text(fields["mode"]) { return "Always allow sets the mode to \(LaneApproval.label(mode)), stored for \(destination)." }
        case "addRules":
            let listed = rules(fields["rules"]).map(LaneApproval.label)
            if !listed.isEmpty { return "Always allow adds \(listed.joined(separator: "; ")) to \(destination)." }
        case "replaceRules":
            let listed = rules(fields["rules"]).map(LaneApproval.label)
            return "Always allow replaces the \(behavior(fields)) rules in \(destination) with \(listed.isEmpty ? "none" : listed.joined(separator: "; "))."
        case "removeRules":
            let listed = rules(fields["rules"]).map(LaneApproval.label)
            return "Always allow removes \(listed.isEmpty ? "no rules" : listed.joined(separator: "; ")) from \(destination)."
        case "addDirectories":
            return "Always allow adds the folders \(directories(fields["directories"])) to \(destination)."
        case "removeDirectories":
            return "Always allow removes the folders \(directories(fields["directories"])) from \(destination)."
        default:
            break
        }
        // Anything else, or a kind without what it needs: named and shown whole, so nothing is stored unsaid.
        let name = kind.map { "\u{201C}\(LaneApproval.label($0))\u{201D}" } ?? "an unnamed kind of"
        return "Always allow also stores \(name) suggestion: \(readable(value))."
    }

    private static func behavior(_ fields: [String: SessionAPI.JSONValue]) -> String {
        text(fields["behavior"]).map(LaneApproval.label) ?? "listed"
    }

    private static func directories(_ value: SessionAPI.JSONValue?) -> String {
        guard case .array(let items) = value else { return "none" }
        let listed = items.compactMap { text($0) }.map(LaneApproval.label)
        return listed.isEmpty ? "none" : listed.joined(separator: "; ")
    }

    /// A value on one line, with its strings escaped.
    private static func readable(_ value: SessionAPI.JSONValue) -> String {
        ApprovalPreview.describe(value, nested: true)
    }

    private static func rules(_ value: SessionAPI.JSONValue?) -> [String] {
        guard case .array(let items) = value else { return [] }
        return items.compactMap { item in
            guard case .object(let fields) = item else { return nil }
            let tool = text(fields["toolName"]) ?? "a tool"
            guard let content = text(fields["ruleContent"]), !content.isEmpty else { return tool }
            return "\(tool) \(content)"
        }
    }

    private static func place(_ destination: String?) -> String {
        switch destination {
        case "session": "this session"
        case "localSettings": "the project's local settings"
        case "projectSettings": "the project's settings"
        case "userSettings": "your user settings"
        default: "the place the suggestion names"
        }
    }

    private static func text(_ value: SessionAPI.JSONValue?) -> String? {
        if case .string(let text) = value { return text }
        return nil
    }
}
