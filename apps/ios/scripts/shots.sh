#!/bin/sh
# Capture the four approved states without opening Simulator.app.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
derived=$(cd "${1:?usage: shots.sh derived-data-directory output-directory}" && pwd -P)
output=${2:?usage: shots.sh derived-data-directory output-directory}
root=$(cd "$here/../../.." && pwd -P)
mkdir -p "$output"
output=$(cd "$output" && pwd -P)
case "$output/" in
    "$root/"*) echo "Choose a screenshot directory outside the repository." >&2; exit 2 ;;
esac
. "$here/run-support.sh"

cd "$here/.."
xcodegen
export CARGO_BUILD_JOBS=2
calm
taskpolicy -b nice -n 19 /usr/bin/xcodebuild build -jobs 2 -project Morndo.xcodeproj -scheme Morndo \
    -destination 'generic/platform=iOS Simulator' -derivedDataPath "$derived" ARCHS=arm64 CODE_SIGNING_ALLOWED=NO
start_standin --design
simulator
calm
boot_simulator
xcrun simctl status_bar "$device" override --time '9:41' --dataNetwork wifi --wifiMode active --wifiBars 3 \
    --cellularMode active --cellularBars 4 --batteryState discharging --batteryLevel 100
xcrun simctl ui "$device" appearance dark
xcrun simctl install "$device" "$derived/Build/Products/Debug-iphonesimulator/Morndo.app"
container=$(xcrun simctl get_app_container "$device" "$bundle_id" data)

# A new simulator shows a system notice over the first launch.
for screen in 2 3 4 1; do
    xcrun simctl terminate "$device" "$bundle_id" 2>/dev/null || :
    marker="$container/tmp/phone-capture-$screen"
    rm -f "$marker"
    xcrun simctl launch "$device" "$bundle_id" --hub-url "$address" --capture-screen "$screen"
    attempts=0
    until [ -f "$marker" ]; do
        if [ "$attempts" -ge 30 ]; then echo "Screen $screen did not become ready." >&2; exit 1; fi
        attempts=$((attempts + 1))
        sleep 1
    done
    xcrun simctl io "$device" screenshot "$output/0$screen.png"
done
