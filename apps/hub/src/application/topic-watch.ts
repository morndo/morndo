import type { Store } from "../adapters/store.ts";
import type { WorkModel } from "./work-model.ts";

/** Topics the console wrote from its own process (`morndo topics`). SQLite's `data_version` changes only when another
 * connection commits, so a running hub sees an outside write without reading every topic each second, and without a
 * port or a token for the console. On a change, the topics that differ from the last look are the ones to publish.
 * The hub's own writes refresh the look first (`refresh`), so they are not published twice. */
export class TopicWatch {
  readonly #store: Store;
  readonly #work: WorkModel;
  #version: unknown;
  #seen = new Map<string, string>();

  constructor(store: Store, work: WorkModel) {
    this.#store = store;
    this.#work = work;
    this.#version = this.#dataVersion();
    this.#seen = this.#look();
  }

  /** The ids of the topics another connection opened or changed since the last look. */
  changed(): string[] {
    const version = this.#dataVersion();
    if (version === this.#version) return [];
    this.#version = version;
    const before = this.#seen;
    this.#seen = this.#look();
    return [...this.#seen].filter(([id, fingerprint]) => before.get(id) !== fingerprint).map(([id]) => id);
  }

  /** The hub wrote topics itself and published them: take them as seen. */
  refresh(): void { this.#seen = this.#look(); }

  #dataVersion(): unknown { return this.#store.db.pragma("data_version", { simple: true }); }
  #look(): Map<string, string> {
    return new Map(this.#work.list().map(topic => [topic.id, JSON.stringify([topic.module, topic.name, topic.icon, topic.intro, topic.open])]));
  }
}
