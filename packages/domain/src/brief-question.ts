type Question = { topic: string; headline: string };

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "can", "could", "do", "for", "in", "is", "it", "of", "on",
  "or", "our", "please", "shall", "should", "the", "this", "to", "we", "with", "would",
  "am", "auf", "das", "dem", "den", "der", "die", "ein", "eine", "es", "fur", "im",
  "ist", "mit", "oder", "soll", "sollen", "und", "von", "wir", "zu", "zum", "zur",
]);
const NUMBER_OR_ID = /\p{N}|^ny-/u;

function words({ topic, headline }: Question): Set<string> {
  const folded = `${topic} ${headline}`.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "").replaceAll("ß", "ss");
  const tokens = folded.match(/[\p{L}\p{N}]+(?:[._-][\p{L}\p{N}]+)*/gu) ?? [];
  // Keep the separators inside versions and IDs so 1.2.1 and 1.1.2 remain different words.
  return new Set(tokens.flatMap(token => NUMBER_OR_ID.test(token) ? [token] : token.split(/[._-]/)).filter(word => !STOP_WORDS.has(word)));
}

export function briefQuestionScore(left: Question, right: Question): number {
  const a = words(left);
  const b = words(right);
  const identifiersA = [...a].filter(word => NUMBER_OR_ID.test(word));
  const identifiersB = [...b].filter(word => NUMBER_OR_ID.test(word));
  // Either wording can omit a number or ID, but when both specify them they must agree.
  if (identifiersA.length && identifiersB.length && (identifiersA.length !== identifiersB.length || identifiersA.some(word => !b.has(word)))) return 0;
  const overlap = [...a].filter(word => b.has(word)).length;
  return overlap ? overlap / (a.size + b.size - overlap) : 0;
}
