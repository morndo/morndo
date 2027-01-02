const fallback = "Logged in (unable to fetch user details)";
const named = "Logged in as demo@example.com";
const banner = "✓ Login successful!";
const expired = "Session expired. Please log in again.";
const signedOut = "Not logged in. Run agent login";

// Description, expected login status, stdout, stderr, email, exit status.
export const cursorStatusCases = [
  ["plain fallback", "ok", fallback],
  ["fallback with a banner", "ok", `${banner}\n${fallback}\n`],
  ["fallback with an indented tick", "ok", `  ✓  ${fallback.toUpperCase()}\r\n`],
  ["named browser login", "ok", `✓ ${named}\n`, "", "demo@example.com"],
  ["named browser login with details", "ok", `✓ ${named}\nAuthentication tokens stored securely.\n`, "", "demo@example.com"],
  ["structured browser login", "ok", '{"authMethod":"cursor.com"}'],
  ["an expired session in place of the status", "unknown", "Logged in (session expired; please log in again)\n"],
  ["an API key in brackets", "unknown", "Logged in (API key)\n"],
  ["an email inside bracket text", "unknown", `Logged in (sample notice: ${named})\n`],
  ["a suffix on the fallback status", "unknown", `${fallback} (expired)\n`],
  ["an empty identity", "unknown", "✓ Logged in as \n"],
  ["a named login and an API key on stdout", "unknown", `${named}\nUsing an API key\n`],
  ["a fallback and an API key on stderr", "unknown", `${banner}\n${fallback}\n`, "WARNING: API_KEY mode\n"],
  ["a structured login and an API key on stderr", "unknown", '{"authMethod":"cursor.com"}\n', "Using an API key\n"],
  ["signed out", "missing", signedOut],
  ["fallback with known sign-out on stdout", "missing", `${fallback}\n${signedOut}\n`],
  ["named login with known sign-out on stderr", "missing", named, signedOut],
  ["status words inside a line", "unknown", `Expected output: ${named}\n`],
  ["bare status words", "unknown", "Logged in\n"],
  ["contradictory fallback with expiry on stdout", "missing", `${fallback}\n${expired}\n`],
  ["contradictory fallback with expiry on stderr", "missing", fallback, expired],
  ["contradictory fallback with expiry on stderr and a failed exit", "missing", fallback, expired, null, 1],
  ["contradictory named login with sign-out on stdout", "missing", `${named}\nSigned out.\n`],
  ["contradictory named login with a prompt to log in again on stderr", "missing", named, "WARNING: Please log in again.\n"],
  ["contradictory fallback with an unknown line on stdout", "unknown", `${fallback}\nSample notice.\n`],
  ["contradictory fallback with an unknown line on stderr", "unknown", fallback, "WARNING: Sample notice.\n"],
] as const;
