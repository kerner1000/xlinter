import path from "node:path";
import type { MicromarkToken } from "markdownlint";
import { lint as lintMarkdown } from "markdownlint/sync";
import { z } from "zod";
import { defineRule } from "../../rule/define.js";
import { regexStringWithSource } from "../../selector/schema.js";
import { readTextOrReport } from "../shared/read-doc.js";

const options = z.strictObject({
  /**
   * Regex the first H1 text must satisfy. `${stem}` is substituted with the
   * regex-escaped filename stem before compilation.
   */
  pattern: regexStringWithSource((pattern) => substituteStem(pattern, "stem")),
});

function substituteStem(pattern: string, escapedStem: string): string {
  // A function, because a string replacement would expand `$&`, `` $` `` and `$'` in the stem.
  return pattern.replaceAll("${stem}", () => escapedStem);
}

/**
 * Text of an ATX heading line after its `# ` opener: the optional closing
 * sequence (CommonMark 4.2: `#`s preceded by a space or tab, or forming the
 * whole content, followed only by spaces or tabs) is removed, then the rest is
 * trimmed. An escaped `\#` is not preceded by a space or tab, so it stays.
 */
function headingText(content: string): string {
  return content.replace(/(?:^|[ \t])#+[ \t]*$/, "").trim();
}

function fencedCodeLines(body: string): ReadonlySet<number> {
  const lines = new Set<number>();
  lintMarkdown({
    strings: { body },
    config: { default: false, "xlinter-collect-fences": true },
    frontMatter: null,
    noInlineConfig: true,
    customRules: [
      {
        names: ["xlinter-collect-fences"],
        description: "Collect fenced code lines for first-heading",
        tags: ["code"],
        parser: "micromark",
        function: (params) => collectFencedCodeLines(params.parsers.micromark.tokens, lines),
      },
    ],
  });
  return lines;
}

function collectFencedCodeLines(tokens: readonly MicromarkToken[], lines: Set<number>): void {
  const pending = [...tokens];
  for (let token = pending.pop(); token !== undefined; token = pending.pop()) {
    // markdownlint can reparse raw HTML blocks into synthetic Markdown tokens.
    if (token.type === "htmlFlow") continue;
    if (token.type === "codeFenced") {
      // The end position is exclusive, so column one leaves its line outside the fence.
      const lastLine = token.endColumn === 1 ? token.endLine - 1 : token.endLine;
      for (let line = token.startLine; line <= lastLine; line++) lines.add(line);
    } else {
      for (const child of token.children) pending.push(child);
    }
  }
}

const FRONTMATTER_OPEN = /^---[ \t]*$/;
const FRONTMATTER_CLOSE = /^(?:---|\.\.\.)[ \t]*$/;

function skipFrontmatter(lines: readonly string[]): number {
  if (!FRONTMATTER_OPEN.test(lines[0] ?? "")) return 0;
  for (let i = 1; i < lines.length; i++) {
    if (FRONTMATTER_CLOSE.test(lines[i] ?? "")) return i + 1;
  }
  return 0;
}

export const firstHeadingRule = defineRule<z.infer<typeof options>>({
  type: "first-heading",
  meta: {
    summary: "The first H1 of every matched markdown file matches a pattern",
    docs: new URL("../../../docs/rules/first-heading.md", import.meta.url),
    defaultSeverity: "error",
    remediation: "Add or fix the file's first `# ` heading to match the required pattern.",
    optionsSchema: options,
  },
  async check(ctx) {
    for (const target of ctx.targets) {
      const rawText = await readTextOrReport(ctx, target);
      if (rawText === undefined) continue;
      const text = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
      const lines = text.split(/\r\n|\r|\n/);
      const bodyStart = skipFrontmatter(lines);
      const fencedLines = fencedCodeLines(lines.slice(bodyStart).join("\n"));
      let h1: { text: string; line: number } | undefined;
      for (let i = bodyStart; i < lines.length; i++) {
        if (fencedLines.has(i - bodyStart + 1)) continue;
        const line = lines[i] ?? "";
        if (line.startsWith("# ")) {
          h1 = { text: headingText(line.slice(2)), line: i + 1 };
          break;
        }
        if (/^#{2,6} /.test(line)) break; // a lower heading before any H1
      }
      if (!h1) {
        ctx.report({
          kind: "absence",
          message: "no first-level heading found",
          locator: { file: target.relPath, line: 1 },
          expected: ctx.options.pattern,
          found: "no H1",
        });
        continue;
      }
      const stem = path.posix.basename(target.relPath).replace(/\.[^.]+$/, "");
      const escapedStem = stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = substituteStem(ctx.options.pattern, escapedStem);
      // Config validation compiles the pattern with a sample stem only; a real
      // stem can still break it (e.g. `-` inside a named group).
      let regex: RegExp;
      try {
        regex = new RegExp(pattern);
      } catch (e) {
        ctx.report({
          kind: "other",
          message: `pattern does not compile for stem ${JSON.stringify(stem)}: ${(e as Error).message}`,
          locator: { file: target.relPath, line: h1.line },
          expected: "a pattern that compiles for every matched file's stem",
          found: pattern,
          remediation:
            "Change the pattern so it compiles for this stem (keep ${stem} out of group names, quantifiers, and character classes), or exclude the file from targets.",
        });
        continue;
      }
      if (!regex.test(h1.text)) {
        ctx.report({
          kind: "mismatch",
          message: `first heading "${h1.text}" does not match the required pattern`,
          locator: { file: target.relPath, line: h1.line },
          expected: pattern,
          found: h1.text,
        });
      }
    }
  },
});
