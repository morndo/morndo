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

1. Holds the manager queue for that name. New deliveries are not typed and not sent.
2. Waits until the window is no longer listed. Close the window. The command does not close it.
3. Creates the session with that session id and that folder, so the session resumes there.
4. Waits until the name's one claimant is that session.
5. Releases the queue. A delivery still queued is sent to the session once.

## Back to the window

`morndo-node manager window`

1. Holds the queue.
2. Releases the session once, the keyed remove the protected name allows.
3. Starts the window in the same folder with `claude --resume <id>`.
4. Waits until the window is the one claimant.
5. Releases the queue. A row still queued is typed into the window once. A row already delivered to the session is not pasted again.

## After

- To the session: the lane list shows one claimant, and its id is the session. The folder is unchanged. A message sent while the session is asking a question is accepted.
- To the window: the lane list shows one claimant, the window, in the same folder. The session file is still on disk. Delivery rows are still in the hub.

## Again, and rollback

Each step can run again. If the command stops after the window is closed, run the same command again: it keeps the folder and the session id and continues. If it stops while the window is still the only claimant, the queue stays held until a run finishes. `morndo-node manager window` while that window is the only claimant releases the queue and leaves the window as it is.

The rollback of a session is `morndo-node manager window`. The rollback of a window is `morndo-node manager session`.

## Rehearsal

`test/node-sessions/manager-switch.test.ts` runs both directions on a temporary fleet. It uses the stand-in CLI unless `MORNDO_CLAUDE_BIN` is set, in which case that binary is the CLI for the window and the session.
