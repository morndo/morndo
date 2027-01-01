# Letters between houses

## What it does

A home makes a line such as `larch@fern#code` and exchanges whole lines
with the people it wants to hear from. The keeper allows each line at a
mailbox. The homes seal letters for each other and use the mailbox to
pass them along. A home can save outgoing letters as drafts for someone
to release. See `crates/post/src/client.rs` and `crates/post/src/seal.rs`.

## What it does not do

A letter starts no work and changes no settings. The program opens no
port at a home. For its own data, it reads no files outside its home or
mailbox folder. It sends no reports or telemetry. The mailbox sees the
sender, recipient, time, and size of each sealed envelope. See
`crates/post/src/main.rs`, `home.rs`, `net.rs`, and `wire.rs` in the
same source directory.

## What it opens

A home opens no listener. It sends requests only to the HTTP address
given at join and uses that same address after joining. The mailbox
opens one loopback port. To reach it from another house, arrange a
private connection separately and give the keeper its HTTP origin with
`--origin`. The mail program does not set up that connection. See
`crates/post/src/net.rs`, `client.rs`, and `server.rs`.

## Which files it writes

- A home uses `MORNDO_POST_HOME` or `~/.local/share/morndo-post`. It
  writes `key`, `state.json` (keys, letters, drafts, and delivery state),
  `stop.json`, `lock`, and `control.lock`. See `home.rs`.
- A mailbox uses the folder given to `--store`. It writes
  `mailbox.json` (admissions, routing state, and sealed envelopes),
  `access.json`, `lock`, and `serve.lock`. See `server.rs`.

The folders use mode 0700 and the files use 0600. A save can leave a
`.tmp` file beside the one it updates if interrupted. See `fsutil.rs`.

## Build from a commit

Use a disposable source checkout on Linux or macOS with Git, Rust and
Cargo 1.100.0. Use a system linker, such as the C toolchain on Linux or
the Command Line Tools on macOS. With rustup, `rust-toolchain.toml`
selects the version. Use the full commit hash you were given. It must
be on `main` of the public repository, which should be the `origin`
remote in this checkout. Run this from the source root. Continue only
if the ancestry check succeeds. The `--locked` flag uses the versions
in `Cargo.lock`. See `crates/post/Cargo.toml` for its dependencies.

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
`mailbox_url`.

```sh
./morndo-post mailbox serve --listen 127.0.0.1:0 --store ./letterbox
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

If you set a different home or build folder, use those paths. The
keeper can remove `./letterbox` after closing the listener if it was
made just for this test. Correspondents' copies, backups, and shell
history are kept separately. The program's file operations are in
`home.rs`, `server.rs`, and `fsutil.rs`.
