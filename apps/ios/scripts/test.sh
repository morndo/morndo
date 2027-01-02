#!/bin/sh
# Runs both phone suites with a fresh loopback stand-in.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
derived=$(cd "${1:?usage: test.sh derived-data-directory [xcodebuild options]}" && pwd -P)
shift
. "$here/run-support.sh"

node --test "$here/overview.test.ts"

cd "$here/.."
xcodegen
start_standin --jump
jump_address=$address
jump_pid=$server_pid
trap 'kill "$jump_pid" 2>/dev/null || :; cleanup' EXIT
start_standin
interactive_address=$address
interactive_pid=$server_pid
start_standin --closed
closed_address=$address
closed_pid=$server_pid
start_standin --plain
simulator
# Check both operations while the simulator is still shut down.
calm
calm
boot_simulator
TEST_RUNNER_MORNDO_IOS_JUMP="$jump_address" TEST_RUNNER_MORNDO_IOS_CLOSED="$closed_address" TEST_RUNNER_MORNDO_IOS_STANDIN="$interactive_address" TEST_RUNNER_MORNDO_IOS_PLAIN="$address" \
    taskpolicy -b nice -n 19 /usr/bin/xcodebuild test -jobs 2 \
    -project Morndo.xcodeproj -scheme Morndo -destination "id=$device" \
    -derivedDataPath "$derived" -parallel-testing-enabled NO CODE_SIGNING_ALLOWED=NO "$@"
