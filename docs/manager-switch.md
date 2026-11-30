# Switching the manager

`morndo-node manager` moves the manager between its tmux window and its session. It runs on the machine where that window and the node's session daemon run, the same place as `morndo-node run`. The fleet socket is `MORNDO_FLEET_SOCKET`. The lane name is `--name`, or `MORNDO_MANAGER_WINDOW`, or `manager`.

```
morndo-node manager session [--dry-run] [--name <window>] [--wait <seconds>]
morndo-node manager window  [--dry-run] [--name <window>] [--wait <seconds>]
```

`--dry-run` prints the plan and changes nothing. `--wait` is how long each wait may last, in seconds (default 120). A refusal is one sentence on stderr and exit 1. Usage is exit 2.

The command does not delete the working folder, the session file, or a delivery row. It does not kill a process it did not start. The person closes the window.

## Before

On the fleet's lane list, the name has one claimant.

- Towards the session, that claimant is the tmux window. The node's inventory has its folder and a session id. The folder is on this machine.
- Towards the window, that claimant is the session. Its folder is still there, and its session id is the one the window had.

Two claimants, a missing session id, or a missing folder: the command refuses and changes nothing. Stop if the single row is not the manager you mean.

## To the session

`morndo-node manager session`

1. Holds the manager queue for that name, and goes on only when the fleet answers that it holds it. A delivery addressed by the name or by that pane's id is not typed and not sent. The hold is kept in the fleet's database. It ends when the command releases it, or when the command times out. An error after the hold is taken releases it before the command exits. Four hours after it was taken, which is longer than `--wait` twice, is only the limit for a command that dies.
2. Asks the session daemon whether it answers, before the window is closed. If it does not, the hold is released and the window stays. Then it waits until the window is no longer listed. Close the window. The command does not close it. If the wait runs out, the hold is released. If the create is still refused after the window has closed, the window is started again from the note.
3. Creates the session with that session id and that folder, so the session resumes there. A pane on another account is created with that account. The pane's permission mode is the session's too.
4. Waits until the name's one claimant is that session. If the wait runs out, the hold is released.
5. Releases the queue. A delivery the fleet stored nothing of, including one sent while the queue was held or while the session was not running, is sent once when the hold ends or the session is running. A delivery already waiting on the node for the name is sent to the session once it is the one claimant.

## Back to the window

`morndo-node manager window`

1. Holds the queue, the same hold as the way to the session, and goes on only when the fleet accepted it.
2. Waits for the session's turn to end, up to a minute. If it is still running, the command interrupts the turn the way a person would and waits for it to settle, up to fifteen seconds. A message the session accepted during that turn is in the conversation before the release. A message the session did not take stays in the hub's queue and is put to the window once.
3. Releases the session on this machine, through the session daemon: a stop, then a remove. The stop is not a kill. The fleet refuses a release from every caller, and the node refuses one the same way. The cockpit does not release a session.
4. Starts the window in the same folder with `claude --resume <id>`. A pane on another account is started with that account's `CLAUDE_CONFIG_DIR`. The session's permission mode is the window's too.
5. Waits until the window is the one claimant. A wait that runs out releases the hold.
6. Releases the queue. A row the fleet stored nothing of is typed into the window once. A row the fleet took and did not answer stays sending and is asked about again with the same id until the answer is known, then delivered once. A row already delivered to the session is not pasted again. The text a re-send needs is kept with the row until that row is delivered or given up, so a hub that restarts during a hold, a session restart, or a rollback still delivers once. A finished row keeps the length and the hash of that text. A delivery that was waiting on the node stays for the window.

## After

- To the session: the lane list shows one claimant, and its id is the session. The folder is unchanged. A message sent while the session is asking a question is accepted. A `[buttons]` card the session writes is a Decision, read from the text the hub already relays, the same Decision as the card the window had open. Answering that card sends the choice to the Manager once, through the manager queue. The session's own question stays the session's to take.
- A delivery addressed by a lane's name reaches a session lane of that name. The desktop follows a picked lane onto its session. A lane that moved from its window to its session is that same lane.
- To the window: the lane list shows one claimant, the window, in the same folder. The session file is still on disk. Delivery rows are still in the hub.

## Again, and rollback

Each step can run again. A trip has its own operation keys, so window, session, window, session all act. A repeated key within one trip answers once. If the command stops after the window is closed, run the same command again: it keeps the folder, the session id, the account and the trip, and continues. A wait that runs out releases the hold. `morndo-node manager window` while that window is the only claimant releases the queue and leaves the window as it is.

The rollback of a session is `morndo-node manager window`. The rollback of a window is `morndo-node manager session`. `morndo-node manager window` when the name has no claimant starts the window from the note.

## Rehearsal

`test/node-sessions/manager-switch.test.ts` runs both directions on a temporary fleet, with the hub's queue in the rig. A message sent through the hub during the switch reaches the session once. A `[buttons]` card the stand-in writes after the switch becomes a Decision. A delivery queued during the rollback reaches the window through that queue. It uses the stand-in CLI unless `MORNDO_CLAUDE_BIN` is set, in which case that binary is the CLI for the window and the session.
