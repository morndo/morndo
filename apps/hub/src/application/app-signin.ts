// The Mac app's sign-in (H3.2). The web app serves /pair/app. The hub issues one WebAuthn challenge for that
// page's PKCE request, then the page opens morndo://auth itself from the verify route's JSON.

export const APP_CODE_TTL_MS = 60_000;

export type AppSignInQuery = { state: string; challenge: string; device: string };

export function appSignInQuery(params: URLSearchParams): AppSignInQuery | null {
  const state = params.get("state") ?? "";
  const challenge = params.get("code_challenge") ?? "";
  const method = params.get("code_challenge_method");
  const device = (params.get("device") ?? "").trim();
  if (state.length === 0 || state.length > 200) return null;
  if (challenge.length === 0 || challenge.length > 128) return null;
  if (method !== "S256") return null;
  if (device.length === 0 || device.length > 80) return null;
  return { state, challenge, device: device.slice(0, 40) };
}

export function appCallback(code: string, state: string): string {
  return `morndo://auth?${new URLSearchParams({ code, state }).toString()}`;
}

export function appStepUpCallback(state: string): string {
  return `morndo://step-up?${new URLSearchParams({ state }).toString()}`;
}
