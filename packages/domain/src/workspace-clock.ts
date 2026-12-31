export function safeZone(zone: string): string {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
    return zone;
  } catch {
    return "UTC";
  }
}

export function zonedClock(ms: number, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(ms));
  const bag = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const hour = Number(bag.hour);
  return {
    year: Number(bag.year), month: Number(bag.month), day: Number(bag.day),
    hour: hour === 24 ? 0 : hour, minute: Number(bag.minute), second: Number(bag.second),
  };
}

export function utcAtLocal(year: number, month: number, day: number, hour: number, timeZone: string, minute = 0, second = 0): number {
  const want = Date.UTC(year, month - 1, day, hour, minute, second);
  let utc = want;
  for (let pass = 0; pass < 4; pass += 1) {
    const shown = zonedClock(utc, timeZone);
    const have = Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute, shown.second);
    if (have === want) return utc;
    utc += want - have;
  }
  // A clock change can skip the requested time. Keep the last estimate after the bounded search.
  return utc;
}
