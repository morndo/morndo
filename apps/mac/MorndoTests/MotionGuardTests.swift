import Foundation
import Testing

/// The guard for Reduce Motion (look round 05, LD6): no view builds an animation or a transition itself. They all come
/// from `Motion` (`Morndo/Design/Motion.swift`), which asks the setting. The scan reads every Swift file of the app and
/// fails on a call of the kinds below outside that file, unless the allow-list names it with its reason. It runs with the
/// unit tests (`xcodebuild test -only-testing:MorndoTests`, the `mac` job's step in CI).
enum MotionGuard {
    /// What builds, starts or steers an animation or a transition, or moves or scales a view.
    static let calls: [(name: String, pattern: String)] = [
        ("withAnimation", #"\bwithAnimation\b"#),
        (".animation(", #"\.animation\("#),
        (".transition(", #"\.transition\("#),
        ("repeatForever", #"\brepeatForever\b"#),
        ("scaleEffect", #"\bscaleEffect\b"#),
        ("rotationEffect", #"\brotationEffect\b"#),
        ("matchedGeometryEffect", #"\bmatchedGeometryEffect\b"#),
        (".offset(", #"\.offset\("#),
        ("Animation", #"\bAnimation\b"#),
        ("an animation curve", #"\.(easeIn|easeOut|easeInOut|spring|interpolatingSpring|timingCurve|snappy|smooth|bouncy)\("#),
        ("a linear animation", #"\.linear\(duration"#),
        ("Transaction", #"\b(withTransaction|Transaction|disablesAnimations)\b"#),
        ("symbolEffect", #"\b(symbolEffect|contentTransition|phaseAnimator|keyframeAnimator)\b"#),
        ("AppKit animation", #"\b(NSAnimationContext|NSAnimation|CABasicAnimation|CAKeyframeAnimation|CASpringAnimation|CATransition)\b|\.animator\(\)"#),
    ]

    struct Allowance {
        var file: String
        var call: String
        var reason: String
    }

    /// The calls that stay outside the helper, each with why it needs no reduced version.
    static let allowed: [Allowance] = [
        Allowance(file: "Views/BriefPage.swift", call: "rotationEffect",
                  reason: "The rail's date or time set on its side: a fixed rotation of text, not an animation."),
        Allowance(file: "Views/SidebarPane.swift", call: "rotationEffect",
                  reason: "The chevron on a hovered row points down or right: a state, drawn at once; nothing animates it."),
        Allowance(file: "Views/LaneConversationView.swift", call: "rotationEffect",
                  reason: "The disclosure chevron: it follows `open`, which the helper's disclosure motion toggles (at once with Reduce Motion on)."),
        Allowance(file: "Views/RootView.swift", call: ".offset(",
                  reason: "Places the sidebar's drag handle on the sidebar's edge: a position, not a motion."),
    ]

    struct Hit: Equatable, CustomStringConvertible {
        var file: String
        var line: Int
        var call: String
        var description: String { "\(file):\(line) builds motion outside the helper: \(call)" }
    }

    /// The code of a source file without its comments and strings, line by line.
    static func code(of text: String) -> [String] {
        var out: [String] = []
        var inBlock = false
        for raw in text.components(separatedBy: "\n") {
            var line = ""
            var inString = false
            var chars = Array(raw)[...]
            while let c = chars.first {
                chars = chars.dropFirst()
                if inBlock {
                    if c == "*", chars.first == "/" { chars = chars.dropFirst(); inBlock = false }
                    continue
                }
                if inString {
                    if c == "\\" { chars = chars.dropFirst() } else if c == "\"" { inString = false }
                    continue
                }
                if c == "\"" { inString = true; continue }
                if c == "/", chars.first == "/" { break }
                if c == "/", chars.first == "*" { chars = chars.dropFirst(); inBlock = true; continue }
                line.append(c)
            }
            out.append(line)
        }
        return out
    }

    /// What the files call: every hit that the allow-list does not name, and each allowance that names nothing.
    static func scan(_ files: [(path: String, text: String)], helper: String = "Design/Motion.swift") -> (hits: [Hit], stale: [Allowance]) {
        var hits: [Hit] = []
        var used = Set<Int>()
        for file in files where !file.path.hasSuffix(helper) {
            for (index, line) in code(of: file.text).enumerated() {
                for call in calls where line.range(of: call.pattern, options: .regularExpression) != nil {
                    if let at = allowed.firstIndex(where: { file.path.hasSuffix($0.file) && $0.call == call.name }) {
                        used.insert(at)
                    } else {
                        hits.append(Hit(file: file.path, line: index + 1, call: call.name))
                    }
                }
            }
        }
        let stale = allowed.indices.filter { !used.contains($0) }.map { allowed[$0] }
        return (hits, stale)
    }

    /// Every Swift file under `apps/mac/Morndo`.
    static func sources() -> [(path: String, text: String)] {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Morndo")
        var found: [(String, String)] = []
        if let walker = FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil) {
            for case let url as URL in walker where url.pathExtension == "swift" {
                let path = String(url.path.dropFirst(root.path.count + 1))
                found.append((path, (try? String(contentsOf: url, encoding: .utf8)) ?? ""))
            }
        }
        return found.sorted { $0.0 < $1.0 }
    }
}

struct MotionGuardTests {
    @Test func noViewBuildsAnAnimationOrATransitionWithoutTheHelper() {
        let files = MotionGuard.sources()
        #expect(files.count > 40, "the scan found the app's sources (\(files.count))")
        #expect(files.contains { $0.path == "Design/Motion.swift" }, "and the helper")
        let (hits, _) = MotionGuard.scan(files)
        #expect(hits.isEmpty, "\(hits.map(\.description).joined(separator: "\n"))")
    }

    @Test func everyAllowanceNamesACallThatIsStillThereAndSaysWhy() {
        let (_, stale) = MotionGuard.scan(MotionGuard.sources())
        #expect(stale.isEmpty, "\(stale.map { "\($0.file) \($0.call)" })")
        for entry in MotionGuard.allowed { #expect(entry.reason.count > 20, "\(entry.file) \(entry.call) says why") }
    }

    // MARK: The guard itself

    @Test func aRawAnimationInAViewIsCaught() {
        let view = """
        struct Panel: View {
            var body: some View {
                Text("x").onTapGesture { withAnimation { open.toggle() } }
                    .animation(.easeOut(duration: 0.2), value: open)
                    .transition(.opacity)
                    .scaleEffect(0.97)
            }
        }
        """
        let (hits, _) = MotionGuard.scan([("Views/Panel.swift", view)])
        #expect(Set(hits.map(\.call)) == ["withAnimation", ".animation(", ".transition(", "scaleEffect", "an animation curve"])
        #expect(hits.first?.file == "Views/Panel.swift")
        #expect(hits.first { $0.call == "withAnimation" }?.line == 3)
    }

    @Test func commentsAndStringsAreNotCode() {
        let view = """
        // withAnimation is not called here
        /// A ring turning (.animation(.linear(duration: 0.8).repeatForever)).
        /* scaleEffect
           .transition(.opacity) */
        let words = "use withAnimation and .transition( sparingly"
        let url = "https://example.invalid/withAnimation"
        """
        #expect(MotionGuard.scan([("Views/Quiet.swift", view)]).hits.isEmpty)
    }

    @Test func theHelpersOwnFileMayBuildThem() {
        let helper = "func a() { withAnimation(.easeOut(duration: 0.2)) {} }"
        #expect(MotionGuard.scan([("Design/Motion.swift", helper)]).hits.isEmpty)
    }

    @Test func anAllowedCallPassesAndAnotherFileWithTheSameCallDoesNot() {
        let rail = "Text(text).rotationEffect(.degrees(90))"
        #expect(MotionGuard.scan([("Views/BriefPage.swift", rail)]).hits.isEmpty)
        #expect(MotionGuard.scan([("Views/OtherPage.swift", rail)]).hits.map(\.call) == ["rotationEffect"])
    }

    @Test func anAllowanceThatNamesNothingIsStale() {
        let (_, stale) = MotionGuard.scan([("Views/BriefPage.swift", "Text(text)")])
        #expect(stale.count == MotionGuard.allowed.count)
    }
}
