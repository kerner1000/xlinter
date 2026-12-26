import { z } from "zod";
import { defineRule } from "../../rule/define.js";
import { regexString, selectorString } from "../../selector/schema.js";
import type { Locator } from "../../rule/types.js";
import { readDocOrReport, readTextOrReport } from "../shared/read-doc.js";
import { serializeValue } from "../shared/serialize.js";

const options = z
  .strictObject({
    /** Literal substrings that must not occur. */
    tokens: z.array(z.string().min(1)).min(1),
    /**
     * word-left: the char before the token must not be [A-Za-z0-9_] (so
     * `status_code=` never trips token `code=`). word: additionally the char
     * after the token must not be [A-Za-z0-9_]. none: every occurrence counts.
     */
    boundary: z.enum(["word-left", "word", "none"]).default("word-left"),
    /** Allowed forms, stripped (length-preserving) before scanning. */
    stripAllowed: z.array(regexString).default([]),
    /** Format to parse when select is also set. */
    parse: z.enum(["yaml", "yaml-multi", "json", "frontmatter"]).optional(),
    /** Nodes the structured scan covers (requires parse); `$` is each whole document. */
    select: selectorString.optional(),
  })
  .superRefine((o, ctx) => {
    if (o.select !== undefined && o.parse === undefined) {
      ctx.addIssue({ code: "custom", message: "select requires parse" });
    }
  });

type Options = z.infer<typeof options>;

const WORD = /[A-Za-z0-9_]/;
const CIRCULAR_PLACEHOLDER = "\u0000";

export const forbiddenTokensRule = defineRule<Options>({
  type: "forbidden-tokens",
  meta: {
    summary: "Forbidden tokens must not appear, with boundary and allowed-form stripping",
    docs: new URL("../../../docs/rules/forbidden-tokens.md", import.meta.url),
    defaultSeverity: "error",
    remediation:
      "Remove or rephrase the flagged occurrence; allowed forms belong in stripAllowed, not in prose.",
    optionsSchema: options,
  },
  async check(ctx) {
    const o = ctx.options;
    if (o.parse !== undefined && o.select === undefined) {
      ctx.note(
        `Rule "${ctx.instanceId}" scans raw text because "parse" is set without "select". ` +
          'Add select: "$" to scan each parsed document, or remove "parse" to keep the raw scan.',
      );
    }
    for (const target of ctx.targets) {
      const file = target.relPath;
      if (o.parse !== undefined && o.select !== undefined) {
        const doc = await readDocOrReport(ctx, target, o.parse);
        if (!doc) continue;
        for (const node of doc.select(o.select)) {
          const circularRanges: Array<[number, number]> = [];
          const json =
            serializeValue(node.value, {
              circular: CIRCULAR_PLACEHOLDER,
              nonFinite: "null",
              onCircular: (start, end) => circularRanges.push([start, end]),
            }) ?? "";
          const jsonMask = maskAllowed(json, o.stripAllowed);
          for (const [start, end] of circularRanges) {
            jsonMask.fill(1, start, end);
          }
          const { text, mask } = decodeJsonEscapes(json, jsonMask);
          scanText(text, mask, o, (token, _offset, excerpt) => {
            ctx.report({
              kind: "forbidden",
              message: `forbidden token ${JSON.stringify(token)} found`,
              locator: { ...node.locator, file },
              expected: `no occurrence of ${JSON.stringify(token)}`,
              found: excerpt,
            });
          });
        }
      } else {
        const raw = await readTextOrReport(ctx, target);
        if (raw === undefined) continue;
        const mask = maskAllowed(raw, o.stripAllowed);
        scanText(raw, mask, o, (token, offset, excerpt) => {
          ctx.report({
            kind: "forbidden",
            message: `forbidden token ${JSON.stringify(token)} found`,
            locator: locateOffset(file, raw, offset),
            expected: `no occurrence of ${JSON.stringify(token)}`,
            found: excerpt,
          });
        });
      }
    }
  },
});

function maskAllowed(text: string, patterns: string[]): Uint8Array {
  const mask = new Uint8Array(text.length);
  for (const pattern of patterns) {
    for (const match of text.matchAll(new RegExp(pattern, "g"))) {
      const len = match[0].length;
      if (len > 0) {
        mask.fill(1, match.index, match.index + len);
      }
    }
  }
  return mask;
}

