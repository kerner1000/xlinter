import path from "node:path";
import { z } from "zod";
import { inspectSibling, type Sibling } from "../../engine/services.js";
import { defineRule } from "../../rule/define.js";

const basenameOption = z.string().min(1).regex(
  /^(?!\.{1,2}$)[^/\\]*$/,
  "Use a plain basename without / or \\, other than . or ..",
);

const options = z.strictObject({
  /** Basename of the anchor file (e.g. "AGENTS.md"). */
  left: basenameOption,
  /** Basename that must co-exist in the same directory (e.g. "CLAUDE.md"). */
  right: basenameOption,
  /** Also require left when right exists. */
  bidirectional: z.boolean().default(true),
});

function problem(info: Sibling, anchor: string, name: string) {
  const missing = `${anchor} has no sibling ${name}`;
  switch (info.kind) {
    case "file": return;
    case "missing": return { found: "missing", message: missing };
    case "directory": return {
      found: "directory", message: `${missing}: ${name} is a directory`,
      remediation: "Rename or remove the directory, then create the sibling file in its place.",
    };
    case "spelling": return {
      found: info.name, message: `${missing}: the entry has a different spelling`,
      remediation: "Rename the entry to the exact expected spelling, using a temporary name if needed.",
    };
    case "link-dir": return {
      found: "symlink to directory", message: `${missing}: the link points to a directory`,
      remediation: "Repoint the symlink to a regular file.",
    };
    case "dangling": return {
      found: "dangling symlink", message: `${missing}: the link target does not exist`,
      remediation: "Repair the symlink or restore its target file.",
    };
    case "loop": return {
      found: "symlink loop", message: `${missing}: the link chain loops or is too long`,
      remediation: "Break the loop or shorten the link chain so it resolves to a regular file.",
    };
    case "special": return {
      found: "non-regular file", message: `${missing}: the entry does not resolve to a regular file`,
      remediation: "Replace the entry with a regular file or a link to one.",
    };
    case "inaccessible": return {
      found: "inaccessible", message: `cannot inspect ${anchor}'s sibling ${name} (${info.code})`,
      remediation: "Check directory listing and traversal permissions, including any symlink targets.",
    };
  }
}

export const filePairingRule = defineRule<z.infer<typeof options>>({
  type: "file-pairing",
  meta: {
    summary: "Sibling files must co-exist (e.g. AGENTS.md ⇄ CLAUDE.md)",
    docs: new URL("../../../docs/rules/file-pairing.md", import.meta.url),
    defaultSeverity: "error",
    remediation: "Create the missing sibling file next to its pair.",
    optionsSchema: options,
  },
  async check(ctx) {
    const { left, right, bidirectional } = ctx.options;
    for (const target of ctx.targets) {
      const basename = path.posix.basename(target.relPath);
      const dir = path.posix.dirname(target.relPath);
      const expectSibling =
        basename === left ? right : bidirectional && basename === right ? left : undefined;
      if (expectSibling === undefined) continue;
      const siblingRel = dir === "." ? expectSibling : `${dir}/${expectSibling}`;
      const info = await inspectSibling(ctx.services.fs, path.dirname(target.absPath), expectSibling);
      const issue = problem(info, basename, expectSibling);
      if (!issue) continue;
      ctx.report({
        kind: info.kind === "missing" ? "absence" : info.kind === "inaccessible" ? "unobservable" : "mismatch",
        locator: { file: target.relPath },
        expected: siblingRel,
        ...issue,
      });
    }
  },
});
