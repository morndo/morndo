#!/bin/sh
# Build, install or launch Morndo on a paired iPhone.
set -eu

usage() {
    echo "usage: device.sh build <derived-data-dir> | install <derived-data-dir> | open [hub address]" >&2
    exit 2
}

need_device() {
    if [ -z "${MORNDO_DEVICE:-}" ]; then
        echo "device.sh: set MORNDO_DEVICE to the paired iPhone's identifier." >&2
        exit 2
    fi
}

check_address() {
    case "$1" in
        *[[:space:]]*|https://[/?#]*) ;;
        https://?*) return 0 ;;
    esac
    echo "device.sh: use an https:// hub address without spaces." >&2
    exit 2
}

# Xcode and devicectl can echo identifiers in their diagnostics.
run_private() {
    private_id=$1
    shift
    status=0
    output=$("$@" 2>&1) || status=$?
    if [ -n "$output" ]; then
        printf '%s\n' "$output" | MORNDO_PRIVATE_ID="$private_id" awk '
            BEGIN { id = tolower(ENVIRON["MORNDO_PRIVATE_ID"]) }
            {
                line = $0
                while ((pos = index(tolower(line), id)) > 0) {
                    printf "%s[redacted]", substr(line, 1, pos - 1)
                    line = substr(line, pos + length(id))
                }
                print line
            }
        ' >&2
    fi
    return "$status"
}

action=${1:-}
case "$action" in
    build|install)
        [ "$#" -eq 2 ] && [ -n "$2" ] || usage
        case "$2" in
            /*) derived=$2 ;;
            *) derived=$PWD/$2 ;;
        esac
        ;;
    open) [ "$#" -le 2 ] || usage ;;
    *) usage ;;
esac

case "$action" in
    build)
        if [ "${MORNDO_UNSIGNED:-}" != 1 ] && [ -z "${MORNDO_TEAM:-}" ]; then
            echo "device.sh: set MORNDO_TEAM to your Xcode developer team ID." >&2
            exit 2
        fi
        here=$(cd "$(dirname "$0")" && pwd)
        cd "$here/.."
        xcodegen generate
        mkdir -p .build
        sh ../mac/scripts/version.sh ../../package.json > .build/Version.xcconfig
        set -- xcodebuild -quiet -project Morndo.xcodeproj -scheme Morndo \
            -configuration Release -destination generic/platform=iOS -derivedDataPath "$derived" \
            -xcconfig .build/Version.xcconfig
        if [ "${MORNDO_UNSIGNED:-}" = 1 ]; then
            exec "$@" CODE_SIGNING_ALLOWED=NO build
        fi
        # Registering a phone with the team is a deliberate step in Xcode.
        run_private "$MORNDO_TEAM" "$@" CODE_SIGNING_ALLOWED=YES CODE_SIGN_STYLE=Automatic \
            "DEVELOPMENT_TEAM=$MORNDO_TEAM" -allowProvisioningUpdates build
        ;;
    install)
        need_device
        app=$derived/Build/Products/Release-iphoneos/Morndo.app
        if ! codesign --verify "$app" >/dev/null 2>&1; then
            echo "device.sh: the app needs a valid signature. Run a signed build first." >&2
            exit 1
        fi
        run_private "$MORNDO_DEVICE" xcrun devicectl device install app --device "$MORNDO_DEVICE" "$app"
        ;;
    open)
        need_device
        bundle=com.morndo.Morndo.ios
        if [ "$#" -eq 2 ]; then
            check_address "$2"
            # A running app keeps its old address unless it is started again.
            set -- --terminate-existing -- "$bundle" -morndo.hubURL "$2"
        else
            set -- "$bundle"
        fi
        run_private "$MORNDO_DEVICE" xcrun devicectl device process launch --device "$MORNDO_DEVICE" "$@"
        ;;
esac
