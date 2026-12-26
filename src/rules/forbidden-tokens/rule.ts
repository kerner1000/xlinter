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
const MASK = "\u0000";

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
          const json = serializeValue(node.value, { circular: MASK, nonFinite: "null" }) ?? "";
          const text = decodeJsonEscapes(json, maskAllowed(json, o.stripAllowed));
          scanText(text, o, (token, _offset, excerpt) => {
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
        scanText(maskAllowed(raw, o.stripAllowed), o, (token, offset, excerpt) => {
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

function maskAllowed(text: string, patterns: string[]): string {
  for (const pattern of patterns) {
    text = text.replace(new RegExp(pattern, "g"), (m) => MASK.repeat(m.length));
  }
  return text;
}

/** Decode from the original JSON so an allowlist cannot leave half of an escape to scan. */
function decodeJsonEscapes(json: string, masked: string): string {
  const parts: string[] = [];
  let start = 0;
  for (const escape of json.matchAll(/\\(?:u[0-9a-f]{4}|.)/g)) {
    const encoded = escape[0];
    const end = escape.index + encoded.length;
    const covered = masked.slice(escape.index, end) === MASK.repeat(encoded.length);
    parts.push(masked.slice(start, escape.index), covered ? MASK : JSON.parse(`"${encoded}"`) as string);
    start = end;
  }
  parts.push(masked.slice(start));
  return parts.join("");
}

function scanText(
  text: string,
  o: Options,
  report: (token: string, offset: number, excerpt: string) => void,
): void {
  for (const token of o.tokens) {
    let idx = text.indexOf(token);
    while (idx !== -1) {
      if (boundaryHolds(text, idx, token, o.boundary)) {
        const from = Math.max(0, idx - 20);
        const to = Math.min(text.length, idx + token.length + 20);
        const excerpt = text.slice(from, to).replaceAll(MASK, "");
        report(token, idx, excerpt);
        idx = text.indexOf(token, idx + token.length);
      } else {
        idx = text.indexOf(token, idx + 1);
      }
    }
  }
}

function boundaryHolds(
  text: string,
  idx: number,
  token: string,
  boundary: Options["boundary"],
): boolean {
  if (boundary === "none") return true;
  const before = idx === 0 ? undefined : text[idx - 1];
  if (before !== undefined && WORD.test(before)) return false;
  if (boundary === "word") {
    const after = text[idx + token.length];
    if (after !== undefined && WORD.test(after)) return false;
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
