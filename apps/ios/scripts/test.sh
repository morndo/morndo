#!/bin/sh
# Runs both phone suites with a fresh loopback stand-in.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
derived=$(cd "${1:?usage: test.sh derived-data-directory [xcodebuild options]}" && pwd -P)
shift
. "$here/run-support.sh"

cd "$here/.."
xcodegen
start_standin --port 44271
interactive_address=$address
interactive_pid=$server_pid
start_standin --plain --port 44272
simulator
# Check both operations while the simulator is still shut down.
calm
calm
boot_simulator
TEST_RUNNER_MORNDO_IOS_STANDIN="$interactive_address" TEST_RUNNER_MORNDO_IOS_PLAIN="$address" \
    taskpolicy -b nice -n 19 /usr/bin/xcodebuild test -jobs 2 \
    -project Morndo.xcodeproj -scheme Morndo -destination "id=$device" \
    -derivedDataPath "$derived" -parallel-testing-enabled NO CODE_SIGNING_ALLOWED=NO "$@"
