// Reassembly of `part` frames (ADR-0046). Slices of one message arrive in order, other frames may sit between them,
// and a message that does not finish within LIMITS.partAssembleMs is dropped. Past either byte cap the connection closes.
import { LIMITS } from "@morndo/protocol";

type PartialMessage = { of: number; next: number; data: string[]; bytes: number; timer: ReturnType<typeof setTimeout> };

export type PartIn = { id: string; n: number; of: number; data: string };

export class PartAssembler {
  #pending = new Map<string, PartialMessage>();
  #bytes = 0;
  #onTimeout: (id: string) => void;
  #onClose: (reason: string) => void;

  constructor(onTimeout: (id: string) => void, onClose: (reason: string) => void) {
    this.#onTimeout = onTimeout;
    this.#onClose = onClose;
  }

  stop(): void {
    for (const part of this.#pending.values()) clearTimeout(part.timer);
    this.#pending.clear();
    this.#bytes = 0;
  }

  // The joined message, or null while slices are still missing. A bad slice closes the connection.
  push(part: PartIn): string | null {
    const held = this.#pending.get(part.id);
    if (part.n !== (held?.next ?? 0) || (held !== undefined && part.of !== held.of)) {
      this.#onClose("a part arrived out of order");
      return null;
    }
    if (!held && this.#pending.size >= LIMITS.partPendingMax) {
      this.#onClose("too many parts are being assembled");
      return null;
    }
    const nextBytes = this.#bytes + Buffer.byteLength(part.data);
    if (nextBytes > LIMITS.partPendingBytes || (held?.bytes ?? 0) + Buffer.byteLength(part.data) > LIMITS.partMessageBytes) {
      this.#onClose("reassembled parts exceed the limit");
      return null;
    }
    const timer = held?.timer ?? setTimeout(() => this.#drop(part.id), LIMITS.partAssembleMs);
    if (!held) timer.unref();
    const row = held ?? { of: part.of, next: 0, data: [], bytes: 0, timer };
    row.data.push(part.data);
    row.bytes += Buffer.byteLength(part.data);
    row.next += 1;
    this.#bytes += Buffer.byteLength(part.data);
    if (row.next < row.of) { this.#pending.set(part.id, row); return null; }
    clearTimeout(row.timer);
    this.#pending.delete(part.id);
    this.#bytes -= row.bytes;
    return row.data.join("");
  }

  #drop(id: string): void {
    const row = this.#pending.get(id);
    if (!row) return;
    this.#pending.delete(id);
    this.#bytes -= row.bytes;
    this.#onTimeout(id);
  }
}
