// The Mac app's sign-in page (H3.2). The sheet opens /pair/app with a PKCE challenge. The hub asks for a
// passkey every time, then redirects to morndo://auth with a one-time code. The code itself lives in AccessService.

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

export function appSignInPage(device: string): string {
  const name = device.replace(/[&<>"']/g, (ch) => {
    if (ch === "&") return "&amp;";
    if (ch === "<") return "&lt;";
    if (ch === ">") return "&gt;";
    if (ch === "\"") return "&quot;";
    return "&#39;";
  });
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in Morndo for Mac</title></head>
<body><p>Sign in Morndo for Mac on ${name}?</p></body>
</html>
`;
}
