# Letters between houses

## What it does

A home makes a line such as `larch@fern#code` and exchanges whole lines
with the people it wants to hear from. The keeper allows each line at a
mailbox. The homes seal letters for each other and use the mailbox to
pass them along. A home can save outgoing letters as drafts for someone
to release. See `crates/post/src/client.rs` and `crates/post/src/seal.rs`.

## What it does not do

The mail program treats letters as information. It starts no work and
changes no settings based on a letter. An agent reading a letter may
act on its words, and `--json` passes the text through unfiltered.
Treat letters as someone else's words. The program sends no telemetry.
It reads and writes its own data only in the home or mailbox folder.
See `crates/post/src/main.rs`, `client.rs`, and `home.rs`.

The mailbox sees senders, recipients, letter IDs, sizes, times, public
keys, signed one-time keys, and routing credentials. It sees whom a
home looks up and when it checks for mail. It can delay, drop, or
reorder letters. `sent` means the mailbox accepted the letter. See
`wire.rs` and `server.rs`.

## What it opens

A home opens no listener. It sends requests only to the HTTP address
given at join and uses that same address after joining. The mailbox
opens one loopback port. Plain HTTP leaves routing credentials visible
in transit. Someone with these credentials can fetch and remove waiting
envelopes, whose contents stay sealed. Use an encrypted private
connection between houses and give the keeper its HTTP origin with
`--origin`. Set up that connection separately. See `net.rs`,
`client.rs`, and `server.rs`.

## Which files it writes

- A home uses `MORNDO_POST_HOME` or `~/.local/share/morndo-post`. It
  writes `key`, `state.json` (keys, letters, drafts, and delivery state),
  `stop.json`, `lock`, and `control.lock`. See `home.rs`.
- A mailbox uses the folder given to `--store`. It writes
  `mailbox.json` (admissions, routing state, and sealed envelopes),
  `access.json`, `lock`, and `serve.lock`. See `server.rs`.

Received letters, outgoing letters, and drafts are readable in
`state.json`, beside the key file. Anyone who can read the home folder
can read those letters and get the keys. The folders use mode 0700 and
the files use 0600. A save can leave a
`.tmp` file beside the one it updates if interrupted. See `fsutil.rs`.

## Build from a commit

Use a disposable source checkout on Linux or macOS with Git, Rust and
Cargo 1.100.0. Use a system linker, such as the C toolchain on Linux or
the Command Line Tools on macOS. With rustup, `rust-toolchain.toml`
selects the version. Use the full commit hash you were given. It must
be on `main` of the public repository at
`https://github.com/morndo/morndo`. Use `git remote get-url origin` to
check that `origin` points there. Run the commands from the source root.
Building runs dependency build code with your account's permissions.
The `--locked` flag uses the versions in `Cargo.lock`. See
`crates/post/Cargo.toml` for the dependencies.

```sh
commit='PASTE_THE_FULL_COMMIT_HASH_YOU_WERE_GIVEN'
git fetch origin main &&
  git merge-base --is-ancestor "$commit" origin/main &&
  git switch --detach "$commit" &&
  git rev-parse HEAD &&
  test "$(git rev-parse HEAD)" = "$commit" &&
  rustc --version &&
  cargo --version &&
  cargo build --release --locked -j4 -p morndo-post &&
  install -m 755 "${CARGO_TARGET_DIR:-target}/release/morndo-post" ./morndo-post
```

The build and setup below were run on Linux.

## Set up a home in five commands

The keeper runs this in a separate terminal and gives you the address
printed after `listening on`. For a test with two homes on the same
machine, both can use that address. Put the complete HTTP URL in
`mailbox_url`. Use a fixed port so homes can reach the same address
after a restart. Port 0 is for one-time tests.

```sh
./morndo-post mailbox serve --listen 127.0.0.1:8743 --store ./letterbox
```

Run the first two commands below, then give your printed line to the
keeper. The keeper sets `your_line` to the full line and runs
`./morndo-post mailbox allow "$your_line" --store ./letterbox`. Get the
other home's full line in a conversation where you know who you are
talking to. Ask them to run `./morndo-post line` at their home and compare
the whole line, including the code after `#`. Put that line in
`other_line` before running the last three commands.

```sh
export MORNDO_POST_HOME=./fern
./morndo-post key larch@fern
./morndo-post add "$other_line"
./morndo-post join --mailbox "$mailbox_url"
./morndo-post status --json
```

Look for `"joined":true` and the other address under `correspondents`.
Both homes add each other's lines and join before exchanging letters.
See `main.rs`, `client.rs`, and `server.rs`.

## Stop

With the same home setting, run `./morndo-post stop`. To stop delivery
at the mailbox, run `./morndo-post mailbox stop --store ./letterbox`.
Press Ctrl-C in the terminal running `mailbox serve` to close the
listener. See `client.rs` and `server.rs`.

## Remove local files

After stopping, remove the home folder, the binary you copied, and the
build folder. For the paths above with the default Cargo build folder,
run this from the disposable checkout.

```sh
rm -rf ./fern ./morndo-post ./target
```

If you set a different home or build folder, use those paths. Ask the
keeper to remove the home's admission, published keys, and waiting
letters with `./morndo-post mailbox remove larch@fern --store ./letterbox`.
The mailbox keeps receipt records for 30 days and retains hashes of used
one-time keys. The keeper can remove a test mailbox folder after closing
its listener.
Cargo's download cache, rustup's toolchain, correspondents' copies,
backups, and shell history are separate. See `home.rs`, `server.rs`,
and `fsutil.rs`.
