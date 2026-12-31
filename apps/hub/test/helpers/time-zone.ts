import { vi } from "vitest";

export function machineZone(timeZone: string) {
  const options = Intl.DateTimeFormat().resolvedOptions();
  return vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({ ...options, timeZone });
}
