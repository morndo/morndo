import type { ModuleId, TopicKind } from "@morndo/cockpit-api";
import type { Store } from "./store.ts";

export type Topic = {
  id: string;
  module: ModuleId;
  kind: TopicKind;
  name: string;
  icon: string;
  intro: string;
  open: boolean;
};

type TopicRow = Omit<Topic, "open"> & { open: number };
const introContext = (id: string) => ({ table: "topics", row: id, column: "intro" });

export class WorkTables {
  readonly #store: Store;

  constructor(store: Store) { this.#store = store; }

  list(module?: ModuleId): Topic[] {
    const rows = module === undefined
      ? this.#store.db.prepare("SELECT * FROM topics ORDER BY created_at, id").all()
      : this.#store.db.prepare("SELECT * FROM topics WHERE module = ? ORDER BY created_at, id").all(module);
    return (rows as TopicRow[]).map(row => this.#topic(row));
  }

  get(id: string): Topic | null {
    const row = this.#store.db.prepare("SELECT * FROM topics WHERE id = ?").get(id) as TopicRow | undefined;
    return row ? this.#topic(row) : null;
  }

  has(id: string): boolean {
    return this.#store.db.prepare("SELECT 1 FROM topics WHERE id = ?").get(id) !== undefined;
  }

  insert(topic: Topic, at: number, actor: { id: string; kind: string }): void {
    this.#store.db.prepare(`
      INSERT INTO topics (id, module, kind, name, icon, intro, open, created_at, created_by, created_by_kind)
      VALUES (@id, @module, @kind, @name, @icon, @intro, @open, @at, @actorId, @actorKind)
    `).run({ ...topic, intro: this.#store.seals.seal(topic.intro, introContext(topic.id)), open: Number(topic.open), at, actorId: actor.id, actorKind: actor.kind });
  }

  update(id: string, patch: Partial<Pick<Topic, "name" | "icon" | "intro" | "open">>, renamedAt: number | null): void {
    this.#store.db.prepare(`
      UPDATE topics SET name = coalesce(@name, name), icon = coalesce(@icon, icon), intro = coalesce(@intro, intro),
        open = coalesce(@open, open), renamed_at = coalesce(@renamedAt, renamed_at) WHERE id = @id
    `).run({
      id, name: patch.name ?? null, icon: patch.icon ?? null, renamedAt,
      intro: patch.intro === undefined ? null : this.#store.seals.seal(patch.intro, introContext(id)),
      open: patch.open === undefined ? null : Number(patch.open),
    });
  }

  #topic(row: TopicRow): Topic {
    const { id, module, kind, name, icon, intro, open } = row;
    return { id, module, kind, name, icon, intro: this.#store.seals.reveal(intro, introContext(id)), open: open === 1 };
  }
}
