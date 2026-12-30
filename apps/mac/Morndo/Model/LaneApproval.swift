import Foundation

enum LaneApproval {
    /// Keep untrusted labels on one logical line and make invisible characters explicit.
    static func label(_ value: String) -> String {
        var result = ""
        for scalar in value.unicodeScalars {
            switch scalar {
            case "\n": result += "\\n"
            case "\r": result += "\\r"
            case "\t": result += "\\t"
            default:
                let category = scalar.properties.generalCategory
                if scalar.properties.isDefaultIgnorableCodePoint || category == .control ||
                    category == .format || category == .lineSeparator || category == .paragraphSeparator {
                    result += "\\u{\(String(scalar.value, radix: 16, uppercase: true))}"
                } else {
                    result.unicodeScalars.append(scalar)
                }
            }
        }
        return result
    }

    static func target(in input: SessionAPI.JSONValue, keys: [String] = ["command", "file_path", "path", "url", "pattern"]) -> String? {
        guard case .object(let fields) = input else { return nil }
        for key in keys {
            if case .string(let value) = fields[key], !value.isEmpty { return value }
        }
        return nil
    }

    static func json(_ value: SessionAPI.JSONValue) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        guard let data = try? encoder.encode(value) else { return "" }
        // Keep encoder-created indentation. Model-owned newlines are escaped by JSONEncoder.
        return String(decoding: data, as: UTF8.self).split(separator: "\n", omittingEmptySubsequences: false)
            .map { label(String($0)) }.joined(separator: "\n")
    }

    static func fullRequest(_ action: SessionAPI.PendingAction, whole: SessionAPI.PendingAction?) -> SessionAPI.PendingAction? {
        guard action.truncated == true else { return action }
        guard let whole, whole.actionId == action.actionId, whole.kind == action.kind, whole.truncated != true,
              let hash = action.inputSha256, !hash.isEmpty, whole.inputSha256 == hash else { return nil }
        return whole
    }

    static func fingerprint(for action: SessionAPI.PendingAction, whole: SessionAPI.PendingAction?) -> String? {
        fullRequest(action, whole: whole)?.inputSha256
    }
}

struct LaneQuestionDraft {
    private(set) var selections: [Int: Set<Int>] = [:]
    var other: [Int: String] = [:]

    var hasUnsentInput: Bool {
        selections.values.contains { !$0.isEmpty } || other.values.contains { !$0.isEmpty }
    }

    mutating func toggle(_ choice: Int, at question: Int, multiple: Bool) {
        if multiple {
            if selections[question, default: []].remove(choice) == nil {
                selections[question, default: []].insert(choice)
            }
        } else {
            other[question] = nil
            selections[question] = [choice]
        }
    }

    func answers(for questions: [SessionAPI.Question]) -> [String: SessionAPI.AnswerValue]? {
        guard !questions.isEmpty else { return nil }
        var answers: [String: SessionAPI.AnswerValue] = [:]
        for (index, question) in questions.enumerated() {
            guard answers[question.question] == nil else { return nil }
            let typed = other[index, default: ""].trimmingCharacters(in: .whitespacesAndNewlines)
            let options = (question.options ?? []).enumerated().filter { selections[index, default: []].contains($0.offset) }.map(\.element.label)
            if question.multiSelect == true, !options.isEmpty || !typed.isEmpty {
                answers[question.question] = .choices(options + (typed.isEmpty ? [] : [typed]))
            } else if !typed.isEmpty {
                answers[question.question] = .text(typed)
            } else if let first = options.first {
                answers[question.question] = .text(first)
            } else {
                return nil
            }
        }
        return answers
    }
}

/// How a send that did not come back ended: the hub refused it or never took it, or it may have reached the session.
enum SendOutcome: Equatable, Sendable {
    case refused
    case maybe
}

struct LaneDraft {
    struct RetryKey {
        let sessionID: String
        let value: String
    }

    var text = "" {
        didSet {
            if outcome == .maybe, !failedWithEdits, !text.utf8.elementsEqual(oldValue.utf8) { clearFailure() }
        }
    }
    private(set) var sending = false
    private(set) var failed = false
    private(set) var failedWithEdits = false
    private(set) var outcome = SendOutcome.refused
    private(set) var retryKey: RetryKey?
    private var retryBlocked = false

    mutating func begin() -> String? {
        guard !sending, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        sending = true
        clearFailure()
        return text
    }

    mutating func finish(_ sent: String?, succeeded: Bool, outcome: SendOutcome = .refused,
                         retryKey: RetryKey? = nil, retryBlocked: Bool = false) {
        guard sending, let sent else { return }
        sending = false
        let kept = text.utf8.elementsEqual(sent.utf8)
        if succeeded && kept { text = "" }
        failed = !succeeded
        failedWithEdits = !succeeded && !kept
        self.outcome = succeeded ? .refused : outcome
        self.retryKey = kept && self.outcome == .maybe ? retryKey : nil
        self.retryBlocked = kept && self.outcome == .maybe && retryBlocked
    }

    mutating func blockRetry() {
        retryKey = nil
        retryBlocked = true
    }

    mutating func dismiss() {
        guard !sending else { return }
        if !failedWithEdits { text = "" }
        clearFailure()
    }

    private mutating func clearFailure() {
        failed = false
        failedWithEdits = false
        outcome = .refused
        retryKey = nil
        retryBlocked = false
    }

    /// What the lane says about a send that did not complete, or nil when nothing failed.
    var notice: String? {
        guard failed else { return nil }
        if failedWithEdits {
            return outcome == .maybe
                ? "The previous message may have gone out. Check the conversation."
                : "The previous message did not go out."
        }
        if retryBlocked {
            return retryKey == nil
                ? "The hub cannot confirm whether the first try arrived. Look at the conversation. Updating the hub makes Send again safe for future sends."
                : "The hub cannot confirm whether the first try arrived. Look at the conversation. Update the hub to make Send again safe."
        }
        return outcome == .maybe
            ? "The message may have gone out. Look at the conversation before you send it again. It is kept in the composer."
            : "The message did not go out. It is kept in the composer."
    }

    /// The button that sends the kept words once more: a send that may have gone out is named for what pressing it does.
    var retryLabel: String { outcome == .maybe ? "Send again" : "Retry" }
}
