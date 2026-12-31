export type EngineComparatorOp = "=" | ">" | ">=" | "<" | "<=" | "^";

export interface ParsedVersion {
  parts: [number, number, number];
  precision: 1 | 2 | 3;
}

export interface EngineClause {
  op: EngineComparatorOp;
  bound: ParsedVersion;
}

export type ParseEngineRangeResult =
  | { ok: true; clauses: EngineClause[] }
  | { ok: false; error: string };

const CLAUSE_SOURCE = "(?:\\^|>=|<=|>|<|=)?\\d+(?:\\.\\d+){0,2}(?:-[0-9A-Za-z.-]+)?";
const CLAUSE_RE = /^(\^|>=|<=|>|<|=)?(\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?)$/;

/**
 * Anchored ECMA-262 regex for the supported `engine` range grammar.
 * Shared with `rawConfigSchema` so Zod validation and `xlinter/schema.json`
 * enforce the exact syntax `parseEngineRange` accepts.
 */
export const ENGINE_RANGE_PATTERN = new RegExp(
  `^\\s*${CLAUSE_SOURCE}(?:\\s+${CLAUSE_SOURCE})*\\s*$`,
);

const SUPPORTED_SYNTAX_HINT =
  'supported syntax: bare version or =, >, >=, <, <=, ^ directly before a version, space-separated (for example ">=0.4.0 <1.0.0", "^0.4.0")';

/** Parse an `engine` range string into ANDed comparator clauses or an actionable syntax error. */
export function parseEngineRange(range: string): ParseEngineRangeResult {
  const trimmed = range.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      error: `invalid engine range ${JSON.stringify(range)}: range must not be empty; ${SUPPORTED_SYNTAX_HINT}`,
    };
  }
  const clauses: EngineClause[] = [];
  for (const token of trimmed.split(/\s+/)) {
    const m = CLAUSE_RE.exec(token);
    if (!m) {
      return {
        ok: false,
        error: `invalid engine range ${JSON.stringify(range)}: unsupported syntax near ${JSON.stringify(token)}; ${SUPPORTED_SYNTAX_HINT}`,
      };
    }
    const op = (m[1] ?? "=") as EngineComparatorOp;
    const bound = parseVersion(m[2] ?? "");
    if (!bound) {
      return {
        ok: false,
        error: `invalid engine range ${JSON.stringify(range)}: unsupported syntax near ${JSON.stringify(token)}; ${SUPPORTED_SYNTAX_HINT}`,
      };
    }
    clauses.push({ op, bound });
  }
  return { ok: true, clauses };
}

/** Build the actionable config-error message for a rejected `engine` range string. */
export function formatEngineRangeError(range: string): string {
  const parsed = parseEngineRange(range);
  return parsed.ok
    ? `invalid engine range ${JSON.stringify(range)}; ${SUPPORTED_SYNTAX_HINT}`
    : parsed.error;
}

/**
 * Minimal semver-range check: comparators (`>=`, `>`, `<=`, `<`, `=`), caret
 * (`^x.y.z`), or a bare version; space-separated comparators are ANDed.
 * A bound with fewer than three components names every version that starts
 * with it, as in npm: `0.6` is `>=0.6.0 <0.7.0`, `>0.6` is `>=0.7.0`, and
 * `<=0.6` is `<0.7.0`.
 * Returns `false` if either `version` or `range` cannot be parsed.
 */
export function satisfies(version: string, range: string): boolean {
  const parsed = parseEngineRange(range);
  if (!parsed.ok) return false;
  return satisfiesClauses(version, parsed.clauses);
}

/** Evaluate an already-parsed engine range against `version`. */
export function satisfiesClauses(version: string, clauses: readonly EngineClause[]): boolean {
  const v = parseVersion(version);
  if (!v) return false;
  for (const { op, bound } of clauses) {
    const c = compareVersions(v.parts, bound.parts);
    const end = partialEnd(bound);
    // Whether `version` is past everything a partial bound names.
    const pastPartial = end !== undefined && compareVersions(v.parts, end) >= 0;
    switch (op) {
      case "=":
        if (end === undefined ? c !== 0 : c < 0 || pastPartial) return false;
        break;
      case ">=":
        if (c < 0) return false;
        break;
      case ">":
        if (end === undefined ? c <= 0 : !pastPartial) return false;
        break;
      case "<=":
        if (end === undefined ? c > 0 : pastPartial) return false;
        break;
      case "<":
        if (c >= 0) return false;
        break;
      case "^":
        if (c < 0) return false;
        if (compareVersions(v.parts, caretUpperBound(bound)) >= 0) return false;
        break;
    }
  }
  return true;
}

/** The first version after those a partial bound names (`1` -> 2.0.0, `1.2` -> 1.3.0); none for a full version. */
function partialEnd(bound: ParsedVersion): [number, number, number] | undefined {
  const [major, minor] = bound.parts;
  if (bound.precision === 1) return [major + 1, 0, 0];
  if (bound.precision === 2) return [major, minor + 1, 0];
  return undefined;
}

function caretUpperBound(bound: ParsedVersion): [number, number, number] {
  const [major, minor, patch] = bound.parts;
  // Lock on the leftmost non-zero component; partial zero bounds lock on their rightmost given part.
  if (major > 0 || bound.precision === 1) return [major + 1, 0, 0];
  if (minor > 0 || bound.precision === 2) return [0, minor + 1, 0];
  return [0, 0, patch + 1];
}

function parseVersion(s: string): ParsedVersion | undefined {
  const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-[0-9A-Za-z.-]+)?$/.exec(s.trim());
  if (!m) return undefined;
  const precision: 1 | 2 | 3 = m[3] !== undefined ? 3 : m[2] !== undefined ? 2 : 1;
  return {
    parts: [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)],
    precision,
  };
}

function compareVersions(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return 0;
}
