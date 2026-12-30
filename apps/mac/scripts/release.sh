#!/bin/bash
set -euo pipefail
umask 077

die() { echo "$*" >&2; exit 1; }
usage() { die "usage: release.sh {build|sign|notarize|pack|publish|rehearse} WORK [build: --allow-off-main | publish: --yes]"; }
[[ $# == 2 || $# == 3 ]] || usage
step=$1
case "$step:${3-}" in
    build:|sign:|notarize:|pack:|publish:|rehearse:) [[ $# == 2 ]] || usage ;;
    build:--allow-off-main|publish:--yes) ;;
    *) usage ;;
esac
[[ -n $2 ]] || usage
scripts=$(cd "$(dirname "$0")" && pwd -P)
root=$(cd "$scripts/../../.." && pwd -P)
mkdir -p "$2"
cd "$2"
work=$(pwd -P)
[[ $work != "$root" && $work != / ]] || die "use a dedicated work folder"
helper() { python3 "$scripts/release.py" "$@"; }
read_info() { plutil -extract "$1" raw -o - "$app/Contents/Info.plist"; }
repo=morndo/morndo
remote=https://github.com/$repo.git
ref=refs/heads/mac-feed
feed=https://raw.githubusercontent.com/$repo/mac-feed/appcast.xml
packages=$work/SourcePackages
tools=$packages/artifacts/sparkle/Sparkle/bin
mac=$work/source/apps/mac
name=Morndo
identifier=com.morndo.Morndo
app=$work/Morndo.app

marker=.morndo-release
if [[ ! -f $marker || -L $marker || $(cat "$marker") != "$identifier" ]]; then
    contents=$(ls -A)
    [[ -z $contents ]] || die "unmarked nonempty work folder: choose a new or empty folder"
    echo "$identifier" > "$marker"
fi

reset_products() {
    [[ ! -e server.pid ]] || die "stop the old server and remove server.pid first"
    rm -rf source Morndo.app N N+1 www
    rm -f commit settings version build public core.log resolve.log build.log \
        Morndo.zip wrong.zip appcast.xml previous.xml notes.md archive.sha256 packed \
        submission.zip submission.json remote-ref current base downloaded.zip checksum \
        port server.log rehearsal.key rehearsal.key.public other.key other.key.public
}

check_commit() {
    local commit
    commit=$(cat commit)
    [[ -n $commit && $(read_info MorndoCommit) == "$commit" ]] || die "app commit mismatch"
}

prepare() {
    reset_products
    cd "$root"
    if [[ $step == build ]]; then
        local changes
        changes=$(git status --porcelain)
        [[ -z $changes ]] || die "dirty tree"
        if [[ $1 != --allow-off-main ]]; then
            git merge-base --is-ancestor HEAD origin/main || die "commit outside origin/main"
        fi
        : "${SPARKLE_ACCOUNT:?set SPARKLE_ACCOUNT}"
    else
        export CARGO_NET_OFFLINE=true GIT_ALLOW_PROTOCOL=file
        export HTTPS_PROXY=http://127.0.0.1:1 HTTP_PROXY=http://127.0.0.1:1 NO_PROXY=127.0.0.1
        [[ -d $packages/checkouts && -x $tools/sign_update ]] || die "seed SourcePackages offline first"
    fi
    git rev-parse HEAD > "$work/commit"
    mkdir -p "$work/source"
    # Fresh dates: with the commit's own, Cargo can take an older cached core for current.
    git archive "$(cat "$work/commit")" | tar -xmf - -C "$work/source"
    cd "$work"
    sh "$mac/scripts/version.sh" source/package.json > settings
    awk '/MARKETING_VERSION/ {print $3}' settings > version
    awk '/CURRENT_PROJECT_VERSION/ {print $3}' settings > build
    export CARGO_TARGET_DIR=$work/cargo
    sh "$mac/scripts/build-core.sh" > core.log 2>&1 || die "see core.log"
    (cd "$mac" && xcodegen)
    xc=(xcodebuild -project Morndo.xcodeproj -scheme Morndo -configuration Release
        -destination 'platform=macOS,arch=arm64' -derivedDataPath "$work/DerivedData"
        -clonedSourcePackagesDirPath "$packages" -skipPackagePluginValidation CODE_SIGNING_ALLOWED=NO)
    if [[ $step == rehearse ]]; then
        name="Morndo Rehearsal"
        identifier=com.morndo.Morndo.rehearsal
        (cd "$mac" && helper isolate)
        xc+=(-skipPackageUpdates)
    else
        (cd "$mac" && "${xc[@]}" -resolvePackageDependencies > "$work/resolve.log" 2>&1)
        "$tools/generate_keys" --account "$SPARKLE_ACCOUNT" -p > public 2>/dev/null || die "Sparkle lookup failed"
    fi
}

compile() {
    local target=$1 number=$2 template=$mac/.build/Info.plist.in
    # Keep even the public value out of xcodebuild's command line and log.
    plutil -replace SUPublicEDKey -string "$(cat public)" "$template"
    (cd "$mac" && "${xc[@]}" "PRODUCT_NAME=$name" "PRODUCT_BUNDLE_IDENTIFIER=$identifier" \
        "SU_FEED_URL=$feed" build > "$work/build.log" 2>&1) || die "see build.log"
    ditto "$work/DerivedData/Build/Products/Release/$name.app" "$target"
    app=$target
    [[ $(read_info CFBundleVersion) == "$number" &&
       $(read_info CFBundleDisplayName) == "$name" &&
       $(read_info CFBundleShortVersionString) == "$(cat version)" &&
       $(read_info CFBundleIdentifier) == "$identifier" &&
       $(read_info SUFeedURL) == "$feed" &&
       $(read_info SUPublicEDKey) == "$(cat public)" &&
       $(read_info SUVerifyUpdateBeforeExtraction) == true &&
       $(read_info SURequireFeedBundleIdentifier) == true &&
       $(read_info SURequireSignedFeed) == true ]] || die "wrong build settings"
    lipo "$app/Contents/MacOS/$name" -verify_arch arm64
    plutil -replace MorndoCommit -string "$(cat commit)" "$app/Contents/Info.plist"
}

# Both codesign and stapler create files under the private build umask.
readable_bundle() {
    chmod -R u+rwX,go+rX,go-w "$app"
    local unreadable
    unreadable=$(find "$app" -type f ! -perm -004 -print)
    [[ -z $unreadable ]] || die "bundle files unreadable by other accounts: $unreadable"
}

sign_app() {
    local framework=$app/Contents/Frameworks/Sparkle.framework part details team="" rights
    local -a parts opts
    parts=("$framework"/Versions/Current/XPCServices/{Installer,Downloader}.xpc
                 "$framework"/Versions/Current/{Autoupdate,Updater.app} "$framework" "$app")
    opts=(-f -s - --timestamp=none)
    if [[ $step == sign ]]; then
        [[ ${DEVELOPER_ID:-} == "Developer ID Application: "* ]] || die "set DEVELOPER_ID"
        opts=(-f -s "$DEVELOPER_ID" -o runtime --timestamp)
    fi
    # The private build umask must not follow the app into /Applications.
    chmod -R u+rwX,go+rX,go-w "$app"
    for part in "${parts[@]}"; do
        if [[ $part == */Downloader.xpc ]]; then
            codesign "${opts[@]}" --preserve-metadata=entitlements "$part"
        else
            codesign "${opts[@]}" "$part"
        fi
    done
    readable_bundle
    codesign --verify --deep --strict "$app"
    for part in "${parts[@]}"; do
        details=$(codesign -dvv "$part" 2>&1)
        if [[ $step == sign ]]; then
            [[ $details == *"(runtime)"* && $details == *"Timestamp="* &&
               $details == *"Authority=$DEVELOPER_ID"$'\n'* ]] || die "wrong signature on $part"
            team=${team:-$(sed -n 's/^TeamIdentifier=//p' <<< "$details")}
            [[ -n $team && $team != "not set" && $details == *"TeamIdentifier=$team"* ]] || die "wrong team"
        else
            [[ $details == *"Signature=adhoc"* ]] || die "expected ad-hoc signature"
        fi
        rights=$(codesign -d --entitlements :- "$part" 2>/dev/null)
        [[ $rights != *get-task-allow* ]] || die "debug entitlement on $part"
        if [[ $rights == *disable-library-validation* ]]; then
            die "disable-library-validation on $app"
        fi
    done
}

zip_app() {
    rm -f "$1"
    ditto -c -k --sequesterRsrc --keepParent "$app" "$1"
}

notarize() {
    : "${NOTARY_PROFILE:?set NOTARY_PROFILE}"
    zip_app submission.zip
    local result=0 id
    xcrun notarytool submit submission.zip --wait --keychain-profile "$NOTARY_PROFILE" \
        --output-format json > submission.json || result=$?
    if [[ $result != 0 || $(plutil -extract status raw -o - submission.json) != Accepted ]]; then
        id=$(plutil -extract id raw -o - submission.json)
        xcrun notarytool log "$id" --keychain-profile "$NOTARY_PROFILE"
        die "notarization refused"
    fi
    xcrun stapler staple "$app"
    readable_bundle
    xcrun stapler validate "$app"
    spctl -a -vv "$app"
}

# A missing branch is the first release. Other remote failures must stop the run.
read_feed() {
    local status=0
    git -C "$root" ls-remote --exit-code "$remote" "$ref" > remote-ref || status=$?
    if [[ $status == 2 ]]; then
        : > current
    else
        [[ $status == 0 ]] || die "cannot read mac-feed"
        git -C "$root" fetch --no-tags "$remote" "$ref"
        git -C "$root" rev-parse FETCH_HEAD > current
        git -C "$root" show "$(cat current):appcast.xml" > previous.xml
    fi
}

sign_file() {
    "$tools/sign_update" "${sign_args[@]}" -p "$1" 2>/dev/null || die "Sparkle signing failed"
}

make_list() {
    local signature
    signature=$(sign_file "$1")
    helper feed "$app" "$2" "$signature"
    sign_file appcast.xml >/dev/null
}

pack() {
    : "${SPARKLE_ACCOUNT:?set SPARKLE_ACCOUNT}"
    sign_args=(--account "$SPARKLE_ACCOUNT")
    xcrun stapler validate "$app"
    spctl -a -vv "$app"
    [[ $(read_info SUFeedURL) == "$feed" && $(read_info CFBundleIdentifier) == "$identifier" ]] || die "wrong app"
    [[ $(read_info CFBundleVersion) == "$build" && $(read_info CFBundleShortVersionString) == "$version" ]] ||
        die "app version differs from build"
    helper notes source/CHANGELOG.md "$version"
    read_feed
    cp current base
    if [[ -s base ]]; then helper higher previous.xml "$build"; fi
    # The archive may already be public and immutable after a failed feed push.
    local bundle zip=""
    bundle=$(helper bundle "$app")
    if [[ -f Morndo.zip ]]; then zip=$(shasum -a 256 Morndo.zip); fi
    if [[ -z $zip || ! -f archive.sha256 || $(cat archive.sha256) != "$bundle $zip" ]]; then
        zip_app Morndo.zip
        zip=$(shasum -a 256 Morndo.zip)
        printf '%s %s\n' "$bundle" "$zip" > archive.sha256
    fi
    make_list Morndo.zip "$url"
    helper check "$app" "$url"
    helper seal
}

publish() {
    helper sealed
    local target
    target=$(cat commit)
    git -C "$root" fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main
    git -C "$root" merge-base --is-ancestor "$target" origin/main || die "commit outside origin/main"
    echo "Morndo for Mac $version at $target, $tag --latest=false"
    echo "Verify $url then push appcast.xml to $feed"
    [[ $1 == --yes ]] || return 0
    export GH_REPO=$repo
    read_feed
    if [[ -s current ]] && cmp -s previous.xml appcast.xml; then
        echo "Already published"
        return
    fi
    cmp -s current base || die "mac-feed changed, pack again"
    local title="Morndo for Mac $version" state
    # gh creates a draft first for immutable assets. Resume even if upload stopped.
    if ! state=$(gh release view "$tag" --json isDraft,targetCommitish,name \
        --jq 'if .isDraft then [.targetCommitish,.name] | @tsv else "published" end' 2>/dev/null); then
        gh release create "$tag" Morndo.zip --latest=false --target "$target" \
            --title "$title" --notes-file notes.md
    elif [[ $state != published ]]; then
        [[ $state == "$target"$'\t'"$title" ]] || die "unexpected release draft"
        gh release upload "$tag" Morndo.zip --clobber
        gh release edit "$tag" --notes-file notes.md --draft=false --latest=false
    fi
    curl -fsSL --retry 4 "$url" > downloaded.zip
    shasum -a 256 Morndo.zip > checksum
    sed 's/  Morndo.zip$/  downloaded.zip/' checksum | shasum -a 256 -c - || die "download differs"
    local blob tree candidate
    set --
    if [[ -s base ]]; then set -- -p "$(cat base)"; fi
    blob=$(git -C "$root" hash-object -w "$work/appcast.xml")
    tree=$(printf '100644 blob %s\tappcast.xml\n' "$blob" | git -C "$root" mktree)
    candidate=$(git -C "$root" commit-tree "$tree" "$@" -m "chore(mac): publish $tag" \
        -m "Offer the verified archive to installed Mac clients.")
    git -C "$root" push "$remote" "$candidate:$ref"
}

rehearse() {
    local server first second base_url
    mkdir -p www N N+1
    (cd www && exec nohup python3 "$scripts/release.py" serve) </dev/null >server.log 2>&1 &
    server=$!
    trap 'kill "$server" 2>/dev/null || true; rm -rf N N+1' EXIT
    for _ in {1..100}; do
        [[ -s port ]] && break
        sleep 0.1
    done
    base_url=http://127.0.0.1:$(cat port)
    feed=$base_url/appcast.xml
    [[ -s port ]] || die "loopback server failed"
    helper key rehearsal.key
    cp rehearsal.key.public public
    first=$work/N/$name.app
    second=$work/N+1/$name.app
    compile "$first" "$build"
    sign_app
    plutil -replace CFBundleVersion -string "$((build + 1))" "$mac/.build/Info.plist.in"
    compile "$second" "$((build + 1))"
    sign_app
    : > base
    echo "Rehearsal update" > notes.md
    sign_args=(--ed-key-file rehearsal.key)
    zip_app Morndo.zip
    make_list Morndo.zip "$base_url/Morndo.zip"
    helper check "$second" "$base_url/Morndo.zip"
    helper check "$first" "$base_url/Morndo.zip" "$((build + 1))"
    cp Morndo.zip www/
    cp appcast.xml www/good.xml
    sed 's/Rehearsal update/Rehearsal updatE/' appcast.xml > www/changed.xml
    cp Morndo.zip wrong.zip
    helper wrong
    helper key other.key
    sign_args=(--ed-key-file other.key)
    make_list wrong.zip "$base_url/wrong.zip"
    sign_args=(--ed-key-file rehearsal.key)
    sign_file appcast.xml >/dev/null
    cp wrong.zip www/
    "$tools/sign_update" --verify --ed-key-file rehearsal.key appcast.xml >/dev/null 2>&1 ||
        die "bad negative test feed"
    helper check-wrong "$second" "$base_url/wrong.zip"
    mv appcast.xml www/wrong.xml
    cp www/good.xml www/appcast.xml
    rm -f rehearsal.key other.key
    echo "$server" > server.pid
    trap - EXIT
    printf 'open -n %q\n' "$first"
    echo "Check for Updates. Expect build $((build+1)) and Restart to Update."
    echo "Before installing, copy www/changed.xml then www/wrong.xml to www/appcast.xml."
    echo "Check each time. Both must fail. Restore www/good.xml for the valid update."
}

case $step in
    build|rehearse)
        prepare "${3-}"
        build=$(cat build)
        if [[ $step == rehearse ]]; then
            rehearse
        else
            trap 'rm -rf "$app"' EXIT
            compile "$app" "$build"
            trap - EXIT
        fi ;;
    sign) check_commit; sign_app ;;
    notarize) check_commit; notarize ;;
    pack|publish)
        check_commit
        version=$(cat version)
        build=$(cat build)
        tag=mac-build-$build
        url=https://github.com/$repo/releases/download/$tag/Morndo.zip
        if [[ $step == pack ]]; then pack; else publish "${3-}"; fi ;;
esac
