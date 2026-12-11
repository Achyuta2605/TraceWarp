/**
 * JSON helpers shared by recording, replay matching and diffing.
 */

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Stable JSON: object keys sorted, so two equal values always serialise the same way. */
export function canonical(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = sortKeys(v);
    }
    return out;
  }
  return value;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

/** Flattens a value into path → leaf pairs, e.g. {a: {b: [1]}} → {"a.b[0]": 1}. */
export function flatten(value: unknown, prefix = "", out: Map<string, unknown> = new Map()): Map<string, unknown> {
  if (Array.isArray(value)) {
    if (value.length === 0) out.set(prefix, []);
    value.forEach((v, i) => {
      flatten(v, `${prefix}[${i}]`, out);
    });
  } else if (value && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length === 0) out.set(prefix, {});
    for (const key of keys) flatten((value as Record<string, unknown>)[key], prefix ? `${prefix}.${key}` : key, out);
  } else {
    out.set(prefix, value);
  }
  return out;
}

export interface PathChange {
  path: string;
  before?: unknown;
  after?: unknown;
}

/** Leaf-level differences between two values. Paths present on only one side have one of before/after missing. */
export function jsonChanges(before: unknown, after: unknown): PathChange[] {
  const a = flatten(before);
  const b = flatten(after);
  const changes: PathChange[] = [];
  for (const [path, v] of a) {
    if (!b.has(path)) changes.push({ path, before: v });
    else if (!deepEqual(v, b.get(path))) changes.push({ path, before: v, after: b.get(path) });
  }
  for (const [path, v] of b) if (!a.has(path)) changes.push({ path, after: v });
  return changes;
}

/** Similarity of two strings in [0, 1]: edit distance for short strings, word overlap for long ones. */
export function textSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (x === y) return 1;
  if (!x.length || !y.length) return 0;
  if (x.length <= 400 && y.length <= 400) {
    return 1 - levenshtein(x, y) / Math.max(x.length, y.length);
  }
  return jaccard(words(x), words(y));
}

function words(s: string): Set<string> {
  return new Set(s.split(/[^\p{L}\p{N}_./-]+/u).filter(Boolean));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 1;
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return both / (a.size + b.size - both);
}

function levenshtein(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min((prev[j] as number) + 1, (cur[j - 1] as number) + 1, (prev[j - 1] as number) + cost);
    }
    prev = cur;
  }
  return prev[b.length] as number;
}

/**
 * How alike two tool inputs are, in [0, 1]: the mean similarity of the paths both sides have, less a small
 * penalty for each path only one side has. An optional setting such as Read's `limit` makes a call a little less
 * alike, not half as alike. Prose strings score by text similarity; numbers and identifier-like strings (ids,
 * codes, paths) must match exactly, because "order 1001" and "order 1002" are different calls however alike they
 * look.
 */
export function inputSimilarity(a: unknown, b: unknown): number {
  const x = flatten(a);
  const y = flatten(b);
  const all = new Set([...x.keys(), ...y.keys()]);
  if (all.size === 0) return 1;
  // Free-text notes that say why a call is made (Bash and Task's `description`) differ from run to run without
  // changing what the call does, so they do not count, unless there is nothing else to compare.
  const counted = [...all].filter((p) => !FREE_TEXT.has(p));
  const paths = counted.length ? counted : [...all];
  let shared = 0;
  let total = 0;
  let oneSided = 0;
  for (const path of paths) {
    if (!x.has(path) || !y.has(path)) {
      // Only an optional number or flag (Read's `limit`, Grep's `-n`) is a small difference. An extra list item
      // (one more id) or an extra string setting (Grep's output_mode) asks for something else.
      const v = x.has(path) ? x.get(path) : y.get(path);
      if (/\[\d+\]/.test(path) || (typeof v !== "number" && typeof v !== "boolean")) return 0;
      oneSided++;
      continue;
    }
    const s = leafSimilarity(x.get(path), y.get(path));
    // A differing id, number or path anywhere makes it another call, whatever the rest says.
    if (s === 0) return 0;
    shared++;
    total += s;
  }
  if (!shared) return 0;
  return Math.max(0, total / shared - ONE_SIDED_PENALTY * oneSided);
}

