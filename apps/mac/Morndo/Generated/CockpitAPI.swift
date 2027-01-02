// Generated from packages/cockpit-api/schema/cockpit.schema.json by packages/cockpit-api/scripts/generate-swift.ts. Do not edit.

import Foundation

enum Cockpit {}

extension Cockpit {
    /// A value the schema lists as required but allows to be null: an Optional that is always written, as null when nil.
    /// It reads as nil when an older writer left it out.
    @propertyWrapper
    struct Present<Value: Sendable>: Sendable {
        var wrappedValue: Value?
        init(wrappedValue: Value?) { self.wrappedValue = wrappedValue }
    }
}

extension Cockpit {
    /// A plain Bool the schema does not require and defaults to true: it reads as true when an older writer left it
    /// out, and is always written.
    @propertyWrapper
    struct DefaultTrue: Codable, Hashable, Sendable {
        var wrappedValue: Bool
        init(wrappedValue: Bool) { self.wrappedValue = wrappedValue }
        init(from decoder: any Decoder) throws { wrappedValue = try decoder.singleValueContainer().decode(Bool.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(wrappedValue) }
    }
}

extension KeyedDecodingContainer {
    func decode(_ type: Cockpit.DefaultTrue.Type, forKey key: Key) throws -> Cockpit.DefaultTrue {
        // Absent reads as true. A key that is there must be a boolean, as in Rust: null is refused.
        contains(key) ? Cockpit.DefaultTrue(wrappedValue: try decode(Bool.self, forKey: key)) : Cockpit.DefaultTrue(wrappedValue: true)
    }
}

extension KeyedDecodingContainer {
    func decode<Value: Codable & Sendable>(_ type: Cockpit.Present<Value>.Type, forKey key: Key) throws -> Cockpit.Present<Value> {
        // Absent reads as null, as in Rust. A key that is there must hold a value of the type, or null.
        Cockpit.Present(wrappedValue: try decodeIfPresent(Value.self, forKey: key))
    }
}

extension Cockpit.Present: Equatable where Value: Equatable {}
extension Cockpit.Present: Hashable where Value: Hashable {}

extension Cockpit.Present: Codable where Value: Codable {
    init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        wrappedValue = container.decodeNil() ? nil : try container.decode(Value.self)
    }

    func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        if let wrappedValue { try container.encode(wrappedValue) } else { try container.encodeNil() }
    }
}

extension Cockpit {
    /// A point in time with an RFC 3339 offset, kept as the hub wrote it.
    struct Timestamp: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }

        /// The instant, or nil when the text is not RFC 3339.
        var date: Date? {
            if let date = try? Date(rawValue, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)) { return date }
            return try? Date(rawValue, strategy: Date.ISO8601FormatStyle())
        }

        static func < (left: Timestamp, right: Timestamp) -> Bool {
            if let a = left.date, let b = right.date { return a < b }
            return left.rawValue < right.rawValue
        }
    }
}

extension Cockpit {
    /// Access grant for the cockpit.
    struct AccessGrant: Codable, Hashable, Sendable {
        /// Kind for this record.
        var kind: AccessKind
        /// Stage names the person can work. Empty unless `kind` is `stages`.
        var stages: [String]? = nil
    }

    /// Access grant submitted by an administrator.
    struct AccessGrantInput: Codable, Hashable, Sendable {
        /// Scope granted to the recipient.
        var kind: KnownAccessKind
        /// Allowed stage names when the scope is stage-based.
        var stages: [String]? = nil
    }

    /// Access kind for the cockpit.
    enum AccessKind: Codable, Hashable, Sendable {
        case all
        case stages
        case view
        case none_
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "all": self = .all
            case "stages": self = .stages
            case "view": self = .view
            case "none": self = .none_
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .all: try container.encode("all")
            case .stages: try container.encode("stages")
            case .view: try container.encode("view")
            case .none_: try container.encode("none")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Access person for the cockpit.
    struct AccessPerson: Codable, Hashable, Sendable {
        /// Access for this record.
        var access: AccessGrant
        /// Address used for this person’s invitations.
        var email: String? = nil
        /// Other topics for this record.
        var otherTopics: [OtherTopicAccess]
        /// Owner for this record.
        var owner: Bool
        /// Person for this record.
        var person: Actor
        /// Scope for this record.
        var scope: String
    }

    /// Sharing settings for one topic.
    struct AccessView: Codable, Hashable, Sendable {
        /// Invitations for this record.
        var invitations: [Invitation]
        /// People for this record.
        var people: [AccessPerson]
        /// Status link for this record.
        @Present var statusLink: StatusLink?
        /// Identifier of the associated topic.
        var topicId: TopicId
        /// Topic name for this record.
        var topicName: String
    }

    /// A login on one node, with its usage and the lanes using it.
    struct AccountItem: Codable, Hashable, Sendable {
        /// Kind of account the node found.
        var kind: AccountKind
        /// Stable identifier for this login on its node.
        var id: String
        /// Login email, when known.
        @Present var email: String?
        /// Last four characters of an API key, when available.
        var hint: String? = nil
        /// Count of lanes using this login now.
        var lanes: Int64
        /// Usage windows and their resets.
        var meters: [Meter]
        /// Name of the login on its node.
        var name: String
        /// Node which reported the login.
        var node: String
        /// Login organization, when known.
        @Present var org: String?
        /// Plan attached to the login, when known.
        @Present var plan: String?
        /// Provider name shown to the reader.
        var provider: String
        /// Other login IDs with the same kind, known email and organization.
        var sameAs: [String]
        /// Current availability of the login.
        var state: AccountState
    }

    /// Kind of login or credential reported by a node.
    enum AccountKind: Codable, Hashable, Sendable {
        case claude
        case codex
        case cursor
        case mistral
        case apiKey
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "claude": self = .claude
            case "codex": self = .codex
            case "cursor": self = .cursor
            case "mistral": self = .mistral
            case "apiKey": self = .apiKey
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .claude: try container.encode("claude")
            case .codex: try container.encode("codex")
            case .cursor: try container.encode("cursor")
            case .mistral: try container.encode("mistral")
            case .apiKey: try container.encode("apiKey")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Whether a login can be used. Unknown means the node could not determine the sign-in state.
    enum AccountState: Codable, Hashable, Sendable {
        case signedIn
        case signedOut
        case retired
        case limit
        case unknown
        /// A value a newer hub sends that this reader does not know.
        case unrecognized(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "signedIn": self = .signedIn
            case "signedOut": self = .signedOut
            case "retired": self = .retired
            case "limit": self = .limit
            case "unknown": self = .unknown
            default: self = .unrecognized(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .signedIn: try container.encode("signedIn")
            case .signedOut: try container.encode("signedOut")
            case .retired: try container.encode("retired")
            case .limit: try container.encode("limit")
            case .unknown: try container.encode("unknown")
            case .unrecognized(let value): try container.encode(value)
            }
        }
    }

    /// Accounts reported by the workspace's nodes and visible to its owner.
    struct AccountsView: Codable, Hashable, Sendable {
        /// Logins ordered by kind, node and name.
        var accounts: [AccountItem]
        /// Time of this account view.
        var at: Timestamp
    }

    /// Identifier of an action recorded in history.
    struct ActionId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: ActionId, right: ActionId) -> Bool { left.rawValue < right.rawValue }
    }

    /// Visual treatment of an action button.
    enum ActionTone: Codable, Hashable, Sendable {
        case ink
        case quiet
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "ink": self = .ink
            case "quiet": self = .quiet
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .ink: try container.encode("ink")
            case .quiet: try container.encode("quiet")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// A person or agent, resolved to the record the screens show.
    /// Fields a particular card does not carry are null.
    struct Actor: Codable, Hashable, Sendable {
        /// Kind for this record.
        var kind: ActorKind
        /// Stable identifier for this record.
        var id: PersonId
        /// Avatar for this record.
        @Present var avatar: String?
        /// Engine for this record.
        @Present var engine: String?
        /// Membership state, set for invited readers who have not joined.
        var membershipState: MembershipState? = nil
        /// Name shown to the reader.
        var name: String
        /// The reader's own pending invitations, set on `WorkspaceView.me` for an invited person and absent
        /// everywhere else. It never names another person's invitation. An accepted or withdrawn invitation is not listed, nor one
        /// whose link lapsed before it was used. `access.accept` takes the `id` of one of these.
        var pendingInvitations: [PendingInvitation]? = nil
        /// Record for this record.
        @Present var record: String?
        /// Role for this record.
        @Present var role: String?
        /// Short name. Agents show their full name, people their first name, and the viewer reads "You".
        var shortName: String
        /// Skill for this record.
        @Present var skill: String?
        /// Current state of the record.
        @Present var state: LaneState?
        /// Text shown to the reader.
        @Present var text: String?
        /// Word for this record.
        @Present var word: String?
    }

    /// Actor kind for the cockpit.
    enum ActorKind: Codable, Hashable, Sendable {
        case person
        case agent
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "person": self = .person
            case "agent": self = .agent
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .person: try container.encode("person")
            case .agent: try container.encode("agent")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Agent spend for the cockpit.
    struct AgentSpend: Codable, Hashable, Sendable {
        /// Cap for this record.
        var cap: Money
        /// Spent for this record.
        var spent: Money
    }

    /// Agents strip for the cockpit.
    struct AgentsStrip: Codable, Hashable, Sendable {
        /// Count for this record.
        var count: Int64
        /// Items for this record.
        var items: [StripItem]
        /// Seen for this record.
        var seen: SeenMarker
        /// Summary for this record.
        var summary: String
    }

    /// Answer for the cockpit.
    struct Answer: Codable, Hashable, Sendable {
        /// Source for this record.
        var source: String
        /// Destination to open in the cockpit.
        @Present var target: Target?
        /// Text shown to the reader.
        var text: String
    }

    /// An RFC 9457 problem details response.
    struct ApiError: Codable, Hashable, Sendable {
        /// URI identifying the problem type.
        var type: String
        /// Stable application code.
        var code: ErrorCode
        /// Explanation specific to this request.
        var detail: String
        /// Field-level validation failures, if any.
        var errors: [FieldError]
        var signIn: SignInTarget? = nil
        /// HTTP response status.
        var status: UInt16
        /// Short description of the problem type.
        var title: String
    }

    /// The node's answer. Transport is tried first: it carries the key, and an accepted key carries the last four.
    enum ApiKeyAnswer: Codable, Hashable, Sendable {
        case transport(ApiKeyAnswerTransport)
        case accepted(ApiKeyAnswerAccepted)

        init(from decoder: any Decoder) throws {
            var failures: [any Error] = []
            do { self = .transport(try ApiKeyAnswerTransport(from: decoder)); return } catch { failures.append(error) }
            do { self = .accepted(try ApiKeyAnswerAccepted(from: decoder)); return } catch { failures.append(error) }
            throw failures.first ?? DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "no ApiKeyAnswer"))
        }

        func encode(to encoder: any Encoder) throws {
            switch self {
            case .transport(let value): try value.encode(to: encoder)
            case .accepted(let value): try value.encode(to: encoder)
            }
        }
    }

    /// A key the node stored. The key text is not in the answer.
    struct ApiKeyAnswerAccepted: Codable, Hashable, Sendable {
        /// The last four characters of the key.
        var lastFour: String
        /// The node that stored the key.
        var node: String
        /// The node stored the key.
        var outcome: ApiKeyStored
    }

    /// The node's key-transport public key, its fingerprint, and whether this Mac is already trusted.
    struct ApiKeyAnswerTransport: Codable, Hashable, Sendable {
        /// The node's fingerprint, computed from that key.
        var fingerprint: String
        /// Whether this Mac is already trusted on that node.
        var macTrusted: Bool
        /// The node that answered.
        var node: String
        /// Base64 of the node's key-transport public key.
        var publicKey: String
    }

    /// The spending cap's bounds. The amount the owner types has to be greater than `greaterThan` and finite.
    struct ApiKeyCap: Codable, Hashable, Sendable {
        /// The cap must be finite.
        var finite: Bool
        /// The cap must be greater than this.
        var greaterThan: UInt8
    }

    /// One provider the sheet can add a key for.
    struct ApiKeyProvider: Codable, Hashable, Sendable {
        /// Catalog id.
        var id: String
        /// Name shown on the sheet.
        var label: String
        /// This provider is added to a key pool.
        var pool: Bool
        /// The terms line the sheet shows.
        var terms: String
        /// The catalog's current terms revision for this provider.
        var termsRevision: String
    }

    /// What the sheet may offer: the providers, the pool-name rule, the cap, and each provider's terms revision.
    struct ApiKeyRules: Codable, Hashable, Sendable {
        /// The cap is a positive finite amount.
        var cap: ApiKeyCap
        /// The pattern a pool name has to match.
        var poolName: String
        /// Providers that can be added, in id order.
        var providers: [ApiKeyProvider]
    }

    /// The only outcome an accepted transfer answers with.
    enum ApiKeyStored: Codable, Hashable, Sendable {
        case accepted
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "accepted": self = .accepted
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .accepted: try container.encode("accepted")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// The seal, plus the transfer id in the clear so the fleet can bind its approval to this transfer.
    struct ApiKeyTransfer: Codable, Hashable, Sendable {
        /// `kt-` and up to 64 unreserved characters.
        var id: String
        /// Base64 of the ciphertext. The key text is only inside it.
        var ciphertext: String
        /// Base64 of the context the seal was made under.
        var context: String
        /// Base64 of the encapsulation.
        var enc: String
        /// Base64 of the Mac's ML-DSA public key.
        var mldsaPublic: String
        /// Base64 of the ML-DSA signature.
        var mldsaSignature: String
        /// Base64 of the Mac's P-256 public key.
        var p256Public: String
        /// Base64 of the P-256 signature.
        var p256Signature: String
    }

    /// A started link sign-in: what the Mac shows, and the secret it keeps to collect the answer.
    struct AppLink: Codable, Hashable, Sendable {
        /// Six digits the person sees on both screens, to know the link they approve is this Mac's.
        var code: String
        /// Time the link stops working.
        var expiresAt: Timestamp
        /// Identifier of this link sign-in.
        var linkId: String
        /// Kept by the Mac and sent to collect the answer. It is shown in this response and nowhere else.
        var secret: String
        /// The hub's page to open on a device that is signed in. The Mac appends `&k=<16 random bytes, base64url>` to its
        /// fragment in the QR it shows: the approving device answers with an HMAC under that key (`AppLinkState.identity`).
        var url: String
    }

    /// The secret the Mac holds, to ask where its link sign-in stands.
    struct AppLinkCollect: Codable, Hashable, Sendable {
        /// The secret from the start of this link sign-in.
        var secret: String
    }

    /// What the approving device vouches for: the hub identity it pinned, and an HMAC of it under the QR's key.
    struct AppLinkIdentity: Codable, Hashable, Sendable {
        /// The fingerprint the approving device pinned, lowercase hex SHA-256 of the hub's identity key.
        var fingerprint: String
        /// HMAC-SHA256 of the fingerprint under the 16 bytes of the QR's `k=`, base64url.
        var proof: String
    }

    /// The Mac asks to be signed in by a link: it names itself and receives a link to open on a device that is signed in.
    struct AppLinkRequest: Codable, Hashable, Sendable {
        /// Name the person will see when they approve this Mac.
        var deviceName: String
        /// Install id of this Mac. The same id on a later sign-in replaces that Mac. Absent when the app has none.
        var installId: String? = nil
    }

    /// The answer to a collect: the state, and the device token once, in the answer that says approved.
    struct AppLinkState: Codable, Hashable, Sendable {
        /// The hub identity the approving device pinned, and its proof under the QR's `k=`, only with `approved`.
        /// The Mac keeps the token only if the proof matches and the hub then proves that key. Absent from older hubs.
        var identity: AppLinkIdentity? = nil
        /// Where the link sign-in stands.
        var state: AppLinkStatus
        /// The device token, only with `approved` and only once; null in every other answer.
        @Present var token: AppToken?
    }

    /// Where a link sign-in stands. A reader that does not know a state keeps the response.
    enum AppLinkStatus: Codable, Hashable, Sendable {
        case waiting
        case approved
        case collected
        case denied
        case expired
        case cancelled
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "waiting": self = .waiting
            case "approved": self = .approved
            case "collected": self = .collected
            case "denied": self = .denied
            case "expired": self = .expired
            case "cancelled": self = .cancelled
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .waiting: try container.encode("waiting")
            case .approved: try container.encode("approved")
            case .collected: try container.encode("collected")
            case .denied: try container.encode("denied")
            case .expired: try container.encode("expired")
            case .cancelled: try container.encode("cancelled")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// The registered sign-in: the page the sheet opens.
    struct AppSheet: Codable, Hashable, Sendable {
        /// Time the registration stops working.
        var expiresAt: Timestamp
        /// `<hub>/pair/app?flow=<id>`, on the hub's origin. It carries nothing else.
        var url: String
    }

    /// The Mac registers its sign-in before the sheet opens, without a token: the sheet's page then carries only the flow,
    /// and the code the person's passkey approves is bound to this challenge, name and install id.
    struct AppSheetRequest: Codable, Hashable, Sendable {
        /// S256 PKCE challenge of the Mac's verifier, base64url.
        var codeChallenge: String
        /// Always `S256`.
        var codeChallengeMethod: CodeChallengeMethod
        /// Name the person will see on the sheet, and the device's name once signed in.
        var deviceName: String
        /// Install id of this Mac. The same id on a later sign-in replaces that Mac. Absent when the app has none.
        var installId: String? = nil
        /// The app's state, echoed in the callback.
        var state: String
    }

    /// The Mac's own sign-out: its device session has ended, now or before. Signing out again answers the same.
    struct AppSignOut: Codable, Hashable, Sendable {
        /// Always true: the session this token named is over.
        var ok: Bool
    }

    /// The sheet's step-up page for the session that asked.
    struct AppStepUp: Codable, Hashable, Sendable {
        /// `<hub>/step-up/app?flow=<id>&state=<the app's state>`.
        var url: String
    }

    /// The app's state, echoed on the step-up page and in its callback.
    struct AppStepUpRequest: Codable, Hashable, Sendable {
        /// State the app sent with the step-up.
        var state: String
    }

    /// The device token, the app endpoint it belongs to, and the hub's access policy.
    struct AppToken: Codable, Hashable, Sendable {
        /// The app endpoint this token signs in.
        var endpointId: String
        /// The hub's access policy.
        var policy: SessionPolicy
        /// Device token. It is shown in this response and nowhere else.
        var token: String
    }

    /// The one-time code from the sign-in sheet, its PKCE verifier, and the Mac's name.
    struct AppTokenRequest: Codable, Hashable, Sendable {
        /// One-time code from the sign-in sheet.
        var code: String
        /// PKCE verifier for that code.
        var codeVerifier: String
        /// Name the app sent. The hub records the name the person approved on the sheet.
        var deviceName: String
        /// Install id of this Mac. The same id on a later sign-in replaces that Mac. Absent when the app has none.
        var installId: String? = nil
    }

    /// Artwork for the cockpit.
    struct Artwork: Codable, Hashable, Sendable {
        /// Alt for this record.
        var alt: String
        /// Credit for this record.
        var credit: String
        /// Glass for this record.
        var glass: String
        /// Index for this record.
        var index: Int64
        /// Manner for this record.
        var manner: String
        /// Position for this record.
        var position: String
        /// Src for this record.
        var src: String
        /// Title displayed above the record.
        var title: String
        /// Total for this record.
        var total: Int64
    }

    /// Ask for the cockpit.
    struct Ask: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: String
        /// Time the record was created or observed.
        var at: Timestamp
        /// Chat for this record.
        var chat: String
        /// Quote for this record.
        var quote: String
        /// Destination to open in the cockpit.
        var target: Target
        /// Went for this record.
        var went: String
    }

    /// Asked meta for the cockpit.
    struct AskedMeta: Codable, Hashable, Sendable {
        /// Note for this record.
        @Present var note: String?
        /// Source for this record.
        var source: String
    }

    /// A file or link dropped onto a topic, or attached to a filed lane.
    struct Attachment: Codable, Hashable, Sendable {
        /// Name shown to the reader.
        var name: String
        /// The hub serves attachments over HTTPS. The local stand-in also returns its loopback upload URL.
        var url: String
    }

    /// File or link supplied with a new request.
    struct AttachmentInput: Codable, Hashable, Sendable {
        /// Name shown to the reader.
        var name: String
        /// Supply an HTTPS URL to the hub. The local stand-in also accepts its own loopback upload URL.
        var url: String
    }

    /// Blocker for the cockpit.
    struct Blocker: Codable, Hashable, Sendable {
        /// Guardrail this blocker is about, or null when it is not a guardrail breach.
        @Present var guardrailId: String?
        /// Identifier of the associated lane.
        @Present var laneId: LaneId?
        /// Short for this record.
        var short: String
        /// Current state of the record.
        var state: HealthState
        /// Destination to open in the cockpit.
        var target: Target
        /// What for this record.
        @Present var what: String?
        /// Who for this record.
        var who: String
        /// Why for this record.
        @Present var why: String?
    }

    /// Earlier editions in descending order of their scheduled times.
    struct BriefArchive: Codable, Hashable, Sendable {
        /// The editions kept for the owner.
        var items: [WrittenBrief]
    }

    /// Brief decision for the cockpit.
    struct BriefDecision: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: DecisionId
        /// Inline approval or completion label. An empty label requires opening the question.
        var approveLabel: String? = nil
        /// Whether this reader may decide. The owner always may. A reader with full topic access may
        /// decide through a decision right assigned to them for this rule, except on a goal change.
        /// When false, show the decision and name who decides, and hide Approve, Decline and Undo.
        var canDecide: Bool
        /// Context for this record.
        var context: String
        /// The word an owner task sends as its answer.
        var doneLabel: String? = nil
        /// Done note for this record.
        var doneNote: String
        /// Time an answer or action is due.
        var dueAt: Timestamp
        /// Identifier of the associated lane.
        @Present var laneId: LaneId?
        /// When this owner's row returns to the active queue.
        var laterUntil: Timestamp? = nil
        /// Minutes for this record.
        var minutes: Int64
        /// Older hubs had one queue of decisions.
        var need: DecisionNeed? = nil
        /// The manager or agent that proposed this, or null when the reader did.
        @Present var proposer: Actor?
        /// Decision right that governs this request.
        @Present var rule: DecisionRule?
        /// Current state of the record.
        var state: DecisionState
        /// Title displayed above the record.
        var title: String
        /// Identifier of the associated topic.
        var topicId: TopicId
        /// Topic name for this record.
        var topicName: String
        /// Why yours for this record.
        var whyYours: String
    }

