#!/bin/sh
# Shared setup for the headless simulator commands. Sourced by the two entry points.
bundle_id=com.morndo.Morndo.ios
device=
owns_device=
server_pid=
interactive_pid=
closed_pid=
boot_requested=

calm() {
    if [ -n "${MORNDO_CALM_GATE:-}" ]; then "$MORNDO_CALM_GATE" 3600; fi
}

simulator() {
    if [ -n "${MORNDO_IOS_DEVICE:-}" ]; then
        device=$MORNDO_IOS_DEVICE
    else
        device=$(xcrun simctl create "Morndo dev" "iPhone 17 Pro" com.apple.CoreSimulator.SimRuntime.iOS-26-3)
        owns_device=yes
    fi
}

boot_simulator() {
    boot_requested=yes
    xcrun simctl boot "$device"
    xcrun simctl bootstatus "$device" -b
}

start_standin() {
    standin_log="$derived/phone-standin${1:-}.log"
    taskpolicy -b nice -n 19 node "$here/standin.mjs" "$@" >"$standin_log" 2>&1 &
    server_pid=$!
    attempts=0
    until address=$(sed -n '/^http:\/\/127\.0\.0\.1:[0-9][0-9]*$/p' "$standin_log") && [ -n "$address" ]; do
        if ! kill -0 "$server_pid" 2>/dev/null || [ "$attempts" -ge 30 ]; then
            cat "$standin_log" >&2
            return 1
        fi
        attempts=$((attempts + 1))
        sleep 1
    done
}

cleanup() {
    if [ -n "$boot_requested" ]; then xcrun simctl shutdown "$device" 2>/dev/null || :; fi
    if [ -n "$owns_device" ]; then xcrun simctl delete "$device" 2>/dev/null || :; fi
    if [ -n "$closed_pid" ]; then kill "$closed_pid" 2>/dev/null || :; fi
    if [ -n "$interactive_pid" ]; then kill "$interactive_pid" 2>/dev/null || :; fi
    if [ -n "$server_pid" ]; then kill "$server_pid" 2>/dev/null || :; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
