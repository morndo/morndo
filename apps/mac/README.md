# Morndo for Mac

SwiftUI and AppKit over a Rust core reached through UniFFI ([ADR-0045](../../docs/adr/0045-mac-app-swiftui-over-rust-core.md)).
The app draws the cockpit's shell, sidebar, brief, Decide and decision page, the ⌘K palette and the floating chat from the
cockpit API; the hub (or `apps/cockpit-standin`) computes every view.

## Build

```sh
apps/mac/scripts/build-core.sh                 # crates/morndo-core -> MorndoCore/MorndoCoreFFI.xcframework + Swift bindings
cd apps/mac && xcodegen                        # writes Morndo.xcodeproj (ignored)
xcodebuild build -project Morndo.xcodeproj -scheme Morndo -destination 'platform=macOS' -derivedDataPath <dir>
xcodebuild test  -project Morndo.xcodeproj -scheme Morndo -only-testing:MorndoTests -destination 'platform=macOS' -derivedDataPath <dir>
apps/mac/scripts/ui-test.sh <dir>              # the UI tests, against fresh stand-ins
```

Set `CARGO_TARGET_DIR` and `-derivedDataPath` outside the tree and delete them when done.

## Generated files (committed, each with `--check`)

| File | From | Command |
|---|---|---|
| `Morndo/Generated/CockpitAPI.swift` | `packages/cockpit-api/schema/cockpit.schema.json` | `node packages/cockpit-api/scripts/generate-swift.ts` |
| `Morndo/Generated/Tokens.swift` | `docs/design/cockpit/src/shell.html` (`:root`) | `node apps/mac/scripts/tokens.ts` |
| `Morndo/Resources/Icons.xcassets` | the design's icon sprite and `icons/` | `node apps/mac/scripts/icons.ts` |

Generator tests: `node --test apps/mac/scripts/generators.test.ts`.

## Launch arguments

`--hub-url`, `--hub-url-dev`, `--viewer <personId>`, `--window-size WxH`, `--reset-state` (forgets the window, the sidebar
and the module; the hub addresses stay), `--defaults-suite <name>` (everything the app saves, the window frame included, goes
to that defaults suite and never to the app's own domain; the UI tests pass `com.morndo.Morndo.ui-tests`) and
`--open <place>`. Without a hub address the app asks for one (Hub Address, ⌘,).

## Links

`morndo://decision/<id>`, `morndo://lane/<id>`, `morndo://brief`, `morndo://decide`, and `dev/` or `gtm/` before the place
for another module (`morndo://dev/decision/d1`); `--open` takes the same words without the scheme. A link that arrives
before the hub has answered waits for it. Only a 403 or 404 means the viewer may not open a place (a quiet notice, nothing
opens); a hub that cannot be reached keeps the link and opens it when the hub answers. A link into another module asks that
module's hub first and switches only when it allows the place.

## Round 03 helpers for the UI tests

`scripts/standin-proxy.mjs` (a controllable proxy in front of a stand-in: pause, resume, down, up, feed off) and
`scripts/standin-clocked.mjs` (a stand-in whose demo clock starts at a chosen time) are started by
`MorndoUITests/Round3Support.swift` and stopped when the test ends.
