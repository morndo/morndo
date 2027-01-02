# Morndo for Mac

SwiftUI and AppKit over a Rust core reached through UniFFI ([ADR-0045](../../docs/adr/0045-mac-app-swiftui-over-rust-core.md)).
The app draws the cockpit's shell, sidebar, brief, Decide and decision page, New lane (the ⌘K palette), every lane's page
(the mock-up's overview) and the chat, floating or kept as a sidebar, from the cockpit API; the hub (or
`apps/cockpit-standin`) computes every view.

## Build

```sh
apps/mac/scripts/build-core.sh                 # crates/morndo-core -> MorndoCore/MorndoCoreFFI.xcframework + Swift bindings
cd apps/mac && xcodegen                        # writes Morndo.xcodeproj (ignored)
xcodebuild build -project Morndo.xcodeproj -scheme Morndo -destination 'platform=macOS' -derivedDataPath <dir>
xcodebuild test  -project Morndo.xcodeproj -scheme Morndo -only-testing:MorndoTests -destination 'platform=macOS' -derivedDataPath <dir>
apps/mac/scripts/ui-test.sh <dir>              # the UI tests, against fresh stand-ins
```

Set `CARGO_TARGET_DIR` and `-derivedDataPath` outside the tree and delete them when done.

SwiftTerm is pinned to 1.99.1, the newest release that builds with Xcode 26.2 (Swift 6.2.3): 1.99.2 to 1.99.4 do
not compile there (`PowerlineRenderer.swift:386`). On first build, Xcode asks to trust `SwiftTermBuildInfoPlugin` for
the pinned package revision; from the command line, pass `-skipPackagePluginValidation` to `xcodebuild` instead of
trusting it for good.

The lane UI suite also needs the session runtime. Build it with
`CARGO_TARGET_DIR=<dir> cargo build --release --locked -p sessions` and set
`MORNDO_SESSIONS_BIN=<dir>/release` when running `apps/mac/scripts/ui-test.sh`.

## Generated files (committed, each with `--check`)

| File | From | Command |
|---|---|---|
| `Morndo/Generated/CockpitAPI.swift` | `packages/cockpit-api/schema/cockpit.schema.json` | `node packages/cockpit-api/scripts/generate-swift.ts` |
| `Morndo/Generated/SessionAPI.swift` | `crates/session-api/schema/session.schema.json` | `node packages/session-api/scripts/generate-swift.ts` |
| `Morndo/Generated/Tokens.swift` | `docs/design/cockpit/src/shell.html` (`:root`) | `node apps/mac/scripts/tokens.ts` |
| `Morndo/Resources/Icons.xcassets` | the design's icon sprite and `icons/` | `node apps/mac/scripts/icons.ts` |

Run the generator tests with `node --test apps/mac/scripts/generators.test.ts apps/mac/scripts/session-generator.test.ts`.

## Launch arguments

