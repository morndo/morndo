import AppKit
import SwiftUI
import Testing
@testable import Morndo

/// Motion with Reduce Motion off (look round 08, LD7; the owner, 29 Nov: "Apply what each session proposes"): a panel moved
/// from the keyboard snaps and the same move started by a click eases out strongly; the chat's scroll is at the person's
/// own message at once and runs in AppKit so that its curve and length hold. The lengths, the curves and the brief's note
/// are `MotionDurationTests`' (written with the helper's API before LD7); with Reduce Motion on, round 05's rules stand
/// (`MotionTests`). The values compared are the helper's own (`Motion.Plan`) and `Animation`'s equality.
struct MotionTriggerTests {
    private let panels: [Motion.Kind] = [.sidebar, .dockedChat, .floatingChat, .decisionBar]
    private var strong: Motion.Timing { .curve(CubicBezier(0.23, 1, 0.32, 1), 0.18) }

    // MARK: A panel: the keyboard snaps it, a click eases it

    @Test func aPanelMovedFromTheKeyboardSnaps() {
        for kind in panels {
            #expect(Motion.plan(kind, .off, by: .keyboard) == .init(timing: .none), "\(kind) from the keyboard: no animation")
            #expect(Motion.animation(Motion.plan(kind, .off, by: .keyboard).timing) == nil, "\(kind)")
        }
    }

    @Test func aPanelMovedByAClickRunsTheStrongEaseOut() {
        for kind in panels {
            #expect(Motion.plan(kind, .off, by: .click).timing == strong, "\(kind)")
            #expect(Motion.plan(kind, .off) == Motion.plan(kind, .off, by: .click), "\(kind): a change no key started is a click's")
        }
        #expect(Motion.panelSeconds >= 0.16 && Motion.panelSeconds <= 0.2, "160 to 200 ms")
    }

    @Test func theCurveIsTheStrongEaseOut() {
        #expect(Motion.strongEaseOut == CubicBezier(0.23, 1, 0.32, 1))
        #expect(Motion.panelSeconds == 0.18)
        #expect(Motion.animation(.curve(Motion.strongEaseOut, 0.18), slow: 1) == .timingCurve(0.23, 1, 0.32, 1, duration: 0.18))
        #expect(Motion.animation(.curve(Motion.strongEaseOut, 0.18), slow: 8) != .timingCurve(0.23, 1, 0.32, 1, duration: 0.18),
                "a capture's slow motion stretches it")
    }

    /// Reduce Motion never adds motion the setting off does not have: a key's move snaps with it on too, where round 05
    /// faded the floating chat whatever opened it; a click's move is round 05's.
    @Test func withReduceMotionOnAClicksPanelMoveIsRoundFivesAndAKeysSnaps() {
        for kind in [Motion.Kind.sidebar, .dockedChat, .decisionBar] {
            for trigger in Motion.Trigger.allCases {
                #expect(Motion.plan(kind, .on, by: trigger) == .init(timing: .none), "\(kind) by \(trigger): at once")
            }
        }
        #expect(Motion.plan(.floatingChat, .on, by: .click) == .init(timing: .easeOut(0.2), change: .fade), "a click: round 05's fade")
        #expect(Motion.plan(.floatingChat, .on, by: .keyboard) == .init(timing: .none), "a key: at once, as with the setting off")
    }

    @Test func theOtherKindsDoNotCareWhatStartedThem() {
        for kind in Motion.Kind.allCases where !kind.isPanel {
            for setting in [Motion.Setting.off, .on] {
                #expect(Motion.plan(kind, setting, by: .keyboard) == Motion.plan(kind, setting, by: .click), "\(kind)")
            }
        }
        #expect(Set(Motion.Kind.allCases.filter(\.isPanel)) == Set(panels))
    }

    // MARK: The chat's scroll

    @Test func theChatScrollsToSomeoneElsesNewMessageOnTheSameCurve() {
        #expect(Motion.plan(.chatScroll, .off) == .init(timing: .curve(Motion.strongEaseOut, Motion.scrollSeconds)))
        #expect(Motion.scrollSeconds == 0.18)
    }

    @Test func theChatIsAtThePersonsOwnMessageAtOnce() {
        #expect(Motion.plan(.sentScroll, .off) == .init(timing: .none))
        #expect(Motion.animation(Motion.plan(.sentScroll, .off).timing) == nil)
    }

    @Test func withReduceMotionOnTheChatJumpsEitherWay() {
        #expect(Motion.plan(.chatScroll, .on) == .init(timing: .none))
        #expect(Motion.plan(.sentScroll, .on) == .init(timing: .none))
    }

    @Test func theScrollFollowsWhoWroteTheNewestMessage() {
        #expect(Motion.Kind.scroll(toOwn: true) == .sentScroll)
        #expect(Motion.Kind.scroll(toOwn: false) == .chatScroll)
    }

    @Test func theScrollToAnAskKeepsSwiftUIsOwnAnimatedScroll() {
        #expect(Motion.plan(.askScroll, .off) == .init(timing: .system), "Answer in the chat: as before LD7")
        #expect(Motion.plan(.askScroll, .on) == .init(timing: .none))
    }

    /// The chat's own scroll runs in AppKit (`Motion.scroll`): SwiftUI's animated `scrollTo` takes neither the curve nor
    /// the length on macOS. A scroll view 400 points high over a column 1,000 points tall, in a window never shown.
    @MainActor private func column() -> (NSWindow, NSScrollView) {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 300, height: 400), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 300, height: 400))
        scroll.documentView = Column(frame: NSRect(x: 0, y: 0, width: 300, height: 1000))
        window.contentView = scroll
        return (window, scroll)
    }

    private final class Column: NSView {
        override var isFlipped: Bool { true }
    }

    @MainActor @Test func theScrollToSomeoneElsesMessageRunsItsCurveAndArrives() async throws {
        let (window, scroll) = column()
        defer { window.close() }
        Motion.scroll(scroll, toY: 300, .chatScroll, .off)
        #expect(scroll.contentView.bounds.origin.y < 300, "not there at once")
        try await Task.sleep(for: .milliseconds(60))
        let early = scroll.contentView.bounds.origin.y
        #expect(early > 0 && early < 300, "on its way a moment after: \(early)")
        try await Task.sleep(for: .milliseconds(600))
        #expect(scroll.contentView.bounds.origin.y == 300, "and there after its 180 ms")
    }

    @MainActor @Test func theScrollToThePersonsOwnMessageAndWithReduceMotionOnIsThereAtOnce() {
        let (window, scroll) = column()
        defer { window.close() }
        Motion.scroll(scroll, toY: 300, .sentScroll, .off)
        #expect(scroll.contentView.bounds.origin.y == 300, "the person's own message")
        Motion.scroll(scroll, toY: 100, .chatScroll, .on)
        #expect(scroll.contentView.bounds.origin.y == 100, "someone else's, with Reduce Motion on")
        Motion.scroll(scroll, toY: 5000, .sentScroll, .off)
        #expect(scroll.contentView.bounds.origin.y == 600, "no further than the content's end: 1,000 less the 400 that show")
        Motion.scroll(scroll, toY: -80, .sentScroll, .off)
        #expect(scroll.contentView.bounds.origin.y == 0, "nor above its top")
    }

    @MainActor @Test func theNewestMessageIsTheReadersOwnOnlyWhenTheyWroteIt() async {
        let hub = MockHub.gtm()
        hub.reply(Path.thread("general"), "thread-general-after")
        let chat = ChatModel(hub: hub)
        chat.open(.brief)
        #expect(!chat.newestIsMine(me: "mara-lind"), "no messages yet")
        await chat.load()
        // m3 the Manager, m9005 Mara, m9006 the Manager's answer: the newest is not hers.
        #expect(!chat.newestIsMine(me: "mara-lind"))
        hub.reply(Path.thread("general"), "thread-general-mine")
        await chat.load()
        #expect(chat.messages.last?.author.id == "mara-lind")
        #expect(chat.newestIsMine(me: "mara-lind"), "her own message is the newest")
        #expect(!chat.newestIsMine(me: "lea-brandt"), "someone else reading the same thread")
        #expect(!chat.newestIsMine(me: nil), "a reader the hub has not named")
    }

    // MARK: What started it

    @Test func aKeyIsTheKeyboardAndEverythingElseIsAClick() {
        #expect(Motion.Trigger.of(.keyDown) == .keyboard)
        #expect(Motion.Trigger.of(.keyUp) == .keyboard)
        #expect(Motion.Trigger.of(.flagsChanged) == .keyboard)
        for type in [NSEvent.EventType.leftMouseUp, .leftMouseDown, .rightMouseUp, .otherMouseUp, .appKitDefined, .systemDefined] {
            #expect(Motion.Trigger.of(type) == .click, "\(type.rawValue)")
        }
        #expect(Motion.Trigger.of(nil) == .click, "no event at all: not a key")
    }
}

