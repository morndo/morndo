# The fleet's client API (version 1)

The fleet service (`morndo-fleet`, [apps/fleet](../apps/fleet/README.md)) is how every client reaches the lanes: the hub, `morndo lanes`, kira, the manager's helpers, and anything you write. This is its reference, version 1. It covers:
- the socket and the version rules;
- every route, and every op you can run through `POST /v1/op`;
- deliveries, lane events and each lane's Run;
- every event on `/v1/events` and every error code;
- the hook relay's bodies and the subscriber contract.

**Every example below runs as a test.** `test/fleet/api-doc.test.ts` sends each request to a real fleet with a real node agent, whose lanes stand in for Claude Code, and compares the answer. A change that breaks an example fails CI. For TypeScript there is a client, `@morndo/fleet-client` (`packages/fleet-client`).

The design behind it: [fleet clients](design/fleet-clients/README.md) and [fleet core](design/fleet-core/README.md).

**Contents:**
1. The socket
2. Versions
3. Clients name themselves
4. How to read the examples
5. Nodes, lanes and alerts
6. Deliveries
7. Lane events
8. Ops (`POST /v1/op`)
8.1 Session lanes
9. Events (`WS /v1/events`)
10. Errors
11. The hook relay and its bodies
12. Files
13. The subscriber contract
14. Alerts
15. Sources

## 1. The socket

