# Morndo hub

The principal's own server for the web endpoint ([ADR-0004](../../docs/adr/0004-principal-web-endpoint.md)). It listens on 127.0.0.1 only, serves the built web app, and in increment 1 shows the terminal panes of the machine read-only.

## Run it

Needs Node 24 LTS (`.nvmrc`) and tmux.

```sh
npm install
npm run build                      # builds apps/web into apps/web/build
MORNDO_ORIGIN=https://<your-host> node apps/hub/src/main.ts serve
```

To reach it from your phone without a public tunnel, publish the port inside your private network, for example with Tailscale Serve: `tailscale serve --bg --https=8443 http://127.0.0.1:8790`. Then set `MORNDO_ORIGIN` to exactly the URL the browser opens, and `MORNDO_REQUIRE_PROXY_IDENTITY=1` plus `MORNDO_PRINCIPAL_LOGIN=<your tailnet login>`, so requests the proxy didn't vouch for are refused (it sets no identity for tagged devices).

## Pair a device

```sh
node apps/hub/src/main.ts pair     # a one-time QR, valid 10 minutes, for one device
node apps/hub/src/main.ts devices  # what is paired
node apps/hub/src/main.ts revoke <id>
node apps/hub/src/main.ts audit
```

Scan the QR with the phone's camera. The app shows the hub identity: compare it with the terminal, then create a passkey (Face ID, Touch ID or the device PIN). At most 6 devices are active at once.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `MORNDO_ORIGIN` | `http://localhost:8790` | The exact origin the browser uses. Must be https, except localhost. Passkeys are bound to its host name. |
| `MORNDO_PORT` | `8790` | Local port (127.0.0.1 only). |
| `MORNDO_HOME` | `~/.local/share/morndo` | Database and the hub identity key (mode 0600). |
| `MORNDO_REQUIRE_PROXY_IDENTITY` | off | Refuse requests without the proxy's `Tailscale-User-Login` header. |
| `MORNDO_PRINCIPAL_LOGIN` | none | If set, that header must equal it. |
| `MORNDO_TMUX_SOCKET` | default server | `tmux -L <name>`. |
| `MORNDO_TMUX_SESSION` | all sessions | Show only this session's panes. |
| `MORNDO_CLAUDE_DIR` | `~/.claude` (off with a private tmux socket) | Where Claude Code keeps sessions and transcripts, for the conversations. `off` disables them. |
| `MORNDO_VNC` | off | `host:port` of the VNC server the hub connects to for the desktop view, with or without `MORNDO_FLEET_SOCKET` (design, section 16.1). Off unless set. Leave it unset on a control plane apart from its nodes. |
| `MORNDO_VNC_PASSWORD_FILE` | `~/.vnc/passwd` | The VNC password file, read when `MORNDO_VNC` is set. |
| `MORNDO_FLEET_SOCKET` | unset | The fleet service's client socket (`apps/fleet`), an absolute path. When set, the hub reaches every node's tmux and transcripts through the fleet, and `MORNDO_TMUX_SOCKET`, `MORNDO_TMUX_SESSION` and `MORNDO_CLAUDE_DIR` don't apply; the desktop view is the one `MORNDO_VNC` names, as without it, and when the fleet can't be reached every worker shows as not online, under a "Fleet unavailable" banner (the hub starts even if the fleet is down). A worker of a node that doesn't answer gets an offline marker, and an uncertain send offers "Check again". When unset, it uses this machine's tmux and `~/.claude` as before (design, section 10). |
| `MORNDO_MANAGER_QUEUE` | on when `MORNDO_FLEET_SOCKET` is set | The only switch for the manager's answers and commands. On, they go through the fleet's delivery queue, the one queue for them. The manager's inbox on disk and its switch `MORNDO_MANAGER_INBOX` are gone, and the hub no longer reads that setting. [ADR-0014](../../docs/adr/0014-fleet-clients-delivery-queue-and-lane-events.md) supersedes ADR-0010 and keeps its rules. An answer counts as given once queued. Its card says "Queued, it will be delivered", then "Delivered", or "May have been delivered" when it was typed and never seen taken (it is never typed again, and the ask doesn't open again). An answer given up (expired, cancelled, or its lane gone) reached no one: its card says "Not delivered", and the ask opens again. A command to a busy manager waits up to 24 hours, its card saying why it waits, and can be cancelled. `off` or `0` types to the manager directly (`pane.send`). A delivery still queued is cancelled first, and a delivery's id is the key a direct send uses, so nothing is typed twice. Without a fleet the hub always types directly. A delivery to a tmux lane is typed directly either way. A delivery to a session lane is `session.send` as the principal. |
| `MORNDO_MACHINE_TAGS` | empty | Extra machine notices in Claude transcripts, for example `[orchard-report],[gate-check]`. Each name is bracketed and uses 1–32 lowercase letters, digits, hyphens or underscores, starting with a letter or digit. Invalid values stop startup. |
| `MORNDO_OFFICE_NAME` | host name | The workspace name the desktop app shows. |
| `MORNDO_POOL_USAGE` | off | The pool's usage file, JSON Lines, read-only; only name, email, org, plan and tier are read (ADR-0034: an account's label on Home and in a lane's details). Off unless set: accounts show their name alone. |
| `MORNDO_ENGINE_SESSIONS` | off | Absolute path of the engine-lane registry on this machine (`<pid>.json`, status `busy` or `idle`). Unset, empty, `0` or `off`: the hub does not read them. `serve` refuses a relative path. A lane the hub follows by its transcript stays on its screen. |
| `MORNDO_REPO` | unset | Absolute path of a Morndo checkout on this machine. The board runs `git merge-base --is-ancestor` in it to tell whether a task's merge commit is in every node's build ("merged, not live", ADR-0032 addendum). The hub never fetches: keep the checkout current. Unset, or a commit the checkout lacks: unknown, which holds done. `serve` refuses a relative path. |
| `MORNDO_ENGINE_NODE` | unset | This machine's fleet node name. With `MORNDO_FLEET_SOCKET` set, engine-lane status stays off unless this names the node, so another machine's workers are not marked from this registry. A name still absent two minutes after the hub starts is warned once as not connected. A hub without a fleet treats every worker as local. |
| `MORNDO_CONTROL_PLANE_NODE` | unset | The fleet node name of the node agent that runs beside the hub, on the control plane's own machine. The Updates page shows that machine once, as "This machine", instead of again as a node with a rollback hint. Not `MORNDO_ENGINE_NODE`: that names where the engine lanes run, which can be another machine. If that node is offline, rolled back or above the control plane, the "This machine" row says so. Trimmed and lower-cased (node names are `a-z0-9-`); a name the fleet does not list is warned once in the log. Unset: every node keeps its own row. |
| `MORNDO_ENGINES` | none (no Engines page) | The engine layer's CLI, `engine-layer/bin/engines` (ADR-0013). The Engines page reads and writes the per-role provider settings only through it; its own `ENGINES_CONFIG` and `ENGINES_STATE` pass through. |

