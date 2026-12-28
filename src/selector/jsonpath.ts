/**
 * Owned JSONPath parser — deliberately a small grammar:
 *
 *   $                     root
 *   .name                 named child (bare identifier)
 *   ['name'] / ["name"]   named child (quoted)
 *   [0]  [-1]             index child
 *   [*] or .*             wildcard
 *   [?@.f]                filter: field exists on the child
 *   [?@.f == 'v']         filter: equality against a literal (also !=, && chains)
 *
 * Filter subset (RFC 9535-shaped): `@.a` or `@.a.b` (max two members), `==`/`!=`
 * against a number or quoted-string literal, conjunction with `&&`, one optional
 * paren wrap. No `||`, no ordering comparisons, no functions, no path-vs-path.
 * Recursive descent (`..`), slices (`[a:b]`), unions (`[a,b]`), and backslashes
 * inside quotes remain RESERVED: they parse to an explicit error, so no selector
 * written today changes meaning when they arrive. Numbers have no leading zero,
 * and `-0` is a filter number but not an index, as in RFC 9535. A bad selector
 * is a config error (exit 2), never a lint failure.
 */

export type FilterOp = "==" | "!=";

export interface FilterConjunct {
  /** Members of the relative path: `@.a` => ["a"], `@.a.b` => ["a","b"]. Max 2. */
  members: readonly string[];
  /** Absent => bare existence test. */
  op?: FilterOp;
  literal?: string | number;
}

export type Segment =
  | { kind: "key"; key: string }
  | { kind: "index"; index: number }
  | { kind: "wildcard" }
  | { kind: "filter"; conjuncts: readonly FilterConjunct[] };

export class SelectorError extends Error {
  constructor(
    message: string,
    readonly selector: string,
    readonly column: number,
  ) {
    super(`${message} (in selector ${JSON.stringify(selector)}, col ${column})`);
    this.name = "SelectorError";
  }
}

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$-]*/;
const LEADING_ZERO = /^-?0\d/;

export function parseSelector(input: string): Segment[] {
  // Skip leading whitespace without shifting the columns in the original selector.
  const src = input.trimEnd();
  const start = src.length - src.trimStart().length;
  if (src[start] !== "$") {
    throw new SelectorError("selector must start with '$'", input, start + 1);
  }
  const segments: Segment[] = [];
  let i = start + 1;
  while (i < src.length) {
    const col = i + 1;
    const ch = src[i];
    if (ch === ".") {
      if (src[i + 1] === ".") {
        throw new SelectorError(
          "recursive descent '..' is reserved for a future xlinter version",
          input,
          col,
        );
      }
      i += 1;
      if (src[i] === "*") {
        segments.push({ kind: "wildcard" });
        i += 1;
        continue;
      }
      const m = IDENT.exec(src.slice(i));
      if (!m) {
        throw new SelectorError("expected a property name after '.'", input, i + 1);
      }
      segments.push({ kind: "key", key: m[0] });
      i += m[0].length;
      continue;
    }
    if (ch === "[") {
      const close = findClose(src, i, input);
      const inner = src.slice(i + 1, close).trim();
      if (inner.startsWith("?")) {
        segments.push({
          kind: "filter",
          conjuncts: parseFilter(inner.slice(1).trim(), input, col),
        });
      } else if (inner === "*") {
        segments.push({ kind: "wildcard" });
      } else if (/^-?\d+$/.test(inner)) {
        if (inner === "-0" || LEADING_ZERO.test(inner)) {
          const index = dropLeadingZeros(inner).replace("-0", "0");
          throw new SelectorError(
            `invalid index [${inner}] — an index has no leading zero or negative zero, write [${index}]`,
            input,
            col,
          );
        }
        segments.push({ kind: "index", index: Number(inner) });
      } else {
        const quoted = unquoteLiteral(inner);
        if (quoted !== undefined) {
          segments.push({ kind: "key", key: quoted });
        } else if (hasTopLevel(inner, ",")) {
          throw new SelectorError(
            "union selectors '[a,b]' are reserved for a future xlinter version",
            input,
            col,
          );
        } else if (hasTopLevel(inner, ":")) {
          throw new SelectorError(
            "slice selectors '[a:b]' are reserved for a future xlinter version",
            input,
            col,
          );
        } else {
          throw new SelectorError(
            `unrecognized bracket selector [${inner}] — expected [*], [<index>], ['name'], or [?@.field ...]`,
            input,
            col,
          );
        }
      }
      i = close + 1;
      continue;
    }
    throw new SelectorError(`unexpected character '${ch}'`, input, col);
  }
  return segments;
}

function parseFilter(expr: string, input: string, col: number): FilterConjunct[] {
  let body = expr;
  if (body.startsWith("(") && body.endsWith(")")) {
    body = body.slice(1, -1).trim();
  }
  if (hasTopLevel(body, "||")) {
    throw new SelectorError(
      "'||' is not supported in xlinter filters — use separate rule instances or an enum assertion",
      input,
      col,
    );
  }
  const parts = splitTopLevel(body, "&&");
  if (parts.length === 0 || parts.some((p) => p.trim() === "")) {
    throw new SelectorError("empty filter expression", input, col);
  }
  return parts.map((p) => parseConjunct(p.trim(), input, col));
}

