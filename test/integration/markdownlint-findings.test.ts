import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { lintProject } from "../../src/index.js";

/** Promises of docs/adapters/markdownlint.md, checked against the real markdownlint library. */

const dirs: string[] = [];

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

/** Lints one file with only the line-length and trailing-spaces rules on. */
async function lintFile(name: string, text: string, rules: Record<string, string> = {}) {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-markdownlint-")));
  dirs.push(cwd);
  await writeFile(path.join(cwd, name), text);
  await writeFile(path.join(cwd, ".xlinter.yaml"), JSON.stringify({
    version: 1, discovery: "walk", ignore: [".xlinter.yaml"],
    adapters: {
      markdownlint: { config: { default: false, MD009: true, MD013: true }, rules },
    },
  }));
  return lintProject({ cwd });
}

/** Line 3 has 91 characters; the default limit is 80. */
const longLine = `# Title\n\n${"x ".repeat(45)}y\n`;

describe("a finding for an upstream error", () => {
  it("carries the description with the error detail, the column span and the rule's URL", async () => {
    const { findings } = await lintFile("a.md", longLine);
    expect(findings).toMatchObject([{
      ruleId: "markdownlint/MD013",
      kind: "mismatch",
      message: "Line length: Expected: 80; Actual: 91",
      remediation: expect.stringMatching(/https:\/\/\S+\/md013\.md/),
    }]);
    expect(findings[0]?.locator).toMatchObject({ file: "a.md", line: 3, column: 81 });
    // The span ends with character 91. The page does not say whether endColumn is inclusive.
    expect([91, 92]).toContain(findings[0]?.locator.endColumn);
  });

  it("passes the upstream fixInfo through as fix", async () => {
    const { findings } = await lintFile("a.md", "# Title\n\ntext \n");
    expect(findings).toMatchObject([{ ruleId: "markdownlint/MD009" }]);
    expect(findings[0]?.fix).toEqual({ editColumn: 5, deleteCount: 1 });
  });
});

it('filters out findings of a rule set to "off", also when a comment in the file enables it', async () => {
  const text = `<!-- markdownlint-enable MD013 -->\n\n${longLine}`;
  expect((await lintFile("a.md", text)).findings).toMatchObject([{ ruleId: "markdownlint/MD013" }]);
  expect((await lintFile("a.md", text, { MD013: "off" })).findings).toEqual([]);
});

it("lints only targets whose path ends in .md", async () => {
  const { findings, instances } = await lintFile("a.md.txt", longLine);
  expect(findings).toEqual([]);
  expect(instances).toMatchObject([{ ruleType: "markdownlint", outcome: "na" }]);
});