### Time zone

The hub uses its set time zone for due dates, Later and briefs. When the setting is missing, blank or unknown, the hub uses
the zone Node reports for its machine (`Intl.DateTimeFormat().resolvedOptions().timeZone`), or UTC if that zone is unavailable.

Run these on the hub's console with the same `MORNDO_HOME` and `TZ` as the running hub.

```sh
morndo time-zone
morndo time-zone Europe/Berlin
morndo time-zone --machine
```

The first command shows the zone and where it comes from. The second sets a named time zone. An unknown name exits with
code 2. The third clears the setting. When running from source, use `node apps/hub/src/main.ts` in place of `morndo`.
The running hub picks up the change on its next read.

## Cockpit

The Mac app reads these routes. They answer from this hub's own records: the office name, the hub's time zone, the lane roster, and how many asks are open. A caller is the device cookie, the same session as `/api`, or the Mac's device token (`Authorization: Bearer`). A bearer does not fall back to a cookie, and it does not need this hub's Origin. A cookie write still does. A read with `x-morndo-background: 1` does not keep either session awake. Errors are the cockpit contract's ApiError (`unauthorized` when the caller is signed out, revoked, or expired; `step_up_required` when a command needs a fresh passkey). `?as=` is refused: the hub has one principal. A route this hub does not serve is 404.

