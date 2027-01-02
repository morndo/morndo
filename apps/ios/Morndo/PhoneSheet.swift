import Foundation

/// Local wire types until the overview is included in CockpitAPI.
struct PhoneOverviewSheet: Decodable, Sendable {
    typealias Time = Cockpit.Timestamp
    let at: Time
    let lede: String?
    let projects: [Project]
    let burns: [Burn]
    let shippedSince: Time?
    let shipped: [Shipment]
    let work: Work?

    struct Project: Decodable, Sendable, Identifiable {
        let id, name: String
        let topicId: String?
        let at: Time
        let health: Health
        let line: String
        let next: Next
        let counts: Counts
        let strip: [Segment]
        let steps: [String]
        let parts: [Part]
        let holds: [Hold]
        let done: [Done]
        let numbers: [Number]
    }

    struct Health: Decodable, Sendable { let state, word: String }
    struct Next: Decodable, Sendable {
        let day: String?
        let word: String
    }
    struct Counts: Decodable, Sendable { let live, dated, undated: Int }
    struct Segment: Decodable, Sendable {
        let state: String
        let share: Double
    }
    struct Part: Decodable, Sendable {
        let name, line: String
        let step: Int
        let day: String?
        let word, state: String
    }
    struct Hold: Decodable, Sendable { let who, what: String }
    struct Done: Decodable, Sendable {
        let what, line: String
        let at: Time
    }
    struct Number: Decodable, Sendable { let label, value, sub: String }
    struct Burn: Decodable, Sendable {
        let project, title, detail: String
        let at: Time
    }
    struct Shipment: Decodable, Sendable {
        let project, text: String
        let at: Time
    }
    struct Work: Decodable, Sendable {
        let zone: String
        let providers: [Provider]
    }
    struct Provider: Decodable, Sendable {
        let name: String
        let days: [Day]
    }
    struct Day: Decodable, Sendable {
        let date: String
        let hours: [Int?]?
    }

    private struct Response: Decodable {
        let sheet: PhoneOverviewSheet?

        enum CodingKeys: CodingKey { case sheet }

        init(from decoder: Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            sheet = try fields.decode(PhoneOverviewSheet?.self, forKey: .sheet)
        }
    }

    static func decode(_ data: Data) throws -> PhoneOverviewSheet? {
        try JSONDecoder().decode(Response.self, from: data).sheet
    }
}
