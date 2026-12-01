# Release scripts

The manifest's schema version and floor come from each app's `MIGRATIONS` array, the same rule the apps use when they migrate. Reading that array imports `@morndo/service-kit`, which loads `better-sqlite3`.

Run `npm ci` with the Node that will run these scripts before `manifest` or any command that builds a manifest. The release workflow does that in the build job. A `node_modules` tree installed by a different Node fails the schema read until `npm ci` is run again.

`schema-read.ts` starts that child with the repository as its working directory and no inherited Node flags. Node 24 strips TypeScript types by default, so none are required. A failure is reported as `schema read failed:` plus the child's own message. The Pages `feed-site` command does not load the apps and does not need `npm ci`.

`sh scripts/release/release-card.sh <base> <head> [-- <check-release-settings.sh arguments>...]` prints the release card the owner reads before the tap that lets a release run use a key: every change to the release-critical paths (.github/workflows/, .github/CODEOWNERS, scripts/release/, trust/, install.sh, apps/updater/, package.json, package-lock.json) since the base commit, plus the release-settings check's output when its arguments follow `--`. It only reads.

## Release settings

`check-release-settings.sh` proves, read-only, that the GitHub settings a release depends on are in place: the environments and their reviewers, the branch rules, the tag ruleset, and where the signing keys live. It changes nothing and prints secret names only, never values. The one-time setup it checks against, with the exact commands, is in `docs/release-settings.md`; it runs before every release and every Monday.

## The release bench overlay

`sh scripts/release/bench-overlay.sh <commit> --version <x.y.z> --trust <dir> --root-signer <file> --out <dir> [--repo <dir>]` writes a local tree for the release bench. It archives `<commit>` from `--repo` (default: this repository) and applies the overlay. It never pushes and never talks to a network.

The four inputs are the source commit, the bench version (`x.y.z`), a trust directory that holds exactly the four bench trust files, and the bench root signer file. `--out` is where the tree is written.

`sh scripts/release/bench-overlay.sh --audit <commit> <out-dir> [--repo <dir>]` compares that tree with `git archive` of the commit and refuses a difference that is not part of the overlay. Changed files are checked by content: the release-please job must be the stand-in with any `x.y.z` version, the root signer line must be the pinned bench form and differ from the source, and the promotion wait is the only edit in the feed and the signing check. A trust file still identical to the source is refused, and a file may not have more `PRIVATE KEY` lines than the same path in the source (the four trust files may have none).

`scripts/release/bench-overlay/removed-tests.txt` is data, one test path per line, for tests that pin a production value. `release.test.ts` is on it because three of its tests assert the seven-day promotion wait, which the overlay shortens to 20 minutes (found by running the whole `units` suite on an overlaid tree). Extend the list when a test starts failing in the bench's `units` job.

## Native executables (ship slice)

`sh scripts/release/build-native.sh <dir>` (with `VERSION` set) builds the session runtime's `morndo-sessiond`,
`morndo-keeper` and `morndo-session` for this platform: `cargo build --release --locked -p sessions` with
`MORNDO_VERSION`, path remapping for the workspace and the cargo home, and `SOURCE_DATE_EPOCH` from the commit. The
release workflow passes that folder to `main.ts stage --native <dir>`, which puts every executable file in it into `bin/`
at 0555, listed in `files.json` like any file, and runs each with `--version` before the pack.
`MORNDO_REPEATABLE_BUILD=1 npx vitest run --project=units scripts/release/repeatable-build.test.ts` builds one commit
twice in two folders and compares the hashes.
