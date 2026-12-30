type Question = { topic: string; headline: string };

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "can", "could", "do", "for", "in", "is", "it", "of", "on",
  "or", "our", "please", "shall", "should", "the", "this", "to", "we", "with", "would",
  "am", "auf", "das", "dem", "den", "der", "die", "ein", "eine", "es", "fur", "im",
  "ist", "mit", "oder", "soll", "sollen", "und", "von", "wir", "zu", "zum", "zur",
]);
const NUMBER_OR_ID = /\p{N}|^ny-/u;

function words(text: string): Set<string> {
  const folded = text.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "").replaceAll("ß", "ss");
  const tokens = folded.match(/[\p{L}\p{N}]+(?:[._-][\p{L}\p{N}]+)*/gu) ?? [];
  // Keep the separators inside versions and IDs so 1.2.1 and 1.1.2 remain different words.
  return new Set(tokens.flatMap(token => NUMBER_OR_ID.test(token) ? [token] : token.split(/[._-]/)).filter(word => !STOP_WORDS.has(word)));
}

function headlineWords(headline: string): Set<string> {
  const withoutOptionKeys = headline.replace(/(?<![\p{L}\p{N}_.-])option\s+[a-z0-9_-]{1,16}(?![\p{L}\p{N}_-])/giu, " ");
  const result = words(withoutOptionKeys);
  for (const word of ["approve", "choose", "option"]) result.delete(word);
  return result;
}

export function briefQuestionScore(left: Question, right: Question): number {
  const leftTopic = words(left.topic);
  const rightTopic = words(right.topic);
  const leftHeadline = headlineWords(left.headline);
  const rightHeadline = headlineWords(right.headline);
  const a = new Set([...leftTopic, ...leftHeadline]);
  const b = new Set([...rightTopic, ...rightHeadline]);
  const identifiersA = [...a].filter(word => NUMBER_OR_ID.test(word));
  const identifiersB = [...b].filter(word => NUMBER_OR_ID.test(word));
  // Either wording can omit a number or ID, but when both specify them they must agree.
  if (identifiersA.length && identifiersB.length && (identifiersA.length !== identifiersB.length || identifiersA.some(word => !b.has(word)))) return 0;
  const overlap = [...a].filter(word => b.has(word)).length;
  if (!overlap) return 0;
  const total = a.size + b.size - overlap;
  // A short headline can be generic enough to reach 0.6 across unrelated topics.
  if (overlap < total && leftHeadline.size <= 3 && rightHeadline.size <= 3 && ![...leftTopic].some(word => rightTopic.has(word))) return 0;
  return overlap / total;
}
