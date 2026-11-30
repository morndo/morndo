import type { ScreenSnapshot } from "@morndo/session-api";

export type TerminalUpdate =
  | { kind: "snapshot"; screen: ScreenSnapshot | null }
  | { kind: "output"; data: string }
  | { kind: "resized"; cols: number; rows: number };

export type SessionTerminal = {
  status: "connecting" | "live" | "reconnecting" | "unavailable";
  watch(sink: (update: TerminalUpdate) => void): () => void;
  resize(cols: number, rows: number): Promise<unknown>;
  input(data: string): Promise<unknown>;
};