/// The model notes what started each move of a panel, for the views to choose the motion (LD7).
@MainActor struct PanelTriggerTests {
    private func app(_ trigger: Motion.Trigger) -> AppModel {
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in MockHub.gtm() }, display: .plain)
        model.input = { trigger }
        return model
    }

    @Test func theSidebarNotesItsKey() async {
        let model = app(.keyboard)
        await model.start()
        #expect(model.panelTrigger == .click, "nothing moved yet")
        model.toggleSidebar()
        #expect(!model.sidebarVisible)
        #expect(model.panelTrigger == .keyboard)
        model.input = { .click }
        model.toggleSidebar()
        #expect(model.sidebarVisible)
        #expect(model.panelTrigger == .click)
    }

    @Test func theChatNotesWhatOpenedAndClosedIt() async {
        let model = app(.keyboard)
        await model.start()
        model.toggleChat()
        #expect(model.chatOpen)
        #expect(model.panelTrigger == .keyboard, "⌘J")
        model.input = { .click }
        model.closeChat()
        #expect(!model.chatOpen)
        #expect(model.panelTrigger == .click, "its x")
        model.toggleChat()
        model.input = { .keyboard }
        #expect(model.escape())
        #expect(model.panelTrigger == .keyboard, "Escape")
    }

    @Test func dockingAndTheDecisionsChangeSomethingNoteTheirClick() async {
        let model = app(.click)
        await model.start()
        model.input = { .keyboard }
        model.toggleChat()
        model.input = { .click }
        model.setChatDocked(true)
        #expect(model.panelTrigger == .click, "Keep as a sidebar")
        model.input = { .keyboard }
        model.setChatDocked(false)
        #expect(model.panelTrigger == .keyboard, "the same button pressed from the keyboard")
        model.navigate(to: .decision("d1"))
        await model.loadCurrentPage()
        model.input = { .click }
        if let decision = model.decision { model.changeSomething(on: decision) }
        #expect(model.chatOpen)
        #expect(model.panelTrigger == .click, "Change something")
    }

    @Test func changingPageNotesWhatClosedTheFloatingChat() async {
        let model = app(.click)
        await model.start()
        model.toggleChat()
        model.input = { .keyboard }
        model.navigate(to: .decide)
        #expect(!model.chatOpen)
        #expect(model.panelTrigger == .keyboard, "a page opened from the keyboard closes the chat at once")
    }
}
