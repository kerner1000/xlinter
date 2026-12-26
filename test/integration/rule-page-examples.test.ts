import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { builtinRules, lintProject } from "../../src/index.js";

const cliPath = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const pagesDir = fileURLToPath(new URL("../../docs/rules/", import.meta.url));

/*
 * Each example starts with the whole .xlinter.yaml and ends with a console transcript.
 * Between them, take the files shown on the page in order, even when the input is also
 * YAML. Supply literal content here only for files the page names in prose.
 */
const shown = (language: string) => ({ language });
type Files = Record<string, string | { language: string }>;

const INPUTS: Record<string, Files[]> = {
  "cross-file": [{
    "alerting/alert-rules.yaml": shown("yaml"),
    "dashboards/overview.json": shown("json"),
  }],
  "file-name": [{ "docs/Setup Notes.md": "# Setup Notes\n" }],
  "file-pairing": [{ "packages/api/AGENTS.md": "# Agents\n" }],
  "first-heading": [{ "docs/rules/file-name.md": shown("markdown") }],
  "forbidden-tokens": [{ "i18n/locales/en.json": shown("json") }],
  "index-completeness": [{
    "docs/rules/README.md": "# Rule reference\n",
    "docs/rules/new-rule.md": "# new-rule\n",
  }],
  "node-table": [{ "alerting/alert-rules.yaml": shown("yaml") }],
  nodes: [{ "docs/rules/nodes.md": shown("markdown") }],
  text: [
    { "apps/example-app/RUNBOOK.md": shown("markdown") },
    { Makefile: shown("makefile") },
  ],
};

const cases = Object.entries(INPUTS).flatMap(([type, inputs]) =>
  inputs.map((files, index) => ({ type, number: index + 1, files })),
);

/** The fenced blocks of a page's `## Examples` section. */
function exampleBlocks(page: string): { language: string; body: string }[] {
  const section = page.split(/^## Examples$/m)[1]?.split(/^## Remediation$/m)[0] ?? "";
  return [...section.matchAll(/^```(\w+)\n([\s\S]*?)^```$/gm)].map((match) => ({
    language: match[1]!,
    body: match[2]!,
  }));
}

function exampleRuns(page: string) {
  const blocks = exampleBlocks(page);
  const runs = [];
  let start = 0;
  for (const [index, block] of blocks.entries()) {
    if (block.language !== "console") continue;
    runs.push(blocks.slice(start, index + 1));
    start = index + 1;
  }
  expect(blocks.slice(start), "blocks missing a console transcript").toEqual([]);
  return runs;
}

const readPage = (type: string): Promise<string> =>
  readFile(path.join(pagesDir, `${type}.md`), "utf8");

describe("rule page examples", () => {
  let base: string;

  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), "xlinter-pages-"));
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("runs at least one example for every built-in rule", () => {
    const covered = new Set(cases.map(({ type }) => type));
    expect([...covered].sort()).toEqual(builtinRules.map((rule) => rule.type).sort());
  });

  it("has an input for every console transcript", async () => {
    const withOutput: string[] = [];
    for (const file of await readdir(pagesDir)) {
      const type = path.basename(file, ".md");
      const blocks = exampleBlocks(await readPage(type));
      for (const block of blocks) {
        if (block.language === "console") withOutput.push(type);
      }
    }
    expect(withOutput.sort()).toEqual(cases.map(({ type }) => type).sort());
  });

  it.each(cases)("$type example $number prints the documented output", async ({ type, number, files }) => {
    const runs = exampleRuns(await readPage(type));
    expect(runs).toHaveLength(INPUTS[type]!.length);
    const blocks = runs[number - 1]!;
    const takeBlock = (language: string): string => {
      const block = blocks.shift();
      expect(block?.language).toBe(language);
      return block!.body;
    };
    const dir = path.join(base, type, String(number));
    const inputs: Files = { ".xlinter.yaml": shown("yaml"), ...files };
    for (const [file, source] of Object.entries(inputs)) {
      const content = typeof source === "string" ? source : takeBlock(source.language);
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), content);
    }
    const transcript = takeBlock("console");
    expect(blocks).toHaveLength(0);

    const run = spawnSync(process.execPath, [cliPath], { cwd: dir, encoding: "utf8" });

    expect({ code: run.status, stderr: run.stderr }).toEqual({ code: 1, stderr: "" });
    expect(`$ xlinter\n${run.stdout}`).toBe(transcript);

    // The human transcript names the instance, which can differ from the rule type.
    const { findings } = await lintProject({ cwd: dir });
    expect(findings.map((finding) => finding.ruleType)).toContain(type);
  });
});
