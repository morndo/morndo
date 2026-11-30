import Foundation

/// What an approval card draws of a tool's input (N4: the approver sees what will run). Every value is the input as it
/// was given: no folder is cut out of a path, no home folder becomes "~". A shorter readable form may sit beside it (the
/// decide bar's sentence), never instead of it. What is drawn is cut only where it says how much is left out.
struct ApprovalPreview: Equatable {
    /// A string value is drawn up to this many characters, then the rest is one press away.
    static let limit = 4_000
    /// A file's new content is drawn in its diff up to this many characters, with the rest counted.
    static let writeLimit = 200_000

    struct Edit: Equatable {
        var old: String
        var new: String
    }

    /// One field of the input: its name and its value, with control, format and bidirectional characters written out.
    struct Field: Equatable, Identifiable {
        let id: Int
        /// The field's name, escaped.
        let name: String
        /// The field's whole value, escaped.
        let text: String

        /// The value up to `limit` characters, or all of it.
        func shown(whole: Bool) -> String { whole ? text : Self.cut(text) }

        /// How many characters `shown(whole: false)` leaves out.
        var hidden: Int { text.count - Self.cut(text).count }

        /// "6,000 more characters not shown", or nil when nothing is left out.
        var note: String? { hidden > 0 ? ApprovalPreview.notShown(hidden) : nil }

        /// The first `limit` characters, backed off so an escape such as `\u{202E}` is never cut in half.
        private static func cut(_ text: String) -> String {
            guard text.count > ApprovalPreview.limit else { return text }
            var head = String(text.prefix(ApprovalPreview.limit))
            if let slash = head.lastIndex(of: "\\") {
                let tail = head[slash...]
                if tail.count <= 11, tail.range(of: #"^\\(u(\{[0-9A-F]*)?)?$"#, options: .regularExpression) != nil {
                    head.removeSubrange(slash...)
                }
            }
            return head
        }
    }

    /// A shell call's command, whole.
    var command: String?
    /// The file a diff is of, whole.
    var path: String?
    /// What a file edit, a multi-edit or a write changes: the diff's two sides.
    var edits: [Edit] = []
    /// How many characters of a write's content the diff leaves out.
    var contentHidden = 0
    /// Every field of the input the specialised views above do not draw.
    var fields: [Field] = []

    static func notShown(_ count: Int) -> String {
        "\(count.formatted(.number.locale(Locale(identifier: "en_US")))) more characters not shown"
    }

    static func make(toolName: String, input: SessionAPI.JSONValue) -> ApprovalPreview {
        var preview = ApprovalPreview()
        guard case .object(var rest) = input else {
            preview.fields = [Field(id: 0, name: "input", text: describe(input, nested: false))]
            return preview
        }

        func string(_ key: String) -> String? {
            if case .string(let value)? = rest[key] { return value }
            return nil
        }

        // A file's path leaves the fields only when the diff that names it is drawn.
        let path = string("file_path")
        func drawn(_ edits: [Edit]) {
            preview.edits = edits
            if let path { preview.path = path; rest["file_path"] = nil }
        }

        switch toolName {
        case "Bash":
            if let command = string("command") { preview.command = command; rest["command"] = nil }
        case "Edit":
            if let old = string("old_string"), let new = string("new_string") {
                drawn([Edit(old: old, new: new)])
                rest["old_string"] = nil
                rest["new_string"] = nil
            }
        case "MultiEdit":
            if case .array(let items)? = rest["edits"] {
                let plain = items.compactMap { item -> Edit? in
                    guard case .object(let edit) = item, edit.count == 2,
                          case .string(let old)? = edit["old_string"], case .string(let new)? = edit["new_string"] else { return nil }
                    return Edit(old: old, new: new)
                }
                // An edit with anything more than its two strings (replace_all) stays a field, whole.
                if plain.count == items.count, !plain.isEmpty { drawn(plain); rest["edits"] = nil }
            }
        case "Write":
            if let content = string("content") {
                drawn([Edit(old: "", new: String(content.prefix(writeLimit)))])
                preview.contentHidden = max(0, content.count - writeLimit)
                rest["content"] = nil
            }
        default:
            break
        }

        preview.fields = rest.keys.sorted().enumerated().map { index, key in
            Field(id: index, name: LaneApproval.label(key), text: rest[key].map { describe($0, nested: false) } ?? "")
        }
        return preview
    }

    /// A value in words: strings as they are, written with escapes; a list or an object in brackets with its strings quoted.
    static func describe(_ value: SessionAPI.JSONValue, nested: Bool) -> String {
        switch value {
        case .string(let text): return nested ? "\"\(LaneApproval.label(text))\"" : LaneApproval.label(text)
        case .bool(let flag): return flag ? "yes" : "no"
        case .integer(let number): return String(number)
        case .unsigned(let number): return String(number)
        case .number(let number): return String(number)
        case .null: return "null"
        case .array(let items): return "[" + items.map { describe($0, nested: true) }.joined(separator: ", ") + "]"
        case .object(let object):
            return "{" + object.keys.sorted().map { "\(LaneApproval.label($0)): \(describe(object[$0] ?? .null, nested: true))" }.joined(separator: "; ") + "}"
        }
    }
}
