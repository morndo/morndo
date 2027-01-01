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

width=
capture() {
    screen=$1
    filename=${2:-0$screen}
    hub=${3:-$address}
    xcrun simctl terminate "$device" "$bundle_id" 2>/dev/null || :
    marker="$container/tmp/phone-capture-$screen"
    rm -f "$marker"
    xcrun simctl launch "$device" "$bundle_id" --hub-url "$hub" --capture-screen "$screen" \
        ${width:+--capture-width $width}
    attempts=0
    until [ -f "$marker" ]; do
        # The first launch on a new simulator can take half a minute on a busy Mac.
        if [ "$attempts" -ge 120 ]; then echo "Screen $screen did not become ready." >&2; exit 1; fi
        attempts=$((attempts + 1))
        sleep 1
    done
    xcrun simctl io "$device" screenshot "$output/$filename.png"
}

restart_standin() {
    kill "$server_pid"
    wait "$server_pid" || :
    server_pid=
    start_standin "$@"
}

# The question path: cover, reading, choosing, own words, confirmation, list and done.
question_path() {
    for screen in 3 4 6 9 8 1; do capture "$screen" "$1$screen"; done
    capture 14 "$1-next-question"
    capture 2 "$1-list"
    capture 19 "$1-none-open"
    capture 12 "$1-loading"
    capture 13 "$1-failed" http://127.0.0.1:9
    capture 10 "$1-saved"
    restart_standin --design
    capture 20 "$1-saved-words"
    restart_standin --design
    capture 11 "$1-done"
    restart_standin --design
}

# A new simulator shows a system notice over the first launch.
capture 1 first-launch
rm -f "$output/first-launch.png"
question_path 0
width=320
question_path narrow-0
width=
xcrun simctl ui "$device" content_size accessibility-extra-extra-extra-large
question_path large-0
xcrun simctl ui "$device" content_size large
# The Manager, the agents, an agent's page in each kind, and usage.
office_pages() {
    capture 15 "${1}05-manager"
    capture 35 "${1}05-manager-keyboard"
    capture 16 "${1}06-agents"
    capture 17 "${1}07-agent"
    capture 37 "${1}07-agent-keyboard"
    capture 47 "${1}07-agent-manager"
    capture 57 "${1}07-agent-session"
    capture 18 "${1}08-usage"
}

office_pages ""
width=320
office_pages narrow-
width=
xcrun simctl ui "$device" content_size accessibility-extra-extra-extra-large
office_pages large-
xcrun simctl ui "$device" content_size large

restart_standin --plain
for screen in 5 7; do capture "$screen"; done
capture 8 plain-own-words
capture 2 plain-list
capture 25 05-manager-thin
capture 26 06-agents-thin
capture 27 07-agent-thin
capture 28 08-usage-thin
