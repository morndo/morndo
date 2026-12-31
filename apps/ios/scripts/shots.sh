#!/bin/sh
# Capture the design and plain-hub states without opening Simulator.app.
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
# SpringBoard reads the region at launch. Set a US region and a 12-hour
# clock before taking any pictures, then restart this device to apply them.
locale_before=$(xcrun simctl spawn "$device" defaults read -g AppleLocale 2>/dev/null || :)
clock12_before=$(xcrun simctl spawn "$device" defaults read -g AppleICUForce12HourTime 2>/dev/null || :)
clock24_before=$(xcrun simctl spawn "$device" defaults read -g AppleICUForce24HourTime 2>/dev/null || :)

restore_default() {
    value=$3
    case "$2:$value" in
        -bool:0) value=false ;;
        -bool:1) value=true ;;
    esac
    if [ -n "$value" ]; then
        xcrun simctl spawn "$device" defaults write -g "$1" "$2" "$value" 2>/dev/null || :
    else
        xcrun simctl spawn "$device" defaults delete -g "$1" 2>/dev/null || :
    fi
}

cleanup_shots() {
    if [ -z "$owns_device" ]; then
        restore_default AppleLocale -string "$locale_before"
        restore_default AppleICUForce12HourTime -bool "$clock12_before"
        restore_default AppleICUForce24HourTime -bool "$clock24_before"
    fi
    cleanup
}
trap cleanup_shots EXIT
xcrun simctl spawn "$device" defaults write -g AppleLocale -string en_US
xcrun simctl spawn "$device" defaults write -g AppleICUForce12HourTime -bool true
xcrun simctl spawn "$device" defaults write -g AppleICUForce24HourTime -bool false
xcrun simctl shutdown "$device"
calm
boot_simulator
xcrun simctl status_bar "$device" override --time '9:41' --dataNetwork wifi --wifiMode active --wifiBars 3 \
    --cellularMode active --cellularBars 4 --batteryState discharging --batteryLevel 100
xcrun simctl ui "$device" appearance dark
xcrun simctl install "$device" "$derived/Build/Products/Debug-iphonesimulator/Morndo.app"
container=$(xcrun simctl get_app_container "$device" "$bundle_id" data)

capture() {
    screen=$1
    filename=${2:-0$screen}
    xcrun simctl terminate "$device" "$bundle_id" 2>/dev/null || :
    marker="$container/tmp/phone-capture-$screen"
    rm -f "$marker"
    xcrun simctl launch "$device" "$bundle_id" --hub-url "$address" --capture-screen "$screen"
    attempts=0
    until [ -f "$marker" ]; do
        # The first launch on a new simulator can take half a minute on a busy Mac.
        if [ "$attempts" -ge 120 ]; then echo "Screen $screen did not become ready." >&2; exit 1; fi
        attempts=$((attempts + 1))
        sleep 1
    done
    xcrun simctl io "$device" screenshot "$output/$filename.png"
}

# A new simulator shows a system notice over the first launch.
for screen in 2 3 4 1; do capture "$screen"; done
capture 15 05-manager
capture 35 05-manager-keyboard
capture 16 06-agents
capture 17 07-agent
capture 37 07-agent-keyboard
capture 47 07-agent-manager
capture 57 07-agent-session
capture 18 08-usage

kill "$server_pid"
wait "$server_pid" || :
server_pid=
start_standin --plain
for screen in 5 6 7; do capture "$screen"; done
capture 25 05-manager-thin
capture 26 06-agents-thin
capture 27 07-agent-thin
capture 28 08-usage-thin