`--hub-url`, `--hub-url-dev`, `--viewer <personId>`, `--window-size WxH`, `--reset-state` (forgets the window, the sidebar
and the module; the hub addresses stay), `--defaults-suite <name>` (everything the app saves, the window frame included, goes
to that defaults suite and never to the app's own domain; the UI tests pass `com.morndo.Morndo.ui-tests`) and
`--open <place>`. Without a hub address the app asks for one (Hub Address, ⌘,). At launch, the app fits a restored frame
inside a screen's current visible area.

Debug builds take four more, for the sign-in UI tests only (none of them is in a Release build): `--keychain-service
<name>` (the Keychain service the tokens are kept under, and `<name>.pin` the pins, so a run never touches the app's own items),
`--forget-keychain` (removes the run's token, owed sign-out and pin through the app's own Keychain code and does nothing else; the UI tests end with it), `--auth-sheet-hook` (the sign-in sheet's stand-in: the app asks for the hub page itself and takes its redirect to
`morndo://` as the callback; `--auth-sheet-hook cancel` is the person closing the sheet) and `--device-name <name>`.

## Signing in

A hub that answers `unauthorized` shows the signed-out state: its address and Sign in. Sign in opens Apple's web
authentication sheet (`ASWebAuthenticationSession` with `.customScheme("morndo")`, in the default browser). Before it
opens, the hub proves its identity key (`GET /api/cockpit/identity`, through the core), and the app registers the sign-in
with `POST /api/cockpit/auth/sheet`, no token: a fresh state, an S256 PKCE challenge, this Mac's name and this install's
random id go in that body, and the sheet opens only the page the hub answers (`/pair/app?flow=<id>`, on the hub's own
origin; the core and the window both refuse another). A callback whose state is not the one registered is refused; the
code is exchanged through the core, with the registered challenge's verifier, for the device token. The
token lives in the Keychain only: one generic password per hub origin (service `com.morndo.Morndo`, the account the
origin), `kSecAttrAccessibleWhenUnlockedThisDeviceOnly`, never synchronizable, asked of the data protection keychain
first. A build without a provisioning profile for keychain access groups (ad-hoc signed, as this project builds today)
is refused that keychain (`errSecMissingEntitlement`) and keeps the item in the login keychain instead, where
`kSecAttrAccessible` does not apply and the item's access list, not an access group, decides which app reads it (TN3137).
Two modules on one origin share one token. A 401 `unauthorized` from any request, or a socket closed 4401, deletes the
item, stops the feed and the relay, and shows "You were signed out of <hub>."; nothing reconnects or opens a sheet on its
own. A command refused `step_up_required` opens the same sheet at the page `POST /api/cockpit/auth/step-up` answers and
is sent once more with its own idempotency key; cancelling leaves it undone with a line. Settings' Workspace pane has
"Signed in to <hub> on this Mac" with Sign out, which tells the hub (`POST /api/cockpit/auth/sign-out`) and deletes the
item either way.

The hub's identity key is kept as a pin (S8a, ADR-0051): the first sheet sign-in to an origin keeps the key the hub proved,
with its token and never alone; a token from before the pin pins at its next start. It is one generic password per
origin in its own service (`com.morndo.Morndo.pin`), on the token's rules, and it outlives sign-out, revocation and a
lost token. Later sign-ins hand it to the core, which proves the hub against it before the first request that carries
the token and before each feed or relay connection, and never replace it; a newer statement of the same key is taken.
Settings shows it, in the console's form, under Sign out. A hub that shows another key stops the window: the page names
both fingerprints, the token stays stored and unsent, the feed and relay end as on 4401, and Sign in opens no sheet for
that origin. Until the link sign-in (S8b) the stop offers only Try again.

The UI tests sign in against the stand-in's auth mode (`apps/mac/scripts/standin-auth.mjs`), never a live hub.

## Links

`morndo://decision/<id>`, `morndo://lane/<id>`, `morndo://brief`, `morndo://decide`, and `dev/` or `gtm/` before the place
for another module (`morndo://dev/decision/d1`); `--open` takes the same words without the scheme. A link that arrives
before the hub has answered waits for it. A 403 or 404 closes the link with a notice. If the hub cannot answer a check,
Morndo shows a message and retries a few times within 30 seconds. Open the link again after the retries end. Moving to
another page or module discards a waiting link, as does waiting two minutes. A link into another module checks with
that module's hub before switching.

## Letter signer

Open Settings → Letters and set up the owner key with Touch ID. Copy the
Base64 public point for `morndo-post owner KEY` and to share with your
partner. The pane shows a short fingerprint of that public key. The
mailbox pair code also covers the two full lines and the partner’s key.
If a fingerprint change makes the key unusable, Start over forgets it
after confirmation. Set up a new key and have your partner replace the
old pin before exchanging any more letters.

The page keeps one `LetterSnapshot(letterJSON:digest:)` from the program's
`letter` object. Render its `letter` fields literally, including both full
lines, the references, whitespace and final newline. The optional draft
digest is lowercase SHA-256 hex of the program's compact JSON array of
receiver line, subject, reply and body. Pass it whenever supplied. It
cannot stand in for the full draft.

At approval call `snapshot.sign(with:current:)`. Each invocation of
`current` must fetch the latest complete snapshot for that same decision
and revision, throwing on a missing or superseded decision or failed read.
A change before or during authentication blocks signing. A change during
the key operation discards the result. Send the encoded `LetterApproval`
as `letterApproval` on that exact answer. The hub and program must still
compare with the current draft at release. A remote edit can race the last
read, and a dishonest hub can return stale data.

### Who can use the owner key on this Mac?

The [Secure Enclave](https://developer.apple.com/documentation/cryptokit/storing-cryptokit-keys-in-the-keychain)
retains the private key. The data protection keychain holds the wrapped
representation and the enrollment marker. Both the key and its record
require an unlocked device and stay on this Mac. The key requires private
key usage and the [current biometric set](https://developer.apple.com/documentation/security/secaccesscontrolcreateflags/biometrycurrentset).
Each signature uses a fresh [authentication context](https://developer.apple.com/documentation/localauthentication/lacontext/touchidauthenticationallowablereuseduration)
with zero reuse. Any enrolled finger can approve.

On each add and read the signer explicitly selects the
[data protection keychain](https://developer.apple.com/documentation/technotes/tn3137-on-mac-keychains)
and the [access group](https://developer.apple.com/documentation/security/sharing-access-to-keychain-items-among-a-collection-of-apps)
`<App ID prefix>.com.morndo.Morndo` from the signed
`com.apple.application-identifier` entitlement. A provisioned distribution
must authorize that exact app ID. macOS checks the caller's signed
entitlements against its [provisioning profile](https://developer.apple.com/documentation/technotes/tn3125-inside-code-signing-provisioning-profiles).
The current Debug and ad-hoc builds lack that entitlement and refuse
signing. The current Developer ID release script alone also supplies
no profile for it. The sign-in store's login-keychain fallback is
unavailable here.

Another program under the same login, even with the same developer
certificate, needs membership in that exact group to read the record.
A replacement signed and provisioned for the same app ID **can** read it.
So can a different app whose signature claims that group through
`keychain-access-groups` if its profile allows the claim, including by
wildcard. Either could request a signature with Touch ID and could show
different text. Keep this group exclusive to the trusted app and control
who can provision and sign builds for it. The enclave enforces biometric
access. The app binds that consent to the displayed letter.

## Commands and the feed

Each press gets a fresh idempotency key. The Rust core can retry an unanswered press with the same key. Morndo
reads the views again after an unanswered command when the hub returns. A refusal stays beside its action until you
dismiss it or act again.

The Swift listener handles one feed signal at a time. The Rust core collapses a backlog into a request to read
everything again. The hub address notice uses HTTP responses to distinguish a missing cockpit from a lost connection.

## The hub's pages

The topic or project page, Drafts, Skills and Settings are each one view of the hub (`/topics/<id>`, `/drafts`,
`/skills`, `/settings`). Morndo reads the view when the page opens and again when the feed says it changed: a topic's
page on topic, lane, decision, guardrail and forecast events; Drafts on `drafts.changed`; Skills on `skills.changed`;
Settings on prefs, module and decision-right events.

- A topic with a goal is the mock-up's overview: the verdict and its three numbers, the trajectory, the rows (deals,
  channels, pages) beside Needs you, the funnel, the guardrails as meters, then the recovery plan, the details and the
  history, closed until opened. A project is the development page: what stops it, the lanes' agents and the tasks this
  week. A topic without a goal shows its glance.
- The pages send the contract's commands. Needs you's approve is `decision.approve`, offered only with the hub's
  label; once the decision is taken, the hub names it by its `done` and Undo is `decision.undo`. A stuck project's way
  on is `lane.act` with the action's id, and an action with a target opens it. A guardrail's switch is `guardrail.set`.
  Add key and Sign in are `connection.connect`. A skill's Run opens New lane with the skill typed. How often and
  Between briefs are `prefs.set`. Who decides is `decisionRight.set`; handing a risky decision to the agent first asks
  for a daily limit (5, 20 or 60). The glass is `prefs.set` with the theme's glass, and the chat's place works as Keep
  as a sidebar does.
- Settings has no colour themes. The Mac app draws Ink only, so a colour picked there could not show in this window.
- The pages set CSS's line heights on the line TextKit draws (`cssLine`). TextKit rounds a face's ascent and descent
  to whole points each (a line of 14-point Schibsted Grotesk is 18 points, not 17.28), so the spacing is taken from
  that and a page's rhythm holds over many lines.

## Comments

A topic's or a project's page takes comments (contract 1.6.0, `docs/design/cockpit/comments.md`). **Comment** in the
toolbar, beside Chat, or the key C turns the comment mode on; the bar under the toolbar says what to do, and Escape or
Done leaves. In the mode a layer lies over the page: the target under the pointer, or the keyboard's (Tab and Shift-Tab
go round the page, each section before its items), is ringed and named by one badge, which stays inside what shows of
the page and clear of every section's "Comment on this section"; a click, or Return, opens a box anchored to it. Each
item is named as the hub names it (`CommentAnchors`): a deal by its name, the chart as `forecast`, a check as `check-<n>`,
a task by its lane, a section by its id. The box says who the comment goes to before it is sent, the item's owner as the
page shows it (the agent that leads its lane, else the Manager), and its To chip offers the Manager and the page's
agents. Sent (`comment.create`), the box is the thread: the agent's answer comes in when the feed says the comment
changed (`comment.changed`; the page's comments are read again), Reply is `comment.reply`, Resolve is `comment.resolve`
with a note that offers Undo (`comment.reopen`). Words in the chart's line and in a stuck box's story are selectable
text (`CommentWordsText`, an `NSTextView`): a selection offers a Comment bubble, and the words stay lit in the
workspace colour with a marker in the margin; their offsets are UTF-16, as the contract counts, and after an edit the
words are found again by what they say, nearest to where they were. The Comments panel takes the place where the chat
docks: the page's comments, open ones first, each naming what it points at; choosing one brings it into view and opens
its thread. Outside the mode the marks stay (an item's count, a section's count, the words' underline and marker) and
still open their threads. In the mode the page's own links and buttons step aside until the mode is left.

## Session relay

`SessionRelay` opens and initializes a viewer's connection to `/api/cockpit/sessions`. Use `call` with JSON
parameters to send session methods. A successful call returns the JSON result. `SessionRelayError.Rpc` carries
the server's code and message. Unanswered calls fail on disconnect so the caller can decide whether to retry.

Apply timeline data in listener order. `onReset` carries a `SessionAPI.SubscribeResult` with the snapshot for
one session. It covers both initial snapshots and recovery, so apply the snapshot once through that callback.
After reconnecting, the core resumes each subscription from its next sequence. A gap, an explicit resync, or
listener backlog triggers a snapshot for the affected session. Close 1013 triggers snapshots for all sessions on
the connection. A revoked or failed restored subscription reports `session.unsubscribed`. Close the relay when
changing viewers or leaving the hub.

Open a lane from the sidebar. Every lane's page is the mock-up's overview: the header (the topic or project, the state,
who leads, when it opened, the title, and the quiet "…" menu with Stop lane or Restart for an ended session), then
01 What you asked, 02 Where it stands, 03 Who is on it. A lane run by a coding agent says all three from its session: the
message it was filed with and who sent it to whom and when; its state in one sentence (working with its latest step, waiting with the ask in one line
and **Answer in the chat**, done with its last result line, stopped or failed with Restart in the menu); the agent's own
latest to-do list (its TodoWrite: a check, a dot, a ring, who and when each row last changed), or one quiet line when it
wrote none; and a card for the agent (its engine and model) and one for you. A lane without a session shows what the hub
says; a terminal lane keeps its terminal under the header.

A coding-agent lane's conversation is the chat panel's: the Chat button or ⌘J opens it, and **Answer in the chat** opens it
at the open ask, which is answered there (the page never answers one). The panel is as wide as an 80-column diff needs,
which also keeps the permission bar's three buttons on one row: 698 points floating and at least that kept as a sidebar
(`ChatWidth`: the panel's 16-point sides, a turn's 34-point indent, the diff's gutter and 80 columns of 12-point SF Mono);
a narrower page takes the chat less its margins, and a sidebar yields down to the workspace's chat width where the page
would keep less than 320 points. Under 860 points the page takes the mock-up's narrow rules (18-point sides, a 28-point
title, a step's who under its words). The conversation follows the newest item until you scroll up. Use **Show
earlier** to load older items and **Jump to latest** to resume following. Return sends a message, Shift-Return inserts a
line break, and ⌘. interrupts the current turn; while a turn runs and the composer is empty, its round button is Stop. If
a send fails, its text stays in the composer for retry. Each tool call is one line in words that opens to what it did
(the diff, the command and its output); paths show relative to the lane's folder.

New lane (the sidebar's row or ⌘K) is the mock-up's palette: say what you want done and press Return to file it as its
own lane; the palette stays open for the next one and Escape closes it. Return files what was typed even when the words
find a row; an arrow key picks a row, and Return then makes its choice. Tab chooses the next engine the lanes run: Auto
(the hub chooses), the hub's Claude Code (Claude in go-to-market) and Terminal. The hub's other engines stay on the list
with "Not in lanes yet" and cannot be chosen, because a lane runs in Claude Code whatever model it names. A topic's row
files the next lanes under that topic (its page opens New lane with it chosen), and "/" lists the skills (Return runs the
selected one). Claude Code questions and approvals stay above the chat's composer while you work. Cut approval requests load
their full input before allowing approval. Terminal lanes (New lane's Terminal, or any client filing with the engine
`pty`) use SwiftTerm to draw the remote PTY's saved screen and forward its keyboard input and window size. The terminal
sits under the lane's header, in the page's column, as the mock-up's log box sits in a page (`.logbox`: the page's
deepest background, a 1-point line border, the medium radius, the text inset 12 by 14, 12-point SF Mono at a line height
of 1.65), in the workspace colour's terminal colours (`Morndo/Design/TerminalColors.swift`: the sixteen ANSI colours, the
cursor and the selection, each at least 4.5:1 against the ground; SwiftTerm holds a program's own colours to the same).
⌘C copies the selection and ⌘V types the pasteboard into the lane as a key would (bracketed when the program asks for
it); in the terminal ⌘K clears the view's scroll-back and sends nothing to the pane, rather than opening the palette. The
bell lights the box's border, the title the program sets shows in the header, and scrolled up, **Jump to bottom** brings
the end back. While the pane is not attached the box says so in one line; once it is gone (its shell ended or failed) the
box keeps the last screen and says so, with **Reattach** (the lane's Restart). A program cannot read or write the
pasteboard (OSC 52). Option types what the keyboard layout puts behind it (`[ ] { } \ | @ ~` are Option chords on a German
layout) and stays Meta on the keys that carry no text (Option-Left goes back a word, Option-Backspace deletes one).

On a decision, Change something opens the decision's chat beside it with the keyboard in a composer that asks "What
should change?"; what is sent is the decision's change request (`decision.change`), shown back in the chat. While the
chat floats open, the decide bar ends left of it. A decision that proves itself (a development decision's tests, fresh
review, staging run and checks) shows 02 Proof from its own `proof` record: its boxes, the line under them (a reference
and a change's size in the monospaced face) and what was not checked; a decision without one shows no proof. Every
serif page title (a decision's, a lane's, a page the Mac app does not draw yet) has its lines balanced, as CSS's
`text-wrap: balance` sets them (`BalancedLines`: the narrowest width that keeps its number of lines).

When the hub names no agent as a coding-agent lane's lead, the agent is the one its session's engine runs (Claude for
the engine `claude`); an engine this app does not know is named by its id as the hub sends it, never another engine's
name (`LaneOverview.agentName`, `engineName`).

Long conversations: the chat draws a lane's newest 24 turns (a turn is one author's run of messages), then a stretch
kept near 48 that moves with you a dozen turns at a time: earlier ones come in as you near the top, and the latest, out
of sight below, let go in a move of their own; and back down. The lines you are on stay where they are, put back from
the height each move adds or takes away (`TimelineWindow`); the stack is eager, so every turn it draws has its exact
height. The lane keeps the conversation it built while nothing it is built from changes, and the view compares it by
identity. A tool row's words (an edit's line counts come from a diff) are worked out once per call and kept across the
builds every streamed piece makes (`ToolSummaryCache`). The turning ring is turned by Core Animation (`MotionRing`), so
a ring on screen costs the main thread nothing between frames.

Debug builds only: `MORNDO_DEBUG_PERF=<file>` writes the main run loop's busy portions (as Apple's hang reporting
measures them) and timed steps to that file and as signposts (`PerfProbe`); `MORNDO_DEBUG_LONG_LANE=<n>` gives every
session lane n made-up turns before its own; with either set, a Debug menu streams an answer into the open
lane (Control-Option-Command-L) and sweeps its conversation to the oldest turn and back (Control-Option-Command-W), and
the debug script's steps `sweep`, `stream` (`stream:<words>` also types the words into the composer, a key every 60 ms)
and `wait:<seconds>` do the same without automation (`MORNDO_DEBUG_DIR=-` draws nothing after each step).
`MorndoUITests/ConversationSpeedTests` locks round 06's freeze (tall turns beside short ones, the chat narrowed and
scrolled: the main run loop idle again within 2 s) and, with `TEST_RUNNER_MORNDO_SPEED=1`, measures the budgets on a
lane of 400 turns: the chat's opening (XCTOSSignpostMetric on the "Chat open" signpost), a streamed answer, scroll
gestures and the sweep, by keys and the window's coordinates (XCTest's accessibility snapshots time out next to 400
turns). Typing while it streams is measured by the debug script's `stream:<words>`, without automation.

The Manager (its sidebar row) is the mock-up's page: its intro, Everything in motion (every open lane, the most urgent
first, with its topic or project, lead, state and next report; a lane's title and its topic open their pages), What
lanes share, What you told it last (each ask with when, where and where it went, and Open), and "Tell the Manager what
to do" at its foot, which files a lane as the brief's composer does. The Decide list is the mock-up's "Yours to decide"
card: "4 open · about 10 minutes", each decision with its topic, when it is due and why it is yours, its title and what
it is about (from the brief's card of it), Open brief and Approve; a settled one says how it was settled.

The app draws its text without macOS's font smoothing, as the design does: it registers its own default
`AppleFontSmoothing` 0 at launch (never the system's setting).

Status-only readers have no lane rows, and links to lanes outside their access return to the shell with a quiet
notice. If access is revoked while a lane is open, the app clears the lane and returns to the previous page.

## Round 03 helpers for the UI tests

`scripts/standin-proxy.mjs` (a controllable proxy in front of a stand-in: pause, resume, down, up, feed off) and
`scripts/standin-clocked.mjs` (a stand-in whose demo clock starts at a chosen time) are started by
`MorndoUITests/Round3Support.swift` and stopped when the test ends.

## Look captures

The look rounds compare the app with the mock-up frames (1360 x 860). Two kinds of capture:

- Drawn, debug builds only: `MORNDO_DEBUG_SCRIPT=<steps> MORNDO_DEBUG_DIR=<dir>` draws the window after each step of a
  comma list: `brief`, `decide`, `decision:<id>`, `chat`, `palette`, `type:<text>`, `close`, `approve:<id>`,
  `open:<place>` (`brief`, `decide`, `manager`, `settings`, `skills`, `drafts`, `decision/<id>`, `lane/<id>`,
  `topic/<id>`, with `gtm/` or `dev/` before it for a module), `newlane`, `change` (Change something on the open
  decision), `answer` (the lane page's Answer in the chat) and `dock` (the chat kept as a sidebar, or floating again). It
  needs no screen recording, and it cannot show what lies behind the window.
- Real: `scripts/look-capture.sh <derived-data-dir> <out-dir>` runs `MorndoUITests/LookCaptureTests` and saves
  screenshots of Morndo's own window in each state (the stand-in's go-to-market workspace, decision `d1`, lane
  `outreach-wave-2`), so the sidebar's glass shows what is behind the window. The test skips itself unless the runner
  gets `TEST_RUNNER_MORNDO_LOOK_DIR`; Xcode's UI test runner may not write outside its container, so the frames travel as
  attachments of the test result and the script exports them.
- A coding-agent lane, real: with `MORNDO_SESSIONS_BIN` set, the same script starts a session daemon whose agent is
  `scripts/look-claude.mjs` (a scripted Claude Code that plays one made-up lane: thinking, markdown with a code block, a
  tool call of each kind, a question, a to-do list, a permission for an edit, a slow last answer) and two stand-ins on it
  (go-to-market and development), and `MorndoUITests/LookChatCaptureTests` saves frames 80 and up: the page while the
  lane waits on its question and the chat at the ask, the page while it waits on the permission, the chat at the ask
  floating and kept as a sidebar, the running turn kept as a sidebar, then the page and the chat floating, the page and
  the chat once done and an edit opened to its diff, the page and the chat once stopped from the "…" menu; in
  development the page at the question, its chat, and a lane without a session. On a build where the conversation is the
  page (before look round 06) the same test takes the same states there. `LOOK_XCTESTRUN=<file.xctestrun>` runs another
  build's app and tests the same way (`xcodebuild build-for-testing` of an earlier commit with this test added), for the
  before frames.
- New lane, real: `MorndoUITests/LookNewLaneCaptureTests` saves frames 30 to 34 (go-to-market) and 40 to 44
  (development): New lane opened from the sidebar, with an ask typed, with "/" typed, with a topic chosen, and after
  filing one lane, still open. On a build with the old sheet it takes the same states in the sheet.
- The Manager and the Decide list, real: `MorndoUITests/LookRestCaptureTests` saves frames 16 to 19 (the go-to-market
  Manager scrolled to its end, the development Manager at rest and at its end, the development Decide list).
- The topic and project pages, Drafts, Skills and Settings, real: `MorndoUITests/LookPagesCaptureTests` saves frames 20
  to 29 and 75 to 77: the go-to-market topic Partnerships and the development project Web app, each at its top and its
  end, Drafts, Skills and Settings in both modules, at the top and the end.
- Replying to a decision and the palette's choices, real: `MorndoUITests/LookDecisionCaptureTests` saves frames 49 to 59
  (decision `d1` approved, with the chat closed and floating, Change something with words typed and sent, the chat kept
  as a sidebar and Change something beside it, the chat floating in a 900 x 760 window, the development module's
  decision) and 60 to 65 and 70 to 73 (New lane at rest, with words typed, an arrow key after them, Tab twice, a click on
  an engine the lanes cannot run, "/" with an arrow key).
- The terminal inside a lane has no capture test: typing a test run into a real terminal through UI automation proved
  too slow and unreliable, so its frames (a short test run in go-to-market and development, in Ink and in moss) are
  taken by a script outside the repository, beside the same run on the build before. The mock-up draws no terminal;
  `MorndoUITests/LaneTerminalTests` keeps its behaviour under test.

## Motion and Reduce Motion

`Morndo/Design/Motion.swift` is the only place that builds an animation or a transition for a view. Views ask for a kind
of motion by name (`.motionAnimation(.sidebar, value:, by:)`, `.motionTransition(.floatingChat)`, `.motionPress(_:)`,
`Motion.perform(.disclosure, motion) { }`), and the plan for the setting, and for what started the change, says what it
is. With Reduce Motion off (the owner's motion rules, 29 November): a panel moved from the keyboard (⌃⌘S, ⌘J, Escape, a
control pressed with Space) snaps, and the same move started by a click eases out in 0.18 seconds on
`timingCurve(0.23, 1, 0.32, 1)` (the sidebar, the chat kept as a sidebar, the floating chat and the decide bar beside
it); the chat scrolls to someone else's new message in 0.18 seconds on the same curve and is at the person's own message
at once; the brief's
done note fades in 0.15 seconds without moving; the rest is the motion the app was drawn with. The chat's scroll is
AppKit's (`Motion.scroll`: `NSAnimationContext` on the clip view, `ChatScroller` waits for the new row), because on
macOS SwiftUI's `scrollTo` inside `withAnimation` runs AppKit's own smooth scroll whatever the animation's curve and
length; "Answer in the chat" keeps that scroll (`askScroll`). The model notes what started each panel move from AppKit's
current event (`AppModel.panelTrigger`, `Motion.Trigger.current()`). With Reduce Motion on: no slide, scale or animated
width or height, fades of 0.2 seconds at most (none for a key's move), a jump for the chat's scroll, a tint for a press,
a still ring for the starting spinner. A lane's conversation follows its newest words without animation, as they stream.
A lane terminal's bell lights its box's border at once and fades in 0.3 seconds (`Motion.Bell`, `.motionBell`); with
Reduce Motion on it does not flash, and it never sounds.
The setting is the system's (`accessibilityReduceMotion`), read once at the window's root (`motionScope()`) and handed
down as `\.motion`. `MorndoUITests/PanelMotionTests` tells a key's move from a click's in the running app.
`MorndoTests/MotionGuardTests` fails when a view builds one without the helper (an allow-list in that file gives each
exception its reason). Debug builds only: `MORNDO_REDUCE_MOTION=1|0|pulse` forces the setting (`pulse`: on, with a ring
that fades), `MORNDO_MOTION_SLOW=<n>` runs every animation n times slower, and `MORNDO_DEBUG_PRESS_DIR` makes the app
write the window's own frames when the mouse goes down. `MorndoUITests/ReduceMotionTests` drives the touched flows with the
override on; `scripts/motion-capture.sh <derived-data-dir> <out-dir> <off|on|pulse>` saves bursts of the window's frames
for each kind of motion (`rm-<kind>-<mode>-NN.png`) with `MorndoUITests/LookMotionCaptureTests`.

The brief's composer files its lane the way the palette does: its model menu lists Auto and the hub's models, the ones
the lanes cannot run greyed ("Not in lanes yet"), and `lane.file` carries the agent engine and the chosen model (none for
Auto).

## Updates

Release builds with `SU_FEED_URL` and `SU_PUBLIC_ED_KEY` set check a signed
Sparkle feed every six hours. Use Check for Updates in the Morndo menu to check
now. A downloaded update installs on quit, with Restart to Update, or after
30 minutes of Mac inactivity when local drafts, prompts, sign-ins, and pending
commands are clear. Restart to Update asks for confirmation if you have unsent
text or a command is still waiting for a reply.

The feed URL and public key default to empty. Debug and test launches skip the
updater and its menu item. Local Release builds use the hardened runtime with library validation
disabled so the ad-hoc app can load Sparkle. Published builds use Developer ID signing with the hardened
runtime and library validation enabled.

### Rehearse locally

Use an Apple silicon Mac with the build tools above, Python 3.9 or newer and OpenSSL 3 or newer on PATH.
Run the script from a checkout at the commit to rehearse. Give it a dedicated, private work folder outside the checkout.
Run `rehearse` once on the empty folder to mark it. When it stops for missing packages, copy
`SourcePackages` from a local Xcode build with its checkouts, package state and Sparkle artifacts.
Cargo needs the locked dependencies in its local cache. The rehearsal uses offline Cargo and skips Swift package updates.

```sh
release=apps/mac/scripts/release.sh
work=$(mktemp -d)
"$release" rehearse "$work"    # stops at the offline cache check
ditto "$cachedDerivedData/SourcePackages" "$work/SourcePackages"
"$release" rehearse "$work"
```

The script builds two arm64 Release apps, signs them ad hoc and prints a start command. It serves only
`$work/www` on 127.0.0.1. The copied app in `$work/source` has the bundle identifier
`com.morndo.Morndo.rehearsal`. Its standard defaults therefore give it its own window state and both hub
addresses (`App/Store.swift`, `Model/AppModel.swift`). The copy drops the defaults-suite override and URL handler.
`Hub/Auth.swift` supplies separate token and pin services. `App/MorndoApp.swift` derives pending sign-outs from
the token service. `Model/HubChatFiles.swift` gives the copy its own temporary chat downloads so startup and
quit can clear them safely. The loopback networking exception lives in the copied plist.

Before accepting the good update, try the two failures. Copy `www/changed.xml` over `www/appcast.xml` and start
N with the printed command. Use **Check for Updates**. It must reject the one-byte feed edit. Repeat with
`www/wrong.xml`. The feed should verify and the download must fail verification before extraction.
Restore `www/good.xml` as `www/appcast.xml`. Check again and choose **Restart to Update** when ready.
Confirm the installed build rose by one. Sparkle replaces N in place, so keep a copy of N for another run.
Stop the server with `kill "$(cat "$work/server.pid")"` and remove `$work/server.pid` before repeating.

### Publish a Mac build

Start with a new or empty work folder. On reuse, build and rehearse clear the previous products in a
folder marked by the script (`.morndo-release`). They keep SourcePackages, cargo and DerivedData.
Refresh `origin/main` before building. The clean commit must be on that
branch. `build --allow-off-main` (flag after the folder) permits a branch build for practice. The source snapshot,
Cargo output, Xcode project, packages, DerivedData, logs and release files live under the work folder.
The script uses the version in the root `package.json` and the matching section in `CHANGELOG.md`.

Set `SPARKLE_ACCOUNT` to the name of the existing Sparkle account in the login Keychain for build and pack,
`DEVELOPER_ID` to the full Developer ID Application identity name for sign, and `NOTARY_PROFILE` to the name
saved by `notarytool store-credentials` for notarize. Build looks up the public value with Sparkle's
`generate_keys --account … -p`. Pack uses the matching `sign_update` from the resolved Sparkle package.
Git and gh need access to the repository for the remote steps.

```sh
release=apps/mac/scripts/release.sh
work=$(mktemp -d)
"$release" build "$work"
"$release" sign "$work"
"$release" notarize "$work"
"$release" pack "$work"
"$release" publish "$work"
```

Preview and publish both fetch main from origin and check that it contains the packed commit.
Review `notes.md`, the target commit, build and download address. To publish, run
`"$release" publish "$work" --yes`. The zip goes into the immutable release before it goes public.
After the public download matches the packed SHA-256, the script pushes a single-file commit to
`mac-feed`. If interrupted, repeat publish with the same folder and flag. Keep the packed bytes for retries.
If another publisher advanced the feed, run pack again in the same folder. It regenerates the signed feed and
reuses the exact ZIP when the archive and app still match `archive.sha256`. Changing a file, mode or symlink in
the app requires a new archive. A public release fixes the archive bytes for its build number.
Each build number must exceed every earlier item. New versions use tags like `mac-build-10000` and explicitly set `--latest=false`.

The server paths select their releases independently.

- `install.sh` downloads from `releases/download/v$MORNDO_RELEASE_VERSION`.
- `apps/updater/src/cli.ts` and `adapters/feed-https.ts` read signed channel JSON from GitHub Pages.
- `scripts/release/check-signing-feed.sh` downloads the manifest from `v$VERSION` and checks its URL.
- `.github/workflows/release.yml` runs on pushes to main and takes its tag from the root Node release in
  `release-please-config.json`. Its build and feed jobs use that output.

Run `python3 apps/mac/scripts/release_test.py` for the offline tests. Signing follows
[Sparkle's manual signing order](https://sparkle-project.org/documentation/sandboxing/).
The feed uses [Sparkle's signed update format](https://sparkle-project.org/documentation/publishing/).
