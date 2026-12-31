# Morndo for iPhone

The iOS 26 target builds the Mac app's models, hub client, fonts and
icons by path. The iPhone views live in `Morndo/`.
Builds and tests run on the simulator with signing disabled.

The Manager ignores the model choice, so the phone omits that menu.
The phone composer takes text. Attachments can be opened in the Manager tab.

Tap any row in Agents to open its page. A pending decision opens from
the card in that conversation. Window agents show their transcript and
keep a draft per agent and hub. The Manager switch, when available,
shares the Manager tab's draft and sends with the agent's page as
context. A structured session shows its heading and any pinned decision.
Its relay conversation is available on the Mac.

With XcodeGen, Node and the iOS 26.3 iPhone 17 Pro simulator installed,
run from the repository root.

```sh
npm ci
rustup target add aarch64-apple-ios-sim aarch64-apple-ios --toolchain 1.100.0
derived=$(mktemp -d)
cargo_target=$(mktemp -d)
shots=$(mktemp -d)
CARGO_TARGET_DIR="$cargo_target" CARGO_BUILD_JOBS=2 CORE_PLATFORMS="macos ios-sim ios" \
  taskpolicy -b nice -n 19 apps/mac/scripts/build-core.sh
apps/ios/scripts/test.sh "$derived"
apps/ios/scripts/shots.sh "$derived" "$shots"
(cd apps/mac && xcodegen)
taskpolicy -b nice -n 19 xcodebuild test -jobs 2 -project apps/mac/Morndo.xcodeproj \
  -scheme Morndo -destination 'platform=macOS' -derivedDataPath "$derived" \
  -only-testing:MorndoTests -skipPackagePluginValidation
npm run lint
npm run check
node scripts/negative-controls.ts --check
rm -rf "$derived" "$cargo_target"
```

The two phone scripts each create, boot and delete a dedicated headless
simulator. Set `MORNDO_IOS_DEVICE` to reuse a dedicated, shut-down
device. Set `MORNDO_CALM_GATE` to run a host-specific load check before
the scripts boot a simulator or invoke Xcode. The test script starts
the interactive stand-in on loopback port 44271 and the plain hub
projection on 44272. The capture script writes nineteen
images to the external directory in `$shots` and fixes both clocks.
Images 05 through 07 use the plain hub brief, a written-answer decision,
and a filed comparison at Options compared.
The 05-manager pair shows the design and plain threads. The third
Manager capture focuses the field for the software keyboard.
The 06-agents and 08-usage pairs use the design sample and the actual
hub projections for a thin office (the files ending in -thin).
The 07-agent capture shows a window agent with a decision. Its thin,
keyboard, Manager and session variants use the same agent page.
The existing 07 image still shows Options compared.

## On your own iPhone

Sign in to your developer team in Xcode and have XcodeGen and the iOS
slice of MorndoCore ready. Connect the iPhone by cable, pair it with
Xcode, register it with your team, and enable Developer Mode.

Run from the repository root with your team ID, device identifier, and
hub address in place of these examples.

```sh
MORNDO_TEAM=AB12CD34EF apps/ios/scripts/device.sh build /tmp/morndo-phone &&
  MORNDO_DEVICE='Sample Phone' apps/ios/scripts/device.sh install /tmp/morndo-phone &&
  MORNDO_DEVICE='Sample Phone' apps/ios/scripts/device.sh open https://hub.example.test
```

Turn on Tailscale or the private network your hub requires on the iPhone.
Notices are unavailable. A development build stops opening when its
provisioning profile expires.
