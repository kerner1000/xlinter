import path from "node:path";
import { z } from "zod";
import { defineRule } from "../../rule/define.js";

const options = z.strictObject({
  /**
   * Regex the first H1 text must satisfy. `${stem}` is substituted with the
   * regex-escaped filename stem before compilation.
   */
  pattern: z.string().min(1),
});

const FENCE_OPEN = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;

interface FenceState {
  readonly char: "`" | "~";
  readonly length: number;
}

function openFence(line: string): FenceState | undefined {
  const match = FENCE_OPEN.exec(line);
  const marker = match?.[1];
  if (!marker) return undefined;
  const char = marker[0];
  if (char !== "`" && char !== "~") return undefined;
  const info = match[2] ?? "";
  // CommonMark §4.5: backtick code fence info strings cannot contain backticks.
  if (char === "`" && info.includes("`")) return undefined;
  return { char, length: marker.length };
}

function closesFence(line: string, fence: FenceState): boolean {
  const match = FENCE_CLOSE.exec(line);
  const marker = match?.[1];
  return marker !== undefined && marker[0] === fence.char && marker.length >= fence.length;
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
      const text = await ctx.readText(target);
      const lines = text.split(/\r?\n/);
      let i = 0;
      // Skip a leading frontmatter block.
      if (lines[0]?.trim() === "---") {
        for (i = 1; i < lines.length; i++) {
          const t = lines[i]?.trim();
          if (t === "---" || t === "...") {
            i += 1;
            break;
          }
        }
      }
      let fence: FenceState | undefined;
      let h1: { text: string; line: number } | undefined;
      for (; i < lines.length; i++) {
        const line = lines[i] ?? "";
        if (fence) {
          if (closesFence(line, fence)) fence = undefined;
          continue;
        }
        const opened = openFence(line);
        if (opened) {
          fence = opened;
          continue;
        }
        if (line.startsWith("# ")) {
          h1 = { text: line.slice(2).trim(), line: i + 1 };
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
      const pattern = ctx.options.pattern.replaceAll("${stem}", escapedStem);
      if (!new RegExp(pattern).test(h1.text)) {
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
