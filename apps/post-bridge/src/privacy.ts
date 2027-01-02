import { caseFold } from "unicode-case-folding";

// Both approval checks use this display rule. Rust's text.rs is a terminal
// sanitizer, so a restriction there does not establish that JSON is reviewable.
const hidden = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/u;
export const hiddenCharacter = (c: string) => c !== " " && c !== "\t" && c !== "\n" && hidden.test(c);

// Matching after removing whitespace treats each run independently, including
// a wrap both inside a word and between words in the same phrase.
const compact = (value: string) => caseFold(value.normalize("NFKC")).normalize("NFKC").replace(/[\p{White_Space}\uFEFF]/gu, "");
type Node = { edges: Map<string, number>; fail: number; hit: boolean };

// Build one Aho–Corasick matcher per word list. Scanning each field takes
// time linear in the normalized input, even with repeated overlapping phrases.
export function privateMatcher(words: string[]): (value: string) => boolean {
  const node = (): Node => ({ edges: new Map(), fail: 0, hit: false });
  const trie = [node()];
  for (const word of words) {
    let at = 0;
    for (const c of compact(word)) {
      let next = trie[at]!.edges.get(c);
      if (next === undefined) {
        next = trie.length;
        trie[at]!.edges.set(c, next);
        trie.push(node());
      }
      at = next;
    }
    if (at !== 0) trie[at]!.hit = true;
  }
  if (trie.length === 1) return () => false;
  const step = (at: number, c: string) => {
    while (at !== 0 && !trie[at]!.edges.has(c)) at = trie[at]!.fail;
    return trie[at]!.edges.get(c) ?? 0;
  };
  const queue = [...trie[0]!.edges.values()];
  for (let i = 0; i < queue.length; i++) {
    const from = trie[queue[i]!]!;
    for (const [c, next] of from.edges) {
      const target = trie[next]!;
      target.fail = step(from.fail, c);
      target.hit ||= trie[target.fail]!.hit;
      queue.push(next);
    }
  }
  return value => {
    let at = 0;
    for (const c of compact(value)) {
      at = step(at, c);
      if (trie[at]!.hit) return true;
    }
    return false;
  };
}
