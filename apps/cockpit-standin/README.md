# Cockpit stand-in

Run the loopback API with `node apps/cockpit-standin/src/main.ts --module gtm --port 0`.
Select a demo person with `?as=<personId>`. Requests without a person use the workspace owner.

To run live lanes, pass `--sessiond-socket <path> --session-cwd <dir>` for a running
`morndo-sessiond`. The stand-in creates a directory for each new session under that
root. Clients open `/api/cockpit/sessions` as a WebSocket and initialize using the
session protocol. Topic and stage work rights govern access to the session. Lane actions
start, stop and restart sessions through the cockpit API.

The stand-in keeps its world in memory and stops its sessions on SIGINT or SIGTERM.
The real hub keeps lanes running across its own restarts.