- **Transport.** The API is HTTP/1.1 and one WebSocket over a Unix socket: `~/.local/state/morndo-fleet/fleet.sock` by default (the fleet's `socketPath`). Nothing listens on the network.
- **Access.** The socket has mode 0600, in a directory of mode 0700 that belongs to the fleet's user, and that directory is the only access control. On the owner socket, any process of that user can call every route. Client names (§3) are labels for the audit, not credentials. The worker socket, below, narrows that.
- **Worker socket.** `workerSocket.path` (default `fleet-worker.sock` beside `socketPath`, mode 0600, the same directory rules) is a socket for callers that reach the fleet through a forward. It serves the same routes. The socket that accepted the connection chooses the scope; the owner socket is unchanged.
- **Worker settings,** all under `workerSocket`. `path`: absolute, and different from `socketPath`. `protectedLanes`: lane names added to the sticky lanes and `laneEvents.deliverTo` (those stay protected; the file cannot remove one). `startNodes`: nodes a worker-scope call may write on, and whose files it may read (default none, until the owner names them, for example `pc` and `edge`).
- **What the worker socket allows.** Every GET route, and `WS /v1/events`, except `GET /v1/files/<node>/…` for a node outside `startNodes` or a path of a protected lane. `inventory.get` and `op.status` on any node. `pane.capture` and `pane.frame` of a known pane that is not protected, on any node. `pane.captureMany` keeps only the worker IDs whose pane is known and not protected, and drops the rest before the op is sent; an empty list is still sent. `file.stat`, `file.get` and `worktree.list` only on a node in `startNodes`. `pane.send` and `pane.keys` only when the request names a pane, every named pane is known and not protected, and every named node is in `startNodes` (the lane, the worker ID, `args.workerId`, `args.expect.window`, and the target's node). `POST /v1/deliveries` and its cancel, only for a known lane on a node in `startNodes` that is not protected, named or through its worker ID. `lane.start`, `worktree.add` and `file.put` only on a node in `startNodes`, and `lane.start` not under a protected name. `lane.stop` when the name is not protected and the node it is sent to is in `startNodes`. `job.cancel`, under the same token and job-mirror gates as the owner socket.
- **What the worker socket refuses.** A write or a delivery for a protected lane, a lane outside `startNodes`, an unknown pane, or a request that names no pane. A peek of a protected or unknown pane. `transcript.size`, `transcript.read` and `transcript.locate`. `job.noticeResult`. `job.notice`, `memory.sync`, `connections.priority`, `connections.role`, `connections.revoke`, `connections.narrow` and `update.apply`. `POST /v1/nodes/<name>/revoke`. `POST /v1/rollout/committed`, `halt` and `resume`, before any authority check. `GET /v1/files/<node>/…` for a node outside `startNodes`, or for a protected lane's session files, project directory or working directory. A refused op is HTTP 200 `{ ok: false, error: { code: "not_allowed", executed: "no" }, store: null, storeSeq: null }`; a refused delivery is HTTP 200 `{ ok: false, error }` of that same `not_allowed`; revoke, the rollout writes and that files read are 403 `{ error: "not_allowed", message }`. Nothing is sent to a node for a refusal.
- **A protected lane's words.** Inventory results, the events stream and the run, lane-watch and lane-event lists show a protected lane without its topic, last prompt, title or session (runs and lane events of a protected lane are left out). A delivery to a protected lane, in the list, by id and in the events, shows no session and no stashed draft; the `draft_stashed` alert of one shows no copy path or length; and the usage events of one are left out. A pane seen under a protected name stays protected after a rename for as long as the fleet remembers it (it restarts with the lane registry's rows). File reads refuse a protected lane's session files, its project directory and its working directory on a start node.
- **Reaching it from another machine.** [The worker socket and reaching it from another machine](fleet-worker-socket.md): a key bound to one command, and the local socket that uses it.
- **Audit.** A side effect the worker socket permits is audited with actor `worker` (the owner socket stays `client`). Each refusal is one row: actor `worker`, action `refused`, the node when the request names one, and `{ what, reason, client }` — `what` is `op.<name>`, `delivery.post`, `delivery.cancel`, `node.revoke`, `files` or `rollout.<committed|halt|resume>`. The row never holds the caller's text, keystrokes or arguments.
- **Bodies.** Requests send JSON (`content-type: application/json`), at most 1 MiB. Answers are JSON with `cache-control: no-store`; a file (§12) is the one exception.
- **Path segments.** Each segment of a path is URL-encoded on its own, so a lane name or a file path that holds `/` stays one segment (`%2F`).
- **From a shell:** `curl --unix-socket ~/.local/state/morndo-fleet/fleet.sock http://fleet/v1/caps`. The host name is ignored.

```example caps
GET /v1/caps
---
200
content-type: application/json

{ "api": [1], "stickyLanes": ["manager"] }
```

- `api` lists the versions this fleet serves.
- `stickyLanes` lists the lane names that deliveries follow across a restart (§6.1). They come from the fleet's config.

## 2. Versions

- **Paths.** Every route is under `/v<N>/`. A fleet serves its current version and the one before it (`api`), so a client one version behind keeps working through an upgrade.
- **What a version may gain.** Within a version, the fleet may add fields to answers, routes, ops, event types (`t`), alert kinds, lane events and error codes. A client ignores fields, events and alert kinds it doesn't know.
- **An unknown error code.** A client reads it as `internal` with `executed: "maybe"`: it may have run, so it is never retried on a guess.
- **What takes a new version:** removing or renaming anything, or changing what a field means.
- **A version the fleet doesn't serve** is answered 404, with the versions it does serve. A WebSocket to one is refused with 404 too.

```example unsupported-version
GET /v2/caps
---
404

{ "error": "unsupported_api", "api": [1] }
```

## 3. Clients name themselves

- **The header.** Every request names its client in `x-morndo-client`: 1 to 16 lower-case letters `a`–`z`, such as `hub`, `lanes`, `kira` or `fleet`. Anything else (a missing header, upper case, digits, more than 16 letters) is recorded as `unknown`, and the request is served all the same.
- **Namespaces.** A client namespaces its delivery ids and operation keys with the same name and a colon, such as `kira:tap:123`. The fleet never checks that a name is honest (§1).
- **The audit.** For every side effect, the fleet's audit records the client that asked, its target and its outcome. That covers every delivery, every keyed op (`pane.send`, `file.put`, `lane.start`, `lane.stop`, `worktree.add`, `memory.sync`) and every `pane.keys`. It never records the text typed, the keys pressed or a file's bytes.

```example client-name-unknown
GET /v1/lanes/w1
x-morndo-client: Kira-2
---
200

{ "name": "w1", "node": "n1", "workerId": "{{workerId:w1}}", "conflict": false }
```

## 4. How to read the examples

**The format.** Each example is a fenced block whose first line is `example <name>`. It holds the request, then a line `---`, then the answer:
- **The request:** `METHOD path` for the socket, or `METHOD http://127.0.0.1:8787/…` for the node's hook relay (§11). Then header lines, a blank line, and the body.
- **The answer:** the status, then header lines, then a blank line and the body. Only the headers listed are checked.

A word after the name changes how the block reads:
- `poll`: the answer comes once the fleet has acted, a delivery confirmed say. The request is repeated until the answer matches, for up to 20 s.
- `events`: messages the fleet sent on a `/v1/events` subscription that was opened before anything else, in this order. Other messages may come between them.
- `subscriber`: a request the fleet made to a hook subscriber (§13).

**Placeholders.** These stand for values that change from run to run. They are written as JSON strings but match values of their kind:

| Placeholder | Matches |
|---|---|
| `"{{any}}"` | anything |
| `"{{string}}"` | any string |
| `"{{number}}"` | any number |
| `"{{time}}"` | a time in milliseconds since the epoch, within two days of now |
| `"{{uuid}}"` | a UUID |
| `"{{workerId}}"` | a worker id, `<node>.<server>.<pane>` |
| `"{{kind?}}"` | as `{{kind}}`, or the field is absent |
| `"{{kind:name}}"` | as `{{kind}}`, and the same value wherever `name` comes again, in answers and in later requests; in a path, `{{uri:name}}` is that value URL-encoded |
| `["{{unordered}}", …]` | the items that follow, in any order |

Any other value matches only itself. An answer may hold no field that its example doesn't name.

**The setup.** The examples run against one node, `n1`, with these lanes:
- `manager` and `w1`: Claude Code, idle;
- `sh1`: a shell;
- two windows that are both named `dup`.

`n2` and `n3` are nodes that have joined and are offline. On `n1` there are also a file `notes/hello.txt` holding `hello`, a git repository `repos/r1`, and two empty folders for new lanes. Where an example needs `w1` in another state (a menu open, a turn running), the text before it says so.

## 5. Nodes, lanes and alerts

| Route | Answer |
|---|---|
| `GET /v1/caps` | `{ api, stickyLanes }` (§1) |
| `GET /v1/nodes` | every node not revoked, by name: `{ name, status, health, agent }[]` |
| `POST /v1/nodes/<name>/revoke` | `{ ok: true, revoked }`: the node is cut off now and for good |
| `GET /v1/lanes` | every lane name, by name: `{ name, node, workerId, conflict }[]` |
| `GET /v1/lanes/<name>` | one lane, or 404 `{ error: "no_such_lane" }` |
| `GET /v1/alerts` | the latest alerts, oldest first (§14) |
| `POST /v1/op` | an op on a node (§8) |
| `GET /v1/files/<node>/<ref or path>` | a file's bytes (§12) |
| `POST /v1/deliveries`, `GET /v1/deliveries/<id>`, `GET /v1/deliveries?lane=&state=` (the newest 1000 of the last 7 days), `POST /v1/deliveries/<id>/cancel` | deliveries (§6) |
| `GET /v1/lane-events?since=<seq>` | lane events (§7) |
| `GET /v1/lane-watch` | each lane's last turn and its deadline (§7.1) |
| `GET /v1/runs` | what each lane is doing now (§7.2) |
| `GET /v1/rollout`, `POST /v1/rollout/committed`, `POST /v1/rollout/halt`, `POST /v1/rollout/resume` | the Rollout the fleet carries: one Version for every machine (§5.4) |
| `WS /v1/events` | the fleet's events (§9) |
| `WS /v1/sessions` | one session's snapshot and events (§8.1). Closed on the worker socket |

### 5.1 Nodes

**Fields:**
- `status` is `online`, `stale` (a missed ping) or `offline`.
- `health` is the node's latest report: memory, load, disk, the clock, the depth of its hook spool. It is null until the node has sent one.
- `agent` is the version its agent last reported.
- `commit` is the commit its agent runs, from its live connection: null while the node is offline, or for an agent that does not report one.
- `proto` is the protocol versions its agent offered on its live connection, and while it is offline the ones its last hello named (null for a node that never connected): an offline node still speaks those, so the control plane's skew gate counts them (RL11). A joined node with null holds the control plane's apply as unknown. Revoking the node is how the owner lets a Release past one that will never come back.
- `update` is the node's last update report (§5.4): `{ state, version, target?, reason?, failedCheck? }`, with `state` one of `current`, `staged`, `waiting`, `applying`, `rolled_back`, `rollback_failed`. Null before any.

```example nodes
GET /v1/nodes
---
200

[
  { "name": "n1", "status": "online", "health": "{{any}}", "agent": "{{string}}", "commit": "{{any}}", "proto": [1], "update": null },
  { "name": "n2", "status": "offline", "health": null, "agent": "{{any}}", "commit": null, "proto": null, "update": null },
  { "name": "n3", "status": "offline", "health": null, "agent": "{{any}}", "commit": null, "proto": null, "update": null }
]
```

**Revoking a node** closes its connection (code 4403) and drops its lanes. It never connects again; joining again takes a new join code. `revoked` is false for a node that was already revoked.

```example revoke
POST /v1/nodes/n3/revoke
x-morndo-client: lanes
---
200

{ "ok": true, "revoked": true }
```

### 5.2 Lanes

A lane is a tmux window with one pane, in a tmux session the node watches (its own, and any its policy adds with `alsoWatch`), and its name is its window's name. Names are unique across the fleet:
- A name belongs to the node that reported it first.
- When two windows claim one name, on two nodes or on one, the name is in conflict (`conflict: true`, and `workerId: null` while two windows of its owner claim it) and nothing is routed by it. Each window can still be reached by its worker id.

```example lanes
GET /v1/lanes
---
200

[
  { "name": "dup", "node": "n1", "workerId": null, "conflict": true },
  { "name": "manager", "node": "n1", "workerId": "{{workerId:manager}}", "conflict": false },
  { "name": "sh1", "node": "n1", "workerId": "{{workerId:sh1}}", "conflict": false },
  { "name": "w1", "node": "n1", "workerId": "{{workerId:w1}}", "conflict": false }
]
```

```example lane-one
GET /v1/lanes/w1
---
200

{ "name": "w1", "node": "n1", "workerId": "{{workerId:w1}}", "conflict": false }
```

```example lane-none
GET /v1/lanes/nobody
---
404

{ "error": "no_such_lane" }
```

A lane's session status (`busy`, `idle`, `waiting`, `shell`), its process and its folder are in its node's inventory (`inventory.get`, §8).

### 5.3 Alerts

The fleet keeps the latest 500 security alerts and the latest 500 others, and serves both oldest first. §14 lists the kinds.

```example alerts
GET /v1/alerts
---
200

[
  { "id": "{{number}}", "at": "{{time}}", "node": "n1", "kind": "lane_conflict",
    "detail": { "name": "dup", "claims": ["{{unordered}}", { "node": "n1", "workerId": "{{workerId}}" }, { "node": "n1", "workerId": "{{workerId}}" }] } }
]
```

### 5.4 The Rollout

The fleet carries one Rollout: the Version its control plane runs, for every machine to take (`docs/design/updates/README.md` §7). `GET /v1/rollout` says what the fleet itself runs and where the Rollout stands:

```example rollout
GET /v1/rollout
---
200

{ "controlPlane": { "version": "{{string:cp}}", "commit": "{{string}}" }, "rollout": null, "aboveControlPlane": [], "nodesAhead": [] }
```

- `controlPlane` is the fleet's own build: the Version and the commit of the tree it runs.
- `rollout` is the Rollout nodes follow: the highest Version at or below the control plane's own that the fleet holds a Rollout of, or null. `aboveControlPlane` lists the halted Rollouts above it, highest first: what the control plane rolled back from. They never stand for the Rollout (no node runs above its control plane, RL11) and stay until resumed. `nodesAhead` names the nodes whose updater says they run above the control plane's Version: after the control plane rolls back, the nodes that had taken the Version it left stay on it. Nothing moves them by itself: the fleet refuses every `update.apply` to such a node (`not_allowed`), and their own ticks take nothing lower, so they wait until the control plane catches up or the owner rolls each back on it by hand (`morndo update --rollback`). The control plane's own rollback, the principal's included, halts the Version it left (its updater announces the attempt first). `controlPlaneCommittedAt` is when the control plane committed to it and `soakMinutes` (0–10080, 30 by default) how long it runs it before a node may take it; `halted`, `haltedBy`, `haltReason` and `haltedAt` say when a machine or the owner stopped it.

**Who may move a Rollout.** The socket is the user's, and a lane runs as that user too, so the fleet takes a commit or a halt only from the control plane's updater, and a resume or an `update.apply` only from the principal with a fresh step-up through the hub. The principal's two carry the hub's signed assertion, `x-morndo-principal` (below); the fleet checks it under the hub's public key, which comes from its config (`principalKey`) when one is pinned and otherwise from the hub's own `identity.pub` (`$MORNDO_HOME`/`~/.local/share/morndo`, rewritten at each hub start), read afresh at each check; with neither to read it refuses them as before: 403 `not_allowed` here, `not_allowed` for the op (§8). The updater's two stay closed on their routes: it commits by writing its state file (below), and a halt comes where a rollback does, by the two internal paths: a node's own `health` (below), and, for the control plane itself, its updater's state file (`~/.local/state/morndo-update/state.json`, read once a second like `hold.json`).

**The principal's proof.** The hub signs one assertion per request — what it asks for (`rollout.resume` with a Version, or `update.apply` with a Version and a node), until when (`exp`), and a nonce — and sends it as `x-morndo-principal: <base64url payload>.<base64url signature>`, the signature Ed25519 over `"morndo-principal:"` plus the payload's exact bytes as sent. The fleet verifies under the key it holds for the hub (above) and accepts only when every check passes: a good signature; `exp` in the future and at most 60 s ahead of the fleet's own clock; the ask equal to the request's — op, Version, and node, so a proof for one machine or one Version opens no other's door; and a nonce it has not seen, kept until its `exp` and spent on use (at most 10,000 at once; when that many are still live the fleet refuses new ones rather than forget one). Any miss, and a missing header, is the same as no proof: refused, nothing moved.

**What the proof does not stop (same user).** The proof keeps a lane's stray call from moving a Rollout; it is not a boundary against a process of the user itself, which every Morndo service already trusts (ADR-0004's limit, the updates design's same-user threat model). That process can read the hub's identity key (`0600`, the user's) and sign a fresh proof, or write the key file and the fleet's config. So the fleet does not pin the key by default: it reads the hub's `identity.pub` in the hub's data directory (`0700`), and a pinned `principalKey` changes nothing for that process. The nonces are the fleet process's memory: a restart forgets them, so a header seen in the 30 s before a restart could be sent once more after it. Only the user's own process can see one, since the header travels only over this `0600` socket, and it reaches only the same ask: the same resume, or the same `update.apply`, which the node's own gates still judge.

**Committing.** The route is closed with the others: the control plane's updater commits by writing its state file (`~/.local/state/morndo-update/state.json`, read once a second like `hold.json`). A `current` record of the fleet's own running Version is the commit — `soakMinutes` rides the record (0–10080, the domain's 30 by default) and the soak starts at the record's own `at`, so a fleet that reads the same record again, after a restart among them, does not restart the soak and announces nothing anew; a `current` record of any other Version commits nothing. The control plane commits only the Version it runs itself. A Version is a Release's: SemVer without build metadata (`0.4.2`, not `0.4.2+x`), and a Rollout is found by precedence, so no spelling steps around a halt.

```example rollout-committed
POST /v1/rollout/committed
x-morndo-client: kira
content-type: application/json

{ "version": "{{string:cp}}", "soakMinutes": 30 }
---
403

{ "error": "not_allowed", "message": "{{string}}" }
```

**Halting and resuming.** `POST /v1/rollout/halt` takes `{ version, machine, reason }`: no machine takes that Version again until `POST /v1/rollout/resume` with `{ version }` clears the halt (409 `not_halted` when nothing is halted). A halt is idempotent — one `rollout_halted` alert (§14), however often it is asked — and it outlives a fleet restart. A Version the control plane never committed is halted too, with `controlPlaneCommittedAt` null: the control plane's own rollback comes before its commit. A later commit of a halted Version keeps the halt; only a resume (or a newer Release) lifts it. `GET /v1/rollout` answers while the fleet is held; the three writes are refused with 503 `updating` then. Each write's audit row names its client (`x-morndo-client`).

```example rollout-halt
POST /v1/rollout/halt
x-morndo-client: kira
content-type: application/json

{ "version": "{{string:cp}}", "machine": "n1", "reason": "a check failed on n1" }
---
403

{ "error": "not_allowed", "message": "{{string}}" }
```

```example rollout-resume
POST /v1/rollout/resume
x-morndo-client: kira
content-type: application/json

{ "version": "{{string:cp}}" }
---
403

{ "error": "not_allowed", "message": "{{string}}" }
```

**Attempt ids.** The fleet issues the id every rollback is reported under: a node gets one with what it may follow (`welcome.offer`, and `offer` on each `rollout` message: the committed, unhalted Rollout, and the id for it) and with each `update.apply` forwarded to it (the fleet sets `args.attempt`, replacing a caller's). Each is 16 random bytes, base64url, one per machine and Version until it is spent. The control plane's own updater announces its own random id in its `applying` record. A node that reports `rolled_back` or `rollback_failed` in its `health` halts the Rollout of the Version it was leaving (its `target`), with one alert (§14), only under an id the fleet issued that machine for that Version and has not spent, and only when the report is plausible: the target newer than the Version the machine ran (`version`) and, for a node, not above the control plane's (RL11). The id is spent only then, so a report ignored for another reason uses up nothing, and a forged, foreign or spent id halts nothing: it is alerted with `detail.ignored` saying why, folded per machine into at most one alert a day (`detail.count`: how many came since the last one; `ignored`: the last reason), so a node sending forged ids cannot flood the owner. The repeats of an accepted report (its id spent by that machine: the health repeats until it updates again) raise nothing; the accepted report raises its one alert. Issued ids are kept 30 days (spent ones from when they were spent, others from when they were issued), the newest offer of each machine and Version always. The control plane's own rollback, from its updater's state file, halts as the machine `control-plane`, above its Version too. That file can be written by any process of the user on the control plane: a residual the design accepts (ADR-0004, same-user trust; the control plane runs no work lanes, and its fleet policy refuses `lane.start`). For the same reason the id the control plane's `applying` record announces is first-writer-wins: a same-user process that writes an `applying` record first registers its id instead. While the fleet holds new work for its own update these routes answer 503 `updating` (§10).

## 6. Deliveries

A delivery is a message for one lane running Claude Code. It is queued on the lane's node, typed into the lane once, when the lane can take it, and confirmed from the lane's own conversation. It is how anything reaches the manager, and how a client says something to a Claude Code lane without racing the owner's typing or a menu. A lane with no Claude Code (a shell, an engine) is typed into directly instead, with `pane.send` and `pane.keys` (§8).

### 6.1 Sending one

`POST /v1/deliveries` takes `{ id, lane | workerId, text, ttlMs? }`:

- **`id`.** Chosen by the client, namespaced (`kira:…`), at most 200 characters, never ending in `#<digits>` (kept for the node's retype key). It is the delivery's idempotency:
  - The same id with the same target and text is the same delivery. Sending it again answers its current state and queues nothing.
  - The same id with another target or text is refused with `id_conflict`.
  - The node types the delivery under this id as an operation key, so a crash while typing never types it twice.
- **`lane`, a sticky name.** The fleet's `stickyLanes` (`GET /v1/caps`; default `["manager"]`) follow the name wherever its node runs it:
  - after a restart in a new pane and a new session, the new one gets the delivery;
  - while no window has the name, the delivery goes to the node that last had it and waits there (`no_pane`).
- **`lane`, any other name.** The delivery is bound to the session that lane has when it is queued. If another session takes the name, the delivery is given up (`gone`) and never typed into the other conversation.
- **`workerId`.** Bound to that pane: when the pane is gone, so is the delivery.
- **`text`.** At most 100,000 characters ([ADR-0033](adr/0033-long-messages.md)). Over 8000 it is typed only on a node whose agent said it takes long messages; on any other the answer is `unknown_op` and nothing is sent.
- **`ttlMs`.** How long it may wait, at most 7 days. The default is 24 hours, turned into `notAfter` on the node's clock when stored, so the clocks of client and node never need to agree.
- **Only a lane with a live Claude Code session takes deliveries,** whatever the session's `status` (`busy`, `idle`, `waiting`, or `shell`: a shell command running under it).
  - A pane with no live session (no session file, or its process gone) makes the delivery wait (`no_session`) when the lane is sticky, or when the pane's process started in the last 2 minutes (Claude Code still starting).
  - Any other such pane refuses it with `no_session`.

A delivery answered `queued` is stored on its node and synced to the disk: the sender may stop retrying. A refusal queued nothing. It is answered 200 `{ ok: false, error }`, as `/v1/op` answers an op's refusal (§10). Only a body that doesn't fit the route is 400, in the same `{ ok: false, error }` shape (`bad_args`). While the node is offline, a new delivery is refused with `node_offline` and is never queued anywhere else.

**No answer: in doubt** (plan/RECONCILIATION.md ruling 49). A request that reached the fleet and got no answer leaves the delivery in doubt: it may be queued. That happens when the connection drops, or the client gives up waiting; `@morndo/fleet-client` then throws `FleetUnavailable` with `reached: true`. A refusal `uncertain` is the same case.
- **What a client does:** it sends the same `id` again. That is safe, since a delivery's id is its idempotency, and the answer is then its current state.
- **What it never does:** it never falls back to typing the text directly, and never tells the owner it wasn't delivered.
- **`morndo lanes`** exits 5 then, and its line names the id to send again. It exits 69 only when the fleet wasn't reached (`reached: false`): nothing was queued.

```example deliver
POST /v1/deliveries
x-morndo-client: kira
content-type: application/json

{ "id": "kira:doc:1", "lane": "w1", "text": "Ship the docs build." }
---
200

{ "ok": true, "delivery": { "id": "kira:doc:1", "node": "n1", "target": { "lane": "w1" }, "state": "queued", "queuedAt": "{{time}}", "notAfter": "{{time}}", "sessionId": "{{uuid:w1-session}}" } }
```

### 6.2 Its state

**The `Delivery` object.** The fleet keeps the latest state of every delivery from the last 7 days, never its text:

| Field | Meaning |
|---|---|
| `id`, `node`, `target` | as sent, and the node it is queued on |
| `state` | below |
| `queuedAt`, `notAfter` | milliseconds on the node's clock |
| `waiting` | `{ reason, since }`, only while `queued`, once a try found the lane not ready |
| `sessionId` | the session it is bound to (a lane name that isn't sticky), or was typed into |
| `typedAt`, `deliveredAt` | milliseconds on the node's clock |
| `why` | for `given_up` |
| `note` | words for a person, such as why it is `uncertain` |
| `stashed` | the lane's draft the node put away so this delivery could go in: `{ at, since, chars, copy }`, the draft unchanged in the box since `since`, stashed at `at`, `chars` long, and the path of its copy on the node. The draft's text never leaves the node. |

**The states:**

| `state` | Meaning |
|---|---|
| `queued` | stored on the node, not yet taken by the lane |
| `typed` | typed, waiting for Claude Code to take it |
| `held` | in Claude Code's own queue: it was typed while a turn was running |
| `delivered` | in the conversation, at `deliveredAt` |
| `uncertain` | typed, and seen neither taken nor back in the input box before `notAfter`: it may or may not have reached the lane. It is never typed again. |
| `given_up` | `why`: `expired` (never typed before `notAfter`), `cancelled`, `gone` (its pane or its bound session is gone), or `refused` (a definite refusal, such as `too_large`) |

**Why a queued delivery waits** (`waiting.reason`):

| `reason` | Meaning |
|---|---|
| `menu_open` | a menu is on the screen |
| `draft_present` | the owner's own text is in the input box |
| `no_input_box` | no input box on the screen |
| `busy` | another typist holds the pane's lock |
| `no_pane` | no window has the name (a sticky lane mid-restart) |
| `no_session` | Claude Code isn't running there yet |
| `earlier` | an earlier delivery to the same lane goes first: one still queued, or one typed or held and waiting for its receipt, for at most 60 s |
| `unavailable` | the node couldn't read or type the pane just now (tmux didn't answer, a capture failed); it tries again |

**How the node types and confirms it.**
- **One at a time per lane,** in the order queued. A try comes at once, on every change the node sees, and at least every 5 seconds. A delivery typed or held and waiting for its receipt holds the next one back for at most 60 s; then the next one types.
- **The checks of `pane.send`,** each time: never over a menu or a draft, never past the pane's lock.
- **A draft in the way, on the orchestrator.** On a lane of the node's `draftStash.lanes` (default `["manager"]`), a draft that has held a delivery and stayed the same for `draftStash.afterMin` minutes (default 60) is saved to a file on the node, then stashed with Claude Code's `Ctrl+S`, which keeps pasted content too. Then the queued deliveries go in, in order, and the first carries `stashed`. Claude Code puts a stashed draft back in the box once a message is submitted (seen with 2.1.303; `Ctrl+S` in an empty box also brings it back): the same text back is stashed again at once for the next delivery, with no new copy and no new `stashed`, so the draft ends in the box as it was. A draft that changes starts the wait again. If the box still holds text after the key, or the copy can't be saved, the draft is left alone until it changes. No other key is pressed: `Ctrl+C` twice exits Claude Code, and `Esc Esc` in an empty box opens its rewind menu. On every other lane a draft holds its deliveries.
- **A line that stays in the box after Enter** gets Enter again, but only while the box still shows exactly that line, and at most twice more.
- **`delivered` comes only from Claude Code's transcript** of the session it was typed into, as a prompt that holds the text. Each receipt confirms one delivery, the earliest still waiting.
- **A slash command that starts a new session** (`/clear`, `/new`) is recorded only in the new session's transcript. Its receipt is the pane's session changing to a new id after the typing.
- **A line Claude Code dropped on an interrupt** is typed once more, under its own key, if the box is clear and the session idle. Otherwise the delivery is `uncertain`. There is never a third typing.

**`stale`** is true while the delivery's node is offline: the fleet's copy may be behind the node's. A delivery still `queued`, `typed` or `held` after 2, 15 and 60 minutes raises a `delivery_waiting` alert each time (§14), except while it waits `earlier`: the one ahead of it alerts for the lane, so a lane held by one draft raises one alert per threshold, not one per message. A delivery that first reports `stashed` raises `draft_stashed`.

```example delivery-delivered poll
GET /v1/deliveries/kira:doc:1
---
200

{ "delivery": { "id": "kira:doc:1", "node": "n1", "target": { "lane": "w1" }, "state": "delivered", "queuedAt": "{{time}}", "notAfter": "{{time}}", "sessionId": "{{uuid:w1-session}}", "typedAt": "{{time}}", "deliveredAt": "{{time}}" }, "stale": false }
```

The same id with the same content again: the same delivery, as it is now.

```example deliver-again
POST /v1/deliveries
x-morndo-client: kira
content-type: application/json

{ "id": "kira:doc:1", "lane": "w1", "text": "Ship the docs build." }
---
200

{ "ok": true, "delivery": { "id": "kira:doc:1", "node": "n1", "target": { "lane": "w1" }, "state": "delivered", "queuedAt": "{{time}}", "notAfter": "{{time}}", "sessionId": "{{uuid:w1-session}}", "typedAt": "{{time}}", "deliveredAt": "{{time}}" } }
```

The same id with other content is refused:

```example deliver-id-conflict
POST /v1/deliveries
x-morndo-client: kira
content-type: application/json

{ "id": "kira:doc:1", "lane": "w1", "text": "Hold the docs build." }
---
200

{ "ok": false, "error": { "code": "id_conflict", "executed": "no", "message": "{{string}}" } }
```

To the manager, a sticky name: no session is bound, and the session it was typed into is known once it is typed.

```example deliver-sticky
POST /v1/deliveries
x-morndo-client: hub
content-type: application/json

{ "id": "hub:doc:2", "lane": "manager", "text": "Answer: ship it." }
---
200

{ "ok": true, "delivery": { "id": "hub:doc:2", "node": "n1", "target": { "lane": "manager" }, "state": "queued", "queuedAt": "{{time}}", "notAfter": "{{time}}" } }
```

```example delivery-sticky-delivered poll
GET /v1/deliveries/hub:doc:2
---
200

{ "delivery": { "id": "hub:doc:2", "node": "n1", "target": { "lane": "manager" }, "state": "delivered", "queuedAt": "{{time}}", "notAfter": "{{time}}", "sessionId": "{{uuid:manager-session}}", "typedAt": "{{time}}", "deliveredAt": "{{time}}" }, "stale": false }
```

While `w1` shows a menu, a delivery waits and says why:

```example deliver-menu
POST /v1/deliveries
x-morndo-client: kira
content-type: application/json

{ "id": "kira:doc:menu", "lane": "w1", "text": "After the menu." }
---
200

{ "ok": true, "delivery": { "id": "kira:doc:menu", "node": "n1", "target": { "lane": "w1" }, "state": "queued", "queuedAt": "{{time}}", "notAfter": "{{time}}", "sessionId": "{{uuid:w1-session}}" } }
```

```example delivery-waiting poll
GET /v1/deliveries/kira:doc:menu
---
200

{ "delivery": { "id": "kira:doc:menu", "node": "n1", "target": { "lane": "w1" }, "state": "queued", "queuedAt": "{{time}}", "notAfter": "{{time}}", "sessionId": "{{uuid:w1-session}}", "waiting": { "reason": "menu_open", "since": "{{time}}" } }, "stale": false }
```

### 6.3 Cancelling one

`POST /v1/deliveries/<id>/cancel` takes no body. It gives up a delivery that is still `queued`. One already typed can't be called back: that is refused with `already_typed`. An id the fleet doesn't know is 404 `{ error: "no_such_delivery" }`, as on `GET`.

```example cancel
POST /v1/deliveries/kira:doc:menu/cancel
x-morndo-client: kira
---
200

{ "ok": true, "delivery": { "id": "kira:doc:menu", "node": "n1", "target": { "lane": "w1" }, "state": "given_up", "queuedAt": "{{time}}", "notAfter": "{{time}}", "sessionId": "{{uuid:w1-session}}", "why": "cancelled" } }
```

```example cancel-typed
POST /v1/deliveries/kira:doc:1/cancel
x-morndo-client: kira
---
200

{ "ok": false, "error": { "code": "already_typed", "executed": "no", "message": "{{string}}" } }
```

```example cancel-unknown
POST /v1/deliveries/kira:doc:nothing/cancel
x-morndo-client: kira
---
404

{ "error": "no_such_delivery" }
```

### 6.4 Listing them

`GET /v1/deliveries` lists the newest 1000 of the last 7 days, oldest first. `lane` and `state` filter the list, each optional; a `state` that isn't one is 400.

```example deliveries-list
GET /v1/deliveries?lane=w1&state=given_up
---
200

{ "deliveries": [ { "id": "kira:doc:menu", "node": "n1", "target": { "lane": "w1" }, "state": "given_up", "queuedAt": "{{time}}", "notAfter": "{{time}}", "sessionId": "{{uuid:w1-session}}", "why": "cancelled", "stale": false } ] }
```

### 6.5 Deadlines, held lines, and lines never seen taken

The menu is still open on `w1`. A delivery that may wait only 2 seconds expires without being typed:

```example deliver-ttl
POST /v1/deliveries
x-morndo-client: kira
content-type: application/json

{ "id": "kira:doc:ttl", "lane": "w1", "text": "Too late for the menu.", "ttlMs": 2000 }
---
200

{ "ok": true, "delivery": { "id": "kira:doc:ttl", "node": "n1", "target": { "lane": "w1" }, "state": "queued", "queuedAt": "{{time}}", "notAfter": "{{time}}", "sessionId": "{{uuid:w1-session}}" } }
```

```example delivery-expired poll
GET /v1/deliveries/kira:doc:ttl
---
200

{ "delivery": { "id": "kira:doc:ttl", "node": "n1", "target": { "lane": "w1" }, "state": "given_up", "queuedAt": "{{time}}", "notAfter": "{{time}}", "sessionId": "{{uuid:w1-session}}", "why": "expired" }, "stale": false }
```

The menu is answered. Now `w1` runs a turn, so a delivery typed into it lands in Claude Code's own queue (`held`):

```example deliver-busy
POST /v1/deliveries
x-morndo-client: kira
content-type: application/json

{ "id": "kira:doc:busy", "lane": "w1", "text": "Queued behind the turn." }
---
200

{ "ok": true, "delivery": { "id": "kira:doc:busy", "node": "n1", "target": { "lane": "w1" }, "state": "queued", "queuedAt": "{{time}}", "notAfter": "{{time}}", "sessionId": "{{uuid:w1-session}}" } }
```

```example delivery-held poll
GET /v1/deliveries/kira:doc:busy
---
200

{ "delivery": { "id": "kira:doc:busy", "node": "n1", "target": { "lane": "w1" }, "state": "held", "queuedAt": "{{time}}", "notAfter": "{{time}}", "sessionId": "{{uuid:w1-session}}", "typedAt": "{{time}}" }, "stale": false }
```

The turn ends and Claude Code takes its queue as the next prompt:

```example delivery-held-delivered poll
GET /v1/deliveries/kira:doc:busy
---
200

{ "delivery": { "id": "kira:doc:busy", "node": "n1", "target": { "lane": "w1" }, "state": "delivered", "queuedAt": "{{time}}", "notAfter": "{{time}}", "sessionId": "{{uuid:w1-session}}", "typedAt": "{{time}}", "deliveredAt": "{{time}}" }, "stale": false }
```

Next, `w1` takes a line but its transcript never shows it. Typed and never seen taken by its deadline, the delivery is `uncertain`: it may or may not have reached the lane, and it is never typed again.

```example deliver-silent
POST /v1/deliveries
x-morndo-client: kira
content-type: application/json

{ "id": "kira:doc:lost", "lane": "w1", "text": "Never seen taken.", "ttlMs": 4000 }
---
200

{ "ok": true, "delivery": { "id": "kira:doc:lost", "node": "n1", "target": { "lane": "w1" }, "state": "queued", "queuedAt": "{{time}}", "notAfter": "{{time}}", "sessionId": "{{uuid:w1-session}}" } }
```

```example delivery-uncertain poll
GET /v1/deliveries/kira:doc:lost
---
200

{ "delivery": { "id": "kira:doc:lost", "node": "n1", "target": { "lane": "w1" }, "state": "uncertain", "queuedAt": "{{time}}", "notAfter": "{{time}}", "sessionId": "{{uuid:w1-session}}", "typedAt": "{{time}}", "note": "{{string?}}" }, "stale": false }
```

### 6.6 Refusals

A shell takes no delivery. Type into it with `pane.send` instead.

```example deliver-no-session
POST /v1/deliveries
x-morndo-client: kira
content-type: application/json

{ "id": "kira:doc:sh", "lane": "sh1", "text": "ls" }
---
200

{ "ok": false, "error": { "code": "no_session", "executed": "no", "message": "{{string}}" } }
```

```example deliver-no-lane
POST /v1/deliveries
x-morndo-client: kira
content-type: application/json

{ "id": "kira:doc:none", "lane": "nobody", "text": "Hello?" }
---
200

{ "ok": false, "error": { "code": "no_pane", "executed": "no", "message": "{{string}}" } }
```

```example deliver-conflict
POST /v1/deliveries
x-morndo-client: kira
content-type: application/json

{ "id": "kira:doc:dup", "lane": "dup", "text": "Which one?" }
---
200

{ "ok": false, "error": { "code": "lane_conflict", "executed": "no", "message": "{{string}}" } }
```

```example deliver-offline
POST /v1/deliveries
x-morndo-client: kira
content-type: application/json

{ "id": "kira:doc:n2", "workerId": "n2.0a1b2c3d.1", "text": "Are you there?" }
---
200

{ "ok": false, "error": { "code": "node_offline", "executed": "no", "message": "{{string}}" } }
```

```example deliver-bad
POST /v1/deliveries
x-morndo-client: kira
content-type: application/json

{ "id": "doc-1", "lane": "w1", "text": "An id without its client's name." }
---
400

{ "ok": false, "error": { "code": "bad_args", "executed": "no", "message": "{{string}}" } }
```

So is a body that doesn't fit the route at all (here both a lane and a worker id): 400, before anything is looked up, in the shape `POST /v1/op` answers a malformed body with:

```example deliver-malformed
POST /v1/deliveries
x-morndo-client: kira
content-type: application/json

{ "id": "kira:doc:both", "lane": "w1", "workerId": "{{workerId:w1}}", "text": "Which target?" }
---
400

{ "ok": false, "error": { "code": "bad_args", "executed": "no", "message": "{{string}}" } }
```

```example delivery-none
GET /v1/deliveries/kira:doc:nothing
---
404

{ "error": "no_such_delivery" }
```

## 7. Lane events

The fleet builds five lane events from three sources: the hooks of each lane, the session state each node reports, and its own lane watch (§7.1).

| `event` | When | Fields |
|---|---|---|
| `finished` | a turn ended (the Stop hook, §11) | `status`, `firstLine`, `bg`, `crons`, and what is pending: `tasks`, `wakes`; for a wait, `waitingOn` and `until` |
| `needs_input` | the session's status turned `waiting`: a menu (a question, a permission prompt, a usage-limit dialog) | `question` |
| `answered` | the session's status left `waiting` | none |
| `stop_failure` | a turn ended on an API error (the StopFailure hook) | `error` |
| `stale` | a lane's last turn passed its deadline with nothing from the lane since (§7.1) | `reason`, `waitingOn`, `since`, `stalls` |

**The fields:**
- `status` is `done`, `blocked`, `needs_decision`, `waiting` or null. It comes from the turn text's first line, its status line: `STATUS: DONE`, `STATUS: BLOCKED`, `STATUS: NEEDS DECISION` or `STATUS: WAITING <on what> [for <N> min|h]`, matched by `/^[\W_]*STATUS[\W_]*:?[\W_]*(DONE|BLOCKED|NEEDS DECISION|WAITING)\b/i`, so decoration around it is allowed (`**STATUS: DONE**`).
- `waitingOn` is what a wait names (at most 120 characters); `until` is when its lease ends: the duration its line names (read as lanes write it — `for about 25 min`, `for ~20 min`, `, about 265 min`, `(about 7 min)`, `for up to 60 min`, `for 20+ min`, a range's upper end, a decimal) at 1.5x plus 10 minutes and at most 24 h, else `laneWatch.waitingMin` after the turn.
- `firstLine` is that first line.
- `bg` and `crons` count the background tasks and the scheduled wake-ups.
- `tasks` and `wakes` say what the turn left pending, at most 8 of each, and are left out when there is none (ADR-0032):
  - a task is `{ type, label }`: Claude Code's task type (`shell`, `subagent`, `monitor`, …) and its description, cut to 80 characters with key shapes blanked. Its command line never leaves the node's hook;
  - a wake-up is `{ schedule, recurring }`: its cron expression in the node's local time, and whether it fires again. Its prompt never leaves the node's hook;
  - the owner's script's counts give one placeholder each: a task `{ "type": "task", "label": "background work" }`, a wake-up with an empty `schedule`.
- `question` is the menu's question as the screen shows it: the last line ending in "?", else the line above the options, at most 200 characters.
- `error` is the error's type.
- `reason` is `waiting` (the turn said WAITING, or ended with background work or a wake-up), `no_status`, or `no_turn_end` (the session went from working to idle, the watch heard a hook from that busy span, and no turn end reached the fleet within 5 min); `since` is the end of the turn that went stale; `stalls` counts the expiries since the lane last ended DONE, BLOCKED or NEEDS DECISION, the nudged ones included.

**The shape:** `{ v: 1, t: "lane", seq, event, node, window, lane, sessionId?, at, … }`.
- `seq` is the fleet's own counter, growing by one.
- `lane` is the window's name when it is a lane, and null otherwise.
- `at` is when it happened, on the node's clock.

**Where they go.**
- **Every client:** `/v1/events` (§9) and `GET /v1/lane-events?since=<seq>`. That route answers at most 1000 events, oldest first, from the last 7 days.
- **The manager:** delivered in batches, by the fleet's `laneEvents` config:
  - every `batchMs` (3000), one delivery to the lane `deliverTo` (default `manager`; `null` turns this off), split at 8000 characters;
  - its text is the `header` line, then one JSON line per event: `{ ts, lane, sessionId, event, status, firstLine, bg, crons }` (never `tasks` or `wakes`), with `waitingOn` and `until` for a wait, and `{ ts, lane, sessionId, event, reason, waitingOn, since, stalls }` for `stale`;
  - its delivery id is `fleet:lane-events:<node>:<the first event's time, in ms>`. A batch split over 8000 characters gets `-1`, `-2` … after it, and a batch queued again after its delivery was given up gets `.2`, `.3` … after any of those.
- **Not sent:**
  - `answered` is published but not delivered;
  - the manager's own lane, and lanes matching `laneEvents.ignore` (globs), raise none;
  - events stored while `deliverTo` is `null` are never delivered later, so turning delivery on doesn't flood the manager with old ones.
- **Not made at all:** a Stop or StopFailure hook that the relay couldn't place in a window (§11.2) makes no lane event.

Each event is stored in the same synced commit as the hooks it came from, so a fleet restart loses none, and the ones the manager hasn't had are sent then.

While the examples above ran, a menu opened on `w1` and was answered. Now its turn ends, posted the way Claude Code posts its Stop hook (§11):

```example hook-stop
POST http://127.0.0.1:8787/hook/stop
content-type: application/json

{
  "session_id": "{{uuid:w1-session}}",
  "transcript_path": "/home/user/.claude/projects/-home-user-docs/w1.jsonl",
  "cwd": "/home/user/docs",
  "permission_mode": "default",
  "hook_event_name": "Stop",
  "last_assistant_message": "STATUS: DONE\nThe docs build is green.",
  "background_tasks": [{ "id": "task-1", "type": "shell", "status": "running", "description": "Check the docs links", "command": "npm run docs:links" }],
  "session_crons": []
}
---
200
content-type: application/json

{"ok":true,"queued":true}
```

```example lane-events poll
GET /v1/lane-events?since=0
---
200

{ "events": [
  { "v": 1, "t": "lane", "seq": "{{number:le1}}", "event": "needs_input", "node": "n1", "window": "w1", "lane": "w1", "sessionId": "{{uuid:w1-session}}", "at": "{{time}}", "question": "Do you want to proceed?" },
  { "v": 1, "t": "lane", "seq": "{{number:le2}}", "event": "answered", "node": "n1", "window": "w1", "lane": "w1", "sessionId": "{{uuid:w1-session}}", "at": "{{time}}" },
  { "v": 1, "t": "lane", "seq": "{{number:le3}}", "event": "finished", "node": "n1", "window": "w1", "lane": "w1", "sessionId": "{{uuid:w1-session}}", "at": "{{time}}", "status": "done", "firstLine": "STATUS: DONE", "bg": 1, "crons": 0, "tasks": [{ "type": "shell", "label": "Check the docs links" }] }
] }
```

The same turn's end in the older body that the owner's Stop script posts (§11.3), after the last event seen:

```example hook-stop-compat
POST http://127.0.0.1:8787/hook/stop
content-type: application/json

{ "window": "w1", "cwd": "/home/user/docs", "session_id": "{{uuid:w1-session}}", "branch": "docs/api", "changed": 3, "ahead": 1, "text": "STATUS: BLOCKED\nThe staging key is missing.", "background": 0, "crons": 1 }
---
200

{"ok":true,"queued":true}
```

```example lane-events-since poll
GET /v1/lane-events?since={{number:le3}}
---
200

{ "events": [
  { "v": 1, "t": "lane", "seq": "{{number:le4}}", "event": "finished", "node": "n1", "window": "w1", "lane": "w1", "sessionId": "{{uuid:w1-session}}", "at": "{{time}}", "status": "blocked", "firstLine": "STATUS: BLOCKED", "bg": 0, "crons": 1, "wakes": [{ "schedule": "", "recurring": false }] }
] }
```

A turn that ended on an API error, first as Claude Code posts its StopFailure hook, then in the owner's script's body:

```example hook-failure
POST http://127.0.0.1:8787/hook/failure
content-type: application/json

{
  "session_id": "{{uuid:w1-session}}",
  "transcript_path": "/home/user/.claude/projects/-home-user-docs/w1.jsonl",
  "cwd": "/home/user/docs",
  "permission_mode": "default",
  "hook_event_name": "StopFailure",
  "error_type": "rate_limit",
  "error_message": "Rate limit exceeded. Please retry after 60 seconds."
}
---
202
```

```example hook-failure-compat
POST http://127.0.0.1:8787/hook/failure
content-type: application/json

{ "window": "w1", "session_id": "{{uuid:w1-session}}", "error": "rate limited" }
---
202
```

```example lane-events-failures poll
GET /v1/lane-events?since={{number:le4}}
---
200

{ "events": [
  { "v": 1, "t": "lane", "seq": "{{number}}", "event": "stop_failure", "node": "n1", "window": "w1", "lane": "w1", "sessionId": "{{uuid:w1-session}}", "at": "{{time}}", "error": "rate_limit" },
  { "v": 1, "t": "lane", "seq": "{{number}}", "event": "stop_failure", "node": "n1", "window": "w1", "lane": "w1", "sessionId": "{{uuid:w1-session}}", "at": "{{time}}", "error": "rate limited" }
] }
```

### 7.1 The lane watch

The fleet keeps each lane's last turn end and watches for anything after it: a hook from that lane (a tool call or prompt on `/cc`, a new turn, a session state change, a failed turn) is activity. It goes by the hook's own time on its node, so a hook that reaches the fleet in the same batch as the Stop before it, or after an outage, still counts. Two kinds of hook are not activity. The status line's `/sl`: Claude Code re-runs it on a timer when `refreshInterval` is set, idle or not. And Claude Code's `idle_prompt` notification, which it sends about a minute after a turn ends if nothing has happened since. Each kind of turn end has a deadline:

| Last turn | Deadline |
|---|---|
| `STATUS: WAITING` | its `until`: the line's own duration at 1.5x plus 10 min (`waitLeaseMs`), else `laneWatch.waitingMin` |
| no status, background work running or a wake-up scheduled | the turn's end + `laneWatch.waitingMin` (30 min); a wake-up at least until its next fire time plus 5 min, when the node's UTC offset is known |
| no status, nothing running | the turn's end + `laneWatch.noStatusMin` (15 min) |
| `DONE`, `BLOCKED`, `NEEDS DECISION` | none: it is the manager's to act on |

- **A Stop the relay asked for its status line** (§11.1) makes no lane event, but counts as a turn without a status until the lane's next Stop: a lane that never acts on the ask still goes stale.
- **The lane's own work still armed is not a stall.** A turn that ended with background work is not judged while its window's session shows `shell` (the lane's own shell is running; Claude Code wakes the lane when it ends) and for 2 min (`SHELL_GRACE_MS`) after the shell stopped, never past 6 h (`BACKGROUND_LIVE_MAX_MS`) from the turn end.
- **Past the deadline with no activity, the nudge first.** With `laneWatch.nudge` (on by default), a lane that runs Claude Code (a session in the node's inventory) gets one delivery, sent to that session's pane by its worker ID, so a window of the same name on another node doesn't get in the way. Its id is `fleet:nudge:<worker ID>:<the turn's end, in ms>`. It says when the turn ended, what the lane was waiting on, and the status line to start its answer with. A nudge the fleet refuses is logged.
- **The `stale` lane event** for that turn is made — it goes where the other lane events go — only when the lane needs the manager: it did not answer the nudge within 10 min (`PROBE_ANSWER_MS`), it is at its third expiry since it last settled (from there it isn't nudged: that lane is for the manager to re-plan), or it cannot be nudged. One that fleet.db can't store now is tried again at the next sweep.
- **A busy span with no hook in it is not a lost turn end:** Claude Code's idle compaction runs inside the session and fires no hook, so a session the watch saw go busy and then idle, with no hook from that window in the span and no turn end within 5 min, is left alone. With a hook heard and no turn end, it is the `no_turn_end` stale event.
- **Not watched:** the manager's own lane, lanes matching `laneEvents.ignore`, and a lane whose window is gone. A lane whose node isn't online waits until the node is back: the node's status already says why it is quiet.
- **Restarts.** The watch lives in the fleet's memory and is rebuilt from the last day's lane events at start, including the session state changes and failed turns after each turn end. A restart counts as activity, so each deadline runs again from it, and no lane is called stale for time the fleet didn't see. A nudge not yet answered is not stored: after a restart its deadline runs again in full. A hook a node sends on from the outage counts by its own time.

`GET /v1/lane-watch` answers what the watch holds, oldest first: `{ lanes: { node, window, at, status, deadline, reason?, waitingOn?, stale, stalls }[] }`. `deadline` is null for a settled turn; `reason` is there with a deadline.

```example lane-watch
GET /v1/lane-watch
---
200

{ "lanes": [
  { "node": "n1", "window": "w1", "at": "{{time}}", "status": "blocked", "deadline": null, "stale": false, "stalls": 0 }
] }
```

A `stale` event, as `/v1/lane-events` and `/v1/events` carry it:

```json
{ "v": 1, "t": "lane", "seq": 9, "event": "stale", "node": "n1", "window": "w1", "lane": "w1", "sessionId": "…", "at": 1791850022000, "reason": "waiting", "waitingOn": "CI", "since": 1791849122000, "stalls": 1 }
```

### 7.2 Runs

A Run is what one lane is doing now, as the fleet derives it from what it observed: the lane's hooks, the session state its node reports, its jobs, and whether its window and node are there ([ADR-0032](adr/0032-board-follows-the-fleet.md); the rules R1 to R8 are in [the domain](domain.md)). Nothing a lane or a person writes to the board sets it; of a lane's own words, only its status line counts. The fleet keeps one Run for every window of every registered node, the manager's included, and after a restart one for each lane name the registry holds for a node that hasn't reported yet.

Its `phase`, the first that applies, in this order:

| `phase` | When | `source` |
|---|---|---|
| `gone` | its window is no longer in its node's inventory | `session` |
| `unknown` | its node is not online, or hasn't sent an inventory since it came back | `session` |
| `needs_you` | the session shows a menu (`waiting`), or a `needs_input` came after the last turn end with no `answered` since | `session` or `hook` |
| `working` | the session is `busy` (or `shell`); for a pane with no session state, a hook came after the last turn end, less than 10 minutes ago | `session` or `hook` |
| `waiting` | a job of the lane is not ended (`wait.on: "job"`), or the last turn end left background tasks (`background`) or a wake-up (`wakeup`), or said `STATUS: WAITING` with nothing pending (`declared`) | `job`, `hook` or `status` |
| `ended` | none of those: the last turn end's `outcome` is its status (`done`, `blocked`, `needs_decision`), else `no_status` | `status`, `hook` or `session` |

A turn end that leaves background work or a wake-up is never `ended`, whatever its status line says: the lane waits on its own work until its next turn. A Run waiting on background tasks, on a wake-up or on a job keeps the turn's `outcome` (`done`, `blocked`, `needs_decision`), so a client can tell a DONE with work left from a turn with no status; a `STATUS: WAITING` line, or no status line, leaves `outcome` out. A job counts when it is the lane's own, or its notice goes to `lane:<the lane>`, queued, starting or running.

`GET /v1/runs` answers `{ runs: { lane, node, sessionId?, phase, wait?, deadline, overdue, outcome?, line?, question?, since, source }[] }`, by lane, then node:
- `wait`, for a `waiting` Run: `{ on: "background", tasks }` (the `tasks` of §7), `{ on: "wakeup", next }` (the next fire time, null when its node's UTC offset or its schedule can't be read), `{ on: "job", jobs: { id, name }[] }`, or `{ on: "declared", what }` (what the WAITING line names, or null): nothing will wake it.
- `deadline` is when a wait should have shown a sign of life: the WAITING line's own duration at 1.5x plus 10 minutes (`waitLeaseMs`), else the turn's end plus `laneWatch.waitingMin`; for a wake-up whose fire time is known, that time plus 5 minutes; a wait on the turn's own background work, while the session shows `shell`, the later of the lease and 6 hours (`BACKGROUND_LIVE_MAX_MS`) after the turn end. Null for any other phase. `overdue` is true past the deadline with nothing from the lane since the turn end.
- `line` is the last turn end's status line (its `firstLine`), `question` the open menu's.
- `since` is when the phase began: the turn's end, the first hook of a new turn, a job's start (or, still queued, its queue time; when the turn's `outcome` is on the Run, the later of that and the turn's end), or when the window or its node changed.
- `sessionId` is the session in the window, or for a `gone` Run the one it had.

A Run carries no command line and no prompt. A `gone` Run is kept for a day and then left out; a revoked node's Runs go at once. Neither is an event.

Here `w1`'s last turn said BLOCKED, but the owner's script counted a wake-up, so it waits on that wake-up. A count has no schedule, so `next` is null and the deadline is the turn's end plus 30 minutes. The other lanes have ended no turn the fleet saw:

```example runs
GET /v1/runs
---
200

{ "runs": [
  { "lane": "dup", "node": "n1", "phase": "ended", "deadline": null, "overdue": false, "outcome": "no_status", "since": "{{time}}", "source": "session" },
  { "lane": "manager", "node": "n1", "sessionId": "{{uuid:manager-session}}", "phase": "ended", "deadline": null, "overdue": false, "outcome": "no_status", "since": "{{time}}", "source": "session" },
  { "lane": "sh1", "node": "n1", "phase": "ended", "deadline": null, "overdue": false, "outcome": "no_status", "since": "{{time}}", "source": "session" },
  { "lane": "w1", "node": "n1", "sessionId": "{{uuid:w1-session}}", "phase": "waiting", "wait": { "on": "wakeup", "next": null }, "deadline": "{{time}}", "overdue": false, "outcome": "blocked", "line": "STATUS: BLOCKED", "since": "{{time}}", "source": "hook" }
] }
```

Each change to a Run is a `run` event on `/v1/events` (§9), `{ t: "run", node, body }` with the Run as its body, sent only when the Run is different from the last one sent. The fleet recomputes every Run as hooks, inventories, health, node status and jobs come in, and every minute, since `overdue` and the 10 minutes of hook activity turn with time alone.

## 8. Ops (`POST /v1/op`)

**The body:** `{ node | workerId | lane, op, args, key?, timeoutMs? }`. Exactly one target is named.
- **Lane targets.** For a `lane`, the fleet gives the pane ops (`pane.frame`, `pane.keys`, `pane.send`) the lane's worker id. `pane.send` and `pane.keys` also get the expectation `{ server, window: lane }`, unless `args` has one. A pane renamed or reused meanwhile then refuses with `no_pane` instead of taking the keys.
- **Keys.** A keyed op (`pane.send`, `file.put`, `lane.start`, `lane.stop`, `worktree.add`, `memory.sync`, `update.apply`, and the session ops in §8.1 except the reads, `session.input` and `session.resize`) needs a `key`: namespaced, at most 256 characters, the same on every retry. Any other op refuses a key. `session.item` is a read and not keyed; a key sent with it is ignored and the item is still returned.
- **Retries.** A keyed op takes effect at most once per key within 7 days. A repeat answers the stored outcome, or `uncertain` while the first attempt's outcome is unknown. `op.status` says which.
- **Timeouts.** `timeoutMs` runs from 1 to 120000, 15000 by default. A side effect that hasn't started by then answers `timeout`, not executed.

**The answer** is always status 200 and an op's outcome:
- `{ ok: true, result, invVersion, store, storeSeq }`, or
- `{ ok: false, error: { code, executed, message }, store, storeSeq }`.

`store` names the node's database that answered, and `storeSeq` how many keyed ops it has started. Both are null when nothing was sent to a node. Only a body that isn't an op at all gets another status (400, 413, 415, §10).

| Op | Args | Result | Key |
|---|---|---|---|
| `inventory.get` | `{}` | `{ panes, invVersion }`. Each pane is `{ workerId, window, cwd, sessionId?, sessionName?, title?, claudeVersion?, status, pid, topic?, lastPrompt? }`. `status` is the live session's (`busy`, `idle`, `waiting`, or `shell`: a shell command running under it) and `pid` Claude Code's process, each null without a live session; `topic` and `lastPrompt` are the session's latest `ai-title` and `last-prompt` entries, absent when unknown. | none |
| `pane.captureMany` | `{ workerIds }`, at most 64 | `{ captures: { workerId, text \| null, truncated }[] }`, each at most 6 KiB | none |
| `pane.capture` | `{ workerId, lines (1–2000), attributes?, join? }` | `{ text \| null, truncated }`, at most 256 KiB as JSON. `attributes` keeps tmux's colour escapes, so dim text can be told apart; `join` (default true) joins wrapped lines. | none |
| `pane.frame` | `{ workerId }` | `{ frame: { cols, rows, x, y, cursor, lines } \| null }` | none |
| `pane.keys` | `{ workerId, expect }` with exactly one of `data` (literal text, at most 4096) or `names` (key names: `Enter`, `Escape`, `Tab`, `BSpace`, `Up`, `Down`, `Left`, `Right`, `Home`, `End`, `PageUp`, `PageDown`, `C-c`, `C-d`, `C-s`, `C-u`, `Space`, the digits, the letters) | `{ ok }` | none: keys are never retried |
| `pane.send` | `{ workerId, text (at most 8000), expect }` | `{ problem: null \| "not_submitted", typedAt }`. It types at once or refuses (§10). A lane running Claude Code is better reached by a delivery (§6). | yes |
| `op.status` | `{ key }` | `{ state: "unknown" \| "started" \| "done", outcome? }` | none |
| `transcript.size` | `{ sessionId }` | `{ size \| null }` | none |
| `transcript.read` | `{ sessionId, offset, max (at most 256 KiB) }` | `{ bytes (base64), eof }` | none |
| `transcript.locate` | `{ sessionId, needle (at most 200) }` | `{ offset \| null }`: the start of the line that holds it | none |
| `file.stat` | `{ path \| ref }` | `{ size, mtime }` | none |
| `file.get` | `{ path \| ref, offset, max }` | `{ bytes (base64), size, eof }` | none |
| `file.put` | `{ upload, offset, bytes (base64), final, name }` | `{ path \| null }`: the file's place once final | yes |
| `lane.start` | `{ name, cwd, account?, resume?, prompt?, role?, engine?, reason? }` | `{ workerId, waiting?: "trust", prompt?, engine? }` (below) | yes |
| `lane.stop` | `{ name, workerId?, mode?: "exit" \| "kill", keepWindow?: boolean }` | `{ ok: true }` (below) | yes |
| `worktree.list` | `{ repo }` | `{ worktrees: { path, branch \| null }[] }` | none |
| `worktree.add` | `{ repo, name, base }` | `{ path }`: beside the repository, `<repo>-worktrees/<name>` | yes |
| `memory.sync` | `{ version, part, parts, files: { name, content }[] }`: Memory's skills (ADR-0031), each name `morndo-mem-…` | `{ committed, written, removed, skillDirs, conflicts }`: `committed` once every part of the version is on the node, which then holds exactly these skills in its skill directories (the node agent's README) | yes |
| `update.apply` | `{ version }` (the fleet adds `attempt`, §5.4) | `{ accepted: true }`. The fleet gates it before anything is sent (below); the node's updater takes it from there (updates §5.4) | yes |
| `lane.deliver`, `delivery.cancel` | | refused here with `bad_args`: use `/v1/deliveries` (§6), which records the delivery for every client | |
| `session.create` | `{ as: { personId }, title, cwd, engine: "claude" \| "pty", account?, model?, effort?, permissionMode?, prompt? }` | `{ sessionId, laneId }` where `laneId` is `<node>.session.<sessionId>` | yes |
| `session.list` | `{ as }` | `{ sessions }` (§8.1) | none |
| `session.get` | `{ as, sessionId }` | one session, the same shape as a list row | none |
| `session.send` | `{ as, sessionId, text }` | `{ ok: true }` | yes |
| `session.answer` | `{ as, sessionId, actionId, answer }` | `{ ok: true }` | yes |
| `session.interrupt` | `{ as, sessionId }` | `{ ok: true }` | yes |
| `session.stop` | `{ as, sessionId, force? }` | `{ ok: true }` | yes |
| `session.restart` | `{ as, sessionId }` | `{ ok: true }` | yes |
| `session.remove` | `{ as, sessionId }` | `{ ok: true }` | yes |
| `session.setModel` | `{ as, sessionId, model }` | `{ ok: true }` | yes |
| `session.setPermissionMode` | `{ as, sessionId, mode }` | `{ ok: true }` | yes |
| `session.history` | `{ as, sessionId }` | `{ items, more }`. An item over 64 KiB is cut and marked truncated | none |
| `session.item` | `{ as, sessionId, itemId }` | `{ item }` whole, including text a history page cut, and every other field the daemon sent (a `toolUse`'s `input`, `toolName` and `toolUseId`; a `toolResult`'s `text` and `isError`). `itemId` is the daemon's own name (it may contain `:`): a non-empty string of at most 256 characters with no control characters. `kind` is at most 200 characters | none |
| `session.action` | `{ as, sessionId, actionId }` | `{ action: { actionId, kind, input? } }` | none |
| `session.input` | `{ as, sessionId, data }` base64 | `{ ok: true }` | none |
| `session.resize` | `{ as, sessionId, cols, rows }` | `{ ok: true }` | none |

**`lane.start`** runs the node's launcher, `launch` in its `policy.json`; the default is `{ "command": ["claude"], "via": "shell" }`.
- `{account}` in the command is the op's `account`, and `resume` adds `--resume <session>`. An op can add nothing else to the command.
- With `via: "shell"`, the window starts the user's shell, and the launcher is pasted once the shell's prompt shows. The window then outlives Claude Code.
- `prompt` becomes a delivery to the new pane, whose id the answer carries as `prompt`: `<client>:prompt:<the first 16 hex digits of the SHA-256 of the start's key>`, always within 200 characters. It waits for Claude Code to start, so it never races the startup.
- `waiting: "trust"`: Claude Code is asking whether to trust the folder. Accepting stays the client's decision: send the keys.

**On an engine.** A node whose policy has `engines` (the node agent's README) can start a lane on an engine of the engine layer, `provider:model[@effort]`, with that provider's launch command:
- `role` asks the node's engine layer what runs that Role now, and starts it. `engine` names one; on a node with a default role it needs a `reason`. Both at once are refused (`bad_args`).
- A start that names neither runs the node's `engines.defaultRole` when it has one, except a `resume` and a protected lane.
- `account` goes to the launch command when it takes one. For a role, whose pick the client can't know, a command without one ignores it; a named engine whose command takes none refuses it (`bad_args`).
- It never falls back to `launch` quietly. A node without engines, a role nothing can fill now, a provider with no launch command there, or the engine layer switched off: `denied`, nothing started. An unknown role: `bad_args`.
- The answer's `engine` says what ran: `{ entry, role?, skipped? }`. `skipped` lists what the resolver passed over first, each with its reason; when it isn't empty, the fleet raises `engine_fallback` (§14). The audit row of the start keeps the `role` or `engine`, the `reason` and the entry that ran (`ran`).

**`lane.stop`.** The default, `exit`, types `/exit` the way a delivery is typed and answers Claude Code's exit prompt. It then answers once the window has closed or is back at its shell, or with `uncertain` after 30 s. A window left at its shell is closed before the answer unless `keepWindow` is `true`. `kill` closes the window. With `workerId`, the node stops that lane or none: `no_pane` when it is gone, also when a newer window has its name, and `bad_args` when it has another name by now. A node on 0.9.0 or older ignores `workerId` and goes by the name. Names in the policy's `protected` list (default `["manager"]`) are refused with `denied`. The same list refuses `session.stop`, `session.remove`, `session.setModel` and `session.setPermissionMode` on a session lane whose title is one of those names.

```example op-inventory
POST /v1/op
x-morndo-client: lanes
content-type: application/json

{ "node": "n1", "op": "inventory.get", "args": {} }
---
200

{
  "ok": true,
  "result": {
    "panes": [
      "{{unordered}}",
      { "workerId": "{{workerId:manager}}", "window": "manager", "cwd": "{{string}}", "sessionId": "{{uuid:manager-session}}", "sessionName": "{{string?}}", "title": "{{string?}}", "claudeVersion": "2.1.293", "status": "idle", "pid": "{{number}}", "topic": "{{string?}}", "lastPrompt": "{{string?}}" },
      { "workerId": "{{workerId:w1}}", "window": "w1", "cwd": "{{string}}", "sessionId": "{{uuid:w1-session}}", "sessionName": "{{string?}}", "title": "{{string?}}", "claudeVersion": "2.1.293", "status": "idle", "pid": "{{number}}", "topic": "{{string?}}", "lastPrompt": "{{string?}}" },
      { "workerId": "{{workerId:sh1}}", "window": "sh1", "cwd": "{{string}}", "title": "{{string?}}", "status": null, "pid": null },
      { "workerId": "{{workerId}}", "window": "dup", "cwd": "{{string}}", "title": "{{string?}}", "status": null, "pid": null },
      { "workerId": "{{workerId}}", "window": "dup", "cwd": "{{string}}", "title": "{{string?}}", "status": null, "pid": null }
    ],
    "invVersion": "{{number}}"
  },
  "invVersion": "{{number}}",
  "store": "{{uuid:store}}",
  "storeSeq": "{{number}}"
}
```

```example op-capture-many
POST /v1/op
x-morndo-client: lanes
content-type: application/json

{ "node": "n1", "op": "pane.captureMany", "args": { "workerIds": ["{{workerId:w1}}"] } }
---
200

{ "ok": true, "result": { "captures": [ { "workerId": "{{workerId:w1}}", "text": "{{string}}", "truncated": false } ] }, "invVersion": "{{number}}", "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

```example op-capture
POST /v1/op
x-morndo-client: kira
content-type: application/json

{ "workerId": "{{workerId:w1}}", "op": "pane.capture", "args": { "workerId": "{{workerId:w1}}", "lines": 60, "attributes": true } }
---
200

{ "ok": true, "result": { "text": "{{string}}", "truncated": false }, "invVersion": "{{number}}", "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

```example op-frame
POST /v1/op
x-morndo-client: hub
content-type: application/json

{ "lane": "w1", "op": "pane.frame", "args": {} }
---
200

{ "ok": true, "result": { "frame": { "cols": "{{number}}", "rows": "{{number}}", "x": "{{number}}", "y": "{{number}}", "cursor": "{{any}}", "lines": "{{any}}" } }, "invVersion": "{{number}}", "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

```example op-send
POST /v1/op
x-morndo-client: kira
content-type: application/json

{ "lane": "w1", "op": "pane.send", "args": { "text": "Hello from the docs." }, "key": "kira:doc-send-1" }
---
200

{ "ok": true, "result": { "problem": null, "typedAt": "{{time}}" }, "invVersion": "{{number}}", "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

```example op-status
POST /v1/op
x-morndo-client: kira
content-type: application/json

{ "node": "n1", "op": "op.status", "args": { "key": "kira:doc-send-1" } }
---
200

{ "ok": true, "result": { "state": "done", "outcome": { "problem": null, "typedAt": "{{time}}" } }, "invVersion": "{{number}}", "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

Keys, as literal text and then by name. `C-u` clears the line the text left in the input box:

```example op-keys-text
POST /v1/op
x-morndo-client: kira
content-type: application/json

{ "lane": "w1", "op": "pane.keys", "args": { "data": "x" } }
---
200

{ "ok": true, "result": { "ok": true }, "invVersion": "{{number}}", "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

```example op-keys-names
POST /v1/op
x-morndo-client: kira
content-type: application/json

{ "lane": "w1", "op": "pane.keys", "args": { "names": ["C-u"] } }
---
200

{ "ok": true, "result": { "ok": true }, "invVersion": "{{number}}", "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

```example op-transcript-size
POST /v1/op
x-morndo-client: hub
content-type: application/json

{ "node": "n1", "op": "transcript.size", "args": { "sessionId": "{{uuid:w1-session}}" } }
---
200

{ "ok": true, "result": { "size": "{{number}}" }, "invVersion": "{{number}}", "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

```example op-transcript-read
POST /v1/op
x-morndo-client: hub
content-type: application/json

{ "node": "n1", "op": "transcript.read", "args": { "sessionId": "{{uuid:w1-session}}", "offset": 0, "max": 64 } }
---
200

{ "ok": true, "result": { "bytes": "{{string}}", "eof": false }, "invVersion": "{{number}}", "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

```example op-transcript-locate
POST /v1/op
x-morndo-client: hub
content-type: application/json

{ "node": "n1", "op": "transcript.locate", "args": { "sessionId": "{{uuid:w1-session}}", "needle": "Hello from the docs." } }
---
200

{ "ok": true, "result": { "offset": "{{number}}" }, "invVersion": "{{number}}", "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

```example op-file-stat
POST /v1/op
x-morndo-client: kira
content-type: application/json

{ "node": "n1", "op": "file.stat", "args": { "path": "{{string:notes}}" } }
---
200

{ "ok": true, "result": { "size": 6, "mtime": "{{number}}" }, "invVersion": "{{number}}", "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

```example op-file-get
POST /v1/op
x-morndo-client: kira
content-type: application/json

{ "node": "n1", "op": "file.get", "args": { "path": "{{string:notes}}", "offset": 0, "max": 1024 } }
---
200

{ "ok": true, "result": { "bytes": "aGVsbG8K", "size": 6, "eof": true }, "invVersion": "{{number}}", "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

```example op-file-put
POST /v1/op
x-morndo-client: hub
content-type: application/json

{ "node": "n1", "op": "file.put", "args": { "upload": "docup1", "offset": 0, "bytes": "aGkK", "final": true, "name": "hi.txt" }, "key": "hub:doc-upload-1" }
---
200

{ "ok": true, "result": { "path": "{{string}}" }, "invVersion": "{{number}}", "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

A lane started with a first prompt, which is delivered once Claude Code can take it:

```example op-lane-start
POST /v1/op
x-morndo-client: lanes
content-type: application/json

{ "node": "n1", "op": "lane.start", "args": { "name": "w2", "cwd": "{{string:w2-dir}}", "prompt": "Start with the README." }, "key": "lanes:doc-start-w2", "timeoutMs": 30000 }
---
200

{ "ok": true, "result": { "workerId": "{{workerId:w2}}", "prompt": "lanes:prompt:052ed21d0f6032a9" }, "invVersion": "{{number}}", "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

```example op-lane-start-prompt poll
GET /v1/deliveries/lanes:prompt:052ed21d0f6032a9
---
200

{ "delivery": { "id": "lanes:prompt:052ed21d0f6032a9", "node": "n1", "target": { "workerId": "{{workerId:w2}}" }, "state": "delivered", "queuedAt": "{{time}}", "notAfter": "{{time}}", "sessionId": "{{uuid:w2-session}}", "typedAt": "{{time}}", "deliveredAt": "{{time}}" }, "stale": false }
```

A lane started in a folder Claude Code doesn't trust yet:

```example op-lane-start-trust
POST /v1/op
x-morndo-client: lanes
content-type: application/json

{ "node": "n1", "op": "lane.start", "args": { "name": "w3", "cwd": "{{string:w3-dir}}" }, "key": "lanes:doc-start-w3", "timeoutMs": 30000 }
---
200

{ "ok": true, "result": { "workerId": "{{workerId:w3}}", "waiting": "trust" }, "invVersion": "{{number}}", "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

```example op-lane-stop-kill
POST /v1/op
x-morndo-client: lanes
content-type: application/json

{ "node": "n1", "op": "lane.stop", "args": { "name": "w3", "mode": "kill" }, "key": "lanes:doc-stop-w3" }
---
200

{ "ok": true, "result": { "ok": true }, "invVersion": "{{number}}", "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

```example op-lane-stop
POST /v1/op
x-morndo-client: lanes
content-type: application/json

{ "node": "n1", "op": "lane.stop", "args": { "name": "w2" }, "key": "lanes:doc-stop-w2", "timeoutMs": 45000 }
---
200

{ "ok": true, "result": { "ok": true }, "invVersion": "{{number}}", "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

```example op-lane-stop-protected
POST /v1/op
x-morndo-client: lanes
content-type: application/json

{ "node": "n1", "op": "lane.stop", "args": { "name": "manager" }, "key": "lanes:doc-stop-manager" }
---
200

{ "ok": false, "error": { "code": "denied", "executed": "no", "message": "{{string}}" }, "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

```example op-worktree-list
POST /v1/op
x-morndo-client: hub
content-type: application/json

{ "node": "n1", "op": "worktree.list", "args": { "repo": "{{string:repo}}" } }
---
200

{ "ok": true, "result": { "worktrees": [ { "path": "{{string}}", "branch": "main" } ] }, "invVersion": "{{number}}", "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

```example op-worktree-add
POST /v1/op
x-morndo-client: hub
content-type: application/json

{ "node": "n1", "op": "worktree.add", "args": { "repo": "{{string:repo}}", "name": "doc-wt", "base": "main" }, "key": "hub:doc-worktree-1" }
---
200

{ "ok": true, "result": { "path": "{{string}}" }, "invVersion": "{{number}}", "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

Memory's skills for one node, in one part here (ADR-0031). The node stages each part under the version and, with the last
one, replaces its own `morndo-mem-` skills with exactly these:

```example op-memory-sync
POST /v1/op
x-morndo-client: hub
content-type: application/json

{ "node": "n1", "op": "memory.sync", "args": { "version": "0123456789abcdef", "part": 0, "parts": 1, "files": [{ "name": "morndo-mem-repo-shop-api-facts", "content": "---\nname: morndo-mem-repo-shop-api-facts\ndescription: \"Facts about repo:shop-api\"\n---\n" }] }, "key": "hub:memory:0123456789abcdef:0" }
---
200

{ "ok": true, "result": { "committed": true, "written": "{{number}}", "removed": "{{number}}", "skillDirs": "{{any}}", "conflicts": [] }, "invVersion": "{{number}}", "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

**`update.apply`** moves a whole node to a Version, so it is the principal's: it takes a key and the hub's signed assertion for exactly that node and Version (`x-morndo-principal`, §5.4), and the fleet refuses it before anything is sent when it cannot check that proof. With the proof good, the fleet still refuses — nothing sent — with `unknown_op` when the node's agent didn't announce the `update` capability (an agent from before updates), and with `not_allowed` when the Version is above the one the control plane runs (RL11) or the Rollout is halted (RL12, §5.4). Forwarded, it carries `attempt`, the id the fleet issued that node for that Version: the one its rollback of it is reported under. This one carries no proof:

```example op-update-apply
POST /v1/op
x-morndo-client: kira
content-type: application/json

{ "node": "n1", "op": "update.apply", "args": { "version": "{{string:cp}}" }, "key": "kira:update:1" }
---
200

{ "ok": false, "error": { "code": "not_allowed", "executed": "no", "message": "update.apply is the principal's: it carries the hub's signed assertion (x-morndo-principal, updates §5.4) for exactly this node and Version, which the fleet cannot check here: refused" }, "store": null, "storeSeq": null }
```

The two delivery ops are the node's own; a client reaches them through `/v1/deliveries`:

```example op-deliver-refused
POST /v1/op
x-morndo-client: kira
content-type: application/json

{ "node": "n1", "op": "lane.deliver", "args": { "id": "kira:doc:op", "target": { "lane": "w1", "sticky": false }, "text": "x" } }
---
400

{ "ok": false, "error": { "code": "bad_args", "executed": "no", "message": "{{string}}" }, "store": null, "storeSeq": null }
```

```example op-cancel-refused
POST /v1/op
x-morndo-client: kira
content-type: application/json

{ "node": "n1", "op": "delivery.cancel", "args": { "id": "kira:doc:1" } }
---
400

{ "ok": false, "error": { "code": "bad_args", "executed": "no", "message": "{{string}}" }, "store": null, "storeSeq": null }
```

**Background jobs and connections.** These ops came with background jobs (`docs/design/background-jobs/README.md`) and the Connections service (`docs/design/secret-store/README.md`). Their requests are shown below but not run by this document's test: a job needs a node with jobs on, and the `connections.*` ops need a node's Connections service. `apps/fleet/test/jobs.test.ts` and the connections tests cover them.
- `job.cancel` `{ id, token }`: cancels a queued or running job. The fleet sends it to the job's own node, whatever the target names, and the token stays in the args that node checks. A job the fleet doesn't know is `denied`.
- `job.noticeResult` `{ id, notice }`: what the hub's board did with a job's notice, `commented` or `given_up`. The fleet and the node keep the same state.
- `job.notice`: the fleet's own (its job mirror sends it to a node). `POST /v1/op` refuses it as an unknown op.
- `connections.priority`, `connections.role`, `connections.revoke` and `connections.narrow` change a node's LLM connections. The first three need a fresh passkey at the hub (`STEP_UP_OPS`); narrowing (off, a lower budget, a deny) doesn't. Each carries the version it was made against.

```json
{ "node": "n1", "op": "job.cancel", "args": { "id": "job-1", "token": "<the job's token>" } }
{ "node": "n1", "op": "job.noticeResult", "args": { "id": "job-1", "notice": "commented" } }
{ "node": "n1", "op": "job.notice", "args": { "id": "node:job:n1:job-1:done", "lane": "w1", "text": "pack finished" } }
{ "node": "n1", "op": "connections.priority", "args": { "version": 3, "mode": "<mode>", "order": ["claude", "codex"] } }
{ "node": "n1", "op": "connections.role", "args": { "version": 3, "role": "builder", "override": "own", "order": ["claude"], "picks": [] } }
{ "node": "n1", "op": "connections.revoke", "args": { "version": 3, "name": "codex" } }
{ "node": "n1", "op": "connections.narrow", "args": { "version": 3, "name": "codex", "action": "lower-budget", "budget": 5 } }
```

**Sign-in** (ADR-0039). These ops sign one account of an agent CLI in on a node; the hub sends them for the principal.
They are shown but not run here: they drive the CLI's own sign-in in a hidden tmux. `apps/node-agent/test/signin-*.test.ts`
and `e2e/signin.e2e.ts` cover them.
- `signin.accounts` `{ runtime }`: the node's accounts of `claude` or `cursor`, each with its sign-in state; no secret.
- `signin.start` `{ id, runtime, account, create }`: starts the CLI's own sign-in; answers the link and, when the CLI waits
  for a code, that sign-in's own age recipient. Keyed by the hub; a fresh passkey at the hub (`STEP_UP_OPS`).
- `signin.code` `{ id, sealed }`: the one-time code sealed to that recipient (FL14's sealed value); not keyed, so FL7's
  record never holds it. A fresh passkey at the hub.
- `signin.status` `{ id }` and `signin.cancel` `{ id }`: where a sign-in is, and stopping it.

```json
{ "node": "n1", "op": "signin.accounts", "args": { "runtime": "claude" } }
{ "node": "n1", "op": "signin.start", "args": { "id": "si-1", "runtime": "claude", "account": "a2", "create": false }, "key": "hub:signin:si-1" }
{ "node": "n1", "op": "signin.code", "args": { "id": "si-1", "sealed": "<base64 of an age file>" } }
{ "node": "n1", "op": "signin.status", "args": { "id": "si-1" } }
{ "node": "n1", "op": "signin.cancel", "args": { "id": "si-1" } }
```

**API keys** (ADR-0052). The hub carries a sealed key to one node. Neither op is keyed, so the fleet's record never holds the transfer. Both need the hub's signed assertion (`x-morndo-principal`) for that node, and `keys.accept` also for that transfer id. They are shown but not run here.
- `keys.transport` `{ mldsaPublic, p256Public, mldsaSignature, p256Signature }`: the Mac's introduction. The node answers its key-transport public key, its fingerprint, and whether it already trusts this Mac (`macTrusted`).
- `keys.accept` `{ id, enc, ciphertext, context, mldsaPublic, p256Public, mldsaSignature, p256Signature }`: the sealed transfer. `id` is `kt-` plus the transfer's name, in the clear, so the approval can name it. The other fields are the seal.

```json
{ "node": "n1", "op": "keys.transport", "args": { "mldsaPublic": "YWdl", "p256Public": "YWdl", "mldsaSignature": "YWdl", "p256Signature": "YWdl" } }
{ "node": "n1", "op": "keys.accept", "args": { "id": "kt-1", "enc": "YWdl", "ciphertext": "YWdl", "context": "YWdl", "mldsaPublic": "YWdl", "p256Public": "YWdl", "mldsaSignature": "YWdl", "p256Signature": "YWdl" } }
```

**Jobs, read.** `GET /v1/jobs?node=&lane=&state=` answers `{ jobs, stale }` from the fleet's table, `stale` while a named node is offline; `GET /v1/jobs/<node>/<id>` answers `{ job, stale }`, or 404. A job is the pair (node, id), its state, and a redacted tail; never its command (FL14).

## 8.1 Session lanes

A session lane is a session of `morndo-sessiond` on a node, carried over the fleet. Its lane id is `<node>.session.<sessionId>`. The title is a lane name: `session.create` is `name_taken` when a tmux window or another session already has it. `as.personId` is who asks. The node keeps one daemon connection per person, and one named `morndo-node` for its own inventory.

The node announces capability `sessions` and each session op it allows. A session op on a node that did not announce `sessions`, or did not name that op, is `unknown_op` and is not sent. The fleet's welcome names capability `parts` when it will reassemble part frames.

A frame over 512 KiB travels as `part` frames `{ t: "part", id, n, of, data }` when the peer named `parts`. `n` starts at 0 and `of` is the count. `data` is a slice of the JSON text. The fleet reassembles by `id`, in order, up to 32 MiB for one message and 64 MiB pending, and answers `timeout` if the parts do not finish within 30 seconds. A slice out of order, or past either cap, closes the agent socket with 1008. Without `parts`, an answer over 512 KiB is `too_large`.

`WS /v1/sessions` is one session's stream. The client sends `{ t: "sub", node, sessionId, fromSeq? }` and `{ t: "unsub", node, sessionId }`. The fleet keeps one subscription to that node and fans it out. The server sends `{ t: "snapshot", node, sessionId, snapshot }`, `{ t: "ev", node, sessionId, seq, event }` and `{ t: "end", node, sessionId, reason }`. A snapshot does not spend credit. A client more than 8 MiB behind is ended with `reason: "resync"`; the others keep the subscription. A daemon restart does not end the client's stream: the fleet subscribes again from the last delivered seq plus one. The worker socket refuses this upgrade, and refuses every session op, with `not_allowed`.

Inventory may carry `sessions`, each `{ sessionId, laneId, title, engine, cwd, state, pendingActions, createdAt, waitingSince?, model?, account? }`. Health may carry `sessiond`: `{ state: "up", version }`, `{ state: "down", reason }` or `{ state: "absent" }`.

The calls, as `POST /v1/op` bodies. They are not `example` blocks: the example fleet in section 4 has no session daemon.

```json
{ "node": "n1", "op": "session.create", "args": { "as": { "personId": "ada-lane" }, "title": "notes", "cwd": "/work/notes", "engine": "claude" }, "key": "hub:notes" }
{ "node": "n1", "op": "session.list", "args": { "as": { "personId": "ada-lane" } } }
{ "node": "n1", "op": "session.get", "args": { "as": { "personId": "ada-lane" }, "sessionId": "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f" } }
{ "node": "n1", "op": "session.send", "args": { "as": { "personId": "ada-lane" }, "sessionId": "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f", "text": "hello" }, "key": "hub:send" }
{ "node": "n1", "op": "session.answer", "args": { "as": { "personId": "ada-lane" }, "sessionId": "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f", "actionId": "act-1", "answer": { "kind": "allow" } }, "key": "hub:answer" }
{ "node": "n1", "op": "session.interrupt", "args": { "as": { "personId": "ada-lane" }, "sessionId": "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f" }, "key": "hub:interrupt" }
{ "node": "n1", "op": "session.stop", "args": { "as": { "personId": "ada-lane" }, "sessionId": "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f" }, "key": "hub:stop" }
{ "node": "n1", "op": "session.restart", "args": { "as": { "personId": "ada-lane" }, "sessionId": "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f" }, "key": "hub:restart" }
{ "node": "n1", "op": "session.remove", "args": { "as": { "personId": "ada-lane" }, "sessionId": "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f" }, "key": "hub:remove" }
{ "node": "n1", "op": "session.setModel", "args": { "as": { "personId": "ada-lane" }, "sessionId": "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f", "model": "sonnet-test" }, "key": "hub:model" }
{ "node": "n1", "op": "session.setPermissionMode", "args": { "as": { "personId": "ada-lane" }, "sessionId": "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f", "mode": "default" }, "key": "hub:mode" }
{ "node": "n1", "op": "session.history", "args": { "as": { "personId": "ada-lane" }, "sessionId": "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f" } }
{ "node": "n1", "op": "session.item", "args": { "as": { "personId": "ada-lane" }, "sessionId": "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f", "itemId": "item-1" } }
{ "node": "n1", "op": "session.action", "args": { "as": { "personId": "ada-lane" }, "sessionId": "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f", "actionId": "act-1" } }
{ "node": "n1", "op": "session.input", "args": { "as": { "personId": "ada-lane" }, "sessionId": "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f", "data": "aGk=" } }
{ "node": "n1", "op": "session.resize", "args": { "as": { "personId": "ada-lane" }, "sessionId": "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f", "cols": 80, "rows": 24 } }
```

## 9. Events (`WS /v1/events`)

A WebSocket on the socket, `ws://fleet/v1/events`, at the path's version. It sends JSON messages `{ t, node, body }`:

| `t` | `body` |
|---|---|
| `status` | `{ status }`: a node went `online`, `stale` or `offline` |
| `inventory` | `{ panes, invVersion }`: a node's lanes changed (the result of `inventory.get`, §8) |
| `health` | the node's health report |
| `conflict` | `{ name, nodes }`: a lane name went into conflict (the nodes whose windows claim it), or out of it (`[]`) |
| `alert` | an alert (§14); `node` is the alert's node, or "" |
| `delivery` | a delivery's new state: the `Delivery` of §6.2 with `stale` |
| `lane` | a lane event (§7) |
| `job` | a background job's state, as `GET /v1/jobs` lists it (§8, Background jobs) |
| `run` | a lane's Run, whenever it changes (§7.2) |
| `rollout` | the Rollout as it stands now (§5.4): committed, halted or resumed. `node` is "" — the fleet's own state, no node's |

**On connecting,** a client first gets each node's `status`, then each online node's latest `inventory` and `health`, then each job not ended and the latest jobs that ended (`job`), then every lane's Run (`run`). Every event after that comes as it happens.

**Reconnecting.** Deliveries, lane events, alerts and conflicts that happened while a client was away are not replayed. Read them from `/v1/deliveries`, `/v1/lane-events?since=` and `/v1/alerts` after each reconnect.

**A client that doesn't read** is closed with 1013 once 8 MiB of events wait for it. It gets the current state first when it reconnects.

```example events-connect
WS /v1/events
---
{"t":"status","node":"n1","body":{"status":"online"}}
{"t":"status","node":"n2","body":{"status":"offline"}}
{"t":"inventory","node":"n1","body":{"panes":"{{any}}","invVersion":"{{number}}"}}
{"t":"health","node":"n1","body":"{{any}}"}
```

These were sent while the examples above ran:

```example events-conflict events
{"t":"conflict","node":"n1","body":{"name":"dup","nodes":["n1"]}}
```

```example events-alert events
{"t":"alert","node":"n1","body":{"id":"{{number}}","at":"{{time}}","node":"n1","kind":"lane_conflict","detail":{"name":"dup","claims":["{{unordered}}",{"node":"n1","workerId":"{{workerId}}"},{"node":"n1","workerId":"{{workerId}}"}]}}}
```

```example events-delivery events
{"t":"delivery","node":"n1","body":{"id":"kira:doc:1","node":"n1","target":{"lane":"w1"},"state":"delivered","queuedAt":"{{time}}","notAfter":"{{time}}","sessionId":"{{uuid:w1-session}}","typedAt":"{{time}}","deliveredAt":"{{time}}","stale":false}}
```

```example events-lane events
{"t":"lane","node":"n1","body":{"v":1,"t":"lane","seq":"{{number:le3}}","event":"finished","node":"n1","window":"w1","lane":"w1","sessionId":"{{uuid:w1-session}}","at":"{{time}}","status":"done","firstLine":"STATUS: DONE","bg":1,"crons":0,"tasks":[{"type":"shell","label":"Check the docs links"}]}}
```

That turn end said DONE with a background task still running, so `w1`'s Run waited on it:

```example events-run events
{"t":"run","node":"n1","body":{"lane":"w1","node":"n1","sessionId":"{{uuid:w1-session}}","phase":"waiting","wait":{"on":"background","tasks":[{"type":"shell","label":"Check the docs links"}]},"deadline":"{{time}}","overdue":false,"outcome":"done","line":"STATUS: DONE","since":"{{time}}","source":"hook"}}
```

The Rollout changed while the examples above ran: the control plane's own updater rolled back from its Version and recorded it in its state file, so the fleet halted it (§5.4; the routes' writes there were refused and changed nothing). Every change is one event, a commit and a resume too:

```example events-rollout events
{"t":"rollout","node":"","body":{"version":"{{string:cp}}","controlPlaneCommittedAt":null,"soakMinutes":30,"halted":true,"haltedBy":"control-plane","haltReason":"fleet health","haltedAt":"{{time}}"}}
```

## 10. Errors

**Every refusal says whether anything ran.** `executed: "no"` is safe to retry. `executed: "maybe"` means the side effect may have happened: ask `op.status` with the same key, and never retry blindly.

**Statuses** (plan/RECONCILIATION.md rulings 3 and 45):
- On `POST /v1/op`, `POST /v1/deliveries` and `POST /v1/deliveries/<id>/cancel`, every outcome is status 200, refusals included: `{ ok: false, error }` (§6, §8).
- A body that doesn't fit is the exception: 400 for one that doesn't fit the route, 415 for one that isn't JSON, 413 for one over 1 MiB, each `{ ok: false, error }` (`bad_args`, or `too_large` over the limit). On `/v1/op` it also carries `store: null, storeSeq: null`: nothing was sent to a node.
- An unknown delivery id is 404 `{ error: "no_such_delivery" }`, on `GET` and on cancel.
- On the Rollout routes (§5.4), a write its caller may not make is 403 `{ error: "not_allowed", message }`, and a write the state refuses is 409 `{ error, message }`; a body that doesn't fit is 400; while the fleet holds new work for its own update they answer 503 `updating`.
- On `/v1/files`, a refusal before the first byte has the status of §12.

| Code | Executed | Means | Example |
|---|---|---|---|
| `bad_args` | no | The request or the op's arguments don't fit: an unknown op, a missing or extra key, a field of the wrong type, a delivery id without its client's name. | `err-bad-args`, `err-not-json`, `deliver-bad`, `deliver-malformed` |
| `unknown_op` | no | The node doesn't know an op the fleet does: an older agent. `update.apply` on a node whose agent didn't announce the `update` capability is refused the same way, by the fleet, before anything is sent (§8). | none: needs an older agent |
| `denied` | no | The node's policy refuses it: an op left out of its `ops`, a `protected` lane for `lane.stop`, a folder lanes may not start in. | `op-lane-stop-protected` |
| `no_pane` | no | No such lane, worker or window, or the pane isn't the one expected (another server, window or session). | `err-no-pane`, `deliver-no-lane` |
| `menu_open` | no | `pane.send`: a menu is on the screen. A delivery waits instead. | `err-menu-open` |
| `no_input_box` | no | `pane.send`: no input box on the screen, such as a shell, or Claude Code still starting. | `err-no-input-box` |
| `draft_present` | no | `pane.send`: the owner's own text is in the input box. | `err-draft-present` |
| `busy` | no | Another typist holds the pane's lock (`lockedPanes`), or 8 bulk ops already wait for the node. | none: needs a lock held from outside |
| `name_taken` | no | `lane.start` of a name registered anywhere in the fleet, or being started; a `session.create` title that a tmux window or another session already has; `worktree.add` of a branch that exists. | `err-name-taken` |
| `lane_conflict` | no | Two windows claim the lane name: address one by its worker id. | `err-lane-conflict`, `deliver-conflict` |
| `too_large` | no | A body over 1 MiB, a message over 512 KiB, a file over 25 MiB or over the node's disk budget. | none: a body over 1 MiB |
| `timeout` | no | The deadline passed before the side effect started, or a read had no answer in time. | none: needs a stalled node |
| `node_offline` | no | The node isn't connected. Nothing is queued anywhere else. | `err-node-offline`, `deliver-offline` |
| `uncertain` | maybe | The side effect may have happened: the connection dropped after it started, or the key's first attempt never finished. | none: needs a drop in mid-op (the drills have one) |
| `internal` | maybe | The node or the fleet failed while acting, or sent a code this client doesn't know (§2). | none |
| `id_conflict` | no | A delivery id already used with another target or text. | `deliver-id-conflict` |
| `no_session` | no | A delivery to a pane with no live Claude Code session (no session file, or its process gone) that isn't waiting for one to start (§6.1). | `deliver-no-session` |
| `already_typed` | no | `cancel` of a delivery past `queued`. | `cancel-typed` |
| `updating` | no | The fleet or the node holds new work while it updates (503 from the fleet). Narrowing, revoking, `lane.stop`, `job.cancel` and `delivery.cancel` still run; a delivery already queued waits (`unavailable`). | none: needs an update in progress |
| `not_allowed` | no | `file.put`: a file the attachment policy refuses (not an allowed kind, or a text file that isn't UTF-8). `update.apply`: without the hub's signed assertion for exactly this node and Version (§5.4), then a Version above the control plane's own (RL11) or a halted Rollout (RL12). The Rollout routes answer 403 (who asks) or 409 (what is asked) with it too. A session op or `WS /v1/sessions` on the worker socket. | `op-update-apply` |
| `unavailable` | no | The session daemon is not installed on the node, or it is not answering. Nothing was started. | none |
| `rejected` | no | The session daemon refused the call. `detail.rpcCode` is its JSON-RPC code. Nothing was started. | none |

```example err-bad-args
POST /v1/op
x-morndo-client: kira
content-type: application/json

{ "lane": "w1", "op": "pane.paste", "args": {} }
---
400

{ "ok": false, "error": { "code": "bad_args", "executed": "no", "message": "{{string}}" }, "store": null, "storeSeq": null }
```

```example err-not-json
POST /v1/op
x-morndo-client: kira
content-type: text/plain

send hello to w1
---
415

{ "ok": false, "error": { "code": "bad_args", "executed": "no", "message": "{{string}}" }, "store": null, "storeSeq": null }
```

```example err-no-pane
POST /v1/op
x-morndo-client: kira
content-type: application/json

{ "lane": "nobody", "op": "pane.send", "args": { "text": "Hello?" }, "key": "kira:doc-send-nobody" }
---
200

{ "ok": false, "error": { "code": "no_pane", "executed": "no", "message": "{{string}}" }, "store": null, "storeSeq": null }
```

`w1` shows a menu:

```example err-menu-open
POST /v1/op
x-morndo-client: kira
content-type: application/json

{ "lane": "w1", "op": "pane.send", "args": { "text": "Over the menu?" }, "key": "kira:doc-send-menu" }
---
200

{ "ok": false, "error": { "code": "menu_open", "executed": "no", "message": "{{string}}" }, "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

The owner has half a thought typed in `w1`'s box:

```example err-draft-present
POST /v1/op
x-morndo-client: kira
content-type: application/json

{ "lane": "w1", "op": "pane.send", "args": { "text": "Over the draft?" }, "key": "kira:doc-send-draft" }
---
200

{ "ok": false, "error": { "code": "draft_present", "executed": "no", "message": "{{string}}" }, "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

```example err-no-input-box
POST /v1/op
x-morndo-client: kira
content-type: application/json

{ "lane": "sh1", "op": "pane.send", "args": { "text": "ls" }, "key": "kira:doc-send-shell" }
---
200

{ "ok": false, "error": { "code": "no_input_box", "executed": "no", "message": "{{string}}" }, "store": "{{uuid:store}}", "storeSeq": "{{number}}" }
```

```example err-name-taken
POST /v1/op
x-morndo-client: lanes
content-type: application/json

{ "node": "n1", "op": "lane.start", "args": { "name": "w1", "cwd": "{{string:w2-dir}}" }, "key": "lanes:doc-start-w1-again" }
---
200

{ "ok": false, "error": { "code": "name_taken", "executed": "no", "message": "{{string}}" }, "store": null, "storeSeq": null }
```

```example err-lane-conflict
POST /v1/op
x-morndo-client: kira
content-type: application/json

{ "lane": "dup", "op": "pane.send", "args": { "text": "Which one?" }, "key": "kira:doc-send-dup" }
---
200

{ "ok": false, "error": { "code": "lane_conflict", "executed": "no", "message": "{{string}}" }, "store": null, "storeSeq": null }
```

```example err-node-offline
POST /v1/op
x-morndo-client: hub
content-type: application/json

{ "node": "n2", "op": "inventory.get", "args": {} }
---
200

{ "ok": false, "error": { "code": "node_offline", "executed": "no", "message": "{{string}}" }, "store": null, "storeSeq": null }
```

## 11. The hook relay and its bodies

Each node runs a hook relay on `127.0.0.1:8787` (the agent's `relayPort`). Claude Code's HTTP hooks and the node's hook scripts post there, so `~/.claude/settings.json` can be the same on every machine.
- **Acknowledging.** The relay answers once the event is durable in the node's hook stream, and before any network I/O.
- **On to the fleet.** The node sends the events on, in order, and the fleet keeps each one until every subscriber has it (§13).
- **Web pages are refused.** A request with an `Origin` header comes from a web page, never from a hook, and the relay refuses it.

### 11.1 Paths and answers

| Path | What | Answer | Kept |
|---|---|---|---|
| `/cc` | tool-call progress (`PreToolUse` and the like) | 204, empty, always: a slow answer would stall the session | the latest per session |
| `/sl` | the status line's data | 204, empty, always | the latest per session |
| `/hook/stop` | a turn's end (`Stop`) | 200 `{"ok":true,"queued":true}`, or the status ask (below) | every one |
| `/hook/failure` | a turn ended on an API error (`StopFailure`) | 202 | every one |
| `/notify` | a message for the owner | 202 | every one |
| `/file` | a file for the owner: `{ path, … }` | 202 (413 over 25 MiB, 400 for a path that isn't absolute, 403 where files are never shared, 404 when missing) | a copy, by the node's file rules |

When the stream can't be written (a full disk), the script paths answer 503 so the calling script's own fallback runs, while `/cc` and `/sl` still answer 204 and count the event as dropped. Claude Code treats an HTTP hook's non-2xx answer, or no answer, as a non-blocking error (§15).

**The status ask.** A lane's answer starts with a status line (§7). When Claude Code's own Stop body comes from a lane whose answer has none, the relay asks for it once: it answers 200 `{"decision":"block","reason":…}`, Claude Code goes on with the reason as its instruction, and the next Stop is the turn's end. The asked Stop is kept with `"statusAsked": true` added to its body, so subscribers still get the answer it carried; the fleet makes no lane event of it. It asks only when all of these hold:
- the body is Claude Code's `Stop` (`hook_event_name`), from a window the relay placed (§11.2);
- the Stop wasn't itself caused by a Stop hook (`stop_hook_active` false): so once per turn, far below Claude Code's limit of eight in a row;
- no background task is running and no wake-up is scheduled (`background_tasks`, `session_crons` empty);
- the policy's `statusContract.mode` is `ask` (the default) and the lane isn't in `statusContract.exempt` (default `["manager"]`).

The relay also asks the orchestrator lanes once for a short, plain digest or card (the reply style ask: apps/node-agent/README.md).

```example hook-stop-asked
POST http://127.0.0.1:8787/hook/stop
content-type: application/json

{
  "session_id": "{{uuid:w1-session}}",
  "transcript_path": "/home/user/.claude/projects/-home-user-docs/w1.jsonl",
  "cwd": "/home/user/docs",
  "permission_mode": "default",
  "hook_event_name": "Stop",
  "stop_hook_active": false,
  "last_assistant_message": "I pushed the branch.",
  "background_tasks": [],
  "session_crons": []
}
---
200
content-type: application/json

{"decision":"block","reason":"Start a short answer with one line saying where this lane stands, then stop: STATUS: DONE, STATUS: BLOCKED, STATUS: NEEDS DECISION, or STATUS: WAITING <on what> for <N> min. Don't redo the work."}
```

### 11.2 Identity

The relay adds the node's name and the window the event came from, found in this order:
1. the pane in the body's `TMUX_PANE`;
2. the pane where the body's `session_id` runs;
3. the body's own `window`, such as a `notify` sent from outside any pane.

### 11.3 The bodies

**The relay accepts Claude Code's own hook JSON on every path** (§15). Every hook carries `session_id`, `transcript_path`, `cwd` and `hook_event_name`.
- **`Stop`** adds `last_assistant_message`, `background_tasks` (a list) and `session_crons` (a list).
- **`StopFailure`** adds `error_type` and `error_message`. `error_type` is one of: `rate_limit`, `overloaded`, `authentication_failed`, `oauth_org_not_allowed`, `account_on_hold`, `billing_error`, `invalid_request`, `model_not_found`, `server_error`, `max_output_tokens`, `cloud_credential_error`, `unknown`.
- **`PreToolUse`** adds `tool_name`, `tool_input` and `tool_use_id`.

**For compatibility it also accepts the bodies of the owner's older hook scripts:**
- Stop: `{ window, cwd, session_id, branch, changed, ahead, text, background, crons }`.
- StopFailure: `{ window, session_id, error }`.
- `/notify` and `/file`: `{ window?, text?, path?, … }`.

**Lane events (§7) read either form:**
- the text from `last_assistant_message` or `text`;
- the counts from the length of `background_tasks` and `session_crons`, or from `background` and `crons`;
- the error from `error_type` or `error`.

Section 7 has a Stop body and a StopFailure body in each form. The other paths:

```example hook-pretooluse
POST http://127.0.0.1:8787/cc
content-type: application/json

{
  "session_id": "{{uuid:w1-session}}",
  "transcript_path": "/home/user/.claude/projects/-home-user-docs/w1.jsonl",
  "cwd": "/home/user/docs",
  "permission_mode": "default",
  "hook_event_name": "PreToolUse",
  "tool_name": "Bash",
  "tool_input": { "command": "npm run docs", "description": "Build the docs" },
  "tool_use_id": "toolu_01docs"
}
---
204
```

```example hook-statusline
POST http://127.0.0.1:8787/sl
content-type: application/json

{ "session_id": "{{uuid:w1-session}}", "transcript_path": "/home/user/.claude/projects/-home-user-docs/w1.jsonl", "cwd": "/home/user/docs", "workspace": { "current_dir": "/home/user/docs" }, "version": "2.1.293" }
---
204
```

```example hook-notify
POST http://127.0.0.1:8787/notify
content-type: application/json

{ "window": "w1", "text": "The docs build is green." }
---
202
```

```example hook-file
POST http://127.0.0.1:8787/file
content-type: application/json

{ "window": "w1", "path": "{{string:notes}}", "caption": "the notes" }
---
202
```

### 11.4 What a subscriber receives

Each event reaches every subscriber that takes its path (§13) as `POST <url>`. The body is the event as JSON: `{ streamId, seq, at, path, node, window, late?, body }`. The header `Idempotency-Key: <node>:<streamId>:<seq>` comes with it.
- `body` is the hook's body as posted, except for `/file`. There the file's path is replaced by `ref`, `name` and `size`, and the bytes come from `GET /v1/files/<node>/<ref>` (§12).
- `late` marks an event the node sent after a long time offline.

```example sub-stop subscriber
POST /fleet/hook
idempotency-key: n1:{{uuid:stream}}:{{number}}
content-type: application/json

{ "streamId": "{{uuid:stream}}", "seq": "{{number}}", "at": "{{time}}", "path": "/hook/stop", "node": "n1", "window": "w1",
  "body": { "session_id": "{{uuid:w1-session}}", "transcript_path": "/home/user/.claude/projects/-home-user-docs/w1.jsonl", "cwd": "/home/user/docs", "permission_mode": "default", "hook_event_name": "Stop", "last_assistant_message": "STATUS: DONE\nThe docs build is green.", "background_tasks": [{ "id": "task-1", "type": "shell", "status": "running", "description": "Check the docs links", "command": "npm run docs:links" }], "session_crons": [] } }
```

```example sub-stop-compat subscriber
POST /fleet/hook
idempotency-key: n1:{{uuid:stream}}:{{number}}

{ "streamId": "{{uuid:stream}}", "seq": "{{number}}", "at": "{{time}}", "path": "/hook/stop", "node": "n1", "window": "w1",
  "body": { "window": "w1", "cwd": "/home/user/docs", "session_id": "{{uuid:w1-session}}", "branch": "docs/api", "changed": 3, "ahead": 1, "text": "STATUS: BLOCKED\nThe staging key is missing.", "background": 0, "crons": 1 } }
```

```example sub-failure subscriber
POST /fleet/hook
idempotency-key: n1:{{uuid:stream}}:{{number}}

{ "streamId": "{{uuid:stream}}", "seq": "{{number}}", "at": "{{time}}", "path": "/hook/failure", "node": "n1", "window": "w1",
  "body": { "session_id": "{{uuid:w1-session}}", "transcript_path": "/home/user/.claude/projects/-home-user-docs/w1.jsonl", "cwd": "/home/user/docs", "permission_mode": "default", "hook_event_name": "StopFailure", "error_type": "rate_limit", "error_message": "Rate limit exceeded. Please retry after 60 seconds." } }
```

```example sub-cc subscriber
POST /fleet/hook
idempotency-key: n1:{{uuid:stream}}:{{number}}

{ "streamId": "{{uuid:stream}}", "seq": "{{number}}", "at": "{{time}}", "path": "/cc", "node": "n1", "window": "w1",
  "body": { "session_id": "{{uuid:w1-session}}", "transcript_path": "/home/user/.claude/projects/-home-user-docs/w1.jsonl", "cwd": "/home/user/docs", "permission_mode": "default", "hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": { "command": "npm run docs", "description": "Build the docs" }, "tool_use_id": "toolu_01docs" } }
```

The window of a `notify` comes from its body: no pane or session sent it.

```example sub-notify subscriber
POST /fleet/hook
idempotency-key: n1:{{uuid:stream}}:{{number}}

{ "streamId": "{{uuid:stream}}", "seq": "{{number}}", "at": "{{time}}", "path": "/notify", "node": "n1", "window": "w1", "body": { "window": "w1", "text": "The docs build is green." } }
```

```example sub-file subscriber
POST /fleet/hook
idempotency-key: n1:{{uuid:stream}}:{{number}}

{ "streamId": "{{uuid:stream}}", "seq": "{{number}}", "at": "{{time}}", "path": "/file", "node": "n1", "window": "w1",
  "body": { "window": "w1", "caption": "the notes", "ref": "{{string:ref}}", "name": "hello.txt", "size": 6 } }
```

## 12. Files

`GET /v1/files/<node>/<ref or path>` streams a file from a node:
- **The target.** A value that starts with `/` or `~` is a path, read under the node's file rules (never its secrets or Morndo's own state). Anything else is the `ref` of a file sent through the relay's `/file`. Either is URL-encoded as one segment.
- **The answer.** The bytes, with their size in `x-file-size`.
- **A refusal before the first byte** is `{ ok: false, error }` with status 400 (bad args, such as a missing file), 403 (denied), 413 (too large), 503 (node offline), 504 (timeout) or 502 (uncertain or internal), else 404.
- **A download that ends short of `x-file-size`, or runs past it,** is cut off, so a client sees an error and never a clean short file.

```example files-ref
GET /v1/files/n1/{{uri:ref}}
---
200
content-type: application/octet-stream
x-file-size: 6

hello
```

```example files-path
GET /v1/files/n1/{{uri:notes}}
---
200
x-file-size: 6

hello
```

```example files-missing
GET /v1/files/n1/%2Fnowhere%2Fmissing.txt
---
400

{ "ok": false, "error": { "code": "bad_args", "executed": "no", "message": "{{string}}" } }
```

## 13. The subscriber contract

A subscriber is a URL in the fleet's config (`subscribers: [{ name, url, paths }]`) that takes the events of the hook paths it lists. The fleet's hook bus delivers to it this way:
- **In order, one event in flight.** Each `(node, streamId)` stream is delivered in `seq` order, with one request in flight per stream and subscriber. Streams and subscribers don't wait for each other.
- **At least once.** An event can come again (after a fleet restart, a timeout, a lost answer). Skip one whose `Idempotency-Key` you have seen; keep the keys for a day.
- **Retries.** An answer of 408, 429 or 5xx, or no answer within 10 s, is retried with backoff from 1 s up to 10 minutes. After 20 attempts the event goes to dead letters with a `dead_letter` alert. Any other 4xx goes to dead letters at once.

**What a subscriber owes the bus:**
- Answer 2xx once you have the event: stored, or acted on.
- Never refuse an event for a reason of your own downstream: a chat service that blocks you, a handler that failed, a restart under way. Keep what you can't act on yet, durably, and act later.
- An event you keep refusing holds up every later event of its stream, for up to about two hours of retries.

The fleet raises `subscriber_lagging` (§14) when a subscriber's oldest undelivered event is older than 60 seconds.

The `subscriber` examples in §11.4 are what such a subscriber receives. Lane state events travel in each node's stream under the path `/lane`, but they reach clients as lane events (§7): they never go to subscribers, and are never counted as unrouted hooks (`unrouted_hook`).

## 14. Alerts

An alert is something for the owner to look at that changes no state. Each one is an audit row `{ id, at, node, kind, detail }`, kept 90 days, served by `GET /v1/alerts` and sent as the `alert` event. The hub shows them in its app and pushes the urgent ones (the protocol's `urgentAlert`); any other client may take them too.

| Kind | When | `detail` |
|---|---|---|
| `instance_conflict` | a second instance of a node was refused, because the live one answered the instance check | `{ live, refused, source }` |
| `source_changed` | a node's network source address changed: possibly a stolen node key | `{ from, to }` |
| `clock_offset` | a node's clock is more than 2 s off. Nothing depends on the clocks agreeing. | `{ offsetMs }` |
| `rate_limited` | a node sent more messages than its rate allows, and was disconnected | `{}` |
| `lane_conflict` | a lane name got a second claimant | `{ name, claims: { node, workerId }[] }` |
| `dead_letter` | a subscriber refused an event, or the event failed 20 times; once per subscriber until a delivery to it succeeds again | `{ subscriber, streamId, seq, path, reason, attempts }` |
| `backlog_full` | a subscriber's backlog reached 50,000 events | `{ subscriber, cap, droppedProgress, deadLettered }` |
| `unrouted_hook` | the first event of a script path that no subscriber takes | `{ path, events }` |
| `delivery_waiting` | a delivery still `queued`, `typed` or `held` after 2, 15 and 60 minutes, once each; never while it waits `earlier` behind another to its lane | `{ id, lane, state, reason, minutes }` |
| `draft_stashed` | a node stashed a lane's unsent draft so its deliveries could go in (§4, `stashed`); once per delivery | `{ id, lane \| workerId, since, at, chars, copy }` |
| `journal_unreadable` | a line of the fleet's revocation journal (`revoked.log` beside fleet.db) the start could not read and skipped; the rest still applied | `{ file, line, why }` |
| `record_keyring_missing` | the hub, not the fleet: the keyring that opens the chat text the hub keeps sealed is missing a key that text names (it started with a new key); the old text reads as sealed until the old keys are added with `morndo keyring add <old file>` | `{ file }` (the keyring's file name, never the host's path) |
| `subscriber_lagging` | a subscriber's oldest undelivered event is older than 60 s | `{ subscriber, oldestAgeMs, streams }`: `streams`, the streams it holds up |
| `job_failed` | a background job exited non-zero, timed out or was lost; once per job (node, id) | `{ id, name, class, outcome }` |
| `job_unnoticed` | a job's notice was given up before its lane took it; once per job | `{ id, name, class, outcome }` |
| `engine_fallback` | a lane started on an engine its role reached only after passing over others (§8, `lane.start`) | `{ lane, role?, entry, skipped }`: `skipped`, `{ entry, reason }[]` |
| `rollout_halted` | the Rollout was halted — the owner's hand or a machine's rollback (§5.4); no machine takes the Version until it is resumed. Urgent. | `{ version, machine, reason }` |
| `update_rolled_back` | a machine's updater rolled back to the Version it ran (a node's health, or the control plane's own state file, then with node null); once per accepted attempt (the fleet's issued id, §5.4). Ignored reports are folded per machine into at most one a day, with `ignored` (the last reason) and `count`. Urgent. | `{ machine, version, target?, reason?, attempt?, ignored?, count? }` |
| `update_rollback_failed` | a machine's updater says its rollback failed: it runs a Version it cannot vouch for; once per accepted attempt, ignored ones folded as above. Urgent. | `{ machine, version, target?, reason?, attempt?, ignored?, count? }` |
| `update_skew_blocked` | the control plane's updater held its own apply: a joined node's agent protocol falls outside the target Release's range, so nothing ran (RL11, updates §4.2, §7). One alert per Version and node list, however often the state file repeats the same hold. Not urgent. | `{ version, nodes }` |
| `connection` | kept for a node's Connections service (`docs/design/secret-store/README.md`, `AlertSink`); nothing raises it yet | |

## 15. Sources

- Claude Code hooks: the common input fields; the `Stop`, `StopFailure` and `PreToolUse` inputs; an HTTP hook's non-2xx answer or connection failure is a non-blocking error. https://code.claude.com/docs/en/hooks, read 2026-10-08.
- Claude Code hooks: an HTTP hook's 2xx JSON answer is read as a command hook's output; a Stop hook's `decision: "block"` with a `reason` keeps the turn going; `stop_hook_active`; the cap of eight continuations in a row. https://code.claude.com/docs/en/hooks, read 2026-10-13.
- Claude Code status line: the JSON a status line command receives. https://code.claude.com/docs/en/statusline, read 2026-10-08.
- The transcript and session-file shapes the delivery receipt reads are Claude Code internals, undocumented. Each is pinned by a recorded example in `test/fixtures/claude-code/`, from Claude Code 2.1.293, so a change shows as a failing test.
- Node.js `http` over a Unix socket (`socketPath`): https://nodejs.org/docs/latest-v24.x/api/http.html#httprequestoptions-callback, read 2026-10-06.
- `ws` 8, a client over a Unix socket through `createConnection`: https://github.com/websockets/ws/blob/master/doc/ws.md, read 2026-10-07.