function parseConjunct(part: string, input: string, col: number): FilterConjunct {
  const fnMatch = /^[A-Za-z_]+\s*\(/.exec(part);
  if (fnMatch) {
    throw new SelectorError("filter functions are not supported in xlinter filters", input, col);
  }
  if (!part.startsWith("@")) {
    throw new SelectorError(
      "filter comparisons must compare '@.field' against a number or quoted string literal",
      input,
      col,
    );
  }
  let rest = part.slice(1);
  const members: string[] = [];
  while (rest.startsWith(".")) {
    const m = IDENT.exec(rest.slice(1));
    if (!m) {
      throw new SelectorError("expected a property name after '.' in filter path", input, col);
    }
    members.push(m[0]);
    rest = rest.slice(1 + m[0].length);
  }
  if (members.length === 0) {
    throw new SelectorError(
      "bare '@' is not a valid filter — test existence with '@.field' or compare '@.field == <literal>'",
      input,
      col,
    );
  }
  if (members.length > 2) {
    throw new SelectorError(
      "filter paths support at most two members ('@.a' or '@.a.b')",
      input,
      col,
    );
  }
  rest = rest.trim();
  if (rest === "") {
    return { members };
  }
  const cmp = /^(<=|>=|=~|<|>)/.exec(rest);
  if (cmp) {
    throw new SelectorError(
      `filter comparisons support only '==' and '!=' (got '${cmp[1]}')`,
      input,
      col,
    );
  }
  const opMatch = /^(==|!=)\s*/.exec(rest);
  if (!opMatch) {
    throw new SelectorError(
      `unrecognized filter operator in '${part}' — supported: '==', '!=', bare existence`,
      input,
      col,
    );
  }
  const op = opMatch[1] as FilterOp;
  const litSrc = rest.slice(opMatch[0].length).trim();
  const literal = parseLiteral(litSrc, input, col);
  return { members, op, literal };
}

function parseLiteral(src: string, input: string, col: number): string | number {
  if (/^-?\d+(\.\d+)?$/.test(src)) {
    if (LEADING_ZERO.test(src)) {
      throw new SelectorError(
        `invalid filter number ${src} — a number has no leading zero, ` +
          `write ${dropLeadingZeros(src)}, or '${src}' to compare with a string`,
        input,
        col,
      );
    }
    return Number(src);
  }
  const quoted = unquoteLiteral(src);
  if (quoted !== undefined) return quoted;
  if (src.startsWith("@") || src.startsWith("$")) {
    throw new SelectorError(
      "filter comparisons must compare '@.field' against a number or quoted string literal",
      input,
      col,
    );
  }
  throw new SelectorError(
    `invalid filter literal '${src}' — use a number or a quoted string`,
    input,
    col,
  );
}

function dropLeadingZeros(number: string): string {
  return number.replace(/^(-?)0+(?=\d)/, "$1");
}

/** Unquote a single quoted string literal; returns undefined if anything lies outside it. */
function unquoteLiteral(src: string): string | undefined {
  if (src.length < 2) return undefined;
  const quote = src[0];
  if (quote !== "'" && quote !== '"') return undefined;
  return src.indexOf(quote, 1) === src.length - 1 ? src.slice(1, -1) : undefined;
}

function hasTopLevel(src: string, delim: string): boolean {
  return splitTopLevel(src, delim).length > 1;
}

/** Split on a delimiter, ignoring occurrences inside quotes. */
function splitTopLevel(src: string, delim: string): string[] {
  const parts: string[] = [];
  let quote: string | undefined;
  let start = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote !== undefined) {
      if (c === quote) quote = undefined;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === delim[0] && src.slice(i, i + delim.length) === delim) {
      parts.push(src.slice(start, i));
      start = i + delim.length;
      i += delim.length - 1;
    }
  }
  parts.push(src.slice(start));
  return parts;
}

/** Find the closing bracket. Every quoted name and literal passes through here. */
function findClose(src: string, open: number, original: string): number {
  let quoteStart: number | undefined;
  for (let j = open + 1; j < src.length; j++) {
    const c = src[j];
    if (quoteStart !== undefined) {
      if (c === "\\") {
        throw new SelectorError(
          "backslashes inside quotes are reserved for a future xlinter version — " +
            `write ' inside "..." and " inside '...'; no other character needs an escape, ` +
            "and a selector cannot spell a backslash",
          original,
          j + 1,
        );
      }
      if (c === src[quoteStart]) quoteStart = undefined;
      continue;
    }
    if (c === "'" || c === '"') {
      quoteStart = j;
      continue;
    }
    if (c === "]") return j;
  }
  if (quoteStart !== undefined) {
    const style = src[quoteStart] === "'" ? "single" : "double";
    throw new SelectorError(`unclosed ${style} quote`, original, quoteStart + 1);
  }
  throw new SelectorError("unclosed '['", original, open + 1);
}
