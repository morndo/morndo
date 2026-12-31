import type { Store } from "../adapters/store.ts";

export const TIME_ZONE_SETTING = "time_zone";

export function namedTimeZone(value: unknown): string | null {
  const zone = typeof value === "string" ? value.trim() : "";
  if (!zone || zone.startsWith("+") || zone.startsWith("-")) return null;
  try { return new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone; }
  catch { return null; }
}

export function hubTimeZone(
  store?: Pick<Store, "setting">,
  machineZone: () => string | undefined = () => Intl.DateTimeFormat().resolvedOptions().timeZone,
): { zone: string; source: "set" | "this machine" | "UTC fallback" } {
  const set = namedTimeZone(store?.setting(TIME_ZONE_SETTING));
  if (set) return { zone: set, source: "set" };
  const machine = namedTimeZone(machineZone());
  return machine ? { zone: machine, source: "this machine" } : { zone: "UTC", source: "UTC fallback" };
}
