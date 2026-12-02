// The Mac app's sign-in (H3.2), amended by S8 (H53). The Mac first registers its PKCE challenge, its state, its name and
// its install id with the hub, on its own connection (POST /api/cockpit/auth/sheet, no token). The sheet then opens the
// web app's /pair/app?flow=<id>, which reads only the flow: whoever serves that page can neither see nor swap the
// challenge. The hub issues one WebAuthn challenge per look at the page, and the page opens morndo://auth itself from
// the verify route's JSON, with a code bound to what was registered.
import { validate, type AppSheetRequest } from "@morndo/cockpit-api";

export const APP_CODE_TTL_MS = 60_000;
/** How long a registration waits for its sheet (the flows' five minutes). */
export const APP_SHEET_TTL_MS = 5 * 60_000;

/** What the Mac registered: the code the sheet's passkey approves is bound to it. */
export type AppSheetRegistration = { state: string; challenge: string; device: string; installId?: string };

/** The registration's body, as the contract's AppSheetRequest checks it. The name is trimmed and kept to 40 characters. */
export function appSheetRequest(body: unknown): AppSheetRegistration | null {
  const checked = validate<AppSheetRequest>("AppSheetRequest", body);
  if (!checked.ok) return null;
  const device = checked.value.deviceName.trim();
  // The app's install id is not a secret. Absent on a sign-in that has none; a later sign-in with the same id replaces that Mac.
  const installId = (checked.value.installId ?? "").trim();
  if (device.length === 0) return null;
  return {
    state: checked.value.state, challenge: checked.value.codeChallenge, device: device.slice(0, 40),
    ...(installId.length > 0 ? { installId } : {}),
  };
}

/** The page's look at its registration takes the flow and nothing else: a challenge, a state or a name in the page's
 * address is refused, so nothing the page's server put there can bind the code. */
export function appSheetFlow(params: URLSearchParams): string | null {
  const keys = [...params.keys()];
  const flow = params.get("flow") ?? "";
  if (keys.length !== 1 || keys[0] !== "flow" || flow.length === 0 || flow.length > 100) return null;
  return flow;
}

export function appCallback(code: string, state: string): string {
  return `morndo://auth?${new URLSearchParams({ code, state }).toString()}`;
}

export function appStepUpCallback(state: string): string {
  return `morndo://step-up?${new URLSearchParams({ state }).toString()}`;
}
