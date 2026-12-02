// The To menu checks the item's default recipient, whatever its label (S4's menu names an agent "<agent> · <lane title>", the
// default is the plain agent). Made-up data only.

import Foundation
import Testing
@testable import Morndo

@MainActor
struct CommentDefaultRecipientTests {
    private let web = Fixture.decode(Cockpit.TopicView.self, "topic-web")
    private let page = Cockpit.CommentPage.topic(.init(id: "web"))

    private func model() -> CommentModel {
        let model = CommentModel(hub: MockHub())
        model.source = CommentSource(page: page, name: "Partnerships", spots: CommentAnchors.spots(web),
                                     recipients: CommentAnchors.recipients(web))
        return model
    }

    @Test func theMenuChecksTheEntryOfTheLaneAnAgentLeadsWhateverItsLabel() throws {
        let comments = model()
        let recipients = comments.recipients
        // An item whose lane an agent leads: its entry is "<agent> · <lane title>", with the lane's id.
        let spots = CommentAnchors.spots(web).filter { spot in
            guard let lane = spot.lane, spot.owner != nil else { return false }
            return recipients.contains { $0.id.rawValue == lane.rawValue }
        }
        // The agent who leads two lanes (the page's Builder) makes it a test of the lane, not of the name.
        let spot = try #require(spots.last, "the fixture has an item in a lane an agent leads")
        comments.open(spot)
        let checked = recipients.filter { comments.isRecipient($0) }
        #expect(checked.count == 1, "exactly one entry is checked: \(checked.map(\.name))")
        let entry = try #require(checked.first)
        #expect(entry.id.rawValue == spot.lane?.rawValue, "the entry of the item's own lane")
        #expect(entry.name.contains("\u{B7}"), "an entry the plain agent name does not match: \(entry.name)")
        #expect(entry.name != spot.owner?.name)
    }

    @Test func aChoiceWinsAndAnItemWithNoAgentChecksTheManager() throws {
        let comments = model()
        let section = try #require(CommentAnchors.spots(web).first { $0.owner == nil })
        comments.open(section)
        #expect(comments.recipients.filter { comments.isRecipient($0) }.map(\.id) == [CommentAnchors.manager.id])
        let other = try #require(comments.recipients.first { $0.id != CommentAnchors.manager.id })
        comments.choose(other)
        #expect(comments.recipients.filter { comments.isRecipient($0) }.map(\.id) == [other.id])
    }
}
