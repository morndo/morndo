// The push for the hub's own alerts, wired late (main.ts). Alerts are raised while the hub starts, before the notifications that
// push them exist; a push told before the wire is held and sent, in order, the moment the push is wired, so an alert raised at
// start (a lost record keyring, an unreadable revocation line) still reaches the person's devices.
export type AlertPush = {
  /** Tell the push an alert came in (whether it is urgent). Held until `wire`. */
  push(urgent: boolean): void;
  /** Wire the push: what was held is sent now, in order, and later pushes go straight through. Wiring again changes nothing. */
  wire(send: (urgent: boolean) => void): void;
};

export function lateAlertPush(): AlertPush {
  let send: ((urgent: boolean) => void) | null = null;
  const held: boolean[] = [];
  return {
    push(urgent) { if (send) send(urgent); else held.push(urgent); },
    wire(next) {
      if (send) return;
      send = next;
      for (const urgent of held.splice(0)) next(urgent);
    },
  };
}
