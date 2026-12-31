import type { PageSummary, PageView, PagesView } from "@morndo/cockpit-api";
import { SealError } from "./record-seal.ts";
import type { Store } from "./store.ts";

const KEEP_MS = 60 * 24 * 60 * 60_000;
const PAGE_LIMIT = 100;
const SUMMARY = "slug, title, by_name, updated_at";

type Writer = { kind: "manager" | "worker"; token: string; name: string };
type Owner = { owner_token: string; owner_lane: string };
type SummaryRow = { slug: string; title: string; by_name: string; updated_at: number };
type PutResult = { page: PageSummary; created: boolean } | { error: "not_yours" | "too_many_pages" };

const context = (slug: string, column: "title" | "html") => ({ table: "own_pages", row: slug, column });
const mayWrite = (writer: Writer, page: Owner) =>
  writer.kind === "manager" || (writer.token === page.owner_token && writer.name === page.owner_lane);

export class PageStore {
  readonly #store: Store;

  constructor(store: Store) { this.#store = store; }

  list(now: number): PagesView {
    const rows = this.#store.db.prepare(`SELECT ${SUMMARY} FROM own_pages WHERE updated_at > ? ORDER BY updated_at DESC, rowid DESC`)
      .all(now - KEEP_MS) as SummaryRow[];
    return { items: rows.map(row => this.#summary(row)) };
  }

  read(slug: string, now: number): PageView | { error: "unreadable" } | null {
    const row = this.#store.db.prepare(`SELECT ${SUMMARY}, html FROM own_pages WHERE slug = ? AND updated_at > ?`)
      .get(slug, now - KEEP_MS) as (SummaryRow & { html: string }) | undefined;
    if (!row) return null;
    try {
      return { ...this.#summary(row), html: this.#store.seals.open(row.html, context(slug, "html")) };
    } catch (error) {
      if (error instanceof SealError) return { error: "unreadable" };
      throw error;
    }
  }

  put(writer: Writer, { slug, title, html }: Pick<PageView, "slug" | "title" | "html">, now: number): PutResult {
    const { db, seals } = this.#store;
    return db.transaction((): PutResult => {
      const oldest = now - KEEP_MS;
      const previous = db.prepare("SELECT owner_token, owner_lane FROM own_pages WHERE slug = ? AND updated_at > ?")
        .get(slug, oldest) as Owner | undefined;
      if (previous && !mayWrite(writer, previous)) return { error: "not_yours" };
      if (!previous) {
        const { count } = db.prepare("SELECT count(*) AS count FROM own_pages WHERE updated_at > ?").get(oldest) as { count: number };
        if (count >= PAGE_LIMIT) return { error: "too_many_pages" };
      }
      db.prepare(`INSERT INTO own_pages (slug, owner_token, owner_lane, title, html, by_name, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (slug) DO UPDATE SET owner_token = excluded.owner_token, owner_lane = excluded.owner_lane,
          title = excluded.title, html = excluded.html, by_name = excluded.by_name, updated_at = excluded.updated_at`)
        .run(slug, previous?.owner_token ?? writer.token, previous?.owner_lane ?? writer.name,
          seals.seal(title, context(slug, "title")), seals.seal(html, context(slug, "html")), writer.name, now);
      return { page: { slug, title, by: writer.name, updatedAt: new Date(now).toISOString() }, created: !previous };
    }).immediate();
  }

  remove(writer: Writer, slug: string, now: number): "not_yours" | "page_not_found" | null {
    const { db } = this.#store;
    return db.transaction(() => {
      const row = db.prepare("SELECT owner_token, owner_lane FROM own_pages WHERE slug = ? AND updated_at > ?")
        .get(slug, now - KEEP_MS) as Owner | undefined;
      if (!row) return "page_not_found";
      if (!mayWrite(writer, row)) return "not_yours";
      db.prepare("DELETE FROM own_pages WHERE slug = ?").run(slug);
      return null;
    }).immediate();
  }

  expire(now: number): string[] {
    const rows = this.#store.db.prepare("DELETE FROM own_pages WHERE updated_at <= ? RETURNING slug")
      .all(now - KEEP_MS) as { slug: string }[];
    return rows.map(row => row.slug);
  }

  #summary(row: SummaryRow): PageSummary {
    return {
      slug: row.slug, title: this.#store.seals.reveal(row.title, context(row.slug, "title")),
      by: row.by_name, updatedAt: new Date(row.updated_at).toISOString(),
    };
  }
}