Before anything carries its token, a registration or a code, the Mac asks the hub to prove its identity key: `GET /api/cockpit/identity?nonce=` (16 to 64 random bytes, base64url; no cookie, bearer or Origin; a look, limited like a poll, and served while the hub is updating) answers the key, its Ed25519 signature over `morndo-hub-identity:` and the nonce, and the statement of the TLS keys that key signs for this hub's origin, signed under `morndo-hub-tls-keys:`. Until the hub ends TLS itself the statement lists none (version 0). The Mac pins the key at its first sign-in and stops when another one answers (ADR-0051, addendum).

The Mac signs in through the system sheet at the web app's `/pair/app` (an S256 PKCE challenge, user verification every time). It first registers the sign-in: `POST /api/cockpit/auth/sheet` with the challenge, its state, its name and its install id in the body, no token and no Origin (a page's script is refused with 403), answers `{url: <origin>/pair/app?flow=<id>, expiresAt}`. The registration lives five minutes, says the device cap first (409 `limitReached`), counts as a passkey attempt, and is held while the hub updates. The page's address carries only the flow: `GET /api/pair/app/options?flow=` takes the flow and nothing else, issues one challenge per look and names the Mac and the state, and the first code its passkey approves spends the registration. `POST /api/pair/app/verify` answers JSON whose `callback` is `morndo://auth` with a one-time code bound to the registered challenge, and the page opens it. `POST /api/cockpit/auth/token` exchanges it for the device token; that response is the only place the token appears. The app is its own device (`kind: "app"`), bound to the passkey that approved it, and the devices list names that phone. Its random install id, which is not a secret, is registered with the sheet and sent with the exchange; a later sign-in with the same id replaces that Mac. The device's name is the one the person approved on the sheet. Revoking the phone revokes those Macs and closes their cockpit sockets. A command past the step-up window is refused until `POST /api/cockpit/auth/step-up`, which the web app's `/step-up/app` page finishes. The Mac signs itself out with `POST /api/cockpit/auth/sign-out` and its bearer (a cookie is refused, and a phone's secret offered as a bearer too): its app device is revoked as the devices list revokes it, the journal first, so its cockpit and relay sockets close 4401 and it leaves the active devices; a session that already ended answers `{ok: true}` again.

| Method | Path | What |
|---|---|---|
| GET | `/api/cockpit/workspace` | office name, time zone, the dev module, the owner |
| GET | `/api/cockpit/sidebar` | one lane per roster lane, except the manager's own window |
| GET | `/api/cockpit/lanes/{id}` | that lane; a session lane names its session, and a tmux lane has none |
| GET | `/api/cockpit/brief` | how many asks wait; no decisions |
| GET | `/api/cockpit/decisions` | an empty queue |
| GET | `/api/cockpit/decisions/{id}` | 404 |
| GET | `/api/cockpit/models` | an empty list |
| GET | `/api/cockpit/skills` | an empty list |
| GET | `/api/cockpit/threads/manager`, `/api/cockpit/threads/general` | Owner-only Manager window chat, with optional cursor and limit. |
| WS | `/api/cockpit/feed?after=` | a reset, then a lane change when the roster changes one the sidebar shows |
| WS | `/api/cockpit/sessions` | the session relay for a lane the roster has. The fleet and the relay carry the principal as `owner`; the workspace's me names them |
| GET | `/api/cockpit/identity?nonce=` | the hub's identity key, its proof over the nonce, and the signed statement of its TLS keys (none yet); no credential, served while updating |
| POST | `/api/cockpit/auth/sheet` | the Mac's registration of its sign-in (no token, no Origin): answers the sheet's page, `/pair/app?flow=<id>` |
| POST | `/api/cockpit/auth/sign-out` | the Mac's own sign-out (bearer only): revokes its app device, closes its sockets 4401, answers `{ok: true}`, again for an ended session |
| POST | `/api/cockpit/actions` | `lane.file`, `lane.act` and `lane.undoFile` go to the session host and answer a CommandResult. Every other command is refused, and nothing is done |

### Session lanes (ADR-0046)