/** Decode from the original JSON so an allowlist cannot leave half of an escape to scan. */
function decodeJsonEscapes(
  json: string,
  jsonMask: Uint8Array,
): { text: string; mask: Uint8Array } {
  if (!json.includes("\\")) {
    return { text: json, mask: jsonMask };
  }
  const parts: string[] = [];
  const outMask = new Uint8Array(json.length);
  let outPos = 0;
  let start = 0;
  for (const escape of json.matchAll(/\\(?:u[0-9a-f]{4}|.)/g)) {
    const encoded = escape[0];
    const end = escape.index + encoded.length;
    const literalLen = escape.index - start;
    if (literalLen > 0) {
      parts.push(json.slice(start, escape.index));
      outMask.set(jsonMask.subarray(start, escape.index), outPos);
      outPos += literalLen;
    }
    const decoded = JSON.parse(`"${encoded}"`) as string;
    parts.push(decoded);
    const covered = isFullyMasked(jsonMask, escape.index, end) ? 1 : 0;
    outMask.fill(covered, outPos, outPos + decoded.length);
    outPos += decoded.length;
    start = end;
  }
  const tailLen = json.length - start;
  if (tailLen > 0) {
    parts.push(json.slice(start));
    outMask.set(jsonMask.subarray(start), outPos);
    outPos += tailLen;
  }
  return { text: parts.join(""), mask: outMask.subarray(0, outPos) };
}

function scanText(
  text: string,
  mask: Uint8Array,
  o: Options,
  report: (token: string, offset: number, excerpt: string) => void,
): void {
  for (const token of o.tokens) {
    let idx = text.indexOf(token);
    while (idx !== -1) {
      const maskedAt = lastMaskedIndex(mask, idx, idx + token.length);
      if (maskedAt !== -1) {
        idx = text.indexOf(token, maskedAt + 1);
        continue;
      }
      if (boundaryHolds(text, mask, idx, token, o.boundary)) {
        const from = Math.max(0, idx - 20);
        const to = Math.min(text.length, idx + token.length + 20);
        report(token, idx, buildExcerpt(text, mask, from, to));
        idx = text.indexOf(token, idx + token.length);
      } else {
        idx = text.indexOf(token, idx + 1);
      }
    }
  }
}

function lastMaskedIndex(mask: Uint8Array, start: number, end: number): number {
  for (let i = end - 1; i >= start; i--) {
    if (mask[i] === 1) return i;
  }
  return -1;
}

function isFullyMasked(mask: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (mask[i] !== 1) return false;
  }
  return true;
}

function buildExcerpt(text: string, mask: Uint8Array, from: number, to: number): string {
  const parts: string[] = [];
  let runStart = -1;
  for (let i = from; i < to; i++) {
    if (mask[i] === 0) {
      if (runStart === -1) runStart = i;
    } else if (runStart !== -1) {
      parts.push(text.slice(runStart, i));
      runStart = -1;
    }
  }
  if (runStart !== -1) {
    parts.push(text.slice(runStart, to));
  }
  return parts.join("");
}

function boundaryHolds(
  text: string,
  mask: Uint8Array,
  idx: number,
  token: string,
  boundary: Options["boundary"],
): boolean {
  if (boundary === "none") return true;
  if (idx > 0 && mask[idx - 1] === 0) {
    const before = text[idx - 1];
    if (before !== undefined && WORD.test(before)) return false;
  }
  if (boundary === "word") {
    const afterIdx = idx + token.length;
    if (afterIdx < text.length && mask[afterIdx] === 0) {
      const after = text[afterIdx];
      if (after !== undefined && WORD.test(after)) return false;
    }
  }
  return true;
}

function locateOffset(file: string, text: string, offset: number): Locator {
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < offset; i++) {
    if (text[i] === "\n") {
      line += 1;
      lineStart = i + 1;
    }
  }
  // A byte order mark that starts the file is not text, so what follows it on
  // line 1 begins in column 1. A hit on the mark itself is in column 1 too.
  const mark = line === 1 && offset > 0 && text.startsWith("\uFEFF") ? 1 : 0;
  return { file, line, column: offset - lineStart + 1 - mark };
}
