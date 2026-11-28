import Foundation

enum LaneGrant {
    /// What "Always allow" would store, in words, before the approver presses it.
    static func explain(_ suggestions: [SessionAPI.JSONValue?]?) -> String? {
        let lines = (suggestions ?? []).compactMap { $0.flatMap(sentence) }
        guard !lines.isEmpty else { return nil }
        return lines.joined(separator: "\n")
    }

    private static func sentence(_ value: SessionAPI.JSONValue) -> String? {
        guard case .object(let fields) = value else { return nil }
        let destination = place(text(fields["destination"]))
        switch text(fields["type"]) {
        case "setMode":
            guard let mode = text(fields["mode"]) else { return nil }
            return "Always allow sets the mode to \(LaneApproval.label(mode)), stored for \(destination)."
        case "addRules":
            let listed = rules(fields["rules"]).map(LaneApproval.label)
            guard !listed.isEmpty else { return nil }
            return "Always allow adds \(listed.joined(separator: "; ")) to \(destination)."
        default:
            return nil
        }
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