    /// Brief topic for the cockpit.
    struct BriefTopic: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: TopicId
        /// Name shown to the reader.
        var name: String
        /// Progress for this record.
        var progress: String
        /// Spend for this record.
        var spend: Money
        /// Current state of the record.
        var state: HealthState
        /// Verdict for this record.
        var verdict: String
    }

    /// The current briefing and items that need attention.
    struct BriefView: Codable, Hashable, Sendable {
        /// Artwork for this record.
        var artwork: Artwork
        /// Time the record was created or observed.
        var at: Timestamp
        /// Burns for this record.
        var burns: [Burn]
        /// Burns sub for this record.
        @Present var burnsSub: String?
        /// Cadence for this record.
        var cadence: String
        /// Decisions for this record.
        var decisions: [BriefDecision]
        /// Drafts for this record.
        var drafts: DraftsSummary
        /// Which edition of the day this is, for example 1 of 3, or null when the brief has one.
        @Present var edition: MeterCount?
        /// In works for this record.
        @Present var inWorks: InWorks?
        /// Lede for this record.
        var lede: String
        /// Minutes for this record.
        var minutes: Int64
        /// Time associated with next brief.
        var nextBriefAt: Timestamp
        /// Open count for this record.
        var openCount: Int64
        /// Overnight for this record.
        var overnight: [OvernightAction]
        /// Time associated with overnight since.
        var overnightSinceAt: Timestamp
        /// Settled items retained for the reader’s receipt and Undo.
        var settledBurns: [SettledBurn]
        /// Shared progress visible without topic spending or private records.
        var sharedTopics: [SharedTopicStatus]
        /// Spend for this record.
        @Present var spend: SpendLine?
        /// Title displayed above the record.
        var title: String
        /// Topics for this record.
        var topics: [BriefTopic]
        /// The owner’s written edition, if the hub runs the brief schedule.
        var written: WrittenBrief? = nil
    }

    /// A proposed change to a topic's spend cap.
    struct BudgetChange: Codable, Hashable, Sendable {
        /// Cap before the change.
        var from: Money
        /// Period the cap covers, for example "week", or null when it has none.
        @Present var period: String?
        /// Cap the proposal asks for.
        var to: Money
    }

    /// Burn for the cockpit.
    struct Burn: Codable, Hashable, Sendable {
        /// Blocks for this record.
        @Present var blocks: String?
        /// Explanation shown alongside the summary.
        var detail: String
        /// Time an answer or action is due.
        @Present var dueAt: Timestamp?
        /// Identifier of the associated lane.
        var laneId: LaneId
        /// Time associated with stuck.
        var stuckAt: Timestamp
        /// Destination to open in the cockpit.
        var target: Target
        /// Title displayed above the record.
        var title: String
        /// Identifier of the associated topic.
        var topicId: TopicId
        /// Topic name for this record.
        var topicName: String
    }

    /// Annotation at a category on the chart.
    struct ChartMarker: Codable, Hashable, Sendable {
        /// Label for this record.
        var label: String
        /// X for this record.
        var x: String
    }

    /// A point displayed in a decision chart.
    struct ChartPoint: Codable, Hashable, Sendable {
        /// X for this record.
        var x: String
        /// Y for this record.
        var y: Double
    }

    /// Chat mode for the cockpit.
    enum ChatMode: Codable, Hashable, Sendable {
        case floating
        case sidebar
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "floating": self = .floating
            case "sidebar": self = .sidebar
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .floating: try container.encode("floating")
            case .sidebar: try container.encode("sidebar")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Identifier of a spot check.
    struct CheckId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: CheckId, right: CheckId) -> Bool { left.rawValue < right.rawValue }
    }

    /// Check result for the cockpit.
    struct CheckResult: Codable, Hashable, Sendable {
        /// Name shown to the reader.
        var name: String
        /// Passed for this record.
        var passed: Bool
    }

    /// One spot check, read by id: the fields of a [`SpotCheck`].
    struct CheckView: Codable, Hashable, Sendable {
        /// How the check picked its sample.
        var kind: SpotCheckKind
        /// Stable identifier of the check.
        var id: CheckId
        /// Time the check ran.
        var at: Timestamp
        /// Person or agent that ran the check.
        var checker: Actor
        /// Items that broke the rule.
        var failed: Int64
        /// Lane filed to fix what the check found, or null when none was.
        @Present var followUpLaneId: LaneId?
        /// Lane whose work was checked, or null when the check spans lanes.
        @Present var laneId: LaneId?
        /// What the check found.
        var outcome: SpotCheckOutcome
        /// Items that met the rule.
        var passed: Int64
        /// The rule the sample was checked against.
        var rule: String
        /// Size of the sample, or null when it is not a count.
        @Present var sample: MeasuredValue?
        /// Schedule that ran the check, or null for a one-off check.
        @Present var scheduleId: ScheduleId?
        /// Person or agent whose work was checked, or null when several.
        @Present var subject: Actor?
        /// The finding in words.
        var text: String
        /// Topic the check belongs to.
        var topicId: TopicId
    }

    /// How the challenge was made from the verifier (RFC 7636). Only S256.
    enum CodeChallengeMethod: Codable, Hashable, Sendable {
        case s256
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "S256": self = .s256
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .s256: try container.encode("S256")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    struct CommandCommentCreate: Codable, Hashable, Sendable {
        var page: CommentPage
        var recipientId: PersonId? = nil
        var target: CommentTarget
        var text: String
    }
    struct CommandCommentReply: Codable, Hashable, Sendable {
        var commentId: CommentId
        var text: String
    }
    struct CommandCommentResolve: Codable, Hashable, Sendable {
        var commentId: CommentId
    }
    struct CommandCommentReopen: Codable, Hashable, Sendable {
        var commentId: CommentId
    }
    struct CommandDecisionLater: Codable, Hashable, Sendable {
        var choice: LaterChoice
        var decisionId: DecisionId
    }
    struct CommandDecisionBringBack: Codable, Hashable, Sendable {
        var decisionId: DecisionId
    }
    struct CommandDecisionApprove: Codable, Hashable, Sendable {
        /// Identifier of the associated decision.
        var decisionId: DecisionId
    }
    struct CommandDecisionDecline: Codable, Hashable, Sendable {
        /// Identifier of the associated decision.
        var decisionId: DecisionId
    }
    struct CommandDecisionUndo: Codable, Hashable, Sendable {
        /// Identifier of the associated decision.
        var decisionId: DecisionId
    }
    struct CommandDecisionChoose: Codable, Hashable, Sendable {
        /// Identifier of the associated decision.
        var decisionId: DecisionId
        var letterApproval: LetterApproval? = nil
        /// Key of the option chosen, from the decision's `options`.
        var option: String
    }
    struct CommandDecisionChange: Codable, Hashable, Sendable {
        /// Identifier of the associated decision.
        var decisionId: DecisionId
        /// Text shown to the reader.
        var text: String
    }
    struct CommandAgentActionUndo: Codable, Hashable, Sendable {
        /// Identifier of the associated action.
        var actionId: ActionId
    }
    struct CommandAgentActionRedo: Codable, Hashable, Sendable {
        /// Identifier of the associated action.
        var actionId: ActionId
    }
    struct CommandLaneFile: Codable, Hashable, Sendable {
        /// Attachment for this record.
        var attachment: AttachmentInput? = nil
        /// Start the lane with this session engine when a host is connected.
        var engine: SessionEngine? = nil
        /// Identifier of the associated lead.
        var leadId: PersonId? = nil
        /// Model for this record.
        var model: ModelId? = nil
        /// Text shown to the reader.
        var text: String
        /// To manager for this record.
        var toManager: Bool? = nil
        /// Identifier of the associated topic.
        var topicId: TopicId? = nil
    }
    struct CommandLaneMove: Codable, Hashable, Sendable {
        /// Identifier of the associated lane.
        var laneId: LaneId
        /// Identifier of the associated topic.
        var topicId: TopicId
    }
    struct CommandLaneUndoFile: Codable, Hashable, Sendable {
        /// Identifier of the associated lane.
        var laneId: LaneId
    }
    struct CommandLaneAct: Codable, Hashable, Sendable {
        /// Act for this record.
        var act: String
        /// Identifier of the associated lane.
        var laneId: LaneId
    }
    struct CommandPersonRemind: Codable, Hashable, Sendable {
        /// Identifier of the associated lane.
        var laneId: LaneId
        /// Identifier of the associated person.
        var personId: PersonId
    }
    struct CommandGoalAsk: Codable, Hashable, Sendable {
        /// Identifier of the associated topic.
        var topicId: TopicId
    }
    struct CommandMessageSend: Codable, Hashable, Sendable {
        /// Attachment for this record.
        var attachment: AttachmentInput? = nil
        /// Model for this record.
        var model: ModelId? = nil
        /// Page for this record.
        var page: TargetInput? = nil
        /// Status viewer receiving a private reply from the owner.
        var recipientId: PersonId? = nil
        /// Failed Manager message to retry as the same row.
        var retryMessageId: MessageId? = nil
        /// Stage to post in when the thread covers several stages.
        var stage: String? = nil
        /// Text shown to the reader.
        var text: String
        /// Identifier of the associated thread.
        var threadId: ThreadId
        /// IDs returned by the existing upload route, for Manager window messages.
        var uploadIds: [String]? = nil
    }
    struct CommandMessageRelabel: Codable, Hashable, Sendable {
        /// Label for this record.
        var label: KnownLabelKind
        /// Identifier of the associated message.
        var messageId: MessageId
    }
    struct CommandSinceEdit: Codable, Hashable, Sendable {
        /// Lines for this record.
        var lines: [String]
        /// Identifier of the associated thread.
        var threadId: ThreadId
    }
    struct CommandPinAdd: Codable, Hashable, Sendable {
        /// Identifier of the associated pin.
        var pinId: PinId
    }
    struct CommandPinRemove: Codable, Hashable, Sendable {
        /// Identifier of the associated pin.
        var pinId: PinId
    }
    struct CommandPrefsSet: Codable, Hashable, Sendable {
        /// Briefs per day for this record.
        var briefsPerDay: Int64? = nil
        /// Chat mode for this record.
        var chatMode: KnownChatMode? = nil
        /// Identifier of the associated device.
        var deviceId: String? = nil
        /// Interrupt only urgent for this record.
        var interruptOnlyUrgent: Bool? = nil
        /// Sizes of the cockpit panes.
        var layout: LayoutPatch? = nil
        /// Theme for this record.
        var theme: ThemePatch? = nil
    }
    struct CommandDecisionRightSet: Codable, Hashable, Sendable {
        /// Daily limit for this record.
        var dailyLimit: DailyLimit? = nil
        /// Person authorized to exercise the decision right.
        var personId: PersonId? = nil
        /// Rule for this record.
        var rule: KnownDecisionRule
        /// Who for this record.
        var who: KnownDecider
    }
    struct CommandSkillRun: Codable, Hashable, Sendable {
        /// Model for this record.
        var model: ModelId? = nil
        /// Skill for this record.
        var skill: SkillId
        /// What to ask the skill. Without it the hub runs the skill's default ask.
        var text: String? = nil
        /// Explicit destination when the skill is run from shared work.
        var topicId: TopicId? = nil
    }
    struct CommandAccessSet: Codable, Hashable, Sendable {
        /// Access for this record.
        var access: AccessGrantInput
        /// Identifier of the associated person.
        var personId: PersonId
        /// Identifier of the associated topic.
        var topicId: TopicId
    }
    struct CommandAccessInvite: Codable, Hashable, Sendable {
        /// Name or email for this record.
        var nameOrEmail: String
        /// Identifier of the associated topic.
        var topicId: TopicId
    }
    struct CommandPinMove: Codable, Hashable, Sendable {
        /// Identifier of the associated pin.
        var pinId: PinId
        /// To for this record.
        var to: UInt8
    }
    struct CommandTopicSeen: Codable, Hashable, Sendable {
        /// Identifier of the associated topic.
        var topicId: TopicId
    }
    struct CommandStageAssign: Codable, Hashable, Sendable {
        /// Identifier of the associated person.
        var personId: PersonId
        /// Stage for this record.
        var stage: String
        /// Identifier of the associated topic.
        var topicId: TopicId
    }
    struct CommandAccessRevoke: Codable, Hashable, Sendable {
        /// Identifier of the associated invitation.
        var invitationId: InvitationId
    }
    struct CommandAccessAccept: Codable, Hashable, Sendable {
        /// Invitation accepted by its recipient.
        var invitationId: InvitationId
    }
    struct CommandAccessStatusLink: Codable, Hashable, Sendable {
        /// Enable the link or revoke it. Omission enables it.
        var enabled: Bool? = nil
        /// Identifier of the associated topic.
        var topicId: TopicId
    }
    struct CommandSkillCreate: Codable, Hashable, Sendable {
        /// Description for this record.
        var description: String
    }
    struct CommandGuardrailSet: Codable, Hashable, Sendable {
        /// Guardrail to switch. The name is still accepted without it.
        var id: String? = nil
        /// Name shown to the reader.
        var name: String
        /// On for this record.
        var on: Bool
    }
    struct CommandPullHold: Codable, Hashable, Sendable {
        /// Identifier of the associated pull.
        var pullId: PullId
    }
    struct CommandPullUnhold: Codable, Hashable, Sendable {
        /// Auto-merge pull request whose hold is lifted.
        var pullId: PullId
    }
    struct CommandConnectionConnect: Codable, Hashable, Sendable {
        /// Identifier of the associated connection.
        var connectionId: ConnectionId
    }
    /// The runtime account that needs to be signed in before the command can run.
    struct CommandAccountSignInStart: Codable, Hashable, Sendable {
        var account: String
        var node: String
        var runtime: String
    }
    struct CommandAccountSignInCode: Codable, Hashable, Sendable {
        /// Base64 of the code sealed to the sign-in's age recipient.
        var sealed: String
        var signInId: SignInId
    }
    struct CommandAccountSignInCancel: Codable, Hashable, Sendable {
        var signInId: SignInId
    }
    /// Read one node's key-transport public key. The Mac's introduction is both public keys and both signatures.
    struct CommandAccountApiKeyTransport: Codable, Hashable, Sendable {
        /// Base64 of the Mac's ML-DSA public key.
        var mldsaPublic: String
        /// Base64 of the ML-DSA signature over the introduction.
        var mldsaSignature: String
        /// The node whose key-transport key is read.
        var node: String
        /// Base64 of the Mac's P-256 public key.
        var p256Public: String
        /// Base64 of the P-256 signature over the introduction.
        var p256Signature: String
    }
    /// Carry one sealed API key to a node (ADR-0052). The hub does not open the seal.
    struct CommandAccountApiKeyTransfer: Codable, Hashable, Sendable {
        /// The node the sealed transfer is for.
        var node: String
        /// The seal, and the transfer id in the clear.
        var transfer: ApiKeyTransfer
    }
    struct CommandModuleSwitch: Codable, Hashable, Sendable {
        /// Identifier of the associated module.
        var moduleId: KnownModuleId
    }
    struct CommandHandoverConfirm: Codable, Hashable, Sendable {
        /// Identifier of the associated lane.
        var laneId: LaneId
    }
    struct CommandRecentVisit: Codable, Hashable, Sendable {
        /// Page the reader just opened.
        var target: TargetInput
    }
    /// A user request accepted by the cockpit.
    enum Command: Codable, Hashable, Sendable {
        case commentCreate(CommandCommentCreate)
        case commentReply(CommandCommentReply)
        case commentResolve(CommandCommentResolve)
        case commentReopen(CommandCommentReopen)
        case decisionLater(CommandDecisionLater)
        case decisionBringBack(CommandDecisionBringBack)
        case decisionApprove(CommandDecisionApprove)
        case decisionDecline(CommandDecisionDecline)
        case decisionUndo(CommandDecisionUndo)
        case decisionChoose(CommandDecisionChoose)
        case decisionChange(CommandDecisionChange)
        case agentActionUndo(CommandAgentActionUndo)
        case agentActionRedo(CommandAgentActionRedo)
        case laneFile(CommandLaneFile)
        case laneMove(CommandLaneMove)
        case laneUndoFile(CommandLaneUndoFile)
        case laneAct(CommandLaneAct)
        case personRemind(CommandPersonRemind)
        case goalAsk(CommandGoalAsk)
        case messageSend(CommandMessageSend)
        case messageRelabel(CommandMessageRelabel)
        case sinceEdit(CommandSinceEdit)
        case pinAdd(CommandPinAdd)
        case pinRemove(CommandPinRemove)
        case prefsSet(CommandPrefsSet)
        case decisionRightSet(CommandDecisionRightSet)
        case skillRun(CommandSkillRun)
        case accessSet(CommandAccessSet)
        case accessInvite(CommandAccessInvite)
        case pinMove(CommandPinMove)
        case topicSeen(CommandTopicSeen)
        case stageAssign(CommandStageAssign)
        case accessRevoke(CommandAccessRevoke)
        case accessAccept(CommandAccessAccept)
        case accessStatusLink(CommandAccessStatusLink)
        case skillCreate(CommandSkillCreate)
        case guardrailSet(CommandGuardrailSet)
        case pullHold(CommandPullHold)
        case pullUnhold(CommandPullUnhold)
        case connectionConnect(CommandConnectionConnect)
        case accountSignInStart(CommandAccountSignInStart)
        case accountSignInCode(CommandAccountSignInCode)
        case accountSignInCancel(CommandAccountSignInCancel)
        case accountApiKeyTransport(CommandAccountApiKeyTransport)
        case accountApiKeyTransfer(CommandAccountApiKeyTransfer)
        case moduleSwitch(CommandModuleSwitch)
        case handoverConfirm(CommandHandoverConfirm)
        case recentVisit(CommandRecentVisit)

        private enum TagKey: String, CodingKey { case tag = "type" }

        init(from decoder: any Decoder) throws {
            let tag = try decoder.container(keyedBy: TagKey.self).decode(String.self, forKey: .tag)
            switch tag {
            case "comment.create": self = .commentCreate(try CommandCommentCreate(from: decoder))
            case "comment.reply": self = .commentReply(try CommandCommentReply(from: decoder))
            case "comment.resolve": self = .commentResolve(try CommandCommentResolve(from: decoder))
            case "comment.reopen": self = .commentReopen(try CommandCommentReopen(from: decoder))
            case "decision.later": self = .decisionLater(try CommandDecisionLater(from: decoder))
            case "decision.bringBack": self = .decisionBringBack(try CommandDecisionBringBack(from: decoder))
            case "decision.approve": self = .decisionApprove(try CommandDecisionApprove(from: decoder))
            case "decision.decline": self = .decisionDecline(try CommandDecisionDecline(from: decoder))
            case "decision.undo": self = .decisionUndo(try CommandDecisionUndo(from: decoder))
            case "decision.choose": self = .decisionChoose(try CommandDecisionChoose(from: decoder))
            case "decision.change": self = .decisionChange(try CommandDecisionChange(from: decoder))
            case "agentAction.undo": self = .agentActionUndo(try CommandAgentActionUndo(from: decoder))
            case "agentAction.redo": self = .agentActionRedo(try CommandAgentActionRedo(from: decoder))
            case "lane.file": self = .laneFile(try CommandLaneFile(from: decoder))
            case "lane.move": self = .laneMove(try CommandLaneMove(from: decoder))
            case "lane.undoFile": self = .laneUndoFile(try CommandLaneUndoFile(from: decoder))
            case "lane.act": self = .laneAct(try CommandLaneAct(from: decoder))
            case "person.remind": self = .personRemind(try CommandPersonRemind(from: decoder))
            case "goal.ask": self = .goalAsk(try CommandGoalAsk(from: decoder))
            case "message.send": self = .messageSend(try CommandMessageSend(from: decoder))
            case "message.relabel": self = .messageRelabel(try CommandMessageRelabel(from: decoder))
            case "since.edit": self = .sinceEdit(try CommandSinceEdit(from: decoder))
            case "pin.add": self = .pinAdd(try CommandPinAdd(from: decoder))
            case "pin.remove": self = .pinRemove(try CommandPinRemove(from: decoder))
            case "prefs.set": self = .prefsSet(try CommandPrefsSet(from: decoder))
            case "decisionRight.set": self = .decisionRightSet(try CommandDecisionRightSet(from: decoder))
            case "skill.run": self = .skillRun(try CommandSkillRun(from: decoder))
            case "access.set": self = .accessSet(try CommandAccessSet(from: decoder))
            case "access.invite": self = .accessInvite(try CommandAccessInvite(from: decoder))
            case "pin.move": self = .pinMove(try CommandPinMove(from: decoder))
            case "topic.seen": self = .topicSeen(try CommandTopicSeen(from: decoder))
            case "stage.assign": self = .stageAssign(try CommandStageAssign(from: decoder))
            case "access.revoke": self = .accessRevoke(try CommandAccessRevoke(from: decoder))
            case "access.accept": self = .accessAccept(try CommandAccessAccept(from: decoder))
            case "access.statusLink": self = .accessStatusLink(try CommandAccessStatusLink(from: decoder))
            case "skill.create": self = .skillCreate(try CommandSkillCreate(from: decoder))
            case "guardrail.set": self = .guardrailSet(try CommandGuardrailSet(from: decoder))
            case "pull.hold": self = .pullHold(try CommandPullHold(from: decoder))
            case "pull.unhold": self = .pullUnhold(try CommandPullUnhold(from: decoder))
            case "connection.connect": self = .connectionConnect(try CommandConnectionConnect(from: decoder))
            case "account.signIn.start": self = .accountSignInStart(try CommandAccountSignInStart(from: decoder))
            case "account.signIn.code": self = .accountSignInCode(try CommandAccountSignInCode(from: decoder))
            case "account.signIn.cancel": self = .accountSignInCancel(try CommandAccountSignInCancel(from: decoder))
            case "account.apiKey.transport": self = .accountApiKeyTransport(try CommandAccountApiKeyTransport(from: decoder))
            case "account.apiKey.transfer": self = .accountApiKeyTransfer(try CommandAccountApiKeyTransfer(from: decoder))
            case "module.switch": self = .moduleSwitch(try CommandModuleSwitch(from: decoder))
            case "handover.confirm": self = .handoverConfirm(try CommandHandoverConfirm(from: decoder))
            case "recent.visit": self = .recentVisit(try CommandRecentVisit(from: decoder))
            default: throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "unknown Command \(tag)"))
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: TagKey.self)
            switch self {
            case .commentCreate(let value):
                try container.encode("comment.create", forKey: .tag)
                try value.encode(to: encoder)
            case .commentReply(let value):
                try container.encode("comment.reply", forKey: .tag)
                try value.encode(to: encoder)
            case .commentResolve(let value):
                try container.encode("comment.resolve", forKey: .tag)
                try value.encode(to: encoder)
            case .commentReopen(let value):
                try container.encode("comment.reopen", forKey: .tag)
                try value.encode(to: encoder)
            case .decisionLater(let value):
                try container.encode("decision.later", forKey: .tag)
                try value.encode(to: encoder)
            case .decisionBringBack(let value):
                try container.encode("decision.bringBack", forKey: .tag)
                try value.encode(to: encoder)
            case .decisionApprove(let value):
                try container.encode("decision.approve", forKey: .tag)
                try value.encode(to: encoder)
            case .decisionDecline(let value):
                try container.encode("decision.decline", forKey: .tag)
                try value.encode(to: encoder)
            case .decisionUndo(let value):
                try container.encode("decision.undo", forKey: .tag)
                try value.encode(to: encoder)
            case .decisionChoose(let value):
                try container.encode("decision.choose", forKey: .tag)
                try value.encode(to: encoder)
            case .decisionChange(let value):
                try container.encode("decision.change", forKey: .tag)
                try value.encode(to: encoder)
            case .agentActionUndo(let value):
                try container.encode("agentAction.undo", forKey: .tag)
                try value.encode(to: encoder)
            case .agentActionRedo(let value):
                try container.encode("agentAction.redo", forKey: .tag)
                try value.encode(to: encoder)
            case .laneFile(let value):
                try container.encode("lane.file", forKey: .tag)
                try value.encode(to: encoder)
            case .laneMove(let value):
                try container.encode("lane.move", forKey: .tag)
                try value.encode(to: encoder)
            case .laneUndoFile(let value):
                try container.encode("lane.undoFile", forKey: .tag)
                try value.encode(to: encoder)
            case .laneAct(let value):
                try container.encode("lane.act", forKey: .tag)
                try value.encode(to: encoder)
            case .personRemind(let value):
                try container.encode("person.remind", forKey: .tag)
                try value.encode(to: encoder)
            case .goalAsk(let value):
                try container.encode("goal.ask", forKey: .tag)
                try value.encode(to: encoder)
            case .messageSend(let value):
                try container.encode("message.send", forKey: .tag)
                try value.encode(to: encoder)
            case .messageRelabel(let value):
                try container.encode("message.relabel", forKey: .tag)
                try value.encode(to: encoder)
            case .sinceEdit(let value):
                try container.encode("since.edit", forKey: .tag)
                try value.encode(to: encoder)
            case .pinAdd(let value):
                try container.encode("pin.add", forKey: .tag)
                try value.encode(to: encoder)
            case .pinRemove(let value):
                try container.encode("pin.remove", forKey: .tag)
                try value.encode(to: encoder)
            case .prefsSet(let value):
                try container.encode("prefs.set", forKey: .tag)
                try value.encode(to: encoder)
            case .decisionRightSet(let value):
                try container.encode("decisionRight.set", forKey: .tag)
                try value.encode(to: encoder)
            case .skillRun(let value):
                try container.encode("skill.run", forKey: .tag)
                try value.encode(to: encoder)
            case .accessSet(let value):
                try container.encode("access.set", forKey: .tag)
                try value.encode(to: encoder)
            case .accessInvite(let value):
                try container.encode("access.invite", forKey: .tag)
                try value.encode(to: encoder)
            case .pinMove(let value):
                try container.encode("pin.move", forKey: .tag)
                try value.encode(to: encoder)
            case .topicSeen(let value):
                try container.encode("topic.seen", forKey: .tag)
                try value.encode(to: encoder)
            case .stageAssign(let value):
                try container.encode("stage.assign", forKey: .tag)
                try value.encode(to: encoder)
            case .accessRevoke(let value):
                try container.encode("access.revoke", forKey: .tag)
                try value.encode(to: encoder)
            case .accessAccept(let value):
                try container.encode("access.accept", forKey: .tag)
                try value.encode(to: encoder)
            case .accessStatusLink(let value):
                try container.encode("access.statusLink", forKey: .tag)
                try value.encode(to: encoder)
            case .skillCreate(let value):
                try container.encode("skill.create", forKey: .tag)
                try value.encode(to: encoder)
            case .guardrailSet(let value):
                try container.encode("guardrail.set", forKey: .tag)
                try value.encode(to: encoder)
            case .pullHold(let value):
                try container.encode("pull.hold", forKey: .tag)
                try value.encode(to: encoder)
            case .pullUnhold(let value):
                try container.encode("pull.unhold", forKey: .tag)
                try value.encode(to: encoder)
            case .connectionConnect(let value):
                try container.encode("connection.connect", forKey: .tag)
                try value.encode(to: encoder)
            case .accountSignInStart(let value):
                try container.encode("account.signIn.start", forKey: .tag)
                try value.encode(to: encoder)
            case .accountSignInCode(let value):
                try container.encode("account.signIn.code", forKey: .tag)
                try value.encode(to: encoder)
            case .accountSignInCancel(let value):
                try container.encode("account.signIn.cancel", forKey: .tag)
                try value.encode(to: encoder)
            case .accountApiKeyTransport(let value):
                try container.encode("account.apiKey.transport", forKey: .tag)
                try value.encode(to: encoder)
            case .accountApiKeyTransfer(let value):
                try container.encode("account.apiKey.transfer", forKey: .tag)
                try value.encode(to: encoder)
            case .moduleSwitch(let value):
                try container.encode("module.switch", forKey: .tag)
                try value.encode(to: encoder)
            case .handoverConfirm(let value):
                try container.encode("handover.confirm", forKey: .tag)
                try value.encode(to: encoder)
            case .recentVisit(let value):
                try container.encode("recent.visit", forKey: .tag)
                try value.encode(to: encoder)
            }
        }
    }

    /// Receipt and sequenced updates produced by an accepted command.
    struct CommandResult: Codable, Hashable, Sendable {
        /// The node's answer to an API-key command: its key and whether the Mac is trusted, or the last four of a stored key.
        var apiKey: ApiKeyAnswer? = nil
        /// Updated thread, present for a comment command.
        var comment: CommentView? = nil
        /// Events for this record.
        var events: [FeedEvent]
        /// The link that lets the invited person sign in, present only in the answer to the access.invite that made it. The
        /// hub shows it once: a repeat of the command answers without it.
        var invitation: InvitationLink? = nil
        /// Identifier of the associated lane.
        @Present var laneId: LaneId?
        /// Message for this record.
        @Present var message: Message?
        /// Ok for this record.
        var ok: Bool
        /// Receipt for this record.
        @Present var receipt: Receipt?
        /// State of a CLI sign-in, present only in answers to account.signIn.start, account.signIn.code and
        /// account.signIn.cancel. A repeat answers with a null link and user code.
        var signIn: SignInState? = nil
    }

    /// Identifier of a page comment.
    struct CommentId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: CommentId, right: CommentId) -> Bool { left.rawValue < right.rawValue }
    }

    /// An item as identified on its page.
    struct CommentItem: Codable, Hashable, Sendable {
        var kind: CommentItemKind
        var id: String
        /// The item's visible label when the comment was written.
        var label: String
    }

    /// The kind of item shown on a commentable page.
    enum CommentItemKind: Codable, Hashable, Sendable {
        case deal
        case task
        case decision
        case draft
        case step
        case chart
        case pull
        case briefLine
        case lane
        case check
        case blocker
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "deal": self = .deal
            case "task": self = .task
            case "decision": self = .decision
            case "draft": self = .draft
            case "step": self = .step
            case "chart": self = .chart
            case "pull": self = .pull
            case "briefLine": self = .briefLine
            case "lane": self = .lane
            case "check": self = .check
            case "blocker": self = .blocker
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .deal: try container.encode("deal")
            case .task: try container.encode("task")
            case .decision: try container.encode("decision")
            case .draft: try container.encode("draft")
            case .step: try container.encode("step")
            case .chart: try container.encode("chart")
            case .pull: try container.encode("pull")
            case .briefLine: try container.encode("briefLine")
            case .lane: try container.encode("lane")
            case .check: try container.encode("check")
            case .blocker: try container.encode("blocker")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// One turn by a person or agent, in the order it was added to the thread.
    struct CommentMessage: Codable, Hashable, Sendable {
        var id: CommentMessageId
        var at: Timestamp
        var author: Actor
        /// True for a notice authored by the hub, which uses the existing agent kind with id `hub`.
        /// Older writers omit this field. Added in 1.8.0.
        var system: Bool? = nil
        var text: String
    }

    /// Identifier of a message in a comment thread.
    struct CommentMessageId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: CommentMessageId, right: CommentMessageId) -> Bool { left.rawValue < right.rawValue }
    }

    struct CommentPageBrief: Codable, Hashable, Sendable {
    }
    struct CommentPageManager: Codable, Hashable, Sendable {
    }
    struct CommentPageDrafts: Codable, Hashable, Sendable {
    }
    struct CommentPagePulls: Codable, Hashable, Sendable {
    }
    struct CommentPageDecisions: Codable, Hashable, Sendable {
    }
    struct CommentPageTopic: Codable, Hashable, Sendable {
        var id: TopicId
    }
    struct CommentPageLane: Codable, Hashable, Sendable {
        var id: LaneId
    }
    struct CommentPageDecision: Codable, Hashable, Sendable {
        var id: DecisionId
    }
    /// A page with its own list of comments.
    enum CommentPage: Codable, Hashable, Sendable {
        case brief(CommentPageBrief)
        case manager(CommentPageManager)
        case drafts(CommentPageDrafts)
        case pulls(CommentPagePulls)
        case decisions(CommentPageDecisions)
        case topic(CommentPageTopic)
        case lane(CommentPageLane)
        case decision(CommentPageDecision)

        private enum TagKey: String, CodingKey { case tag = "kind" }

        init(from decoder: any Decoder) throws {
            let tag = try decoder.container(keyedBy: TagKey.self).decode(String.self, forKey: .tag)
            switch tag {
            case "brief": self = .brief(try CommentPageBrief(from: decoder))
            case "manager": self = .manager(try CommentPageManager(from: decoder))
            case "drafts": self = .drafts(try CommentPageDrafts(from: decoder))
            case "pulls": self = .pulls(try CommentPagePulls(from: decoder))
            case "decisions": self = .decisions(try CommentPageDecisions(from: decoder))
            case "topic": self = .topic(try CommentPageTopic(from: decoder))
            case "lane": self = .lane(try CommentPageLane(from: decoder))
            case "decision": self = .decision(try CommentPageDecision(from: decoder))
            default: throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "unknown CommentPage \(tag)"))
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: TagKey.self)
            switch self {
            case .brief(let value):
                try container.encode("brief", forKey: .tag)
                try value.encode(to: encoder)
            case .manager(let value):
                try container.encode("manager", forKey: .tag)
                try value.encode(to: encoder)
            case .drafts(let value):
                try container.encode("drafts", forKey: .tag)
                try value.encode(to: encoder)
            case .pulls(let value):
                try container.encode("pulls", forKey: .tag)
                try value.encode(to: encoder)
            case .decisions(let value):
                try container.encode("decisions", forKey: .tag)
                try value.encode(to: encoder)
            case .topic(let value):
                try container.encode("topic", forKey: .tag)
                try value.encode(to: encoder)
            case .lane(let value):
                try container.encode("lane", forKey: .tag)
                try value.encode(to: encoder)
            case .decision(let value):
                try container.encode("decision", forKey: .tag)
                try value.encode(to: encoder)
            }
        }
    }

    /// Whether a comment's thread is open to replies or resolved.
    enum CommentState: Codable, Hashable, Sendable {
        case open
        case resolved
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "open": self = .open
            case "resolved": self = .resolved
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .open: try container.encode("open")
            case .resolved: try container.encode("resolved")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    struct CommentTargetItem: Codable, Hashable, Sendable {
        var item: CommentItem
    }
    struct CommentTargetWords: Codable, Hashable, Sendable {
        var item: CommentItem
        var words: CommentWords
    }
    struct CommentTargetSection: Codable, Hashable, Sendable {
        /// The section heading when the comment was written.
        var label: String
        var sectionId: String
    }
    /// What the comment points at, also usable when the item has since moved or changed.
    enum CommentTarget: Codable, Hashable, Sendable {
        case item(CommentTargetItem)
        case words(CommentTargetWords)
        case section(CommentTargetSection)

        private enum TagKey: String, CodingKey { case tag = "kind" }

        init(from decoder: any Decoder) throws {
            let tag = try decoder.container(keyedBy: TagKey.self).decode(String.self, forKey: .tag)
            switch tag {
            case "item": self = .item(try CommentTargetItem(from: decoder))
            case "words": self = .words(try CommentTargetWords(from: decoder))
            case "section": self = .section(try CommentTargetSection(from: decoder))
            default: throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "unknown CommentTarget \(tag)"))
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: TagKey.self)
            switch self {
            case .item(let value):
                try container.encode("item", forKey: .tag)
                try value.encode(to: encoder)
            case .words(let value):
                try container.encode("words", forKey: .tag)
                try value.encode(to: encoder)
            case .section(let value):
                try container.encode("section", forKey: .tag)
                try value.encode(to: encoder)
            }
        }
    }

    /// A comment with its complete thread. The first message is the original comment.
    struct CommentView: Codable, Hashable, Sendable {
        var id: CommentId
        var at: Timestamp
        var author: Actor
        var messages: [CommentMessage]
        var page: CommentPage
        var recipient: Actor
        var state: CommentState
        var target: CommentTarget
        /// The selected field changed or disappeared since the comment was created.
        var wordsChanged: Bool
    }

    /// Words selected within a named text field on an item.
    struct CommentWords: Codable, Hashable, Sendable {
        /// Exclusive UTF-16 offset in the field.
        var end: UInt32
        var field: String
        var quote: String
        /// Inclusive UTF-16 offset in the field.
        var start: UInt32
    }

    /// A page's comments, open first and newest first within each state.
    struct CommentsView: Codable, Hashable, Sendable {
        var items: [CommentView]
        var page: CommentPage
    }

    /// Connection for the cockpit.
    struct Connection: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: ConnectionId
        /// Capacity for this record.
        @Present var capacity: MeasuredValue?
        /// Name shown to the reader.
        var name: String
        /// Purpose for this record.
        var purpose: String
        /// What the grant lets agents do, or null when the connection has no grant. The action gateway refuses a write beyond the scope.
        @Present var scope: ConnectionScope?
        /// Current state of the record.
        var state: ConnectionState
    }

    /// Identifier of a service connection.
    struct ConnectionId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: ConnectionId, right: ConnectionId) -> Bool { left.rawValue < right.rawValue }
    }

    /// What a connection's grant lets agents do. The action gateway refuses a write beyond the scope.
    enum ConnectionScope: Codable, Hashable, Sendable {
        case read
        case draftsOnly
        case readWrite
        case runsLanes
        case agent
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "read": self = .read
            case "draftsOnly": self = .draftsOnly
            case "readWrite": self = .readWrite
            case "runsLanes": self = .runsLanes
            case "agent": self = .agent
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .read: try container.encode("read")
            case .draftsOnly: try container.encode("draftsOnly")
            case .readWrite: try container.encode("readWrite")
            case .runsLanes: try container.encode("runsLanes")
            case .agent: try container.encode("agent")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Connection state for the cockpit.
    enum ConnectionState: Codable, Hashable, Sendable {
        case connected
        case signedIn
        case addKey
        case signIn
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "connected": self = .connected
            case "signedIn": self = .signedIn
            case "addKey": self = .addKey
            case "signIn": self = .signIn
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .connected: try container.encode("connected")
            case .signedIn: try container.encode("signedIn")
            case .addKey: try container.encode("addKey")
            case .signIn: try container.encode("signIn")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Daily allowance for a rule delegated to an agent.
    enum DailyLimit: Int, Codable, Hashable, Sendable {
        case n5 = 5
        case n20 = 20
        case n60 = 60
    }

    /// Deal for the cockpit.
    struct Deal: Codable, Hashable, Sendable {
        /// Alt for this record.
        @Present var alt: DealAlt?
        /// Chart day for this record.
        @Present var chartDay: Int64?
        /// Close for this record.
        @Present var close: String?
        /// Confidence for this record.
        @Present var confidence: String?
        /// Unit cost when the cohort is measured by cost per lead.
        @Present var costPerLead: Money?
        /// Evidence for this record.
        var evidence: String
        /// Identifier of the associated lane.
        @Present var laneId: LaneId?
        /// Name shown to the reader.
        var name: String
        /// Next for this record.
        @Present var next: String?
        /// Short for this record.
        var short: String
        /// Stage for this record.
        var stage: String
        /// Destination to open in the cockpit.
        var target: Target
        /// Value for this record.
        @Present var value: MeasuredValue?
    }

    /// Deal alt for the cockpit.
    struct DealAlt: Codable, Hashable, Sendable {
        /// Identifier of the associated decision.
        var decisionId: DecisionId
        /// Next for this record.
        @Present var next: String?
        /// Short for this record.
        @Present var short: String?
        /// Stage for this record.
        @Present var stage: String?
    }

    /// Decider for the cockpit.
    enum Decider: Codable, Hashable, Sendable {
        case you
        case agent
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "you": self = .you
            case "agent": self = .agent
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .you: try container.encode("you")
            case .agent: try container.encode("agent")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// An example shown as written.
    struct DecisionBlockExample: Codable, Hashable, Sendable {
        /// Selectable plain text.
        var text: String
        /// Optional heading for this block.
        var title: String? = nil
    }
    /// A passage to paste elsewhere.
    struct DecisionBlockCopy: Codable, Hashable, Sendable {
        /// The exact words put on the pasteboard.
        var text: String
        /// Optional heading for this block.
        var title: String? = nil
    }
    /// One change, in reading order.
    struct DecisionBlockComparison: Codable, Hashable, Sendable {
        /// The proposed words.
        var after: DecisionSide
        /// Optional heading for this block.
        var title: String? = nil
        /// The current words.
        var today: DecisionSide
    }
    /// One still image. Fetch its bytes inside this decision. Added in 1.17.0.
    struct DecisionBlockPicture: Codable, Hashable, Sendable {
        /// The opaque picture id.
        var id: String
        /// What the reader learns from it.
        var alt: String
        /// Why the picture matters.
        var caption: String
        /// Original height in pixels.
        var height: UInt32
        /// Original width in pixels.
        var width: UInt32
    }
    /// A literal part of the decision case. Added in 1.16.0.
    enum DecisionBlock: Codable, Hashable, Sendable {
        case example(DecisionBlockExample)
        case copy(DecisionBlockCopy)
        case comparison(DecisionBlockComparison)
        case picture(DecisionBlockPicture)
        /// A tag a newer hub sends that this reader does not know.
        case unknown(String, text: String? = nil)

        private enum TagKey: String, CodingKey { case tag = "kind"; case text }

        init(from decoder: any Decoder) throws {
            let tag = try decoder.container(keyedBy: TagKey.self).decode(String.self, forKey: .tag)
            switch tag {
            case "example": self = .example(try DecisionBlockExample(from: decoder))
            case "copy": self = .copy(try DecisionBlockCopy(from: decoder))
            case "comparison": self = .comparison(try DecisionBlockComparison(from: decoder))
            case "picture": self = .picture(try DecisionBlockPicture(from: decoder))
            default:
                let container = try decoder.container(keyedBy: TagKey.self)
                self = .unknown(tag, text: try? container.decode(String.self, forKey: .text))
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: TagKey.self)
            switch self {
            case .example(let value):
                try container.encode("example", forKey: .tag)
                try value.encode(to: encoder)
            case .copy(let value):
                try container.encode("copy", forKey: .tag)
                try value.encode(to: encoder)
            case .comparison(let value):
                try container.encode("comparison", forKey: .tag)
                try value.encode(to: encoder)
            case .picture(let value):
                try container.encode("picture", forKey: .tag)
                try value.encode(to: encoder)
            case .unknown(let tag, let text):
                try container.encode(tag, forKey: .tag)
                try container.encodeIfPresent(text, forKey: .text)
            }
        }
    }

    /// How to display the question. An unrecognized or missing format must preserve every character.
    enum DecisionContextKind: Codable, Hashable, Sendable {
        case markdown
        case screen
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "markdown": self = .markdown
            case "screen": self = .screen
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .markdown: try container.encode("markdown")
            case .screen: try container.encode("screen")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// A number shown under one side of a comparison. Added in 1.21.0.
    struct DecisionFigure: Codable, Hashable, Sendable {
        /// A short qualification or source. Added in 1.21.0.
        var note: String? = nil
        /// The number in words, including its unit. Added in 1.21.0.
        var value: String
    }

    /// Identifier of a decision.
    struct DecisionId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: DecisionId, right: DecisionId) -> Bool { left.rawValue < right.rawValue }
    }

    /// What the owner is being asked for.
    enum DecisionNeed: Codable, Hashable, Sendable {
        case decision
        case task
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "decision": self = .decision
            case "task": self = .task
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .decision: try container.encode("decision")
            case .task: try container.encode("task")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// One answer of a decision, chosen with `decision.choose`.
    struct DecisionOption: Codable, Hashable, Sendable {
        /// Optional explanation of what happens when this answer is chosen. Added in 1.22.0.
        var detail: String? = nil
        /// What `decision.choose` names.
        var key: String
        /// The words on the button.
        var label: String
        /// Whether the asker recommends this one.
        var recommended: Bool
    }

    /// Position within the decision queue as seen by this reader.
    struct DecisionPosition: Codable, Hashable, Sendable {
        /// Index for this record.
        var index: Int64
        /// Of for this record.
        var of: Int64
        /// Open for this record.
        var open: Int64
    }

    /// Decision queue view for the cockpit.
    struct DecisionQueueView: Codable, Hashable, Sendable {
        /// Items for this record.
        var items: [QueueItem]
        /// Open for this record.
        var open: Int64
        /// Total for this record.
        var total: Int64
    }

    /// Decision right for the cockpit. A right with a daily limit counts what it has used today. At the limit the next item of that rule becomes a decision in Decide (the action gateway does this in the real hub).
    struct DecisionRight: Codable, Hashable, Sendable {
        /// Daily limit for this record.
        @Present var dailyLimit: DailyLimit?
        /// Explanation shown alongside the summary.
        var detail: String
        /// Person explicitly granted this decision right. Topic work access by itself does not grant it.
        @Present var personId: PersonId?
        /// Time the count resets, or null when the right is yours.
        @Present var resetsAt: Timestamp?
        /// Risky for this record.
        var risky: Bool
        /// Rule for this record.
        var rule: DecisionRule
        /// Title displayed above the record.
        var title: String
        /// Items decided under this right today, or null when the right is yours.
        @Present var usedToday: Int64?
        /// Who for this record.
        var who: Decider
    }

    /// Decision rule for the cockpit.
    enum DecisionRule: Codable, Hashable, Sendable {
        case inYourName
        case hardToUndo
        case onlyYouKnow
        case insideGuardrails
        case overWeeklyCap
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "inYourName": self = .inYourName
            case "hardToUndo": self = .hardToUndo
            case "onlyYouKnow": self = .onlyYouKnow
            case "insideGuardrails": self = .insideGuardrails
            case "overWeeklyCap": self = .overWeeklyCap
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .inYourName: try container.encode("inYourName")
            case .hardToUndo: try container.encode("hardToUndo")
            case .onlyYouKnow: try container.encode("onlyYouKnow")
            case .insideGuardrails: try container.encode("insideGuardrails")
            case .overWeeklyCap: try container.encode("overWeeklyCap")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// A numbered part of the case on the decision page. Added in 1.16.0.
    struct DecisionSection: Codable, Hashable, Sendable {
        /// Markdown for the reader, including lists and tables. Added in 1.16.0.
        var text: String
        /// Heading without its page number. Added in 1.16.0.
        var title: String
    }

    /// A literal passage.
    struct DecisionSideText: Codable, Hashable, Sendable {
        /// The figure for this side. Added in 1.21.0.
        var figure: DecisionFigure? = nil
        /// Plain text, with whitespace intact.
        var text: String
    }
    /// One still image. Fetch its bytes inside this decision. Added in 1.17.0.
    struct DecisionSidePicture: Codable, Hashable, Sendable {
        /// The opaque picture id.
        var id: String
        /// What the reader learns from it.
        var alt: String
        /// Why the picture matters.
        var caption: String
        /// The figure for this side. Added in 1.21.0.
        var figure: DecisionFigure? = nil
        /// Original height in pixels.
        var height: UInt32
        /// Original width in pixels.
        var width: UInt32
    }
    /// One side of a Today and After comparison. Added in 1.16.0.
    enum DecisionSide: Codable, Hashable, Sendable {
        case text(DecisionSideText)
        case picture(DecisionSidePicture)
        /// A tag a newer hub sends that this reader does not know.
        case unknown(String, text: String? = nil)

        private enum TagKey: String, CodingKey { case tag = "kind"; case text }

        init(from decoder: any Decoder) throws {
            let tag = try decoder.container(keyedBy: TagKey.self).decode(String.self, forKey: .tag)
            switch tag {
            case "text": self = .text(try DecisionSideText(from: decoder))
            case "picture": self = .picture(try DecisionSidePicture(from: decoder))
            default:
                let container = try decoder.container(keyedBy: TagKey.self)
                self = .unknown(tag, text: try? container.decode(String.self, forKey: .text))
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: TagKey.self)
            switch self {
            case .text(let value):
                try container.encode("text", forKey: .tag)
                try value.encode(to: encoder)
            case .picture(let value):
                try container.encode("picture", forKey: .tag)
                try value.encode(to: encoder)
            case .unknown(let tag, let text):
                try container.encode(tag, forKey: .tag)
                try container.encodeIfPresent(text, forKey: .text)
            }
        }
    }

    /// Decision state for the cockpit.
    enum DecisionState: Codable, Hashable, Sendable {
        case open
        case answered
        case approved
        case declined
        case expired
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "open": self = .open
            case "answered": self = .answered
            case "approved": self = .approved
            case "declined": self = .declined
            case "expired": self = .expired
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .open: try container.encode("open")
            case .answered: try container.encode("answered")
            case .approved: try container.encode("approved")
            case .declined: try container.encode("declined")
            case .expired: try container.encode("expired")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// The evidence, consequences and next steps for a decision.
    struct DecisionView: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: DecisionId
        var answers: LetterAnswerContext? = nil
        /// Approve label for this record.
        var approveLabel: String
        /// Literal examples, in filing order, directly after Context. Added in 1.16.0.
        var blocks: [DecisionBlock]? = nil
        /// Whether this reader may decide. The owner always may. A reader with full topic access may
        /// decide through a decision right assigned to them for this rule, except on a goal change.
        /// When false, show the decision and name who decides, and hide Approve, Decline and Undo.
        var canDecide: Bool
        /// Whether the answer given can still be taken back with `decision.undo`: it is queued or delivered and the asker
        /// has not acted on it. Added in 1.15.0.
        var canUndo: Bool? = nil
        /// The short paragraph on the decision card. The full page uses `context`.
        var cardContext: String
        /// Change request for this record.
        @Present var changeRequest: String?
        /// Context for this record.
        @Present var context: String?
        /// Interpret context only when this is markdown. Otherwise show it literally. Added in 1.16.0.
        var contextKind: DecisionContextKind? = nil
        /// Context line for this record.
        var contextLine: String
        /// The word an owner task sends as its answer.
        var doneLabel: String? = nil
        /// Done note for this record.
        var doneNote: String
        /// Time an answer or action is due.
        var dueAt: Timestamp
        /// Goal change for this record.
        @Present var goalChange: GoalChange?
        /// Guardrail for this record.
        @Present var guardrail: String?
        /// If no answer for this record.
        @Present var ifNoAnswer: String?
        /// Identifier of the associated lane.
        @Present var laneId: LaneId?
        /// Absent on hubs that do not support shared Later.
        var laterChoices: [LaterOffer]? = nil
        var laterDates: LaterDates? = nil
        /// When this owner's row returns to the active queue.
        var laterUntil: Timestamp? = nil
        var letter: Letter? = nil
        var letterDelivery: LetterDelivery? = nil
        var letterSummary: LetterSummary? = nil
        /// Minutes for this record.
        var minutes: Int64
        /// Older hubs had one queue of decisions.
        var need: DecisionNeed? = nil
        /// Next steps for this record.
        var nextSteps: [NextStep]
        /// Numbers for this record.
        var numbers: [Stat]
        /// Opportunity for this record.
        @Present var opportunity: Scenario?
        /// Every answer this decision can be given by choosing it, the recommended one first. Empty when it is answered
        /// another way. Added in 1.15.0.
        var options: [DecisionOption]? = nil
        /// Position for this record.
        var position: DecisionPosition
        /// Proof for this record.
        @Present var proof: Proof?
        /// The manager or agent that proposed this, or null when the reader did.
        @Present var proposer: Actor?
        /// Provenance for this record.
        @Present var provenance: Provenance?
        /// Release for this record.
        @Present var release: Release?
        /// Risk for this record.
        @Present var risk: Scenario?
        /// Decision right that governs approval, decline and Undo.
        @Present var rule: DecisionRule?
        /// The filed case after Context, in reading order. Empty on older hubs. Added in 1.16.0.
        var sections: [DecisionSection]? = nil
        /// Short title for this record.
        var shortTitle: String
        /// Current state of the record.
        var state: DecisionState
        /// Suggestion for this record.
        @Present var suggestion: String?
        /// Title displayed above the record.
        var title: String
        /// Identifier of the associated topic.
        var topicId: TopicId
        /// Topic name for this record.
        var topicName: String
        /// Why yours for this record.
        @Present var whyYours: String?
    }

    /// Draft for the cockpit.
    struct Draft: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: DraftId
        /// Body for this record.
        var body: String
        /// Identifier of the associated lane.
        @Present var laneId: LaneId?
        /// Open url for this record.
        var openUrl: String
        /// Skill for this record.
        @Present var skill: String?
        /// Subject for this record.
        var subject: String
        /// To for this record.
        var to: String
        /// Time associated with written.
        var writtenAt: Timestamp
    }

    /// Identifier of a draft.
    struct DraftId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: DraftId, right: DraftId) -> Bool { left.rawValue < right.rawValue }
    }

    /// Drafts summary for the cockpit.
    struct DraftsSummary: Codable, Hashable, Sendable {
        /// Count for this record.
        var count: Int64
        /// Explanation shown alongside the summary.
        var detail: String
        /// Text shown to the reader.
        var text: String
    }

    /// Messages prepared for review in the mail app.
    struct DraftsView: Codable, Hashable, Sendable {
        /// Count for this record.
        var count: Int64
        /// Intro for this record.
        var intro: String
        /// Items for this record.
        var items: [Draft]
    }

    /// Stable application code for a failed request. 1.4.0 adds unauthorized (signed out, revoked, or the device token expired) and step_up_required (the command needs a fresh passkey). 1.7.0 adds unavailable (the hub cannot take this now, because it is updating). 1.12.0 adds signInNeeded (the selected node's runtime needs a sign-in before it can start a lane). These additions are reader-fallback values: a reader that does not know one keeps the response.
    enum ErrorCode: Codable, Hashable, Sendable {
        case badRequest
        case notFound
        case forbidden
        case conflict
        case limitReached
        case skillDisabled
        case unsupportedMediaType
        case payloadTooLarge
        case methodNotAllowed
        case `internal`
        case idempotencyKeyReused
        case rateLimited
        case unauthorized
        case stepUpRequired
        case letterSignatureRequired
        case letterApprovalMismatch
        case unavailable
        case signInNeeded
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "badRequest": self = .badRequest
            case "notFound": self = .notFound
            case "forbidden": self = .forbidden
            case "conflict": self = .conflict
            case "limitReached": self = .limitReached
            case "skillDisabled": self = .skillDisabled
            case "unsupportedMediaType": self = .unsupportedMediaType
            case "payloadTooLarge": self = .payloadTooLarge
            case "methodNotAllowed": self = .methodNotAllowed
            case "internal": self = .`internal`
            case "idempotencyKeyReused": self = .idempotencyKeyReused
            case "rateLimited": self = .rateLimited
            case "unauthorized": self = .unauthorized
            case "step_up_required": self = .stepUpRequired
            case "letter_signature_required": self = .letterSignatureRequired
            case "letter_approval_mismatch": self = .letterApprovalMismatch
            case "unavailable": self = .unavailable
            case "signInNeeded": self = .signInNeeded
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .badRequest: try container.encode("badRequest")
            case .notFound: try container.encode("notFound")
            case .forbidden: try container.encode("forbidden")
            case .conflict: try container.encode("conflict")
            case .limitReached: try container.encode("limitReached")
            case .skillDisabled: try container.encode("skillDisabled")
            case .unsupportedMediaType: try container.encode("unsupportedMediaType")
            case .payloadTooLarge: try container.encode("payloadTooLarge")
            case .methodNotAllowed: try container.encode("methodNotAllowed")
            case .`internal`: try container.encode("internal")
            case .idempotencyKeyReused: try container.encode("idempotencyKeyReused")
            case .rateLimited: try container.encode("rateLimited")
            case .unauthorized: try container.encode("unauthorized")
            case .stepUpRequired: try container.encode("step_up_required")
            case .letterSignatureRequired: try container.encode("letter_signature_required")
            case .letterApprovalMismatch: try container.encode("letter_approval_mismatch")
            case .unavailable: try container.encode("unavailable")
            case .signInNeeded: try container.encode("signInNeeded")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Re-read the comment and its page list after a state or thread change.
    struct EventCommentChanged: Codable, Hashable, Sendable {
        var commentId: CommentId
        var page: CommentPage
    }
    struct EventDecisionChanged: Codable, Hashable, Sendable {
        /// Identifier of the associated decision.
        var decisionId: DecisionId
        /// Current state of the record.
        var state: DecisionState
    }
    struct EventLaneFiled: Codable, Hashable, Sendable {
        /// Chain for this record.
        var chain: Bool
        /// Group shared with the sibling lanes when an ask was split, or null when it was not split.
        @Present var groupId: String?
        /// Identifier of the associated lane.
        var laneId: LaneId
        /// Schedule that filed the lane, or null when none did.
        @Present var scheduleId: ScheduleId?
        /// Identifier of the associated topic.
        @Present var topicId: TopicId?
    }
    struct EventLaneChanged: Codable, Hashable, Sendable {
        /// Identifier of the associated lane.
        var laneId: LaneId
    }
    struct EventMessagePosted: Codable, Hashable, Sendable {
        /// Message for this record.
        var message: Message
        /// Identifier of the associated thread.
        var threadId: ThreadId
    }
    struct EventPinsChanged: Codable, Hashable, Sendable {
        /// Identifier of the associated pin.
        @Present var pinId: PinId?
    }
    struct EventPrefsChanged: Codable, Hashable, Sendable {
    }
    struct EventAccessChanged: Codable, Hashable, Sendable {
        /// Person whose grant changed, when the event concerns an individual.
        var personId: PersonId? = nil
        /// Identifier of the associated topic.
        @Present var topicId: TopicId?
    }
    struct EventAgentActionChanged: Codable, Hashable, Sendable {
        /// Identifier of the associated action.
        var actionId: ActionId
    }
    struct EventDecisionExpired: Codable, Hashable, Sendable {
        var decisionId: DecisionId
    }
    struct EventLaneRemoved: Codable, Hashable, Sendable {
        var laneId: LaneId
    }
    struct EventThreadChanged: Codable, Hashable, Sendable {
        var threadId: ThreadId
    }
    struct EventTopicChanged: Codable, Hashable, Sendable {
        var topicId: TopicId
    }
    struct EventDraftsChanged: Codable, Hashable, Sendable {
    }
    struct EventBriefChanged: Codable, Hashable, Sendable {
    }
    struct EventBriefPublished: Codable, Hashable, Sendable {
    }
    /// Work that cannot wait for the next brief, including due decisions and stuck lanes with deadlines.
    struct EventAttentionRaised: Codable, Hashable, Sendable {
        var reason: String
        var target: Target
    }
    struct EventGuardrailBreached: Codable, Hashable, Sendable {
        /// Guardrail that was breached.
        var guardrailId: String
        var name: String
        @Present var topicId: TopicId?
    }
    struct EventUsageChanged: Codable, Hashable, Sendable {
    }
    struct EventReleaseChanged: Codable, Hashable, Sendable {
        var decisionId: DecisionId
    }
    /// Re-read the overview after the Manager saves a sheet.
    struct EventOverviewChanged: Codable, Hashable, Sendable {
    }
    struct EventPullChanged: Codable, Hashable, Sendable {
        var pullId: PullId
    }
    struct EventHandoverChanged: Codable, Hashable, Sendable {
        var laneId: LaneId
    }
    struct EventSkillsChanged: Codable, Hashable, Sendable {
    }
    struct EventModuleChanged: Codable, Hashable, Sendable {
        var moduleId: ModuleId
    }
    struct EventFeedReset: Codable, Hashable, Sendable {
    }
    /// A CI run record was created or changed.
    struct EventRunChanged: Codable, Hashable, Sendable {
        /// Lane the run belongs to.
        var laneId: LaneId
        /// Run record that changed.
        var recordId: RecordId
    }
    /// A schedule was created, switched or fired.
    struct EventScheduleChanged: Codable, Hashable, Sendable {
        /// Schedule that changed.
        var scheduleId: ScheduleId
    }
    /// A report changed state or was rescheduled.
    struct EventReportChanged: Codable, Hashable, Sendable {
        /// Report that changed.
        var reportId: ReportId
        /// Topic the report covers.
        var topicId: TopicId
    }
    /// A spot check was recorded.
    struct EventCheckRecorded: Codable, Hashable, Sendable {
        /// Check that was recorded.
        var checkId: CheckId
        /// Topic the check belongs to.
        var topicId: TopicId
    }
    /// A decision right's count or limit changed.
    struct EventDecisionRightChanged: Codable, Hashable, Sendable {
    }
    /// A decision right reached its daily limit; the next item of that rule becomes a decision in Decide.
    struct EventDecisionRightLimitReached: Codable, Hashable, Sendable {
        /// Person whose right it is, or null when the right belongs to the reader.
        @Present var personId: PersonId?
        /// Rule whose daily limit was reached.
        var rule: DecisionRule
    }
    /// A shared resource changed hands or its quota moved.
    struct EventResourceChanged: Codable, Hashable, Sendable {
        /// Resource that changed.
        var resourceId: String
    }
    /// A forecast was scored against what was measured.
    struct EventForecastScored: Codable, Hashable, Sendable {
        /// Forecast that was scored.
        var forecastId: String
        /// Topic whose goal the forecast belongs to.
        var topicId: TopicId
    }
    /// The workspace's members or their access changed.
    struct EventMembersChanged: Codable, Hashable, Sendable {
        /// Person who changed, or null when the change concerns the list as a whole.
        @Present var personId: PersonId?
    }
    /// Re-read the list and any open page with this slug.
    struct EventPageChanged: Codable, Hashable, Sendable {
        var slug: PageSlug
    }
    /// A change notification delivered to cockpit readers.
    enum Event: Codable, Hashable, Sendable {
        case commentChanged(EventCommentChanged)
        case decisionChanged(EventDecisionChanged)
        case laneFiled(EventLaneFiled)
        case laneChanged(EventLaneChanged)
        case messagePosted(EventMessagePosted)
        case pinsChanged(EventPinsChanged)
        case prefsChanged(EventPrefsChanged)
        case accessChanged(EventAccessChanged)
        case agentActionChanged(EventAgentActionChanged)
        case decisionExpired(EventDecisionExpired)
        case laneRemoved(EventLaneRemoved)
        case threadChanged(EventThreadChanged)
        case topicChanged(EventTopicChanged)
        case draftsChanged(EventDraftsChanged)
        case briefChanged(EventBriefChanged)
        case briefPublished(EventBriefPublished)
        case attentionRaised(EventAttentionRaised)
        case guardrailBreached(EventGuardrailBreached)
        case usageChanged(EventUsageChanged)
        case releaseChanged(EventReleaseChanged)
        case overviewChanged(EventOverviewChanged)
        case pullChanged(EventPullChanged)
        case handoverChanged(EventHandoverChanged)
        case skillsChanged(EventSkillsChanged)
        case moduleChanged(EventModuleChanged)
        case feedReset(EventFeedReset)
        case runChanged(EventRunChanged)
        case scheduleChanged(EventScheduleChanged)
        case reportChanged(EventReportChanged)
        case checkRecorded(EventCheckRecorded)
        case decisionRightChanged(EventDecisionRightChanged)
        case decisionRightLimitReached(EventDecisionRightLimitReached)
        case resourceChanged(EventResourceChanged)
        case forecastScored(EventForecastScored)
        case membersChanged(EventMembersChanged)
        case pageChanged(EventPageChanged)
        /// A tag a newer hub sends that this reader does not know.
        case unknown(String)

        private enum TagKey: String, CodingKey { case tag = "type" }

        init(from decoder: any Decoder) throws {
            let tag = try decoder.container(keyedBy: TagKey.self).decode(String.self, forKey: .tag)
            switch tag {
            case "comment.changed": self = .commentChanged(try EventCommentChanged(from: decoder))
            case "decision.changed": self = .decisionChanged(try EventDecisionChanged(from: decoder))
            case "lane.filed": self = .laneFiled(try EventLaneFiled(from: decoder))
            case "lane.changed": self = .laneChanged(try EventLaneChanged(from: decoder))
            case "message.posted": self = .messagePosted(try EventMessagePosted(from: decoder))
            case "pins.changed": self = .pinsChanged(try EventPinsChanged(from: decoder))
            case "prefs.changed": self = .prefsChanged(try EventPrefsChanged(from: decoder))
            case "access.changed": self = .accessChanged(try EventAccessChanged(from: decoder))
            case "agentAction.changed": self = .agentActionChanged(try EventAgentActionChanged(from: decoder))
            case "decision.expired": self = .decisionExpired(try EventDecisionExpired(from: decoder))
            case "lane.removed": self = .laneRemoved(try EventLaneRemoved(from: decoder))
            case "thread.changed": self = .threadChanged(try EventThreadChanged(from: decoder))
            case "topic.changed": self = .topicChanged(try EventTopicChanged(from: decoder))
            case "drafts.changed": self = .draftsChanged(try EventDraftsChanged(from: decoder))
            case "brief.changed": self = .briefChanged(try EventBriefChanged(from: decoder))
            case "brief.published": self = .briefPublished(try EventBriefPublished(from: decoder))
            case "attention.raised": self = .attentionRaised(try EventAttentionRaised(from: decoder))
            case "guardrail.breached": self = .guardrailBreached(try EventGuardrailBreached(from: decoder))
            case "usage.changed": self = .usageChanged(try EventUsageChanged(from: decoder))
            case "release.changed": self = .releaseChanged(try EventReleaseChanged(from: decoder))
            case "overview.changed": self = .overviewChanged(try EventOverviewChanged(from: decoder))
            case "pull.changed": self = .pullChanged(try EventPullChanged(from: decoder))
            case "handover.changed": self = .handoverChanged(try EventHandoverChanged(from: decoder))
            case "skills.changed": self = .skillsChanged(try EventSkillsChanged(from: decoder))
            case "module.changed": self = .moduleChanged(try EventModuleChanged(from: decoder))
            case "feed.reset": self = .feedReset(try EventFeedReset(from: decoder))
            case "run.changed": self = .runChanged(try EventRunChanged(from: decoder))
            case "schedule.changed": self = .scheduleChanged(try EventScheduleChanged(from: decoder))
            case "report.changed": self = .reportChanged(try EventReportChanged(from: decoder))
            case "check.recorded": self = .checkRecorded(try EventCheckRecorded(from: decoder))
            case "decisionRight.changed": self = .decisionRightChanged(try EventDecisionRightChanged(from: decoder))
            case "decisionRight.limitReached": self = .decisionRightLimitReached(try EventDecisionRightLimitReached(from: decoder))
            case "resource.changed": self = .resourceChanged(try EventResourceChanged(from: decoder))
            case "forecast.scored": self = .forecastScored(try EventForecastScored(from: decoder))
            case "members.changed": self = .membersChanged(try EventMembersChanged(from: decoder))
            case "page.changed": self = .pageChanged(try EventPageChanged(from: decoder))
            default: self = .unknown(tag)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: TagKey.self)
            switch self {
            case .commentChanged(let value):
                try container.encode("comment.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .decisionChanged(let value):
                try container.encode("decision.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .laneFiled(let value):
                try container.encode("lane.filed", forKey: .tag)
                try value.encode(to: encoder)
            case .laneChanged(let value):
                try container.encode("lane.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .messagePosted(let value):
                try container.encode("message.posted", forKey: .tag)
                try value.encode(to: encoder)
            case .pinsChanged(let value):
                try container.encode("pins.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .prefsChanged(let value):
                try container.encode("prefs.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .accessChanged(let value):
                try container.encode("access.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .agentActionChanged(let value):
                try container.encode("agentAction.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .decisionExpired(let value):
                try container.encode("decision.expired", forKey: .tag)
                try value.encode(to: encoder)
            case .laneRemoved(let value):
                try container.encode("lane.removed", forKey: .tag)
                try value.encode(to: encoder)
            case .threadChanged(let value):
                try container.encode("thread.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .topicChanged(let value):
                try container.encode("topic.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .draftsChanged(let value):
                try container.encode("drafts.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .briefChanged(let value):
                try container.encode("brief.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .briefPublished(let value):
                try container.encode("brief.published", forKey: .tag)
                try value.encode(to: encoder)
            case .attentionRaised(let value):
                try container.encode("attention.raised", forKey: .tag)
                try value.encode(to: encoder)
            case .guardrailBreached(let value):
                try container.encode("guardrail.breached", forKey: .tag)
                try value.encode(to: encoder)
            case .usageChanged(let value):
                try container.encode("usage.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .releaseChanged(let value):
                try container.encode("release.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .overviewChanged(let value):
                try container.encode("overview.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .pullChanged(let value):
                try container.encode("pull.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .handoverChanged(let value):
                try container.encode("handover.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .skillsChanged(let value):
                try container.encode("skills.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .moduleChanged(let value):
                try container.encode("module.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .feedReset(let value):
                try container.encode("feed.reset", forKey: .tag)
                try value.encode(to: encoder)
            case .runChanged(let value):
                try container.encode("run.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .scheduleChanged(let value):
                try container.encode("schedule.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .reportChanged(let value):
                try container.encode("report.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .checkRecorded(let value):
                try container.encode("check.recorded", forKey: .tag)
                try value.encode(to: encoder)
            case .decisionRightChanged(let value):
                try container.encode("decisionRight.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .decisionRightLimitReached(let value):
                try container.encode("decisionRight.limitReached", forKey: .tag)
                try value.encode(to: encoder)
            case .resourceChanged(let value):
                try container.encode("resource.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .forecastScored(let value):
                try container.encode("forecast.scored", forKey: .tag)
                try value.encode(to: encoder)
            case .membersChanged(let value):
                try container.encode("members.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .pageChanged(let value):
                try container.encode("page.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .unknown(let tag): try container.encode(tag, forKey: .tag)
            }
        }
    }

    /// Fact for the cockpit.
    struct Fact: Codable, Hashable, Sendable {
        /// Label for this record.
        var label: String
        /// Value for this record.
        var value: MeasuredValue
    }

    /// Failing test for the cockpit.
    struct FailingTest: Codable, Hashable, Sendable {
        /// Expected for this record.
        var expected: String
        /// Failures for this record.
        var failures: Int64
        /// Got for this record.
        var got: String
        /// Location for this record.
        var location: String
        /// Name shown to the reader.
        var name: String
        /// Runs for this record.
        var runs: Int64
    }

    /// Re-read the comment and its page list after a state or thread change.
    struct FeedEventBodyCommentChanged: Codable, Hashable, Sendable {
        var commentId: CommentId
        var page: CommentPage
    }
    struct FeedEventBodyDecisionChanged: Codable, Hashable, Sendable {
        /// Identifier of the associated decision.
        var decisionId: DecisionId
        /// Current state of the record.
        var state: DecisionState
    }
    struct FeedEventBodyLaneFiled: Codable, Hashable, Sendable {
        /// Chain for this record.
        var chain: Bool
        /// Group shared with the sibling lanes when an ask was split, or null when it was not split.
        @Present var groupId: String?
        /// Identifier of the associated lane.
        var laneId: LaneId
        /// Schedule that filed the lane, or null when none did.
        @Present var scheduleId: ScheduleId?
        /// Identifier of the associated topic.
        @Present var topicId: TopicId?
    }
    struct FeedEventBodyLaneChanged: Codable, Hashable, Sendable {
        /// Identifier of the associated lane.
        var laneId: LaneId
    }
    struct FeedEventBodyMessagePosted: Codable, Hashable, Sendable {
        /// Message for this record.
        var message: Message
        /// Identifier of the associated thread.
        var threadId: ThreadId
    }
    struct FeedEventBodyPinsChanged: Codable, Hashable, Sendable {
        /// Identifier of the associated pin.
        @Present var pinId: PinId?
    }
    struct FeedEventBodyPrefsChanged: Codable, Hashable, Sendable {
    }
    struct FeedEventBodyAccessChanged: Codable, Hashable, Sendable {
        /// Person whose grant changed, when the event concerns an individual.
        var personId: PersonId? = nil
        /// Identifier of the associated topic.
        @Present var topicId: TopicId?
    }
    struct FeedEventBodyAgentActionChanged: Codable, Hashable, Sendable {
        /// Identifier of the associated action.
        var actionId: ActionId
    }
    struct FeedEventBodyDecisionExpired: Codable, Hashable, Sendable {
        var decisionId: DecisionId
    }
    struct FeedEventBodyLaneRemoved: Codable, Hashable, Sendable {
        var laneId: LaneId
    }
    struct FeedEventBodyThreadChanged: Codable, Hashable, Sendable {
        var threadId: ThreadId
    }
    struct FeedEventBodyTopicChanged: Codable, Hashable, Sendable {
        var topicId: TopicId
    }
    struct FeedEventBodyDraftsChanged: Codable, Hashable, Sendable {
    }
    struct FeedEventBodyBriefChanged: Codable, Hashable, Sendable {
    }
    struct FeedEventBodyBriefPublished: Codable, Hashable, Sendable {
    }
    /// Work that cannot wait for the next brief, including due decisions and stuck lanes with deadlines.
    struct FeedEventBodyAttentionRaised: Codable, Hashable, Sendable {
        var reason: String
        var target: Target
    }
    struct FeedEventBodyGuardrailBreached: Codable, Hashable, Sendable {
        /// Guardrail that was breached.
        var guardrailId: String
        var name: String
        @Present var topicId: TopicId?
    }
    struct FeedEventBodyUsageChanged: Codable, Hashable, Sendable {
    }
    struct FeedEventBodyReleaseChanged: Codable, Hashable, Sendable {
        var decisionId: DecisionId
    }
    /// Re-read the overview after the Manager saves a sheet.
    struct FeedEventBodyOverviewChanged: Codable, Hashable, Sendable {
    }
    struct FeedEventBodyPullChanged: Codable, Hashable, Sendable {
        var pullId: PullId
    }
    struct FeedEventBodyHandoverChanged: Codable, Hashable, Sendable {
        var laneId: LaneId
    }
    struct FeedEventBodySkillsChanged: Codable, Hashable, Sendable {
    }
    struct FeedEventBodyModuleChanged: Codable, Hashable, Sendable {
        var moduleId: ModuleId
    }
    struct FeedEventBodyFeedReset: Codable, Hashable, Sendable {
    }
    /// A CI run record was created or changed.
    struct FeedEventBodyRunChanged: Codable, Hashable, Sendable {
        /// Lane the run belongs to.
        var laneId: LaneId
        /// Run record that changed.
        var recordId: RecordId
    }
    /// A schedule was created, switched or fired.
    struct FeedEventBodyScheduleChanged: Codable, Hashable, Sendable {
        /// Schedule that changed.
        var scheduleId: ScheduleId
    }
    /// A report changed state or was rescheduled.
    struct FeedEventBodyReportChanged: Codable, Hashable, Sendable {
        /// Report that changed.
        var reportId: ReportId
        /// Topic the report covers.
        var topicId: TopicId
    }
    /// A spot check was recorded.
    struct FeedEventBodyCheckRecorded: Codable, Hashable, Sendable {
        /// Check that was recorded.
        var checkId: CheckId
        /// Topic the check belongs to.
        var topicId: TopicId
    }
    /// A decision right's count or limit changed.
    struct FeedEventBodyDecisionRightChanged: Codable, Hashable, Sendable {
    }
    /// A decision right reached its daily limit; the next item of that rule becomes a decision in Decide.
    struct FeedEventBodyDecisionRightLimitReached: Codable, Hashable, Sendable {
        /// Person whose right it is, or null when the right belongs to the reader.
        @Present var personId: PersonId?
        /// Rule whose daily limit was reached.
        var rule: DecisionRule
    }
    /// A shared resource changed hands or its quota moved.
    struct FeedEventBodyResourceChanged: Codable, Hashable, Sendable {
        /// Resource that changed.
        var resourceId: String
    }
    /// A forecast was scored against what was measured.
    struct FeedEventBodyForecastScored: Codable, Hashable, Sendable {
        /// Forecast that was scored.
        var forecastId: String
        /// Topic whose goal the forecast belongs to.
        var topicId: TopicId
    }
    /// The workspace's members or their access changed.
    struct FeedEventBodyMembersChanged: Codable, Hashable, Sendable {
        /// Person who changed, or null when the change concerns the list as a whole.
        @Present var personId: PersonId?
    }
    /// Re-read the list and any open page with this slug.
    struct FeedEventBodyPageChanged: Codable, Hashable, Sendable {
        var slug: PageSlug
    }
    enum FeedEventBody: Codable, Hashable, Sendable {
        case commentChanged(FeedEventBodyCommentChanged)
        case decisionChanged(FeedEventBodyDecisionChanged)
        case laneFiled(FeedEventBodyLaneFiled)
        case laneChanged(FeedEventBodyLaneChanged)
        case messagePosted(FeedEventBodyMessagePosted)
        case pinsChanged(FeedEventBodyPinsChanged)
        case prefsChanged(FeedEventBodyPrefsChanged)
        case accessChanged(FeedEventBodyAccessChanged)
        case agentActionChanged(FeedEventBodyAgentActionChanged)
        case decisionExpired(FeedEventBodyDecisionExpired)
        case laneRemoved(FeedEventBodyLaneRemoved)
        case threadChanged(FeedEventBodyThreadChanged)
        case topicChanged(FeedEventBodyTopicChanged)
        case draftsChanged(FeedEventBodyDraftsChanged)
        case briefChanged(FeedEventBodyBriefChanged)
        case briefPublished(FeedEventBodyBriefPublished)
        case attentionRaised(FeedEventBodyAttentionRaised)
        case guardrailBreached(FeedEventBodyGuardrailBreached)
        case usageChanged(FeedEventBodyUsageChanged)
        case releaseChanged(FeedEventBodyReleaseChanged)
        case overviewChanged(FeedEventBodyOverviewChanged)
        case pullChanged(FeedEventBodyPullChanged)
        case handoverChanged(FeedEventBodyHandoverChanged)
        case skillsChanged(FeedEventBodySkillsChanged)
        case moduleChanged(FeedEventBodyModuleChanged)
        case feedReset(FeedEventBodyFeedReset)
        case runChanged(FeedEventBodyRunChanged)
        case scheduleChanged(FeedEventBodyScheduleChanged)
        case reportChanged(FeedEventBodyReportChanged)
        case checkRecorded(FeedEventBodyCheckRecorded)
        case decisionRightChanged(FeedEventBodyDecisionRightChanged)
        case decisionRightLimitReached(FeedEventBodyDecisionRightLimitReached)
        case resourceChanged(FeedEventBodyResourceChanged)
        case forecastScored(FeedEventBodyForecastScored)
        case membersChanged(FeedEventBodyMembersChanged)
        case pageChanged(FeedEventBodyPageChanged)
        /// A tag a newer hub sends that this reader does not know.
        case unknown(String)

        private enum TagKey: String, CodingKey { case tag = "type" }

        init(from decoder: any Decoder) throws {
            let tag = try decoder.container(keyedBy: TagKey.self).decode(String.self, forKey: .tag)
            switch tag {
            case "comment.changed": self = .commentChanged(try FeedEventBodyCommentChanged(from: decoder))
            case "decision.changed": self = .decisionChanged(try FeedEventBodyDecisionChanged(from: decoder))
            case "lane.filed": self = .laneFiled(try FeedEventBodyLaneFiled(from: decoder))
            case "lane.changed": self = .laneChanged(try FeedEventBodyLaneChanged(from: decoder))
            case "message.posted": self = .messagePosted(try FeedEventBodyMessagePosted(from: decoder))
            case "pins.changed": self = .pinsChanged(try FeedEventBodyPinsChanged(from: decoder))
            case "prefs.changed": self = .prefsChanged(try FeedEventBodyPrefsChanged(from: decoder))
            case "access.changed": self = .accessChanged(try FeedEventBodyAccessChanged(from: decoder))
            case "agentAction.changed": self = .agentActionChanged(try FeedEventBodyAgentActionChanged(from: decoder))
            case "decision.expired": self = .decisionExpired(try FeedEventBodyDecisionExpired(from: decoder))
            case "lane.removed": self = .laneRemoved(try FeedEventBodyLaneRemoved(from: decoder))
            case "thread.changed": self = .threadChanged(try FeedEventBodyThreadChanged(from: decoder))
            case "topic.changed": self = .topicChanged(try FeedEventBodyTopicChanged(from: decoder))
            case "drafts.changed": self = .draftsChanged(try FeedEventBodyDraftsChanged(from: decoder))
            case "brief.changed": self = .briefChanged(try FeedEventBodyBriefChanged(from: decoder))
            case "brief.published": self = .briefPublished(try FeedEventBodyBriefPublished(from: decoder))
            case "attention.raised": self = .attentionRaised(try FeedEventBodyAttentionRaised(from: decoder))
            case "guardrail.breached": self = .guardrailBreached(try FeedEventBodyGuardrailBreached(from: decoder))
            case "usage.changed": self = .usageChanged(try FeedEventBodyUsageChanged(from: decoder))
            case "release.changed": self = .releaseChanged(try FeedEventBodyReleaseChanged(from: decoder))
            case "overview.changed": self = .overviewChanged(try FeedEventBodyOverviewChanged(from: decoder))
            case "pull.changed": self = .pullChanged(try FeedEventBodyPullChanged(from: decoder))
            case "handover.changed": self = .handoverChanged(try FeedEventBodyHandoverChanged(from: decoder))
            case "skills.changed": self = .skillsChanged(try FeedEventBodySkillsChanged(from: decoder))
            case "module.changed": self = .moduleChanged(try FeedEventBodyModuleChanged(from: decoder))
            case "feed.reset": self = .feedReset(try FeedEventBodyFeedReset(from: decoder))
            case "run.changed": self = .runChanged(try FeedEventBodyRunChanged(from: decoder))
            case "schedule.changed": self = .scheduleChanged(try FeedEventBodyScheduleChanged(from: decoder))
            case "report.changed": self = .reportChanged(try FeedEventBodyReportChanged(from: decoder))
            case "check.recorded": self = .checkRecorded(try FeedEventBodyCheckRecorded(from: decoder))
            case "decisionRight.changed": self = .decisionRightChanged(try FeedEventBodyDecisionRightChanged(from: decoder))
            case "decisionRight.limitReached": self = .decisionRightLimitReached(try FeedEventBodyDecisionRightLimitReached(from: decoder))
            case "resource.changed": self = .resourceChanged(try FeedEventBodyResourceChanged(from: decoder))
            case "forecast.scored": self = .forecastScored(try FeedEventBodyForecastScored(from: decoder))
            case "members.changed": self = .membersChanged(try FeedEventBodyMembersChanged(from: decoder))
            case "page.changed": self = .pageChanged(try FeedEventBodyPageChanged(from: decoder))
            default: self = .unknown(tag)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: TagKey.self)
            switch self {
            case .commentChanged(let value):
                try container.encode("comment.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .decisionChanged(let value):
                try container.encode("decision.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .laneFiled(let value):
                try container.encode("lane.filed", forKey: .tag)
                try value.encode(to: encoder)
            case .laneChanged(let value):
                try container.encode("lane.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .messagePosted(let value):
                try container.encode("message.posted", forKey: .tag)
                try value.encode(to: encoder)
            case .pinsChanged(let value):
                try container.encode("pins.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .prefsChanged(let value):
                try container.encode("prefs.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .accessChanged(let value):
                try container.encode("access.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .agentActionChanged(let value):
                try container.encode("agentAction.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .decisionExpired(let value):
                try container.encode("decision.expired", forKey: .tag)
                try value.encode(to: encoder)
            case .laneRemoved(let value):
                try container.encode("lane.removed", forKey: .tag)
                try value.encode(to: encoder)
            case .threadChanged(let value):
                try container.encode("thread.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .topicChanged(let value):
                try container.encode("topic.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .draftsChanged(let value):
                try container.encode("drafts.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .briefChanged(let value):
                try container.encode("brief.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .briefPublished(let value):
                try container.encode("brief.published", forKey: .tag)
                try value.encode(to: encoder)
            case .attentionRaised(let value):
                try container.encode("attention.raised", forKey: .tag)
                try value.encode(to: encoder)
            case .guardrailBreached(let value):
                try container.encode("guardrail.breached", forKey: .tag)
                try value.encode(to: encoder)
            case .usageChanged(let value):
                try container.encode("usage.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .releaseChanged(let value):
                try container.encode("release.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .overviewChanged(let value):
                try container.encode("overview.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .pullChanged(let value):
                try container.encode("pull.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .handoverChanged(let value):
                try container.encode("handover.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .skillsChanged(let value):
                try container.encode("skills.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .moduleChanged(let value):
                try container.encode("module.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .feedReset(let value):
                try container.encode("feed.reset", forKey: .tag)
                try value.encode(to: encoder)
            case .runChanged(let value):
                try container.encode("run.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .scheduleChanged(let value):
                try container.encode("schedule.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .reportChanged(let value):
                try container.encode("report.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .checkRecorded(let value):
                try container.encode("check.recorded", forKey: .tag)
                try value.encode(to: encoder)
            case .decisionRightChanged(let value):
                try container.encode("decisionRight.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .decisionRightLimitReached(let value):
                try container.encode("decisionRight.limitReached", forKey: .tag)
                try value.encode(to: encoder)
            case .resourceChanged(let value):
                try container.encode("resource.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .forecastScored(let value):
                try container.encode("forecast.scored", forKey: .tag)
                try value.encode(to: encoder)
            case .membersChanged(let value):
                try container.encode("members.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .pageChanged(let value):
                try container.encode("page.changed", forKey: .tag)
                try value.encode(to: encoder)
            case .unknown(let tag): try container.encode(tag, forKey: .tag)
            }
        }
    }
    /// A sequenced event on the resumable workspace feed.
    struct FeedEvent: Codable, Hashable, Sendable {
        var at: Timestamp
        var seq: UInt64
        var body: FeedEventBody

        private enum Keys: String, CodingKey { case at, seq }

        init(from decoder: any Decoder) throws {
            let container = try decoder.container(keyedBy: Keys.self)
            at = try container.decode(Timestamp.self, forKey: .at)
            seq = try container.decode(UInt64.self, forKey: .seq)
            body = try FeedEventBody(from: decoder)
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: Keys.self)
            try container.encode(at, forKey: .at)
            try container.encode(seq, forKey: .seq)
            try body.encode(to: encoder)
        }
    }

    /// A change event or an unsequenced control message on the feed.
    enum FeedFrame: Codable, Hashable, Sendable {
        case event(FeedEvent)
        case resetSignal(FeedResetSignal)

        init(from decoder: any Decoder) throws {
            var failures: [any Error] = []
            do { self = .event(try FeedEvent(from: decoder)); return } catch { failures.append(error) }
            do { self = .resetSignal(try FeedResetSignal(from: decoder)); return } catch { failures.append(error) }
            throw failures.first ?? DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "no FeedFrame"))
        }

        func encode(to encoder: any Encoder) throws {
            switch self {
            case .event(let value): try value.encode(to: encoder)
            case .resetSignal(let value): try value.encode(to: encoder)
            }
        }
    }

    /// Replay is unavailable for the requested cursor.
    struct FeedResetSignalFeedReset: Codable, Hashable, Sendable {
    }
    /// A feed control message without a sequence number; the reader should fetch fresh views.
    enum FeedResetSignal: Codable, Hashable, Sendable {
        case feedReset(FeedResetSignalFeedReset)

        private enum TagKey: String, CodingKey { case tag = "type" }

        init(from decoder: any Decoder) throws {
            let tag = try decoder.container(keyedBy: TagKey.self).decode(String.self, forKey: .tag)
            switch tag {
            case "feed.reset": self = .feedReset(try FeedResetSignalFeedReset(from: decoder))
            default: throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "unknown FeedResetSignal \(tag)"))
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: TagKey.self)
            switch self {
            case .feedReset(let value):
                try container.encode("feed.reset", forKey: .tag)
                try value.encode(to: encoder)
            }
        }
    }

    /// A specific field that failed request validation.
    struct FieldError: Codable, Hashable, Sendable {
        /// Explanation of the validation failure.
        var message: String
        /// JSON Pointer to the field.
        var path: String
    }

    /// Figure for the cockpit.
    struct Figure: Codable, Hashable, Sendable {
        /// Label for this record.
        var label: String
        /// Of for this record.
        @Present var of: Int64?
        /// Value for this record.
        @Present var value: Int64?
    }

    /// Forecast and its later outcome, for calibration.
    struct Forecast: Codable, Hashable, Sendable {
        /// Stable identifier of the forecast, or null when it has none.
        @Present var id: String?
        /// What was measured when the forecast was scored, or null before then.
        @Present var actual: MeasuredValue?
        /// Time associated with given.
        var givenAt: Timestamp
        /// Whether the forecast held when scored, or null before then.
        @Present var held: Bool?
        /// High end of the forecast range, or null when it has none.
        @Present var high: MeasuredValue?
        /// Low end of the forecast range, or null when it has none.
        @Present var low: MeasuredValue?
        /// Outcome for this record. Empty until the forecast is scored.
        var outcome: String
        /// Time the forecast is scored, or null when it is not scheduled.
        @Present var scoreAt: Timestamp?
        /// Time the forecast was scored, or null before then.
        @Present var scoredAt: Timestamp?
        /// The forecast value, or null when the forecast is only a word.
        @Present var value: MeasuredValue?
        /// Word for this record.
        var word: String
    }

    /// Funnel for the cockpit.
    struct Funnel: Codable, Hashable, Sendable {
        /// Since for this record.
        var since: String
        /// Start of the period measured by this funnel.
        var sinceAt: Timestamp
        /// Steps for this record.
        var steps: [FunnelStep]
        /// Title displayed above the record.
        var title: String
    }

    /// Conversion rate or plan for a funnel stage.
    struct FunnelRate: Codable, Hashable, Sendable {
        /// Time the plan’s count is due.
        @Present var dueAt: Timestamp?
        /// Observed conversion percentage.
        @Present var percent: Double?
        /// Planned conversion percentage.
        @Present var planPercent: Double?
        /// Planned count by the milestone date.
        @Present var plannedCount: UInt64?
    }

    /// Funnel step for the cockpit.
    struct FunnelStep: Codable, Hashable, Sendable {
        /// Change for this record.
        @Present var change: MeasuredValue?
        /// Count for this record.
        var count: UInt64
        /// Rate for this record.
        @Present var rate: FunnelRate?
        /// Current state of the record.
        @Present var state: HealthState?
        /// What for this record.
        var what: String
    }

    /// Gap for the cockpit.
    struct Gap: Codable, Hashable, Sendable {
        /// Says for this record.
        var says: String
        /// Steps for this record.
        var steps: [String]
    }

    /// Gate for the cockpit.
    struct Gate: Codable, Hashable, Sendable {
        /// Explanation shown alongside the summary.
        @Present var detail: String?
        /// Name shown to the reader.
        var name: String
        /// Person or agent that reviewed, or null when the gate is not a review.
        @Present var reviewer: Actor?
        /// Review round the gate belongs to, or null when it is not a review.
        @Present var round: Int64?
        /// CI run record the gate was read from, or null when it has none.
        @Present var runId: RecordId?
        /// Current state of the record.
        var state: GateState
    }

    /// Gate state for the cockpit.
    enum GateState: Codable, Hashable, Sendable {
        case pass
        case running
        case todo
        case fail
        case skipped
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "pass": self = .pass
            case "running": self = .running
            case "todo": self = .todo
            case "fail": self = .fail
            case "skipped": self = .skipped
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .pass: try container.encode("pass")
            case .running: try container.encode("running")
            case .todo: try container.encode("todo")
            case .fail: try container.encode("fail")
            case .skipped: try container.encode("skipped")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Goal for the cockpit.
    struct Goal: Codable, Hashable, Sendable {
        /// Blockers for this record.
        var blockers: [Blocker]
        /// Calibration for this record.
        @Present var calibration: String?
        /// How well the forecasts have held so far, or null before one is scored.
        @Present var calibrationScore: MeasuredValue?
        /// Calm for this record.
        @Present var calm: String?
        /// Calm sub for this record.
        @Present var calmSub: String?
        /// Deadline for reaching the goal.
        @Present var deadlineAt: Timestamp?
        /// Deals for this record.
        var deals: [Deal]
        /// Decision for this record.
        @Present var decision: GoalDecision?
        /// Figures for this record.
        var figures: [Figure]
        /// Forecast log for this record.
        var forecastLog: [Forecast]
        /// Assessment context written alongside the forecast.
        @Present var forecastNote: String?
        /// Funnel for this record.
        @Present var funnel: Funnel?
        /// Gap for this record.
        @Present var gap: Gap?
        /// Guardrails for this record.
        @Present var guardrails: Guardrails?
        /// Insight for this record.
        var insight: String
        /// Ladder for this record.
        var ladder: [LadderRung]
        /// Likely for this record.
        @Present var likely: Int64?
        /// Milestones for this record.
        var milestones: [String]
        /// Time the next forecast is scored, or null when none is waiting.
        @Present var nextScoreAt: Timestamp?
        /// Outside for this record.
        @Present var outside: String?
        /// Path title for this record.
        @Present var pathTitle: String?
        /// Rest sub for this record.
        @Present var restSub: String?
        /// Routine for this record.
        @Present var routine: String?
        /// Rows for this record.
        @Present var rows: RowsHeading?
        /// Signed for this record.
        var signed: Int64
        /// Quantity the topic aims to achieve by its deadline.
        var target: Int64
        /// Trajectory for this record.
        var trajectory: Trajectory
        /// Unit for this record.
        var unit: String
        /// Last recorded goal assessment.
        var updatedAt: Timestamp
        /// Verdict for this record.
        var verdict: Verdict
    }

    /// Proposed change to a topic's goal, spend cap or priority. Budget and priority can change
    /// on a topic without a goal. Target, deadline, unit and guardrail changes require a goal.
    struct GoalChange: Codable, Hashable, Sendable {
        /// Other topics affected by the change, such as those that share a budget, resource or report,
        /// or whose rank changes. Excludes the changed topic.
        var affectedTopics: [TopicId]
        /// Typed payload of a budget change, or null for any other field.
        @Present var budget: BudgetChange?
        /// Desired deadline, when it changes.
        @Present var deadlineAt: Timestamp?
        /// Field for this record.
        var field: GoalField
        /// Value before the change. For a typed payload it carries that payload's number: amountMinor, rank or limit value, rounded when a limit is fractional (the payload holds the exact one).
        var from: Int64
        /// Typed payload of a guardrail change, or null for any other field.
        @Present var guardrail: GuardrailChange?
        /// Original deadline when this proposal was written, or null for a topic without a goal or deadline.
        @Present var previousDeadlineAt: Timestamp?
        /// Original unit when this proposal was written, or null for a topic without a goal.
        @Present var previousUnit: String?
        /// Typed payload of a priority change, or null for any other field.
        @Present var priority: PriorityChange?
        /// Value the proposal asks for, as `from`.
        var to: Int64
        /// Identifier of the associated topic.
        var topicId: TopicId
        /// Desired unit, when it changes.
        @Present var unit: String?
    }

    /// Goal decision for the cockpit.
    struct GoalDecision: Codable, Hashable, Sendable {
        /// Approve label for this record.
        @Present var approveLabel: String?
        /// Whether this reader may decide it, as on the decision's own page: the owner always may, a reader with full topic
        /// access may through a decision right assigned to them, and never a goal change. When false, show the decision as it
        /// stands and hide Approve and Undo. Added in 1.7.0: a writer of 1.6.0 sends none, and a reader then takes it as
        /// true, as 1.6.0 behaved. The hub refuses a decision this reader may not make either way.
        @DefaultTrue var canDecide: Bool
        /// Identifier of the associated decision.
        @Present var decisionId: DecisionId?
        /// Explanation shown alongside the summary.
        var detail: String
        /// Done for this record.
        @Present var done: String?
        /// Identifier of the associated lane.
        @Present var laneId: LaneId?
        /// Title displayed above the record.
        var title: String
        /// Why for this record.
        @Present var why: String?
    }

    /// Goal field being edited.
    enum GoalField: Codable, Hashable, Sendable {
        case target
        case deadline
        case unit
        case budget
        case priority
        case guardrail
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "target": self = .target
            case "deadline": self = .deadline
            case "unit": self = .unit
            case "budget": self = .budget
            case "priority": self = .priority
            case "guardrail": self = .guardrail
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .target: try container.encode("target")
            case .deadline: try container.encode("deadline")
            case .unit: try container.encode("unit")
            case .budget: try container.encode("budget")
            case .priority: try container.encode("priority")
            case .guardrail: try container.encode("guardrail")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Group kind for the cockpit.
    enum GroupKind: Codable, Hashable, Sendable {
        case topic
        case project
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "topic": self = .topic
            case "project": self = .project
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .topic: try container.encode("topic")
            case .project: try container.encode("project")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// What happens when a guardrail is breached.
    enum GuardrailAction: Codable, Hashable, Sendable {
        case ask
        case pause
        case revert
        case stop
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "ask": self = .ask
            case "pause": self = .pause
            case "revert": self = .revert
            case "stop": self = .stop
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .ask: try container.encode("ask")
            case .pause: try container.encode("pause")
            case .revert: try container.encode("revert")
            case .stop: try container.encode("stop")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// A proposed change to the limit of a guardrail.
    struct GuardrailChange: Codable, Hashable, Sendable {
        /// Limit before the change.
        var from: MeasuredValue
        /// Guardrail the proposal changes.
        var guardrailId: String
        /// Name of the guardrail as the reader sees it.
        var name: String
        /// Limit the proposal asks for.
        var to: MeasuredValue
    }

    /// Guardrail item for the cockpit.
    struct GuardrailItem: Codable, Hashable, Sendable {
        /// Stable identifier of the guardrail, or null when it has none.
        @Present var id: String?
        /// What happens when the guardrail is breached, or null when it only reports.
        @Present var action: GuardrailAction?
        /// Limit for this record.
        var limit: MeasuredValue
        /// Ratio for this record.
        @Present var ratio: Double?
        /// Current state of the record.
        var state: GuardrailState
        /// Switch on the Skills page that turns this guardrail on or off, or null when it has none.
        @Present var switchId: String?
        /// Value for this record.
        var value: MeasuredValue
        /// What for this record.
        var what: String
    }

    /// Evaluation of a guardrail at the current reading.
    enum GuardrailState: Codable, Hashable, Sendable {
        case held
        case near
        case breached
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "held": self = .held
            case "near": self = .near
            case "breached": self = .breached
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .held: try container.encode("held")
            case .near: try container.encode("near")
            case .breached: try container.encode("breached")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Guardrail switch for the cockpit.
    struct GuardrailSwitch: Codable, Hashable, Sendable {
        /// Stable identifier of the guardrail, or null when it has none.
        @Present var id: String?
        /// What happens when the guardrail is breached, or null when it only reports.
        @Present var action: GuardrailAction?
        /// Explanation shown alongside the summary.
        var detail: String
        /// The limit the switch guards, or null when it has none.
        @Present var limit: MeasuredValue?
        /// Name shown to the reader.
        var name: String
        /// On for this record.
        var on: Bool
        /// Topic the guardrail covers, or null when it is workspace-wide.
        @Present var topicId: TopicId?
    }

    /// Guardrails for the cockpit.
    struct Guardrails: Codable, Hashable, Sendable {
        /// Items for this record.
        var items: [GuardrailItem]
        /// Sub for this record.
        var sub: String
    }

    /// Handover for the cockpit.
    struct Handover: Codable, Hashable, Sendable {
        /// Time the record was created or observed.
        var at: Timestamp
        /// Time associated with confirmed.
        @Present var confirmedAt: Timestamp?
        /// Fixed for this record.
        @Present var fixed: String?
        /// If so for this record.
        var ifSo: String
        /// Matched for this record.
        var match: Bool
        /// Open for this record.
        var open: String
        /// Restated for this record.
        var restated: String
        /// Risk for this record.
        var risk: String
        /// Current state of the record.
        var summary: String
        /// Why for this record.
        var why: String
    }

    /// Health for the cockpit.
    struct Health: Codable, Hashable, Sendable {
        /// Current state of the record.
        var state: HealthState
        /// Word for this record.
        var word: String
    }

    /// Health state for the cockpit.
    enum HealthState: Codable, Hashable, Sendable {
        case ok
        case warn
        case bad
        case idle
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "ok": self = .ok
            case "warn": self = .warn
            case "bad": self = .bad
            case "idle": self = .idle
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .ok: try container.encode("ok")
            case .warn: try container.encode("warn")
            case .bad: try container.encode("bad")
            case .idle: try container.encode("idle")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// History day for the cockpit.
    struct HistoryDay: Codable, Hashable, Sendable {
        /// Entries for this record.
        var entries: [HistoryEntry]
        /// Label for this record.
        var label: String
    }

    struct HistoryEntrySeen: Codable, Hashable, Sendable {
    }
    struct HistoryEntryEvent: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: ActionId
        /// Actor for this record.
        var actor: Actor
        /// Time the record was created or observed.
        var at: Timestamp
        /// Spot check the row records, or null when it records no check.
        @Present var checkId: CheckId?
        /// Count for this record.
        @Present var count: Int64?
        /// Decision for this record.
        var decision: Bool
        /// Identifier of the associated decision.
        @Present var decisionId: DecisionId?
        /// Identifier of the associated lane.
        @Present var laneId: LaneId?
        /// Samples for this record.
        var samples: [String]
        /// Sent outside for this record.
        var sentOutside: Bool
        /// Text shown to the reader.
        var text: String
        /// Undoable for this record.
        var undoable: Bool
        /// Undone for this record.
        var undone: Bool
    }
    /// History entry for the cockpit.
    /// History entry for the cockpit.
    enum HistoryEntry: Codable, Hashable, Sendable {
        case seen(HistoryEntrySeen)
        case event(HistoryEntryEvent)
        /// A tag a newer hub sends that this reader does not know.
        case unknown(String)

        private enum TagKey: String, CodingKey { case tag = "kind" }

        init(from decoder: any Decoder) throws {
            let tag = try decoder.container(keyedBy: TagKey.self).decode(String.self, forKey: .tag)
            switch tag {
            case "seen": self = .seen(try HistoryEntrySeen(from: decoder))
            case "event": self = .event(try HistoryEntryEvent(from: decoder))
            default: self = .unknown(tag)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: TagKey.self)
            switch self {
            case .seen(let value):
                try container.encode("seen", forKey: .tag)
                try value.encode(to: encoder)
            case .event(let value):
                try container.encode("event", forKey: .tag)
                try value.encode(to: encoder)
            case .unknown(let tag): try container.encode(tag, forKey: .tag)
            }
        }
    }

    /// A page of activity in a topic.
    struct HistoryPage: Codable, Hashable, Sendable {
        /// Days for this record.
        var days: [HistoryDay]
        /// Number of matching rows newer than the reader’s last visit, across all pages.
        var newSince: UInt64
        /// Opaque cursor for the following page, or null at the end.
        @Present var nextCursor: String?
        /// Seen for this record.
        var seen: SeenMarker
        /// Number of activity rows in this page.
        var shown: Int64
        /// Since for this record.
        var since: String
    }

    /// The hub proves its identity key for the caller's nonce (`GET /identity`), with the newest statement of the TLS keys
    /// that key signs. Nothing re-serializes the statement before the check: its bytes come as they were signed.
    struct HubIdentityProof: Codable, Hashable, Sendable {
        /// SHA-256 of the raw key, in lowercase hex: the fingerprint the console and Settings show.
        var fingerprint: String
        /// Ed25519 signature, base64url, over the ASCII `morndo-hub-identity:` followed by the nonce's bytes.
        var proof: String
        /// The hub's Ed25519 identity key, its 32 raw bytes in base64url without padding.
        var publicKey: String
        /// The signed bytes of a `TlsKeyStatement` (UTF-8 JSON), base64url.
        var statement: String
        /// Ed25519 signature, base64url, over the ASCII `morndo-hub-tls-keys:` followed by the statement's bytes.
        var statementSignature: String
    }

    /// Pull requests still in progress, grouped by what happens next.
    struct InWorks: Codable, Hashable, Sendable {
        /// Time associated with auto merge.
        @Present var autoMergeAt: Timestamp?
        /// Count for this record.
        var count: Int64
        /// In review for this record.
        var inReview: Int64
        /// Ready for this record.
        var ready: Int64
        /// Destination to open in the cockpit.
        var target: Target
    }

    /// A request to share the topic with someone.
    struct Invitation: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: InvitationId
        /// Time the invitation was accepted, or null while it is pending.
        @Present var acceptedAt: Timestamp?
        /// Time associated with invited.
        var invitedAt: Timestamp
        /// Person who sent the invitation, or null when it is not recorded.
        @Present var invitedBy: Actor?
        /// Name or email for this record.
        var nameOrEmail: String
        /// Person whose access can be set while the invitation is pending.
        var personId: PersonId
        /// Current state of the record.
        var state: InvitationState
        /// Topic the invitation is for, or null when it is for the workspace.
        @Present var topicId: TopicId?
    }

    /// Identifier of a sharing invitation.
    struct InvitationId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: InvitationId, right: InvitationId) -> Bool { left.rawValue < right.rawValue }
    }

    /// The link and the code that let an invited person sign in, shown once to the person who invited them.
    struct InvitationLink: Codable, Hashable, Sendable {
        /// Six digits to read out when the link is passed on by voice.
        var code: String
        /// Time the link stops working.
        var expiresAt: Timestamp
        /// The invitation this link belongs to.
        var invitationId: InvitationId
        /// The hub's pair page, with the invitation's token in the fragment (which a browser never sends to the hub).
        var url: String
    }

    /// Progress of an invitation.
    enum InvitationState: Codable, Hashable, Sendable {
        case pending
        case accepted
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "pending": self = .pending
            case "accepted": self = .accepted
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .pending: try container.encode("pending")
            case .accepted: try container.encode("accepted")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Job for the cockpit.
    struct Job: Codable, Hashable, Sendable {
        /// Agent for this record.
        var agent: String
        /// How an undated job is scheduled.
        @Present var cadence: JobCadence?
        /// Time the job finished.
        @Present var completedAt: Timestamp?
        /// Time the job must finish, when it has a deadline.
        @Present var dueAt: Timestamp?
        /// Job for this record.
        var job: String
        /// Identifier of the associated lane.
        @Present var laneId: LaneId?
        /// Schedule that runs the job, or null when it is not scheduled.
        @Present var scheduleId: ScheduleId?
        /// Current state of the record.
        var state: LaneState
    }

    /// Schedule for a job whose next run does not have a timestamp.
    enum JobCadence: Codable, Hashable, Sendable {
        case everyMorning
        case afterDecision
        case weekly
        case monthly
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "everyMorning": self = .everyMorning
            case "afterDecision": self = .afterDecision
            case "weekly": self = .weekly
            case "monthly": self = .monthly
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .everyMorning: try container.encode("everyMorning")
            case .afterDecision: try container.encode("afterDecision")
            case .weekly: try container.encode("weekly")
            case .monthly: try container.encode("monthly")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Access kind for the cockpit.
    enum KnownAccessKind: Codable, Hashable, Sendable {
        case all
        case stages
        case view
        case none_
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "all": self = .all
            case "stages": self = .stages
            case "view": self = .view
            case "none": self = .none_
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .all: try container.encode("all")
            case .stages: try container.encode("stages")
            case .view: try container.encode("view")
            case .none_: try container.encode("none")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Chat mode for the cockpit.
    enum KnownChatMode: Codable, Hashable, Sendable {
        case floating
        case sidebar
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "floating": self = .floating
            case "sidebar": self = .sidebar
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .floating: try container.encode("floating")
            case .sidebar: try container.encode("sidebar")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Decider for the cockpit.
    enum KnownDecider: Codable, Hashable, Sendable {
        case you
        case agent
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "you": self = .you
            case "agent": self = .agent
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .you: try container.encode("you")
            case .agent: try container.encode("agent")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Decision rule for the cockpit.
    enum KnownDecisionRule: Codable, Hashable, Sendable {
        case inYourName
        case hardToUndo
        case onlyYouKnow
        case insideGuardrails
        case overWeeklyCap
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "inYourName": self = .inYourName
            case "hardToUndo": self = .hardToUndo
            case "onlyYouKnow": self = .onlyYouKnow
            case "insideGuardrails": self = .insideGuardrails
            case "overWeeklyCap": self = .overWeeklyCap
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .inYourName: try container.encode("inYourName")
            case .hardToUndo: try container.encode("hardToUndo")
            case .onlyYouKnow: try container.encode("onlyYouKnow")
            case .insideGuardrails: try container.encode("insideGuardrails")
            case .overWeeklyCap: try container.encode("overWeeklyCap")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Label kind for the cockpit.
    enum KnownLabelKind: Codable, Hashable, Sendable {
        case question
        case request
        case done
        case decision
        case goalChange
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "question": self = .question
            case "request": self = .request
            case "done": self = .done
            case "decision": self = .decision
            case "goalChange": self = .goalChange
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .question: try container.encode("question")
            case .request: try container.encode("request")
            case .done: try container.encode("done")
            case .decision: try container.encode("decision")
            case .goalChange: try container.encode("goalChange")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Available cockpit modules.
    enum KnownModuleId: Codable, Hashable, Sendable {
        case gtm
        case dev
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "gtm": self = .gtm
            case "dev": self = .dev
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .gtm: try container.encode("gtm")
            case .dev: try container.encode("dev")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Destination category for navigation within the cockpit.
    enum KnownTargetKind: Codable, Hashable, Sendable {
        case topic
        case lane
        case decision
        case thread
        case person
        case draft
        case skill
        case pull
        case run
        case review
        case file
        case report
        case check
        case manager
        case brief
        case drafts
        case skills
        case settings
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "topic": self = .topic
            case "lane": self = .lane
            case "decision": self = .decision
            case "thread": self = .thread
            case "person": self = .person
            case "draft": self = .draft
            case "skill": self = .skill
            case "pull": self = .pull
            case "run": self = .run
            case "review": self = .review
            case "file": self = .file
            case "report": self = .report
            case "check": self = .check
            case "manager": self = .manager
            case "brief": self = .brief
            case "drafts": self = .drafts
            case "skills": self = .skills
            case "settings": self = .settings
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .topic: try container.encode("topic")
            case .lane: try container.encode("lane")
            case .decision: try container.encode("decision")
            case .thread: try container.encode("thread")
            case .person: try container.encode("person")
            case .draft: try container.encode("draft")
            case .skill: try container.encode("skill")
            case .pull: try container.encode("pull")
            case .run: try container.encode("run")
            case .review: try container.encode("review")
            case .file: try container.encode("file")
            case .report: try container.encode("report")
            case .check: try container.encode("check")
            case .manager: try container.encode("manager")
            case .brief: try container.encode("brief")
            case .drafts: try container.encode("drafts")
            case .skills: try container.encode("skills")
            case .settings: try container.encode("settings")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Theme id for the cockpit.
    enum KnownThemeId: Codable, Hashable, Sendable {
        case ink
        case ember
        case sand
        case moss
        case tide
        case sky
        case iris
        case rose
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "ink": self = .ink
            case "ember": self = .ember
            case "sand": self = .sand
            case "moss": self = .moss
            case "tide": self = .tide
            case "sky": self = .sky
            case "iris": self = .iris
            case "rose": self = .rose
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .ink: try container.encode("ink")
            case .ember: try container.encode("ember")
            case .sand: try container.encode("sand")
            case .moss: try container.encode("moss")
            case .tide: try container.encode("tide")
            case .sky: try container.encode("sky")
            case .iris: try container.encode("iris")
            case .rose: try container.encode("rose")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Label kind for the cockpit.
    enum LabelKind: Codable, Hashable, Sendable {
        case question
        case request
        case done
        case decision
        case goalChange
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "question": self = .question
            case "request": self = .request
            case "done": self = .done
            case "decision": self = .decision
            case "goalChange": self = .goalChange
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .question: try container.encode("question")
            case .request: try container.encode("request")
            case .done: try container.encode("done")
            case .decision: try container.encode("decision")
            case .goalChange: try container.encode("goalChange")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Ladder rung for the cockpit.
    struct LadderRung: Codable, Hashable, Sendable {
        /// Fact for this record.
        var fact: String
        /// Word for this record.
        var word: String
    }

    /// Lane act for the cockpit.
    struct LaneAct: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: ActionId
        /// Label for this record.
        var label: String
        /// Identifier of the associated person.
        @Present var personId: PersonId?
        /// Destination to open in the cockpit.
        @Present var target: Target?
        /// Tone for this record.
        var tone: ActionTone
    }

    /// Identifier of a lane.
    struct LaneId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: LaneId, right: LaneId) -> Bool { left.rawValue < right.rawValue }
    }

    /// The session backing a lane, addressed through the cockpit session relay.
    struct LaneSession: Codable, Hashable, Sendable {
        /// Engine running the lane.
        var engine: SessionEngine
        /// Hub's identifier for the session host. The stand-in uses `local`.
        var host: String
        /// Identifier used by the session protocol.
        var sessionId: String
        /// Current life-cycle state.
        var state: SessionState
    }

    /// Lane state for the cockpit.
    enum LaneState: Codable, Hashable, Sendable {
        case new
        case ok
        case warn
        case bad
        case done
        case idle
        case next
        case parked
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "new": self = .new
            case "ok": self = .ok
            case "warn": self = .warn
            case "bad": self = .bad
            case "done": self = .done
            case "idle": self = .idle
            case "next": self = .next
            case "parked": self = .parked
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .new: try container.encode("new")
            case .ok: try container.encode("ok")
            case .warn: try container.encode("warn")
            case .bad: try container.encode("bad")
            case .done: try container.encode("done")
            case .idle: try container.encode("idle")
            case .next: try container.encode("next")
            case .parked: try container.encode("parked")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// A work item and its record of progress. The lane's chat is shared with whoever works the lane.
    struct LaneView: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: LaneId
        /// Acts for this record.
        var acts: [LaneAct]
        /// After for this record.
        @Present var after: String?
        /// After next for this record.
        @Present var afterNext: String?
        /// Time for the next step after approval.
        @Present var afterNextAt: Timestamp?
        /// Approve label for this record.
        @Present var approveLabel: String?
        /// Ask for this record.
        @Present var ask: String?
        /// Asked for this record.
        var asked: String
        /// Asked meta for this record.
        var askedMeta: AskedMeta
        /// Attachment for this record.
        @Present var attachment: Attachment?
        /// Chain for this record.
        var chain: Bool
        /// Checks for this record.
        var checks: [String]
        /// Time associated with closed.
        @Present var closedAt: Timestamp?
        /// Crew for this record.
        var crew: [Actor]
        /// Identifier of the associated decision.
        @Present var decisionId: DecisionId?
        /// Delay for this record.
        @Present var delay: String?
        /// Done note for this record.
        var doneNote: String
        /// Fresh for this record.
        var fresh: Bool
        /// Group the lane was split into with its sibling lanes, or null when it was not split.
        @Present var groupId: String?
        /// Handover for this record.
        @Present var handover: Handover?
        /// Lead for this record.
        var lead: Actor
        /// Name of the lead as a topic's lane row shows it ("Brand scout", "Jonas", "You").
        @Present var leadName: String?
        /// Made for this record.
        var made: [MadeItem]
        /// Model for this record.
        @Present var model: ModelId?
        /// Next for this record.
        @Present var next: String?
        /// Time the next report or action is due.
        @Present var nextAt: Timestamp?
        /// Time associated with opened.
        var openedAt: Timestamp
        /// Recommendation for this record.
        @Present var recommendation: String?
        /// Reminder for this record.
        @Present var reminder: Reminder?
        /// Schedule that filed the lane, or null when it was not filed by one.
        @Present var scheduleId: ScheduleId?
        /// Live session or retained session record, or null if the lane has no session.
        @Present var session: LaneSession?
        /// Short for this record.
        @Present var short: String?
        /// Short after for this record.
        @Present var shortAfter: String?
        /// Standing for this record.
        var standing: Standing
        /// Current state of the record.
        var state: LaneState
        /// State word for this record.
        var stateWord: String
        /// Status for this record.
        var status: String
        /// Steps for this record.
        var steps: [Step]
        /// Thumbs for this record.
        var thumbs: [Thumb]
        /// Title displayed above the record.
        var title: String
        /// Identifier of the associated topic.
        @Present var topicId: TopicId?
        /// Tries used out of the tries allowed, or null when the lane does not retry.
        @Present var tries: MeasuredValue?
        /// Waits for for this record.
        @Present var waitsFor: Actor?
        /// Shared resource the lane waits on, or null when it waits on none.
        @Present var waitsOnResource: String?
        /// Yours for this record.
        @Present var yours: String?
    }

    struct LaterChoiceHour: Codable, Hashable, Sendable {
    }
    struct LaterChoiceEvening: Codable, Hashable, Sendable {
    }
    struct LaterChoiceMorning: Codable, Hashable, Sendable {
    }
    struct LaterChoiceDate: Codable, Hashable, Sendable {
        var date: String
    }
    /// A local calendar date or one of the owner's presets.
    enum LaterChoice: Codable, Hashable, Sendable {
        case hour(LaterChoiceHour)
        case evening(LaterChoiceEvening)
        case morning(LaterChoiceMorning)
        case date(LaterChoiceDate)

        private enum TagKey: String, CodingKey { case tag = "kind" }

        init(from decoder: any Decoder) throws {
            let tag = try decoder.container(keyedBy: TagKey.self).decode(String.self, forKey: .tag)
            switch tag {
            case "hour": self = .hour(try LaterChoiceHour(from: decoder))
            case "evening": self = .evening(try LaterChoiceEvening(from: decoder))
            case "morning": self = .morning(try LaterChoiceMorning(from: decoder))
            case "date": self = .date(try LaterChoiceDate(from: decoder))
            default: throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "unknown LaterChoice \(tag)"))
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: TagKey.self)
            switch self {
            case .hour(let value):
                try container.encode("hour", forKey: .tag)
                try value.encode(to: encoder)
            case .evening(let value):
                try container.encode("evening", forKey: .tag)
                try value.encode(to: encoder)
            case .morning(let value):
                try container.encode("morning", forKey: .tag)
                try value.encode(to: encoder)
            case .date(let value):
                try container.encode("date", forKey: .tag)
                try value.encode(to: encoder)
            }
        }
    }

    /// Inclusive bounds for a date choice, in the workspace zone.
    struct LaterDates: Codable, Hashable, Sendable {
        var first: String
        var last: String
    }

    /// A preset that the hub can currently accept and when it actually returns.
    struct LaterOffer: Codable, Hashable, Sendable {
        var choice: LaterChoice
        var label: String
        var until: Timestamp
    }

    /// Layout for the cockpit.
    struct Layout: Codable, Hashable, Sendable {
        /// Chat width for this record.
        var chatWidth: Int64
        /// Sidebar width for this record.
        var sidebarWidth: Int64
    }

    /// Partial layout written by `prefs.set`.
    struct LayoutPatch: Codable, Hashable, Sendable {
        /// Chat width for this record.
        var chatWidth: Int64?? = nil
        /// Sidebar width for this record.
        var sidebarWidth: Int64?? = nil
    }

    /// Exact morndo-post v1 approval snapshot. Text is literal, including whitespace.
    struct Letter: Codable, Hashable, Sendable {
        var id: String
        var body: String
        var purpose: String
        var receiver_line: String
        @Present var reply: String?
        var sender_line: String
        var subject: String
        var thread: String
        var version: UInt32
    }

    /// A short, unsigned excerpt of the letter being answered.
    struct LetterAnswerContext: Codable, Hashable, Sendable {
        var opening: String
        var subject: String
    }

    /// The hub binds this proof to the filed letter. Post verifies the signature.
    struct LetterApproval: Codable, Hashable, Sendable {
        var expires_at: UInt64
        var letter: Letter
        var nonce: String
        var signature: String
    }

    /// Mailbox handoff status, independent of the owner answer.
    struct LetterDelivery: Codable, Hashable, Sendable {
        /// UTC Unix seconds from the mailbox receipt.
        @Present var accepted_at: UInt64?
        /// UTC Unix seconds through which an already mailed letter can still arrive.
        var deliverable_until: UInt64? = nil
        @Present var reason: String?
        var state: String
    }

    /// Details the hub keeps after removing the body and approval.
    struct LetterSummary: Codable, Hashable, Sendable {
        var receiver_line: String
        var sender_line: String
        var subject: String
    }

    /// Made item for the cockpit.
    struct MadeItem: Codable, Hashable, Sendable {
        /// Explanation shown alongside the summary.
        var detail: String
        /// Icon for this record.
        var icon: String
        /// Destination to open in the cockpit.
        @Present var target: Target?
        /// Title displayed above the record.
        var title: String
    }

    /// A staging run, CI run, review or file opened from the work it records. Every target a lane's made items point at resolves to one of these, never to the lane itself.
    struct MadeRecordView: Codable, Hashable, Sendable {
        /// Category of the review or run.
        var kind: TargetKind
        /// Identifier in the lane's made-item target.
        var id: RecordId
        /// Checks the run made; empty for a record that is not a run.
        var checks: [CheckResult]
        /// Result shown in the record.
        var detail: String
        /// Time the run finished, or null while it runs or when it is not a run.
        @Present var finishedAt: Timestamp?
        /// Work this record belongs to.
        var laneId: LaneId
        /// The failing test the run stopped on, or null when none failed.
        @Present var log: FailingTest?
        /// Pull request the run belongs to, or null when it ran outside one.
        @Present var pullId: PullId?
        /// Time the run started, or null for a record that is not a run.
        @Present var startedAt: Timestamp?
        /// Outcome of the run, or null for a record that is not a run.
        @Present var state: GateState?
        /// Heading of the record.
        var title: String
        /// What started a run, in words, or null for a review or file.
        @Present var trigger: String?
        /// Link to the file, draft or page the record points at, or null when it has none.
        @Present var url: String?
    }

    /// Delivery of an owner message in Manager chat.
    struct ManagerChatDelivery: Codable, Hashable, Sendable {
        /// Time the message arrived, when confirmed.
        @Present var at: Timestamp?
        /// The observed item that confirmed arrival, when available.
        @Present var echoId: String?
        /// Reason for a failed send.
        @Present var reason: String?
        /// Paste marker from the hub send record, for joining a live session echo.
        var receiptTag: String? = nil
        /// Waiting, arrived, failed or uncertain.
        var state: String
    }

    /// One source entry in a folded Manager chat row.
    struct ManagerChatNote: Codable, Hashable, Sendable {
        /// Kind recorded by the transcript reader.
        var kind: String
        /// Stable identifier of the observed note.
        var id: String? = nil
        /// Time of the source entry.
        var at: Timestamp
        /// Display name of the sender.
        var sender: String
        /// Original text of the note.
        var text: String
    }

    /// Where the Manager runs.
    enum ManagerKind: Codable, Hashable, Sendable {
        case window
        case session
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "window": self = .window
            case "session": self = .session
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .window: try container.encode("window")
            case .session: try container.encode("session")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Manager lane for the cockpit.
    struct ManagerLane: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: LaneId
        /// Lead name for this record.
        var leadName: String
        /// Next for this record.
        var next: String
        /// Time the next report or action is due.
        @Present var nextAt: Timestamp?
        /// Reason for this record.
        @Present var reason: String?
        /// Current state of the record.
        var state: LaneState
        /// State word for this record.
        var stateWord: String
        /// Title displayed above the record.
        var title: String
        /// Identifier of the associated topic.
        @Present var topicId: TopicId?
        /// Topic name for this record.
        var topicName: String
    }

    /// The Manager's own lane, as the hub's roster has it.
    struct ManagerRef: Codable, Hashable, Sendable {
        /// Whether the Manager runs in a window or as a session.
        var kind: ManagerKind
        /// Cockpit id of the Manager's lane. A session Manager's lane reads at `/lanes/{id}` with its session.
        var laneId: LaneId
    }

    /// The Manager’s triage queue and shared resources.
    struct ManagerView: Codable, Hashable, Sendable {
        /// Asks for this record.
        var asks: [Ask]
        /// Intro for this record.
        var intro: String
        /// Lanes for this record.
        var lanes: [ManagerLane]
        /// Recurring schedules of the workspace.
        var schedules: [Schedule]
        /// Shared resources for this record.
        var sharedResources: [SharedResource]
        /// Since for this record.
        var since: [String]
        /// Summary for this record.
        var summary: String
    }

    struct MeasuredValueCount: Codable, Hashable, Sendable {
        /// Total, when presented as a fraction.
        @Present var of: Double?
        /// Count unit or interval.
        @Present var unit: String?
        /// Observed count.
        var value: Double
    }
    struct MeasuredValueRate: Codable, Hashable, Sendable {
        /// Percentage points, e.g. 1.2 for 1.2%.
        var percent: Double
        /// Whether the rate is the standard policy.
        var standard: Bool
    }
    struct MeasuredValueMoney: Codable, Hashable, Sendable {
        /// Budget cap, when applicable.
        @Present var cap: Money?
        /// Amount in minor currency units.
        var money: Money
    }
    struct MeasuredValueTime: Codable, Hashable, Sendable {
        /// Time of the observation.
        var at: Timestamp
    }
    struct MeasuredValuePolicy: Codable, Hashable, Sendable {
        /// Rule expressed in words when it has no measurable threshold.
        var text: String
    }
    /// Numeric or machine-readable value rendered according to its measurement kind.
    enum MeasuredValue: Codable, Hashable, Sendable {
        case count(MeasuredValueCount)
        case rate(MeasuredValueRate)
        case money(MeasuredValueMoney)
        case time(MeasuredValueTime)
        case policy(MeasuredValuePolicy)
        /// A tag a newer hub sends that this reader does not know.
        case unknown(String)

        private enum TagKey: String, CodingKey { case tag = "kind" }

        init(from decoder: any Decoder) throws {
            let tag = try decoder.container(keyedBy: TagKey.self).decode(String.self, forKey: .tag)
            switch tag {
            case "count": self = .count(try MeasuredValueCount(from: decoder))
            case "rate": self = .rate(try MeasuredValueRate(from: decoder))
            case "money": self = .money(try MeasuredValueMoney(from: decoder))
            case "time": self = .time(try MeasuredValueTime(from: decoder))
            case "policy": self = .policy(try MeasuredValuePolicy(from: decoder))
            default: self = .unknown(tag)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: TagKey.self)
            switch self {
            case .count(let value):
                try container.encode("count", forKey: .tag)
                try value.encode(to: encoder)
            case .rate(let value):
                try container.encode("rate", forKey: .tag)
                try value.encode(to: encoder)
            case .money(let value):
                try container.encode("money", forKey: .tag)
                try value.encode(to: encoder)
            case .time(let value):
                try container.encode("time", forKey: .tag)
                try value.encode(to: encoder)
            case .policy(let value):
                try container.encode("policy", forKey: .tag)
                try value.encode(to: encoder)
            case .unknown(let tag): try container.encode(tag, forKey: .tag)
            }
        }
    }

    /// A person in the workspace, with the access they hold.
    struct Member: Codable, Hashable, Sendable {
        /// Access the person holds on each topic.
        var access: [OtherTopicAccess]
        /// Address used for the person's invitations, or null when unknown.
        @Present var email: String?
        /// Time the person was invited, or null when they were not invited.
        @Present var invitedAt: Timestamp?
        /// Time the person joined, or null while the invitation is pending.
        @Present var joinedAt: Timestamp?
        /// Whether the person owns the workspace.
        var owner: Bool
        /// The person.
        var person: Actor
        /// Role in the workspace, or null when none is set.
        @Present var role: String?
    }

    /// Everyone in the workspace and the invitations still open. Only the owner can read it.
    struct MembersView: Codable, Hashable, Sendable {
        /// Invitations across the workspace.
        var invitations: [Invitation]
        /// Active and invited members.
        var items: [Member]
    }

    /// Membership of the person in the workspace.
    enum MembershipState: Codable, Hashable, Sendable {
        case active
        case invited
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "active": self = .active
            case "invited": self = .invited
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .active: try container.encode("active")
            case .invited: try container.encode("invited")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Message for the cockpit.
    struct Message: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: MessageId
        /// Actions for this record.
        var actions: [MessageAction]
        /// Person the message is written to, or null when it is for everyone in the thread. A message written to the previous stage holder names them, so the new holder's client can label it.
        @Present var addressee: PersonId?
        /// Time the record was created or observed.
        var at: Timestamp
        /// Attachment for this record.
        @Present var attachment: Attachment?
        /// Topic-wide or stage-only distribution for this message.
        var audience: MessageAudience
        /// Author for this record.
        var author: Actor
        /// Identifier of the associated decision.
        @Present var decisionId: DecisionId?
        /// Delivery of an owner message in Manager chat. Added in 1.20.0.
        var delivery: ManagerChatDelivery? = nil
        /// Label for this record.
        @Present var label: MessageLabel?
        /// Model for this record.
        @Present var model: ModelId?
        /// The notes behind a folded Manager chat row. Added in 1.20.0.
        var notes: [ManagerChatNote]? = nil
        /// Page for this record.
        @Present var page: Target?
        /// Read back for this record.
        @Present var readBack: ReadBack?
        /// Text shown to the reader.
        var text: String
        /// Thread card for this record.
        @Present var threadCard: ThreadCard?
    }

    /// Message action for the cockpit.
    struct MessageAction: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: ActionId
        /// Label for this record.
        var label: String
        /// Identifier of the associated lane.
        var laneId: LaneId
        /// Identifier of the associated person.
        @Present var personId: PersonId?
    }

    /// Visible only to the workspace owner.
    struct MessageAudienceOwner: Codable, Hashable, Sendable {
    }
    /// Private exchange between this status viewer and the workspace owner.
    struct MessageAudienceViewer: Codable, Hashable, Sendable {
        /// Reader participating in the exchange.
        var personId: PersonId
    }
    /// Full-access readers in the topic chat, or everyone assigned to the lane in a lane chat.
    struct MessageAudienceTopic: Codable, Hashable, Sendable {
    }
    /// Readers who work in this stage.
    struct MessageAudienceStage: Codable, Hashable, Sendable {
        /// Name of the stage in the topic.
        var stage: String
    }
    /// Audience allowed to receive a message in a topic.
    enum MessageAudience: Codable, Hashable, Sendable {
        case owner(MessageAudienceOwner)
        case viewer(MessageAudienceViewer)
        case topic(MessageAudienceTopic)
        case stage(MessageAudienceStage)
        /// A tag a newer hub sends that this reader does not know.
        case unknown(String)

        private enum TagKey: String, CodingKey { case tag = "kind" }

        init(from decoder: any Decoder) throws {
            let tag = try decoder.container(keyedBy: TagKey.self).decode(String.self, forKey: .tag)
            switch tag {
            case "owner": self = .owner(try MessageAudienceOwner(from: decoder))
            case "viewer": self = .viewer(try MessageAudienceViewer(from: decoder))
            case "topic": self = .topic(try MessageAudienceTopic(from: decoder))
            case "stage": self = .stage(try MessageAudienceStage(from: decoder))
            default: self = .unknown(tag)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: TagKey.self)
            switch self {
            case .owner(let value):
                try container.encode("owner", forKey: .tag)
                try value.encode(to: encoder)
            case .viewer(let value):
                try container.encode("viewer", forKey: .tag)
                try value.encode(to: encoder)
            case .topic(let value):
                try container.encode("topic", forKey: .tag)
                try value.encode(to: encoder)
            case .stage(let value):
                try container.encode("stage", forKey: .tag)
                try value.encode(to: encoder)
            case .unknown(let tag): try container.encode(tag, forKey: .tag)
            }
        }
    }

    /// Identifier of a message.
    struct MessageId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: MessageId, right: MessageId) -> Bool { left.rawValue < right.rawValue }
    }

    /// Message label for the cockpit.
    struct MessageLabel: Codable, Hashable, Sendable {
        /// Kind for this record.
        var kind: LabelKind
        /// Corrected for this record.
        var corrected: Bool
        /// Pinned for this record.
        var pinned: Bool
    }

    /// Meter for the cockpit.
    struct Meter: Codable, Hashable, Sendable {
        /// Cap for this record.
        @Present var cap: Money?
        /// Exact counts for meters measured in requests.
        @Present var count: MeterCount?
        /// Note for this record.
        @Present var note: String?
        /// Time associated with resets.
        @Present var resetsAt: Timestamp?
        /// Spend for this record.
        @Present var spend: Money?
        /// Used for this record.
        var used: Double
        /// What for this record.
        var what: String
    }

    /// Used and allowed requests in the current window.
    struct MeterCount: Codable, Hashable, Sendable {
        /// Request allowance.
        var of: UInt64
        /// Requests used.
        var used: UInt64
    }

    /// Model offered by the cockpit.
    struct Model: Codable, Hashable, Sendable {
        /// Identifier passed with a command.
        var id: ModelId
        /// Display name.
        var name: String
        /// Current availability.
        @Present var state: ModelState?
        /// Engine vendor.
        @Present var vendor: String?
    }

    /// Identifier of a selectable model.
    struct ModelId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: ModelId, right: ModelId) -> Bool { left.rawValue < right.rawValue }
    }

    /// Availability of an engine in the model picker.
    enum ModelState: Codable, Hashable, Sendable {
        case signedIn
        case `default`
        case connected
        case addKey
        case signIn
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "signedIn": self = .signedIn
            case "default": self = .`default`
            case "connected": self = .connected
            case "addKey": self = .addKey
            case "signIn": self = .signIn
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .signedIn: try container.encode("signedIn")
            case .`default`: try container.encode("default")
            case .connected: try container.encode("connected")
            case .addKey: try container.encode("addKey")
            case .signIn: try container.encode("signIn")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Choices available for a new request.
    struct ModelsView: Codable, Hashable, Sendable {
        /// Selectable models in picker order.
        var items: [Model]
    }

    /// Module card for the cockpit.
    struct ModuleCard: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: String
        /// Here for this record.
        var here: Bool
        /// Name shown to the reader.
        var name: String
        /// Summary for this record.
        var summary: String
    }

    /// Available cockpit modules.
    enum ModuleId: Codable, Hashable, Sendable {
        case gtm
        case dev
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "gtm": self = .gtm
            case "dev": self = .dev
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .gtm: try container.encode("gtm")
            case .dev: try container.encode("dev")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// The active cockpit module.
    struct ModuleInfo: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: ModuleId
        /// Icon for this record.
        var icon: String
        /// Kind word for this record.
        var kindWord: String
        /// Name shown to the reader.
        var name: String
    }

    /// A currency amount in the currency's minor units.
    struct Money: Codable, Hashable, Sendable {
        /// Amount in cents for currencies with two fractional digits.
        var amountMinor: Int64
        /// ISO 4217 alphabetic currency code.
        var currency: String
    }

    /// Next step for the cockpit.
    struct NextStep: Codable, Hashable, Sendable {
        /// Time the step finished, or null while it is not done.
        @Present var doneAt: Timestamp?
        /// Time an answer or action is due.
        @Present var dueAt: Timestamp?
        /// Module to open when the next step crosses into another module.
        @Present var moduleId: ModuleId?
        /// Whether the step is done, under way or still to do, or null when it is not tracked.
        @Present var state: StepKind?
        /// Step for this record.
        var step: String
        /// Destination to open in the cockpit.
        @Present var target: Target?
        /// Who for this record.
        var who: String
    }

    /// Night stat for the cockpit.
    struct NightStat: Codable, Hashable, Sendable {
        /// Label for this record.
        var label: String
        /// Value for this record.
        var value: MeasuredValue
    }

    /// Other topic access for the cockpit.
    struct OtherTopicAccess: Codable, Hashable, Sendable {
        /// Access for this record.
        var access: AccessKind
        /// Identifier of the associated topic.
        var topicId: TopicId
    }

    /// What an overnight action did to the work.
    enum OutcomeKind: Codable, Hashable, Sendable {
        case released
        case merged
        case updated
        case renewed
        case deleted
        case published
        case sent
        case switchedOff
        case added
        case stopped
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "released": self = .released
            case "merged": self = .merged
            case "updated": self = .updated
            case "renewed": self = .renewed
            case "deleted": self = .deleted
            case "published": self = .published
            case "sent": self = .sent
            case "switchedOff": self = .switchedOff
            case "added": self = .added
            case "stopped": self = .stopped
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .released: try container.encode("released")
            case .merged: try container.encode("merged")
            case .updated: try container.encode("updated")
            case .renewed: try container.encode("renewed")
            case .deleted: try container.encode("deleted")
            case .published: try container.encode("published")
            case .sent: try container.encode("sent")
            case .switchedOff: try container.encode("switchedOff")
            case .added: try container.encode("added")
            case .stopped: try container.encode("stopped")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Overnight action for the cockpit.
    struct OvernightAction: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: ActionId
        /// Time the record was created or observed.
        var at: Timestamp
        /// Identifier of the associated lane.
        @Present var laneId: LaneId?
        /// What the action produced, or null when the row carries no count of results.
        @Present var outcome: OvernightOutcome?
        /// Other lanes modified by a grouped action.
        var relatedLaneIds: [LaneId]? = nil
        /// Decision right the action was taken under, or null when none applied.
        @Present var rule: DecisionRule?
        /// Text shown to the reader.
        var text: String
        /// Identifier of the associated topic.
        @Present var topicId: TopicId?
        /// Topic name for this record.
        var topicName: String
        /// Time until which the action can be undone. Set on every undoable overnight row. An undo after it, or on a row whose outcome was sent outside, is a conflict.
        @Present var undoUntilAt: Timestamp?
        /// Undoable for this record.
        var undoable: Bool
        /// Undone for this record.
        var undone: Bool
    }

    /// What an overnight action produced.
    struct OvernightOutcome: Codable, Hashable, Sendable {
        /// What happened to the work.
        var kind: OutcomeKind
        /// Checks the action made; empty when it made none.
        var checks: [CheckResult]
        /// Items the action covered, or null when it is not a count.
        @Present var count: Int64?
        /// Items the action held back, or null when none were.
        @Present var heldBack: Int64?
        /// Pull request the action belongs to, or null when it has none.
        @Present var pullId: PullId?
        /// Review rounds it took, or null when it had no review.
        @Present var rounds: Int64?
        /// Whether the action sent something outside the workspace. Such an action cannot be undone.
        var sentOutside: Bool
    }

    /// A project issue on the overview.
    struct OverviewBurn: Codable, Hashable, Sendable {
        var at: Timestamp
        var detail: String
        var project: String
        var title: String
    }

    /// Counts of work on a project.
    struct OverviewCounts: Codable, Hashable, Sendable {
        var dated: UInt64
        var live: UInt64
        var undated: UInt64
    }

    /// Finished project work.
    struct OverviewDone: Codable, Hashable, Sendable {
        var at: Timestamp
        var line: String
        var what: String
    }

    /// Project health and its short label.
    struct OverviewHealth: Codable, Hashable, Sendable {
        var state: OverviewHealthState
        var word: String
    }

    /// Project health state.
    enum OverviewHealthState: Codable, Hashable, Sendable {
        case ok
        case warn
        case bad
        case idle
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "ok": self = .ok
            case "warn": self = .warn
            case "bad": self = .bad
            case "idle": self = .idle
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .ok: try container.encode("ok")
            case .warn: try container.encode("warn")
            case .bad: try container.encode("bad")
            case .idle: try container.encode("idle")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// A dependency holding up some work.
    struct OverviewHold: Codable, Hashable, Sendable {
        var what: String
        var who: String
    }

    /// The next dated or undated project milestone.
    struct OverviewNext: Codable, Hashable, Sendable {
        @Present var day: String?
        var word: String
    }

    /// A non-financial project metric.
    struct OverviewNumber: Codable, Hashable, Sendable {
        var label: String
        var sub: String
        var value: String
    }

    /// A piece of project work.
    struct OverviewPart: Codable, Hashable, Sendable {
        @Present var day: String?
        var line: String
        var name: String
        var state: OverviewPartState
        var step: UInt64
        var word: String
    }

    /// State of a piece of project work.
    enum OverviewPartState: Codable, Hashable, Sendable {
        case live
        case day
        case none_
        case stuck
        case you
        case calm
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "live": self = .live
            case "day": self = .day
            case "none": self = .none_
            case "stuck": self = .stuck
            case "you": self = .you
            case "calm": self = .calm
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .live: try container.encode("live")
            case .day: try container.encode("day")
            case .none_: try container.encode("none")
            case .stuck: try container.encode("stuck")
            case .you: try container.encode("you")
            case .calm: try container.encode("calm")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Project status as of the last Manager review.
    struct OverviewProject: Codable, Hashable, Sendable {
        var id: String
        var at: Timestamp
        var counts: OverviewCounts
        var done: [OverviewDone]
        var health: OverviewHealth
        var holds: [OverviewHold]
        var line: String
        var name: String
        var next: OverviewNext
        var numbers: [OverviewNumber]
        var parts: [OverviewPart]
        var steps: [String]
        var strip: [OverviewStrip]
        @Present var topicId: TopicId?
    }

    /// The complete replacement sheet and the current version, or zero for the first sheet.
    struct OverviewPut: Codable, Hashable, Sendable {
        var expectedVersion: UInt64
        var sheet: OverviewSheet
    }

    /// The Manager's overview sheet.
    struct OverviewSheet: Codable, Hashable, Sendable {
        var at: Timestamp
        var burns: [OverviewBurn]
        @Present var lede: String?
        var projects: [OverviewProject]
        var shipped: [OverviewShipped]
        var shippedSince: Timestamp
        var work: OverviewWork
    }

    /// Something a project shipped.
    struct OverviewShipped: Codable, Hashable, Sendable {
        var at: Timestamp
        var project: String
        var text: String
    }

    /// A segment of the project strip, expressed as a fraction.
    struct OverviewStrip: Codable, Hashable, Sendable {
        var share: Double
        var state: OverviewStripState
    }

    /// Project strip segment state.
    enum OverviewStripState: Codable, Hashable, Sendable {
        case live
        case dated
        case open
        case stuck
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "live": self = .live
            case "dated": self = .dated
            case "open": self = .open
            case "stuck": self = .stuck
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .live: try container.encode("live")
            case .dated: try container.encode("dated")
            case .open: try container.encode("open")
            case .stuck: try container.encode("stuck")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// The version of the saved sheet, or the version a successful dry run would save.
    struct OverviewVersion: Codable, Hashable, Sendable {
        var version: UInt64
    }

    /// The current sheet as the caller may read it, with its version for whole-office readers.
    struct OverviewView: Codable, Hashable, Sendable {
        @Present var sheet: OverviewSheet?
        var version: UInt64? = nil
    }

    /// Hourly agent activity in one time zone, grouped by provider.
    struct OverviewWork: Codable, Hashable, Sendable {
        var providers: [OverviewWorkProvider]
        var zone: String
    }

    /// Hourly activity as a percentage of the provider's peak, in local clock order.
    /// An unknown hour or day is null.
    struct OverviewWorkDay: Codable, Hashable, Sendable {
        var date: String
        @Present var hours: [Double?]?
    }

    /// Up to fourteen days of activity for a provider.
    struct OverviewWorkProvider: Codable, Hashable, Sendable {
        var days: [OverviewWorkDay]
        var provider: String
    }

    /// Slug of an agent-written page.
    struct PageSlug: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: PageSlug, right: PageSlug) -> Bool { left.rawValue < right.rawValue }
    }

    /// A page's entry in the owner's list.
    struct PageSummary: Codable, Hashable, Sendable {
        /// Display name of the agent that last filed the page.
        var by: String
        var slug: PageSlug
        /// The page's one-line title.
        var title: String
        var updatedAt: Timestamp
    }

    /// One page with the HTML to open in the app's isolated view.
    struct PageView: Codable, Hashable, Sendable {
        /// Display name of the agent that last filed the page.
        var by: String
        /// The complete, untrusted HTML document, up to 4 MiB in UTF-8.
        var html: String
        var slug: PageSlug
        /// The page's one-line title.
        var title: String
        var updatedAt: Timestamp
    }

    /// The owner's pages, newest first.
    struct PagesView: Codable, Hashable, Sendable {
        var items: [PageSummary]
    }

    /// An invitation the reader holds and has not accepted.
    struct PendingInvitation: Codable, Hashable, Sendable {
        /// The invitation, for `access.accept`.
        var id: InvitationId
        /// Time the invitation's link lapses. Present only while the link is unused: once a device has paired with it, the invitation does
        /// not lapse and this is absent.
        var expiresAt: Timestamp? = nil
        /// Time the invitation was sent.
        var invitedAt: Timestamp
        /// Name of the person who invited the reader.
        var invitedByName: String
        /// Topic the invitation lets the reader see, or null when it is for the workspace or the reader cannot see the topic.
        @Present var topicId: TopicId?
        /// Name of that topic, or null when there is none to show.
        @Present var topicName: String?
    }

    /// Identifier of an actor, whether a person or an agent.
    struct PersonId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: PersonId, right: PersonId) -> Bool { left.rawValue < right.rawValue }
    }

    /// Pin for the cockpit.
    struct Pin: Codable, Hashable, Sendable {
        /// Kind for this record.
        var kind: PinKind
        /// Stable identifier for this record.
        var id: PinId
        /// Badge for this record.
        var badge: Bool
        /// Current open decision count for the Decide pin.
        @Present var badgeCount: UInt64?
        /// Icon for this record.
        var icon: String
        /// Label for this record.
        var label: String
        /// Name shown to the reader.
        @Present var name: String?
        /// Note for this record.
        @Present var note: String?
        /// Pinned for this record.
        var pinned: Bool
        /// Run for this record.
        @Present var run: String?
        /// Destination to open in the cockpit.
        @Present var target: Target?
    }

    /// Identifier of a sidebar pin.
    struct PinId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: PinId, right: PinId) -> Bool { left.rawValue < right.rawValue }
    }

    /// Pin kind for the cockpit.
    enum PinKind: Codable, Hashable, Sendable {
        case page
        case topic
        case project
        case skill
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "page": self = .page
            case "topic": self = .topic
            case "project": self = .project
            case "skill": self = .skill
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .page: try container.encode("page")
            case .topic: try container.encode("topic")
            case .project: try container.encode("project")
            case .skill: try container.encode("skill")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Pin state for the cockpit.
    enum PinState: Codable, Hashable, Sendable {
        case waiting
        case approved
        case declined
        case expired
        case stuck
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "waiting": self = .waiting
            case "approved": self = .approved
            case "declined": self = .declined
            case "expired": self = .expired
            case "stuck": self = .stuck
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .waiting: try container.encode("waiting")
            case .approved: try container.encode("approved")
            case .declined: try container.encode("declined")
            case .expired: try container.encode("expired")
            case .stuck: try container.encode("stuck")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Pinned decision for the cockpit.
    struct PinnedDecision: Codable, Hashable, Sendable {
        /// Approve label for this record.
        @Present var approveLabel: String?
        /// Identifier of the associated decision.
        @Present var decisionId: DecisionId?
        /// Explanation shown alongside the summary.
        var detail: String
        /// Identifier of the associated lane.
        @Present var laneId: LaneId?
        /// Current state of the record.
        var state: PinState
        /// Title displayed above the record.
        var title: String
    }

    /// Plan for the cockpit.
    struct Plan: Codable, Hashable, Sendable {
        /// Night for this record.
        var night: [NightStat]
        /// Stages for this record.
        var stages: [Stage]
    }

    /// A proposed change to a topic's rank among the topics of its module.
    struct PriorityChange: Codable, Hashable, Sendable {
        /// Rank before the change (1 is first), or null when the topic had none.
        @Present var from: Int64?
        /// Rank the proposal asks for (1 is first).
        var to: Int64
    }

    /// Proof for the cockpit.
    struct Proof: Codable, Hashable, Sendable {
        /// Items for this record.
        var items: [Stat]
        /// Meta for this record.
        var meta: [String]
        /// Unchecked for this record.
        @Present var unchecked: String?
    }

    /// Provenance for the cockpit.
    struct Provenance: Codable, Hashable, Sendable {
        /// Time associated with checked.
        var checkedAt: Timestamp
        /// Checked by for this record.
        var checkedBy: String
        /// Identifier of the associated lane.
        @Present var laneId: LaneId?
        /// Lane title for this record.
        var laneTitle: String
        /// Written by for this record.
        var writtenBy: String
    }

    /// Identifier of a pull request.
    struct PullId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: PullId, right: PullId) -> Bool { left.rawValue < right.rawValue }
    }

    /// Pull request for the cockpit.
    struct PullRequest: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: PullId
        /// Author for this record.
        var author: String
        /// Time associated with auto merge.
        @Present var autoMergeAt: Timestamp?
        /// Identifier of the associated decision.
        @Present var decisionId: DecisionId?
        /// Gates for this record.
        var gates: [Gate]
        /// Held for this record.
        var held: Bool
        /// Identifier of the associated lane.
        @Present var laneId: LaneId?
        /// Number for this record.
        var number: Int64
        /// Time associated with opened.
        var openedAt: Timestamp
        /// Identifier of the associated project.
        var projectId: TopicId
        /// Project name for this record.
        var projectName: String
        /// Current state of the record.
        var state: PullState
        /// Summary for this record.
        var summary: String
        /// Destination to open in the cockpit.
        @Present var target: Target?
        /// Title displayed above the record.
        var title: String
        /// Url for this record.
        var url: String
        /// Verdict for this record.
        var verdict: String
    }

    /// Position of a pull request in the review and release flow.
    enum PullState: Codable, Hashable, Sendable {
        case ready
        case blocked
        case inReview
        case autoMerge
        case releasing
        case released
        case held
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "ready": self = .ready
            case "blocked": self = .blocked
            case "inReview": self = .inReview
            case "autoMerge": self = .autoMerge
            case "releasing": self = .releasing
            case "released": self = .released
            case "held": self = .held
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .ready: try container.encode("ready")
            case .blocked: try container.encode("blocked")
            case .inReview: try container.encode("inReview")
            case .autoMerge: try container.encode("autoMerge")
            case .releasing: try container.encode("releasing")
            case .released: try container.encode("released")
            case .held: try container.encode("held")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Pull requests being tracked by the development module.
    struct PullsView: Codable, Hashable, Sendable {
        /// Intro for this record.
        var intro: String
        /// Items for this record.
        var items: [PullRequest]
        /// Summary for this record.
        @Present var summary: String?
    }

    /// Queue item for the cockpit.
    struct QueueItem: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: DecisionId
        /// Inline approval or completion label. An empty label requires opening the question.
        var approveLabel: String? = nil
        /// Whether this reader may decide. The owner always may. A reader with full topic access may
        /// decide through a decision right assigned to them for this rule, except on a goal change.
        /// When false, show the decision and name who decides, and hide Approve, Decline and Undo.
        var canDecide: Bool
        /// The word an owner task sends as its answer.
        var doneLabel: String? = nil
        var dueAt: Timestamp? = nil
        /// Goal change for this record.
        @Present var goalChange: GoalChange?
        var ifNoAnswer: String? = nil
        /// When this owner's row returns to the active queue.
        var laterUntil: Timestamp? = nil
        var letterDelivery: LetterDelivery? = nil
        var minutes: Int64? = nil
        /// Older hubs had one queue of decisions.
        var need: DecisionNeed? = nil
        /// The manager or agent that proposed this, or null when the reader did.
        @Present var proposer: Actor?
        /// Current state of the record.
        var state: DecisionState
        /// Destination to open in the cockpit.
        var target: Target
        /// Title displayed above the record.
        var title: String
        /// Topic name for this record.
        var topicName: String
    }

    /// Read back for the cockpit.
    struct ReadBack: Codable, Hashable, Sendable {
        /// Time the record was created or observed.
        var at: Timestamp
        /// Owner for this record.
        var owner: String
        /// Quote for this record.
        var quote: String
    }

    /// Where the Manager filed a request.
    struct Receipt: Codable, Hashable, Sendable {
        /// Action addressable by Undo, when this receipt records a reversible action.
        @Present var actionId: ActionId?
        /// Chain for this record.
        var chain: Bool
        /// Filed under for this record.
        @Present var filedUnder: Target?
        /// Lanes filed together when the ask was split into independent parts. Empty when it was not split.
        var groupLaneIds: [LaneId]
        /// Identifier of the associated lane.
        var laneId: LaneId
        /// Lead for this record.
        var lead: Actor
        /// Text shown to the reader.
        var text: String
    }

    /// A page the reader opened recently.
    struct RecentPage: Codable, Hashable, Sendable {
        /// Time the reader opened it.
        var at: Timestamp
        /// Navigation destination.
        var target: Target
        /// Display label for the page.
        var title: String
    }

    /// Recent pages for the current reader, newest first.
    struct RecentView: Codable, Hashable, Sendable {
        /// Last six distinct pages.
        var items: [RecentPage]
    }

    /// Identifier of a staging run or review record.
    struct RecordId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: RecordId, right: RecordId) -> Bool { left.rawValue < right.rawValue }
    }

    /// Staged rollout linked to the decision.
    struct Release: Codable, Hashable, Sendable {
        /// Percent for this record.
        var percent: Int64
        /// Identifier of the associated pull.
        var pullId: PullId
        /// Rollback trigger for this record.
        var rollbackTrigger: String
        /// Scheduled start of an approved rollout.
        var scheduledAt: Timestamp
        /// Stage for this record.
        var stage: ReleaseStage
        /// Time associated with started.
        @Present var startedAt: Timestamp?
        /// Watch minutes for this record.
        var watchMinutes: Int64
    }

    /// Rollout lifecycle for a release decision.
    enum ReleaseStage: Codable, Hashable, Sendable {
        case scheduled
        case rolling
        case watching
        case done
        case held
        case rolledBack
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "scheduled": self = .scheduled
            case "rolling": self = .rolling
            case "watching": self = .watching
            case "done": self = .done
            case "held": self = .held
            case "rolledBack": self = .rolledBack
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .scheduled: try container.encode("scheduled")
            case .rolling: try container.encode("rolling")
            case .watching: try container.encode("watching")
            case .done: try container.encode("done")
            case .held: try container.encode("held")
            case .rolledBack: try container.encode("rolledBack")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// A reminder to the person holding up a lane.
    struct Reminder: Codable, Hashable, Sendable {
        /// Time the record was created or observed.
        var at: Timestamp
        /// Identifier of the associated person.
        var personId: PersonId
    }

    /// A status report a topic sends to its recipients on a schedule.
    struct Report: Codable, Hashable, Sendable {
        /// Stable identifier of the report.
        var id: ReportId
        /// Person or agent that checked the numbers, or null when unchecked.
        @Present var checkedBy: Actor?
        /// Draft that holds the written report, or null before one exists.
        @Present var draftId: DraftId?
        /// Time the report is due.
        var dueAt: Timestamp
        /// Start of the period the report covers, or null when it has none.
        @Present var periodFrom: Timestamp?
        /// End of the period the report covers, or null when it has none.
        @Present var periodTo: Timestamp?
        /// People who receive the report.
        var recipients: [Actor]
        /// Schedule that produces the report, or null when it was written once.
        @Present var scheduleId: ScheduleId?
        /// Time the report was sent, or null while it is not sent.
        @Present var sentAt: Timestamp?
        /// Where the report is in its cycle.
        var state: ReportState
        /// Title of the report.
        var title: String
        /// Topic the report covers.
        var topicId: TopicId
        /// Person or agent that writes the report.
        var writer: Actor
    }

    /// Identifier of a status report.
    struct ReportId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: ReportId, right: ReportId) -> Bool { left.rawValue < right.rawValue }
    }

    /// Where a report is in its cycle.
    enum ReportState: Codable, Hashable, Sendable {
        case scheduled
        case drafting
        case drafted
        case sent
        case skipped
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "scheduled": self = .scheduled
            case "drafting": self = .drafting
            case "drafted": self = .drafted
            case "sent": self = .sent
            case "skipped": self = .skipped
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .scheduled: try container.encode("scheduled")
            case .drafting: try container.encode("drafting")
            case .drafted: try container.encode("drafted")
            case .sent: try container.encode("sent")
            case .skipped: try container.encode("skipped")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// One report, read by id: the fields of a [`Report`].
    struct ReportView: Codable, Hashable, Sendable {
        /// Stable identifier of the report.
        var id: ReportId
        /// Person or agent that checked the numbers, or null when unchecked.
        @Present var checkedBy: Actor?
        /// Draft that holds the written report, or null before one exists.
        @Present var draftId: DraftId?
        /// Time the report is due.
        var dueAt: Timestamp
        /// Start of the period the report covers, or null when it has none.
        @Present var periodFrom: Timestamp?
        /// End of the period the report covers, or null when it has none.
        @Present var periodTo: Timestamp?
        /// People who receive the report.
        var recipients: [Actor]
        /// Schedule that produces the report, or null when it was written once.
        @Present var scheduleId: ScheduleId?
        /// Time the report was sent, or null while it is not sent.
        @Present var sentAt: Timestamp?
        /// Where the report is in its cycle.
        var state: ReportState
        /// Title of the report.
        var title: String
        /// Topic the report covers.
        var topicId: TopicId
        /// Person or agent that writes the report.
        var writer: Actor
    }

    /// Route preview for the cockpit.
    struct RoutePreview: Codable, Hashable, Sendable {
        /// Chain for this record.
        var chain: Bool
        /// Lead for this record.
        @Present var lead: Actor?
        /// Text shown to the reader.
        var text: String
        /// Identifier of the associated topic.
        @Present var topicId: TopicId?
        /// Topic name for this record.
        @Present var topicName: String?
    }

    /// Row alt for the cockpit.
    struct RowAlt: Codable, Hashable, Sendable {
        /// Identifier of the associated decision.
        var decisionId: DecisionId
        /// Current state of the record.
        @Present var state: LaneState?
        /// Text shown to the reader.
        @Present var text: String?
        /// When for this record.
        @Present var when: MeasuredValue?
    }

    /// Rows heading for the cockpit.
    struct RowsHeading: Codable, Hashable, Sendable {
        /// Sub for this record.
        var sub: String
        /// Title displayed above the record.
        var title: String
    }

    /// One possible outcome shown in the decision forecast.
    struct Scenario: Codable, Hashable, Sendable {
        /// Kind for this record.
        var kind: ScenarioKind
        /// Axis for this record.
        var axis: [Double]
        /// Baseline for this record.
        var baseline: [ChartPoint]
        /// Legend for the unchanged comparison.
        var baselineLabel: String
        /// Condition for this record.
        var condition: String
        /// Headline for this record.
        var headline: String
        /// Label for this record.
        var label: String
        /// Marker for this record.
        @Present var marker: ChartMarker?
        /// Series for this record.
        var series: [ChartPoint]
        /// Legend for the projected series.
        var seriesLabel: String
        /// Summary for this record.
        var summary: String
        /// Unit for this record.
        var unit: String
    }

    /// Which side of the forecast the chart describes.
    enum ScenarioKind: Codable, Hashable, Sendable {
        case opportunity
        case risk
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "opportunity": self = .opportunity
            case "risk": self = .risk
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .opportunity: try container.encode("opportunity")
            case .risk: try container.encode("risk")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// A recurring rule that files a lane, writes a report, runs a spot check or publishes a brief.
    struct Schedule: Codable, Hashable, Sendable {
        /// What the schedule runs when it fires.
        var kind: ScheduleKind
        /// Stable identifier of the schedule.
        var id: ScheduleId
        /// Time of the last run, or null when it has not run yet.
        @Present var lastAt: Timestamp?
        /// Lane the last run filed, or null when it filed none.
        @Present var lastLaneId: LaneId?
        /// Time of the next run, or null when the schedule is off.
        @Present var nextAt: Timestamp?
        /// Whether the schedule is switched on.
        var on: Bool
        /// Person or agent that set the schedule up.
        var opener: Actor
        /// Recurrence as an RFC 5545 rule, read in the workspace time zone.
        var rrule: String
        /// Where the schedule came from, in words.
        var source: String
        /// The recurrence in words.
        var text: String
        /// Local time of day the schedule fires ("HH:MM"), or null when the rule has no fixed time.
        @Present var time: String?
        /// Name of the schedule as the reader sees it.
        var title: String
        /// Topic the schedule belongs to, or null when it covers the whole workspace.
        @Present var topicId: TopicId?
    }

    /// Identifier of a recurring schedule.
    struct ScheduleId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: ScheduleId, right: ScheduleId) -> Bool { left.rawValue < right.rawValue }
    }

    /// What a schedule runs when it fires.
    enum ScheduleKind: Codable, Hashable, Sendable {
        case lane
        case report
        case check
        case brief
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "lane": self = .lane
            case "report": self = .report
            case "check": self = .check
            case "brief": self = .brief
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .lane: try container.encode("lane")
            case .report: try container.encode("report")
            case .check: try container.encode("check")
            case .brief: try container.encode("brief")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Search kind for the cockpit.
    enum SearchKind: Codable, Hashable, Sendable {
        case topic
        case lane
        case person
        case decision
        case skill
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "topic": self = .topic
            case "lane": self = .lane
            case "person": self = .person
            case "decision": self = .decision
            case "skill": self = .skill
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .topic: try container.encode("topic")
            case .lane: try container.encode("lane")
            case .person: try container.encode("person")
            case .decision: try container.encode("decision")
            case .skill: try container.encode("skill")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Search result for the cockpit.
    struct SearchResult: Codable, Hashable, Sendable {
        /// Kind for this record.
        var kind: SearchKind
        /// Stable identifier for this record.
        var id: String
        /// Lead for this record.
        @Present var lead: Actor?
        /// Current state of the record.
        @Present var state: SearchState?
        /// Sub for this record.
        @Present var sub: String?
        /// Destination to open in the cockpit.
        var target: Target
        /// Title displayed above the record.
        var title: String
        /// Topics for this record.
        var topics: [TopicId]
    }

    /// Status of a result, interpreted in the context of its kind.
    enum SearchState: Codable, Hashable, Sendable {
        case open
        case approved
        case declined
        case expired
        case new
        case ok
        case warn
        case bad
        case done
        case idle
        case next
        case parked
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "open": self = .open
            case "approved": self = .approved
            case "declined": self = .declined
            case "expired": self = .expired
            case "new": self = .new
            case "ok": self = .ok
            case "warn": self = .warn
            case "bad": self = .bad
            case "done": self = .done
            case "idle": self = .idle
            case "next": self = .next
            case "parked": self = .parked
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .open: try container.encode("open")
            case .approved: try container.encode("approved")
            case .declined: try container.encode("declined")
            case .expired: try container.encode("expired")
            case .new: try container.encode("new")
            case .ok: try container.encode("ok")
            case .warn: try container.encode("warn")
            case .bad: try container.encode("bad")
            case .done: try container.encode("done")
            case .idle: try container.encode("idle")
            case .next: try container.encode("next")
            case .parked: try container.encode("parked")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// A page of records matching the query and an optional answer. An empty query returns no results: the client builds the empty panel from /decisions, /brief, /recent and /skills.
    struct SearchView: Codable, Hashable, Sendable {
        /// Answer for this record.
        @Present var answer: Answer?
        /// Opaque cursor for the following page, or null at the end.
        @Present var nextCursor: String?
        /// Query for this record.
        var query: String
        /// Results for this record.
        var results: [SearchResult]
        /// Scope for this record.
        @Present var scope: String?
    }

    /// A person shown in the topic header without their private profile or work details.
    struct SeenByFace: Codable, Hashable, Sendable {
        /// Stable person identifier.
        var id: PersonId
        /// Whether this person works on this topic or watches its status.
        var access: StageAccess
        /// Initials shown in the topic header.
        @Present var avatar: String?
        /// Person’s display name.
        var name: String
        /// The person has status access while they wait to accept their invitation.
        var pending: Bool
    }

    /// The reader's last visit to a topic or thread.
    struct SeenMarker: Codable, Hashable, Sendable {
        /// Time of the visit.
        @Present var at: Timestamp?
    }

    /// Series point for the cockpit.
    struct SeriesPoint: Codable, Hashable, Sendable {
        /// Day for this record.
        var day: Int64
        /// Value for this record.
        var value: Int64
    }

    /// Engine running the lane's session.
    enum SessionEngine: Codable, Hashable, Sendable {
        case claude
        case pty
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "claude": self = .claude
            case "pty": self = .pty
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .claude: try container.encode("claude")
            case .pty: try container.encode("pty")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// How long a sign-in lasts, and how fresh a passkey check must be before a command.
    struct SessionPolicy: Codable, Hashable, Sendable {
        /// How long a sign-in lasts.
        var stay: String
        /// How fresh a passkey check must be before a command.
        var stepUp: String
    }

    /// Life cycle of a lane's session.
    enum SessionState: Codable, Hashable, Sendable {
        case starting
        case idle
        case running
        case waiting
        case exited
        case failed
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "starting": self = .starting
            case "idle": self = .idle
            case "running": self = .running
            case "waiting": self = .waiting
            case "exited": self = .exited
            case "failed": self = .failed
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .starting: try container.encode("starting")
            case .idle: try container.encode("idle")
            case .running: try container.encode("running")
            case .waiting: try container.encode("waiting")
            case .exited: try container.encode("exited")
            case .failed: try container.encode("failed")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Editable cockpit preferences and decision rights.
    struct SettingsView: Codable, Hashable, Sendable {
        /// Briefs per day for this record.
        var briefsPerDay: Int64
        /// Chat mode for this record.
        var chatMode: ChatMode
        /// Decision rights for this record.
        var decisionRights: [DecisionRight]
        /// Interrupt only urgent for this record.
        var interruptOnlyUrgent: Bool
        /// Sizes of the cockpit panes.
        var layout: Layout
        /// Modules for this record.
        var modules: [ModuleCard]
        /// Theme for this record.
        var theme: Theme
    }

    /// A burn resolved by the reader during this edition.
    struct SettledBurn: Codable, Hashable, Sendable {
        /// Action recorded in the topic’s history for Undo.
        var actionId: ActionId
        /// Whether anything still needs attention.
        var detail: String
        /// Lane where the stuck work was settled.
        var laneId: LaneId
        /// Status of the resolved burn.
        var stateWord: String
        /// Topic to open from the settled row.
        var target: Target
        /// Resolution text shown in the brief and in the receipt.
        var title: String
    }

    /// Shared resource for the cockpit.
    struct SharedResource: Codable, Hashable, Sendable {
        /// Stable identifier of the resource, or null when it has none.
        @Present var id: String?
        /// Icon for this record.
        var icon: String
        /// Lanes that use the resource.
        var laneIds: [LaneId]
        /// Number of lanes that use the resource. Equals `laneIds.len()`.
        var lanes: Int64
        /// Name shown to the reader.
        var name: String
        /// Order in which the lanes take their turn.
        var order: [LaneId]
        /// Use of the resource against its quota, for example 18 of 40 sends today, or null when it has none.
        @Present var quota: MeasuredValue?
        /// People and agents that only read the resource.
        var readers: [Actor]
        /// Time the quota resets, or null when it does not.
        @Present var resetsAt: Timestamp?
        /// Rule for this record.
        var rule: String
        /// Lane whose turn it is, or null when the resource is free.
        @Present var turn: LaneId?
        /// People and agents that write to the resource.
        var writers: [Actor]
    }

    /// Aggregate progress without lanes, names, or private commentary.
    struct SharedTopicStatus: Codable, Hashable, Sendable {
        /// Quantity needed to reach the goal.
        @Present var goal: Int64?
        /// Whether the topic is on track.
        @Present var health: Health?
        /// Topic heading visible to the reader.
        var name: String
        /// Time of the next status report.
        @Present var nextReportAt: Timestamp?
        /// Report that is due next, or null when none is scheduled.
        @Present var nextReportId: ReportId?
        /// Current progress toward the goal.
        @Present var signed: Int64?
        /// Topic whose status is shared.
        var topicId: TopicId
        /// Units used for the goal.
        @Present var unit: String?
    }

    /// Sidebar group for the cockpit.
    struct SidebarGroup: Codable, Hashable, Sendable {
        /// Kind for this record.
        var kind: GroupKind
        /// Stable identifier for this record.
        var id: TopicId
        /// Icon for this record.
        var icon: String
        /// Lanes for this record.
        var lanes: [SidebarLane]
        /// Mark for this record.
        @Present var mark: String?
        /// Name shown to the reader.
        var name: String
        /// Open for this record.
        var open: Bool
        /// State word for this record.
        var stateWord: String
    }

    /// Sidebar lane for the cockpit.
    struct SidebarLane: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: LaneId
        /// Last change in the owner's roster. Added in 1.23.0.
        var changedAt: Timestamp? = nil
        /// One line of current work for the owner. Added in 1.23.0.
        var doing: String? = nil
        /// Fresh for this record.
        var fresh: Bool
        /// Lead name for this record.
        var leadName: String
        /// Current state of the record.
        var state: LaneState
        /// State word for this record.
        var stateWord: String
        /// Title displayed above the record.
        var title: String
    }

    /// Navigation, open lanes and ordered pins.
    struct SidebarView: Codable, Hashable, Sendable {
        /// Groups for this record.
        var groups: [SidebarGroup]
        /// Kind word for this record.
        var kindWord: String
        /// The Manager's lane and where it runs. Added in 1.5.0; absent while the Manager has no lane.
        var manager: ManagerRef? = nil
        /// Manager lanes for this record.
        var managerLanes: [SidebarLane]
        /// Pin limit for this record.
        var pinLimit: Int64
        /// Pinnable for this record.
        var pinnable: [Pin]
        /// Pins for this record.
        var pins: [Pin]
    }

    /// Identifier of a CLI sign-in.
    struct SignInId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: SignInId, right: SignInId) -> Bool { left.rawValue < right.rawValue }
    }

    /// Phase of a CLI sign-in. Readers keep the state when a newer hub adds a phase.
    enum SignInPhase: Codable, Hashable, Sendable {
        case waiting
        case checking
        case done
        case failed
        case expired
        case cancelled
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "waiting": self = .waiting
            case "checking": self = .checking
            case "done": self = .done
            case "failed": self = .failed
            case "expired": self = .expired
            case "cancelled": self = .cancelled
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .waiting: try container.encode("waiting")
            case .checking: try container.encode("checking")
            case .done: try container.encode("done")
            case .failed: try container.encode("failed")
            case .expired: try container.encode("expired")
            case .cancelled: try container.encode("cancelled")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// The live or redacted state of a node's CLI sign-in.
    struct SignInState: Codable, Hashable, Sendable {
        var id: SignInId
        var account: String
        /// Time the sign-in expires.
        var expiresAt: Timestamp
        /// CLI approval link. Present while waiting, redacted on command replay.
        @Present var link: String?
        /// Whether the CLI expects the client to submit a code.
        var needsCode: Bool
        var node: String
        var phase: SignInPhase
        /// What went wrong, in words the person can read, when something did.
        @Present var problem: String?
        /// Public age X25519 recipient the client seals the code to.
        @Present var recipient: String?
        var runtime: String
        /// User code displayed by the CLI, if any. Redacted on command replay.
        @Present var userCode: String?
    }

    /// The runtime account that needs to be signed in before the command can run.
    struct SignInTarget: Codable, Hashable, Sendable {
        var account: String
        var node: String
        var runtime: String
    }

    /// Since summary for the cockpit.
    struct SinceSummary: Codable, Hashable, Sendable {
        /// Lines computed from the current records, not stored: a settled item drops out and an open goal change is named.
        var lines: [String]
        /// Seen for this record.
        var seen: SeenMarker
    }

    /// Skill for the cockpit.
    struct Skill: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: SkillId
        /// Asks first for this record.
        var asksFirst: Bool
        /// Built in for this record.
        var builtIn: Bool
        /// Enabled for this record.
        var enabled: Bool
        /// Engine for this record.
        @Present var engine: String?
        /// Name shown to the reader.
        var name: String
        /// Needs key for this record.
        @Present var needsKey: String?
        /// Summary for this record.
        var summary: String
        /// Topics for this record.
        var topics: String
    }

    /// Identifier of a runnable skill.
    struct SkillId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: SkillId, right: SkillId) -> Bool { left.rawValue < right.rawValue }
    }

    /// Runnable skills, service connections and standing guardrails.
    struct SkillsView: Codable, Hashable, Sendable {
        /// Built in for this record.
        var builtIn: Int64
        /// Connected for this record.
        var connected: Int64
        /// Connections for this record.
        var connections: [Connection]
        /// Guardrails for this record.
        var guardrails: [GuardrailSwitch]
        /// Intro for this record.
        var intro: String
        /// Rules note for this record.
        @Present var rulesNote: String?
        /// Skills for this record.
        var skills: [Skill]
    }

    /// Spend line for the cockpit.
    struct SpendLine: Codable, Hashable, Sendable {
        /// Cap for this record.
        var cap: Money
        /// Overnight for this record.
        var overnight: Money
        /// Week for this record.
        var week: Money
    }

    /// A check of a sample of finished work against a rule.
    struct SpotCheck: Codable, Hashable, Sendable {
        /// How the check picked its sample.
        var kind: SpotCheckKind
        /// Stable identifier of the check.
        var id: CheckId
        /// Time the check ran.
        var at: Timestamp
        /// Person or agent that ran the check.
        var checker: Actor
        /// Items that broke the rule.
        var failed: Int64
        /// Lane filed to fix what the check found, or null when none was.
        @Present var followUpLaneId: LaneId?
        /// Lane whose work was checked, or null when the check spans lanes.
        @Present var laneId: LaneId?
        /// What the check found.
        var outcome: SpotCheckOutcome
        /// Items that met the rule.
        var passed: Int64
        /// The rule the sample was checked against.
        var rule: String
        /// Size of the sample, or null when it is not a count.
        @Present var sample: MeasuredValue?
        /// Schedule that ran the check, or null for a one-off check.
        @Present var scheduleId: ScheduleId?
        /// Person or agent whose work was checked, or null when several.
        @Present var subject: Actor?
        /// The finding in words.
        var text: String
        /// Topic the check belongs to.
        var topicId: TopicId
    }

    /// How a spot check picked what to look at.
    enum SpotCheckKind: Codable, Hashable, Sendable {
        case random
        case periodic
        case numbers
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "random": self = .random
            case "periodic": self = .periodic
            case "numbers": self = .numbers
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .random: try container.encode("random")
            case .periodic: try container.encode("periodic")
            case .numbers: try container.encode("numbers")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// What a spot check found.
    enum SpotCheckOutcome: Codable, Hashable, Sendable {
        case held
        case failed
        case mixed
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "held": self = .held
            case "failed": self = .failed
            case "mixed": self = .mixed
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .held: try container.encode("held")
            case .failed: try container.encode("failed")
            case .mixed: try container.encode("mixed")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Stage for the cockpit.
    struct Stage: Codable, Hashable, Sendable {
        /// Alt for this record.
        @Present var alt: StageAlt?
        /// Name shown to the reader.
        var name: String
        /// Percent for this record.
        var percent: Int64
        /// Rows for this record.
        var rows: [StageRow]
        /// Current state of the record.
        var state: StageState
        /// Summary for this record.
        var summary: String
    }

    /// Access a reader has to one stage.
    enum StageAccess: Codable, Hashable, Sendable {
        case work
        case view
        case locked
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "work": self = .work
            case "view": self = .view
            case "locked": self = .locked
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .work: try container.encode("work")
            case .view: try container.encode("view")
            case .locked: try container.encode("locked")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Stage alt for the cockpit.
    struct StageAlt: Codable, Hashable, Sendable {
        /// Identifier of the associated decision.
        var decisionId: DecisionId
        /// Percent for this record.
        @Present var percent: Int64?
        /// Current state of the record.
        @Present var state: StageState?
        /// Summary for this record.
        @Present var summary: String?
    }

    /// Stage row for the cockpit.
    struct StageRow: Codable, Hashable, Sendable {
        /// Kind for this record.
        var kind: ActorKind
        /// Alt for this record.
        @Present var alt: RowAlt?
        /// Avatar for this record.
        var avatar: String
        /// Identifier of the associated lane.
        @Present var laneId: LaneId?
        /// Percent for this record.
        @Present var percent: Int64?
        /// Current state of the record.
        var state: LaneState
        /// Destination to open in the cockpit.
        @Present var target: Target?
        /// Text shown to the reader.
        var text: String
        /// When for this record.
        var when: MeasuredValue
        /// Who for this record.
        var who: String
    }

    /// Progress of a stage in a topic plan.
    enum StageState: Codable, Hashable, Sendable {
        case done
        case next
        case now
        case wait
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "done": self = .done
            case "next": self = .next
            case "now": self = .now
            case "wait": self = .wait
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .done: try container.encode("done")
            case .next: try container.encode("next")
            case .now: try container.encode("now")
            case .wait: try container.encode("wait")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Aggregated progress in one stage, without names or work records.
    struct StageStatus: Codable, Hashable, Sendable {
        /// Name of the stage.
        var name: String
        /// Progress from 0 to 100.
        var percent: Int64
    }

    /// Standing for the cockpit.
    struct Standing: Codable, Hashable, Sendable {
        /// Explanation shown alongside the summary.
        var detail: String
        /// Headline for this record.
        var headline: String
    }

    /// Stat for the cockpit.
    struct Stat: Codable, Hashable, Sendable {
        /// Label for this record.
        var label: String
        /// Money for this record.
        @Present var money: Money?
        /// Sub for this record.
        @Present var sub: String?
        /// Value for this record.
        var value: String
    }

    /// A link showing status without names, lanes or chat.
    struct StatusLink: Codable, Hashable, Sendable {
        /// Org only for this record.
        var orgOnly: Bool
        /// Url for this record.
        var url: String
    }

    /// Step for the cockpit.
    struct Step: Codable, Hashable, Sendable {
        /// Kind for this record.
        var kind: StepKind
        /// Time the step finished, or null while it is not done.
        @Present var doneAt: Timestamp?
        /// Text shown to the reader.
        var text: String
        /// Who for this record.
        var who: String
    }

    /// Step kind for the cockpit.
    enum StepKind: Codable, Hashable, Sendable {
        case ok
        case now
        case todo
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "ok": self = .ok
            case "now": self = .now
            case "todo": self = .todo
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .ok: try container.encode("ok")
            case .now: try container.encode("now")
            case .todo: try container.encode("todo")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Strip item for the cockpit.
    struct StripItem: Codable, Hashable, Sendable {
        /// Time the record was created or observed.
        var at: Timestamp
        /// Name shown to the reader.
        var name: String
        /// Text shown to the reader.
        var text: String
    }

    /// Stuck action for the cockpit.
    struct StuckAction: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: ActionId
        /// Label for this record.
        var label: String
        /// Identifier of the associated lane.
        var laneId: LaneId
        /// Destination to open in the cockpit.
        @Present var target: Target?
        /// Tone for this record.
        var tone: ActionTone
    }

    /// Stuck report for the cockpit.
    struct StuckReport: Codable, Hashable, Sendable {
        /// Actions for this record.
        var actions: [StuckAction]
        /// Blocks for this record.
        @Present var blocks: String?
        /// Checks for this record.
        var checks: [CheckResult]
        /// Explanation shown alongside the summary.
        var detail: String
        /// Log for this record.
        @Present var log: FailingTest?
        /// Note for this record.
        @Present var note: String?
        /// CI run the report was written from, or null when it names none. The action "Open the run" targets it.
        @Present var runId: RecordId?
        /// Time the blocker first appeared.
        var sinceAt: Timestamp
        /// Title displayed above the record.
        var title: String
        /// Tries used out of the tries allowed, or null when the lane does not retry.
        @Present var tries: MeasuredValue?
    }

    /// An internal link resolved by the client.
    struct Target: Codable, Hashable, Sendable {
        /// Surface or record type to open.
        var kind: TargetKind
        /// Destination record identifier, or null for a top-level surface.
        @Present var id: String?
    }

    /// Context supplied by a composer when sending a message.
    struct TargetInput: Codable, Hashable, Sendable {
        /// Kind for this record.
        var kind: KnownTargetKind
        /// Stable identifier for this record.
        @Present var id: String?
    }

    /// Destination category for navigation within the cockpit.
    enum TargetKind: Codable, Hashable, Sendable {
        case topic
        case lane
        case decision
        case thread
        case person
        case draft
        case skill
        case pull
        case run
        case review
        case file
        case report
        case check
        case manager
        case brief
        case drafts
        case skills
        case settings
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "topic": self = .topic
            case "lane": self = .lane
            case "decision": self = .decision
            case "thread": self = .thread
            case "person": self = .person
            case "draft": self = .draft
            case "skill": self = .skill
            case "pull": self = .pull
            case "run": self = .run
            case "review": self = .review
            case "file": self = .file
            case "report": self = .report
            case "check": self = .check
            case "manager": self = .manager
            case "brief": self = .brief
            case "drafts": self = .drafts
            case "skills": self = .skills
            case "settings": self = .settings
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .topic: try container.encode("topic")
            case .lane: try container.encode("lane")
            case .decision: try container.encode("decision")
            case .thread: try container.encode("thread")
            case .person: try container.encode("person")
            case .draft: try container.encode("draft")
            case .skill: try container.encode("skill")
            case .pull: try container.encode("pull")
            case .run: try container.encode("run")
            case .review: try container.encode("review")
            case .file: try container.encode("file")
            case .report: try container.encode("report")
            case .check: try container.encode("check")
            case .manager: try container.encode("manager")
            case .brief: try container.encode("brief")
            case .drafts: try container.encode("drafts")
            case .skills: try container.encode("skills")
            case .settings: try container.encode("settings")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Task row for the cockpit.
    struct TaskRow: Codable, Hashable, Sendable {
        /// Lane for this record.
        var lane: String
        /// Identifier of the associated lane.
        @Present var laneId: LaneId?
        /// Next for this record.
        var next: String
        /// Time the next report or action is due.
        @Present var nextAt: Timestamp?
        /// Reason for this record.
        @Present var reason: String?
        /// Current state of the record.
        var state: LaneState
        /// State word for this record.
        var stateWord: String
        /// Task for this record.
        var task: String
    }

    /// Theme for the cockpit.
    struct Theme: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: ThemeId
        /// Effective glass for this record.
        var effectiveGlass: Int64
        /// Glass for this record.
        @Present var glass: Int?
        /// Name shown to the reader.
        var name: String
        /// Strength for this record.
        var strength: Int64
    }

    /// Theme id for the cockpit.
    enum ThemeId: Codable, Hashable, Sendable {
        case ink
        case ember
        case sand
        case moss
        case tide
        case sky
        case iris
        case rose
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "ink": self = .ink
            case "ember": self = .ember
            case "sand": self = .sand
            case "moss": self = .moss
            case "tide": self = .tide
            case "sky": self = .sky
            case "iris": self = .iris
            case "rose": self = .rose
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .ink: try container.encode("ink")
            case .ember: try container.encode("ember")
            case .sand: try container.encode("sand")
            case .moss: try container.encode("moss")
            case .tide: try container.encode("tide")
            case .sky: try container.encode("sky")
            case .iris: try container.encode("iris")
            case .rose: try container.encode("rose")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Partial theme written by `prefs.set`. Every field may be omitted.
    struct ThemePatch: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: KnownThemeId?? = nil
        /// Glass for this record.
        /// Glass for this record.
        var glass: Int?? = nil
        /// Strength for this record.
        var strength: Int64?? = nil
    }

    /// Thread card for the cockpit.
    struct ThreadCard: Codable, Hashable, Sendable {
        /// Identifier of the associated lane.
        var laneId: LaneId
        /// Owner for this record.
        var owner: String
        /// Current state of the record.
        var stateWord: String
        /// Title displayed above the record.
        var title: String
    }

    /// Identifier of a conversation.
    struct ThreadId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: ThreadId, right: ThreadId) -> Bool { left.rawValue < right.rawValue }
    }

    /// A page of conversation and its reading context.
    struct ThreadView: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: ThreadId
        /// Agents for this record.
        @Present var agents: AgentsStrip?
        /// Messages on this page, oldest first by `at`. In a lane thread the chat is shared with whoever works the lane.
        var messages: [Message]
        /// Opaque cursor for the following page, or null at the end.
        @Present var nextCursor: String?
        /// Pinned for this record.
        @Present var pinned: PinnedDecision?
        /// Placeholder for this record.
        var placeholder: String
        /// Reading for this record.
        @Present var reading: String?
        /// Scope for this record.
        @Present var scope: String?
        /// Since for this record.
        @Present var since: SinceSummary?
        /// Sub for this record.
        @Present var sub: String?
        /// Suggestions the composer offers. A suggestion sent as written is answered from the record and never files a lane.
        var suggestions: [String]
        /// Title displayed above the record.
        var title: String
    }

    /// Thumb for the cockpit.
    struct Thumb: Codable, Hashable, Sendable {
        /// Label for this record.
        var label: String
        /// Passed for this record.
        var passed: Bool
        /// Reason for this record.
        @Present var reason: String?
    }

    /// Tick for the cockpit.
    struct Tick: Codable, Hashable, Sendable {
        /// Day for this record.
        var day: Int64
        /// Label for this record.
        var label: String
    }

    /// One TLS key the statement lists.
    struct TlsKey: Codable, Hashable, Sendable {
        /// SHA-256 of the certificate's DER SubjectPublicKeyInfo, base64url without padding.
        var spkiSha256: String
        /// Time the hub stops using this key.
        var until: Timestamp
    }

    /// The TLS keys the hub's identity key vouches for on one origin. A client keeps the newest version it has checked;
    /// a lower version, or the same version with other keys, is refused. No key listed: the platform's certificate check
    /// decides alone.
    struct TlsKeyStatement: Codable, Hashable, Sendable {
        /// The TLS keys a connection to this origin may present.
        var keys: [TlsKey]
        /// The origin these keys serve (`https://host[:port]`), as the hub's own address names it.
        var origin: String
        /// Rises with each change to the keys.
        var version: UInt64
    }

    /// Identifier of a topic or project.
    struct TopicId: RawRepresentable, Codable, Hashable, Sendable, Comparable, ExpressibleByStringLiteral, CustomStringConvertible {
        var rawValue: String
        init(rawValue: String) { self.rawValue = rawValue }
        init(_ rawValue: String) { self.rawValue = rawValue }
        init(stringLiteral value: String) { self.rawValue = value }
        init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
        func encode(to encoder: any Encoder) throws { var container = encoder.singleValueContainer(); try container.encode(rawValue) }
        var description: String { rawValue }
        static func < (left: TopicId, right: TopicId) -> Bool { left.rawValue < right.rawValue }
    }

    /// Topic kind for the cockpit.
    enum TopicKind: Codable, Hashable, Sendable {
        case topic
        case project
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "topic": self = .topic
            case "project": self = .project
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .topic: try container.encode("topic")
            case .project: try container.encode("project")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Topic lane for the cockpit.
    struct TopicLane: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: LaneId
        /// Lead name for this record.
        var leadName: String
        /// Next for this record.
        var next: String
        /// Time the next report or action is due.
        @Present var nextAt: Timestamp?
        /// Current state of the record.
        var state: LaneState
        /// State word for this record.
        var stateWord: String
        /// Title displayed above the record.
        var title: String
    }

    /// Topic meta for the cockpit.
    struct TopicMeta: Codable, Hashable, Sendable {
        /// Asked by for this record.
        @Present var askedBy: String?
        /// Next report for this record.
        @Present var nextReportAt: Timestamp?
        /// Report that is due next, or null when none is scheduled.
        @Present var nextReportId: ReportId?
        /// Owner line for this record.
        @Present var ownerLine: String?
        /// Parts for this record.
        var parts: [String]
        /// Rank among the module's topics with a goal or a spend cap (1 is first). Null when the topic
        /// has neither or when the reader lacks full topic access.
        @Present var priority: Int64?
    }

    /// Redacted progress shared through an organization-only status link.
    struct TopicStatusView: Codable, Hashable, Sendable {
        /// Target quantity in the status summary.
        @Present var goal: Int64?
        /// Topic progress in the current reporting period.
        @Present var health: Health?
        /// Next report time.
        @Present var nextReportAt: Timestamp?
        /// Report that is due next, or null when none is scheduled.
        @Present var nextReportId: ReportId?
        /// Progress measured for the current goal.
        @Present var signed: Int64?
        /// Stages with their aggregate progress only.
        var stages: [StageStatus]
        /// Units used for progress.
        @Present var unit: String?
    }

    /// Progress, work and conversation context for one topic or project. Whether the recovery plan is open, the history filter and the "Earlier days" fold belong to the client; the hub keeps none of that state.
    struct TopicView: Codable, Hashable, Sendable {
        /// Kind for this record.
        var kind: TopicKind
        /// Stable identifier for this record.
        var id: TopicId
        /// Approved goal changes that apply to this plan from this or another topic.
        var appliedGoalChanges: [GoalChange]? = nil
        /// Chat sub for this record.
        var chatSub: String
        /// Crew for this record.
        var crew: [Actor]
        /// Crumb for this record.
        var crumb: String
        /// Facts for this record.
        var facts: [Fact]
        /// Identifier of the associated focus lane.
        @Present var focusLaneId: LaneId?
        /// Goal for this record.
        @Present var goal: Goal?
        /// Health of the topic. With no goal, a bad lane gives Stuck, open lanes give On track, and otherwise the topic is Idle. In the dev module a project reads as its lanes: Stuck, Needs you, Working or Idle.
        @Present var health: Health?
        /// History for this record.
        @Present var history: HistoryPage?
        /// Icon for this record.
        var icon: String
        /// Intro for this record.
        var intro: String
        /// Jobs for this record.
        var jobs: [Job]
        /// Lanes for this record.
        var lanes: [TopicLane]
        /// Meta for this record.
        @Present var meta: TopicMeta?
        /// Name shown to the reader.
        var name: String
        /// No goal for this record.
        @Present var noGoal: String?
        /// Open for this record.
        var open: Bool
        /// Plan for this record.
        @Present var plan: Plan?
        /// Faces of people who can work on or watch this topic.
        var seenBy: [SeenByFace]
        /// Spend of the topic's agents. A person who can work everything sees it; stage workers and status watchers do not and get null.
        @Present var spend: AgentSpend?
        /// Stages for this record.
        var stages: [ViewerStage]
        /// Progress shared with a status-only reader.
        @Present var status: SharedTopicStatus?
        /// Stuck for this record.
        @Present var stuck: StuckReport?
        /// Tasks for this record.
        var tasks: [TaskRow]
        /// Viewer for this record.
        var viewer: TopicViewer
        /// Progress through the planning period, or the date of its next milestone.
        @Present var when: MeasuredValue?
    }

    /// Effective topic access for the current reader.
    struct TopicViewer: Codable, Hashable, Sendable {
        /// Role for this record.
        var role: ViewerRole
        /// Shared by for this record.
        @Present var sharedBy: Actor?
        /// Stages for this record.
        var stages: [String]
    }

    /// Trajectory for the cockpit.
    struct Trajectory: Codable, Hashable, Sendable {
        /// Actual for this record.
        var actual: [SeriesPoint]
        /// Days for this record.
        var days: Int64
        /// Expected for this record.
        var expected: [SeriesPoint]
        /// Goal for this record.
        var goal: Int64
        /// High for this record.
        var high: [SeriesPoint]
        /// Key for this record.
        @Present var key: String?
        /// Low for this record.
        var low: [SeriesPoint]
        /// No forecast for this record.
        @Present var noForecast: String?
        /// Now for this record.
        var now: Int64
        /// Plan for this record.
        var plan: [SeriesPoint]
        /// Start for this record.
        var start: String
        /// Step for this record.
        @Present var step: Int64?
        /// Ticks for this record.
        var ticks: [Tick]
        /// Title displayed above the record.
        var title: String
        /// Unit for this record.
        @Present var unit: String?
    }

    /// Binary data and display name supplied by the composer.
    struct UploadInput: Codable, Hashable, Sendable {
        /// Base64 file bytes, capped at 512 KiB decoded.
        var data: String
        /// File name to show on the attachment.
        var name: String
    }

    /// Usage account for the cockpit.
    struct UsageAccount: Codable, Hashable, Sendable {
        /// Fails over to for this record.
        @Present var failsOverTo: String?
        /// Lanes for this record.
        var lanes: Int64
        /// Meters for this record.
        var meters: [Meter]
        /// Name shown to the reader.
        var name: String
        /// Note for this record.
        @Present var note: String?
        /// Current state of the record.
        var state: UsageState
    }

    /// How close a usage account is to its current limit.
    enum UsageState: Codable, Hashable, Sendable {
        case ok
        case near
        case limit
        case standingBy
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "ok": self = .ok
            case "near": self = .near
            case "limit": self = .limit
            case "standingBy": self = .standingBy
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .ok: try container.encode("ok")
            case .near: try container.encode("near")
            case .limit: try container.encode("limit")
            case .standingBy: try container.encode("standingBy")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// Provider usage and capacity for the workspace.
    struct UsageView: Codable, Hashable, Sendable {
        /// Time the record was created or observed.
        var at: Timestamp
        /// Keys for this record.
        var keys: [UsageAccount]
        /// Missing for this record.
        var missing: [String]
        /// Subscriptions for this record.
        var subscriptions: [UsageAccount]
    }

    /// Verdict for the cockpit.
    struct Verdict: Codable, Hashable, Sendable {
        /// Action for this record.
        var action: String
        /// Current state of the record.
        var state: HealthState
        /// Text shown to the reader.
        @Present var text: String?
        /// Word for this record.
        var word: String
    }

    /// Access level applied to a topic view.
    enum ViewerRole: Codable, Hashable, Sendable {
        case owner
        case all
        case stages
        case view
        /// A value a newer hub sends that this reader does not know.
        case unknown(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "owner": self = .owner
            case "all": self = .all
            case "stages": self = .stages
            case "view": self = .view
            default: self = .unknown(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .owner: try container.encode("owner")
            case .all: try container.encode("all")
            case .stages: try container.encode("stages")
            case .view: try container.encode("view")
            case .unknown(let value): try container.encode(value)
            }
        }
    }

    /// One handover stage and what the current reader can do in it.
    struct ViewerStage: Codable, Hashable, Sendable {
        /// Access for this record.
        var access: StageAccess
        /// Name shown to the reader.
        var name: String
        /// Run by for this record.
        @Present var runBy: Actor?
    }

    /// Identity and appearance of the workspace.
    struct WorkspaceInfo: Codable, Hashable, Sendable {
        /// Stable identifier for this record.
        var id: String
        /// Name shown to the reader.
        var name: String
        /// Theme for this record.
        var theme: Theme
    }

    /// Workspace identity, reader and presentation settings.
    struct WorkspaceView: Codable, Hashable, Sendable {
        /// Chat mode for this record.
        var chatMode: ChatMode
        /// Version of the contract served by the hub.
        var contractVersion: String
        /// Sizes of the cockpit panes.
        var layout: Layout
        /// Me for this record.
        var me: Actor
        /// Module for this record.
        var module: ModuleInfo
        /// Modules available in the workspace.
        var modules: [ModuleCard]
        /// IANA time zone used by the workspace.
        var timezone: String
        /// Workspace for this record.
        var workspace: WorkspaceInfo
    }

    /// The hub's edition times and the manager's words.
    struct WrittenBrief: Codable, Hashable, Sendable {
        /// The sections of the brief.
        var blocks: [WrittenBriefBlock]
        /// The slot with its original workspace offset.
        var dueAt: Timestamp
        /// When the first version was filed, if the manager filed one.
        @Present var filedAt: Timestamp?
        /// The result in one sentence.
        var lede: String
        /// The local date and hour of the workspace slot.
        var slot: String
        /// Whether this edition has words to read.
        var state: WrittenBriefState
        /// When the latest replacement was filed.
        @Present var updatedAt: Timestamp?
    }

    /// One section of the manager's words.
    struct WrittenBriefBlock: Codable, Hashable, Sendable {
        /// The section's fixed heading.
        var heading: String
        /// The body in Markdown.
        var markdown: String
    }

    /// State of the written edition at its scheduled time.
    enum WrittenBriefState: Codable, Hashable, Sendable {
        case waiting
        case here
        case quiet
        case unknown
        /// A value a newer hub sends that this reader does not know.
        case unrecognized(String)

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer().decode(String.self)
            switch value {
            case "waiting": self = .waiting
            case "here": self = .here
            case "quiet": self = .quiet
            case "unknown": self = .unknown
            default: self = .unrecognized(value)
            }
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.singleValueContainer()
            switch self {
            case .waiting: try container.encode("waiting")
            case .here: try container.encode("here")
            case .quiet: try container.encode("quiet")
            case .unknown: try container.encode("unknown")
            case .unrecognized(let value): try container.encode(value)
            }
        }
    }
}
