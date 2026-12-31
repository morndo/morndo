export type OutsideMessage = { id: string; at: number; level: "now" | "later"; text: string; from: string; via: string };

function senderName(name: string): string {
  const clean = name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");
  return /(?:^|\s)via(?:\s|$)/i.test(clean) || /["\\]/.test(clean) ? JSON.stringify(clean) : clean;
}

// A sender claims `from`. The hub supplies `via`. Quote a name that could look like part of the attribution.
export function outsideSender(from: string, via: string): string {
  const token = senderName(via) || "unnamed token";
  return from === via ? token : `${senderName(from)} via ${token}`;
}