With `MORNDO_FLEET_SOCKET` set, the roster lists each node's session lanes beside its tmux lanes: live sessions, and the ones that ended, which stay (exited, and restartable) until they are removed. The hub follows each live lane on one long-lived fleet stream: a running lane reads working, and an open action sets it waiting for you. Each open action is an ask on the board, answered with the session's own kind of answer (Allow or Deny, Approve or Reject, or the first question's choices). An ask of several questions is answered in the lane: the board's answer covers only the question it shows, and the session refuses it. A board answer counts once the session takes it, and a refused one leaves the ask open. A delivery to a session lane is `session.send`; one the node may have made is in doubt, never refused. The hub starts without the fleet and serves session lanes once the fleet answers.

The relay speaks the session protocol, one JSON-RPC message per WebSocket text frame. A cookie needs this hub's Origin; the Mac's bearer needs none. A refused upgrade carries `Date`, `cockpit-contract` and an ApiError. Events reach the client as the protocol's envelope (`sessionId`, `seq`, `at`, `event`), `at` being the daemon's own time for the event. A subscribe with `fromSeq` replays from that seq when the hub still holds it, and answers with a snapshot when it does not; subscribing again on one socket ends the earlier subscription. A write the fleet keys carries `relay:<session>:<connection>:<request id>`, so a retry of one request on one connection acts once. Every op that acts needs the step-up `POST /api/cockpit/actions` needs, and terminal input a passkey from the last 5 minutes; a refusal is JSON-RPC error -32052 with `data.code` `step_up_required`. The caller's session is checked on every message and at every ping, every 30 seconds: one that expired, signed out or was revoked closes the socket 4401, and a client that misses a ping is dropped. The socket closes 1012 when a node's session daemon stops answering, so the app takes a fresh snapshot.

Redaction on the relay blanks API-key shapes in every frame: snapshots, history pages, items, actions and the completed item an event carries. A terminal's own bytes (a pty's output and its screen's escape codes, base64) pass as they are. What a session streams in pieces is redacted piece by piece, so a key cut across two streamed pieces reaches the client in those two pieces; the completed item and the snapshot carry it blanked.

## Desktop app (ADR-0006)

From 900px wide the app is a Slack-style client: the manager as a direct message, one channel per agent (sections Working and Idle), Activity for everything that needs you, a Screen tab and side panel for the live terminal, and a composer that types into the agent. Sending needs Face ID or Touch ID from the last 10 minutes; the hub pastes only when no menu is open and the agent's input line is empty, and audits each send by length and hash. Shortcuts: Ctrl+K search, Alt+↑/↓ next agent.

## Phone (ADR-0009)

Under 900px wide the app has three tabs. **Today** (Horizon) says when you are next needed: "N waiting now", or "Nothing needs you until HH:MM" from the earliest deadline on the board, then a timeline where a filled dot needs you and an open one happens without you. **Catch up** goes through the open decisions (blocking first), then one card per agent with something new since you last read it: answer, keep for later, mark read, keep unread or reply, by button or swipe, with Undo for 5 seconds before anything goes. **Agents** is the list and an agent's read-only screen. A push about decisions opens catch-up at a decision card.

## `morndo lanes`

Every lane of every node, for anyone with the fleet's socket. It is a subcommand of the `morndo` console (`node apps/hub/src/main.ts lanes …`). It reaches the fleet over `MORNDO_FLEET_SOCKET`, `~/.local/state/morndo-fleet/fleet.sock` by default, and names itself `lanes` to it. The API it uses is documented, with examples that run as tests, in [`docs/fleet-api.md`](../../docs/fleet-api.md).

| Command | What |
|---|---|
| `morndo lanes [--json]` | every lane: name, node, worker id, window, session status, pid, folder, title |
| `morndo lanes peek <lane \| worker id> [--lines N] [--json]` | its screen's last lines (default 40); `--lines` past a pane on the alternate screen, which keeps no scrollback, adds the end of its session's transcript in front of the screen |
| `morndo lanes send <lane \| worker id> <text \| -> [--json]` | a delivery to the lane (`-` reads the text from stdin as is; `--id` chooses its id). It prints the state and returns, or with `--wait <s>` waits that long for `delivered`. `--direct` types at once (`pane.send`), for a lane without Claude Code; `--id` then names its key. |
| `morndo lanes keys <lane \| worker id> <key…>` | keys by name (`Enter`, `Escape`, `C-c`, `Up`, the digits, …) |
| `morndo lanes start <name> --cwd <dir> [--node <n>] [--role <role> \| --engine <provider:model[@effort]> --reason <why>] [--account <a>] [--resume <session>] [--prompt <text>] [--task <T-12>] [--json]` | a new lane, run by the node's launcher, or on an engine: `--role` asks the node's engine layer what runs that role now, `--engine` names one (with a reason where the node has a default role). It prints what ran and what the resolver passed over first. The prompt is typed once Claude Code can take it. `--json` prints the result, with `waiting: "trust"` when Claude Code asks to trust the folder. `--task` first assigns that task to the new lane on the hub's board (its database in `MORNDO_HOME`), as the console: the lane's first turn then moves it into progress (ADR-0032, D4). An unknown task, a done one, or a box with no hub database is refused (exit 4) before anything starts. |
| `morndo lanes stop <lane \| worker id> [--kill \| --keep-window]` | `/exit`, typed as a delivery is; once the agent has exited, the lane's window is closed, and `--keep-window` leaves it at its shell; `--kill` closes the window, also after an exit that timed out (it takes no `--keep-window`). The node's protected lanes (the manager) are refused. |
| `morndo lanes status <delivery id> [--json]` | a delivery's state; an id without a client's name is read as `lanes:<id>`, as `--id` writes it |
| `morndo lanes events [--json]` | lane events as they happen |
| `morndo lanes brief [--json]` | what an orchestrator must know after a restart or a compaction, in at most 60 lines: each lane's last status and deadline, the stale ones with their stall count, deliveries not yet taken, the day's alerts. As a `SessionStart` hook (matcher `startup\|resume\|clear\|compact`), it is put back into the orchestrator's context each time (ADR-0027). |

| Exit | Meaning |
|---|---|
| 0 | accepted: for `send`, queued, typed, held or delivered; with `--wait`, delivered; for `stop`, stopped |
| 2 | bad arguments |
| 3 | late: with `--wait`, not delivered in time; for `stop`, not seen to stop in its 30 s (`--kill` may follow) |
| 4 | not delivered: given up, uncertain, or refused; for `stop`, refused |
| 5 | in doubt: the fleet was reached and didn't answer. Run it again with the same `--id`: that is safe, and it is never typed twice. Never type the text by hand instead. |
| 69 | the fleet wasn't reached (EX_UNAVAILABLE): nothing was queued |

Options may come after the lane's name. A refusal prints its error code (`no_session`, `node_offline`, `lane_conflict`, …) on stderr.

## Checks

```sh
npm test                           # domain invariants, hub guards, tmux adapter (synthetic panes)
npm run check                      # type checks: domain (no Node types), hub, tests, web
npm run e2e                        # builds, then pairs, watches, signs out, revokes in headless Chromium
npx vitest run --project fleet     # the fleet's drills: real fleet, agents and hub, isolated tmux servers (about 2 min; CI runs the longer soak)
npx vitest run --project fleet test/fleet/api-doc.test.ts   # docs/fleet-api.md: every example against a real fleet
node e2e/fleet-two-node.e2e.ts     # two nodes, one fleet, the hub in fleet mode (after npm run build)
node e2e/phone-shots.ts <folder>   # every phone screen at 390 x 844, light and dark (after npm run build)
npm run e2e:engines                # the Engines page against the real engines CLI, on scratch settings ($ENGINES_BIN)
node e2e/engines-shots.ts <folder> # the Engines page before and after a change, phone and desktop (owner-only images)
```

## Engines (ADR-0013)

`/engines`, from the phone's Devices page (⋯, then this link) or the desktop sidebar: per role, the provider, model and effort of the first choice and each fallback, the reviewer-from-another-provider switch, and what runs now. Saving needs a fresh passkey check like a send; a page whose settings changed elsewhere since it loaded is asked to reload instead of overwriting them.