/** Top-level arguments that hold prose about the call, not what it acts on. */
const FREE_TEXT = new Set(["description"]);
/** What a path present on one side only costs: one extra optional setting still clears the 0.85 default. */
const ONE_SIDED_PENALTY = 0.1;

function leafSimilarity(a: unknown, b: unknown): number {
  if (deepEqual(a, b)) return 1;
  if (typeof a === "string" && typeof b === "string") {
    if (isIdentifier(a) || isIdentifier(b)) return sameIdentifier(a, b) ? 1 : 0;
    return proseSimilarity(a, b);
  }
  return 0;
}

/**
 * Prose with ids in it ("status of order 1001", "read logs/2026-11-01.txt"): the id-like words must be the same
 * (in any order), and only the other words are compared by text similarity. Without this, one changed digit in a
 * sentence scores 0.95 and answers a different call.
 */
function proseSimilarity(a: string, b: string): number {
  const x = splitProse(a);
  const y = splitProse(b);
  if (x.ids.length !== y.ids.length) return 0;
  const left = [...y.ids];
  for (const id of x.ids) {
    const i = left.findIndex((other) => sameIdentifier(id, other));
    if (i < 0) return 0;
    left.splice(i, 1);
  }
  if (!x.words.length && !y.words.length) return 1;
  return textSimilarity(x.words.join(" "), y.words.join(" "));
}

function splitProse(s: string): { ids: string[]; words: string[] } {
  const ids: string[] = [];
  const words: string[] = [];
  for (const raw of s.split(/\s+/)) {
    // Sentence punctuation and quotes around a word are not part of it ("runbook." is the word "runbook").
    const t = raw.replace(/^["'`([{<]+|["'`)\]}>,;:!?.]+$/g, "");
    if (!t) continue;
    // The same rule as isIdentifier, so "open-source" and "e.g." stay ordinary words.
    if (isIdentifier(t)) ids.push(t);
    else words.push(t);
  }
  return { ids, words };
}

/** Identifiers compare exactly, apart from the spelling of a relative path ("./src/a.ts" = "src/a.ts"). */
function sameIdentifier(a: string, b: string): boolean {
  const norm = (s: string) =>
    s
      .trim()
      .replace(/^(\.\/)+/, "")
      .replace(/\/+$/, "");
  return norm(a) === norm(b);
}

/** One token with a digit or a path/URL separator in it: R-500, 2026-11-24, ord_8f2a, runbooks/high-latency.md. */
export function isIdentifier(s: string): boolean {
  const t = s.trim();
  return t.length > 0 && !/\s/.test(t) && (/\d/.test(t) || /[/\\:]/.test(t) || /\.[a-z0-9]+$/i.test(t));
}

/**
 * The checkable details in an answer: numbers, codes and names with separators (R-500, checkout-api,
 * policies/retry-policy.md). Two answers that agree on these usually agree in substance even when the wording
 * differs, which plain text similarity cannot tell.
 */
export function keyFacts(text: string): Set<string> {
  // "1,000,000" and "1000000" are the same number; "1,2" (a list) is not a thousands separator, so it is left alone.
  const plain = text.toLowerCase().replace(/(?<![\d,.])\d{1,3}(?:,\d{3})+(?![\d,])/g, (n) => n.replace(/,/g, ""));
  // Letters and digits of any script, so "café-api" and "naïve-mode" are kept whole.
  const found = plain.match(/[\p{L}\p{N}]+(?:[-_./:][\p{L}\p{N}]+)+|\d+(?:\.\d+)?/gu) ?? [];
  return new Set(found.map((f) => f.replace(/\.(md|txt|json|ya?ml)$/, "")));
}

/** Share of key facts the two sets have in common (1 when neither has any). */
export function overlap(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 1;
  let both = 0;
  for (const x of a) if (b.has(x)) both++;
  return both / (a.size + b.size - both);
}
