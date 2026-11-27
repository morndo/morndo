import Foundation
import Testing
@testable import Morndo

@MainActor struct PaletteModelTests {
    private func loaded() async -> (PaletteModel, MockHub) {
        let hub = MockHub.gtm()
        let model = PaletteModel(hub: hub)
        await model.load()
        return (model, hub)
    }

    @Test func offersNewLaneThenSkillsThenEngines() async {
        let (model, _) = await loaded()
        let titles = model.rows.map(\.title)
        #expect(titles.first == "New lane")
        #expect(titles.contains("/weekly-summary"))
        #expect(titles.contains("Claude"))
        let sections = model.rows.map(\.section)
        #expect(sections == sections.sorted { $0.order < $1.order })
    }

    @Test func typingNarrowsTheRows() async {
        let (model, _) = await loaded()
        let all = model.visibleRows.count
        model.query = "skill"
        #expect(!model.visibleRows.isEmpty)
        #expect(model.visibleRows.count < all)
        model.query = "claude"
        #expect(model.visibleRows.map(\.title) == ["Claude"])
        model.query = "zzzz"
        #expect(model.visibleRows.isEmpty)
    }

    @Test func aSlashListsOnlySkills() async {
        let (model, _) = await loaded()
        model.query = "/"
        #expect(!model.visibleRows.isEmpty)
        #expect(model.visibleRows.allSatisfy { $0.section == .skills })
    }

    @Test func theArrowKeysMoveTheSelectionAndStopAtTheEnds() async {
        let (model, _) = await loaded()
        #expect(model.selection == 0)
        model.move(by: -1)
        #expect(model.selection == 0)
        model.move(by: 2)
        #expect(model.selection == 2)
        model.move(by: 1000)
        #expect(model.selection == model.visibleRows.count - 1)
    }

    @Test func narrowingKeepsTheSelectionInRange() async {
        let (model, _) = await loaded()
        model.move(by: 5)
        model.query = "claude"
        #expect(model.selection == 0)
    }

    @Test func returnOnNewLaneFilesTheTypedWords() async {
        let (model, hub) = await loaded()
        model.query = "Draft the webinar recap"
        let outcome = await model.run()
        #expect(outcome == .filed)
        #expect(hub.sent.last?["type"] as? String == "lane.file")
        #expect(hub.sent.last?["text"] as? String == "Draft the webinar recap")
    }

    @Test func wordsThatMatchNoRowAreAnAskForANewLane() async {
        let (model, hub) = await loaded()
        model.query = "Plan the autumn webinar series"
        #expect(model.visibleRows.isEmpty)
        let outcome = await model.run()
        #expect(outcome == .filed)
        #expect(hub.sent.last?["text"] as? String == "Plan the autumn webinar series")
    }

    @Test func returnOnNewLaneWithNothingTypedDoesNothing() async {
        let (model, hub) = await loaded()
        let outcome = await model.run()
        #expect(outcome == .needsWords)
        #expect(hub.sent.isEmpty)
    }

    @Test func returnOnASkillRunsIt() async {
        let (model, hub) = await loaded()
        model.query = "/weekly"
        #expect(model.visibleRows.first?.title == "/weekly-summary")
        let outcome = await model.run()
        #expect(outcome == .ranSkill)
        #expect(hub.sent.last?["type"] as? String == "skill.run")
        #expect(hub.sent.last?["skill"] as? String == "weekly-summary")
    }

    @Test func returnOnAnEnginePicksItForTheNextLane() async {
        let (model, hub) = await loaded()
        model.query = "claude"
        let outcome = await model.run()
        #expect(outcome == .pickedEngine)
        #expect(model.engine == "claude")
        #expect(hub.sent.isEmpty)
        model.query = "Write the post"
        _ = await model.run()
        #expect(hub.sent.last?["model"] as? String == "claude")
    }
}
