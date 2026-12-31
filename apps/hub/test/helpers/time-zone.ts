import { vi } from "vitest";

export function machineZone(timeZone: string) {
  const format = Intl.DateTimeFormat;
  const local = new format();
  const options = local.resolvedOptions();
  vi.spyOn(local, "resolvedOptions").mockReturnValue({ ...options, timeZone });
  return vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (...args) {
    return args.length === 0 ? local : new format(...args);
  });
}
