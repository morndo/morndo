#!/bin/sh
# Print Xcode settings, or stamp an Info.plist template when building.
set -eu

version=$(/usr/bin/plutil -extract version raw -o - "$1")
if ! printf '%s\n' "$version" | /usr/bin/grep -Eq '^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})$'; then
    echo "error: expected a three-part Mac release version with minor and patch below 1000" >&2
    exit 1
fi

major=${version%%.*}
minor_patch=${version#*.}
minor=${minor_patch%.*}
patch=${version##*.}
build=$((major * 1000000 + minor * 1000 + patch))

if [ "$#" -eq 1 ]; then
    printf 'MARKETING_VERSION = %s\nCURRENT_PROJECT_VERSION = %s\n' "$version" "$build"
else
    /usr/bin/sed -e "s/\$(MARKETING_VERSION)/$version/g" \
        -e "s/\$(CURRENT_PROJECT_VERSION)/$build/g" "$2" > "$3"
fi
