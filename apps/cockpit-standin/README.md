# Cockpit stand-in

Run the loopback API with `node apps/cockpit-standin/src/main.ts --module gtm --port 0`.
Select a demo person with `?as=<personId>`. Requests without a person use the workspace owner.

To run live lanes, pass `--sessiond-socket <path> --session-cwd <dir>` for a running
`morndo-sessiond`. The stand-in has no sign-in. Anyone who can reach its port can
act as the workspace owner and run agents as the Mac's user. Add
`--allow-terminal-lanes` only when you also intend to let those callers run login
shells as that user. The real hub keeps its authentication.

The stand-in creates a directory for each new session under the session root.
Clients open `/api/cockpit/sessions` as a WebSocket and initialize using the
session protocol. Topic and stage work rights govern access to the session.
The cockpit API files, stops, restarts and undoes lanes. Undo also stops the session.

The stand-in keeps its world in memory and stops its sessions on SIGINT or SIGTERM.
The real hub keeps lanes running across its own restarts.
