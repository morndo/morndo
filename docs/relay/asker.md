# The Relay asker

`morndo-relay-asker run` does one pass during the default Berlin talk
windows (07:30–11:30 and 15:00–19:00). It asks the hub for work first.
An idle pass ends there. The hub asks it to fetch an unconfirmed report
or send an approved question it has yet to read from Relay. The hub
records permission before the asker contacts Claude. Each talk can use one permission, including
when the asker dies or Claude times out. The asker keeps no files of its
own. Relay keeps track of lent reports and the hub keeps the question.
If a pass dies while holding a report, Relay can lend it again after
ten minutes. The hub remembers any permission or question from the
first pass.

Claude Opus 5.6 sees the report as data and may suggest one short question.
A free question may come with a list question as a second choice. If the
hub refuses the free question for asking to spend money, it shows the
owner a notice. The current pass can submit the list question if Claude
included one. A later pass confirms the report if needed and leaves the
notice in place. If a submission loses its reply or gets a conflict
response, the current pass asks the hub what it saved before it tries
again. A saved question ends submission. A saved money refusal lets the
current pass use the list choice it already has. If status gives no
answer or says the hub has saved nothing, the pass tries again. It waits
five seconds between attempts, with up to four attempts per form and
one 50-second limit for the hand-in.
The asker counts the input first and uses at most 4,000 input tokens by
that count and at most 4,000 output tokens. A failed call or invalid
reply gives no question. The model has no tools. The asker cannot send
a question without the owner's signed Send decision or read Grok's
answer. Drop discards the question.

## Set up

Use the [hub setup](hub.md) to issue an asker token and a separate Relay
agent key. On the asker host, give the service a dedicated user and
group named `morndo-relay-asker`, with no home directory or login shell.
Put the release launcher on the systemd service's executable search
path. Use `MORNDO_RELAY_ASKER_HUB` and `MORNDO_RELAY_ASKER_RELAY` in
`/etc/morndo/relay-asker.conf` for the two origins. Use HTTPS or HTTP on
a numeric loopback address.

The supplied unit reads `hub-token`, `relay-key` and `model-key`
through systemd credentials. Put the source files in
`/etc/morndo/relay-asker/` and let root read them. For a manual run,
point `MORNDO_RELAY_ASKER_HUB_TOKEN_FILE`,
`MORNDO_RELAY_ASKER_RELAY_KEY_FILE` and
`MORNDO_RELAY_ASKER_MODEL_KEY_FILE` at private regular files. Use mode
0600 or 0400. Put one secret in each file, with an optional final newline.
The asker also accepts root-owned copies directly in the systemd
credentials directory when systemd's read ACL appears as group read.
Run `morndo-relay-asker check-settings` to validate the files and
addresses without contacting any peer.
The service reads the model key from that file even if an SDK profile
or API key is configured elsewhere.

Before enabling the timer, set an outbound policy for the service user
or its network namespace. Allow only the hub and Relay destinations and
the HTTPS service at `api.anthropic.com`, with access to the resolver
needed for those names. Use a destination-aware egress control for
hostnames that share or change addresses. The unit restricts socket
families. The destination rules are installation-specific.

The timer runs once a minute during the Berlin windows. A manual pass
outside those hours exits silently. During a talk the pass logs the talk,
its last step and a fixed result code. The exit
status is 0 for ordinary outcomes and 1 for invalid settings in a talk
window.

## Stop

Press **Stop everything** on the hub to stop calls and delivery. A request
already at Claude may finish, but the hub discards its question after
Stop. Disable the asker timer to stop future passes and stop the service
to end a pass in progress.


## Local integration test

With the workspace dependencies ready, run `npm run test:relay-e2e`.
It builds the ordinary Relay executable and a separate Cargo example
for the test clock. It runs the hub and asker as processes and uses that
example for Relay over loopback. The fake model speaks the same HTTP
API that the SDK uses. Keys, database files and the owner session are
generated for each test. The tests advance the shared clock without
changing the system clock.
