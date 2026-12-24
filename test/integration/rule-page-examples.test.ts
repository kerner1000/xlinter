import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const cliPath = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const pagesDir = fileURLToPath(new URL("../../docs/rules/", import.meta.url));

/*
 * A rule page shows CLI output in a `console` block under `## Examples`, starting with
 * `$ xlinter`. The `yaml` block of the same section is the whole `.xlinter.yaml` of that run.
 * This table supplies the files of the violating input, which the page names in prose. Where
 * the page also shows a file's content in a `markdown` block, "shown" takes it from there.
 */
const shown = Symbol("shown on the page");

const INPUTS: Record<string, Record<string, string | typeof shown>> = {
  "file-name": { "docs/Setup Notes.md": "# Setup Notes\n" },
  "file-pairing": { "packages/api/AGENTS.md": "# Agents\n" },
  "first-heading": { "docs/rules/file-name.md": shown },
  "index-completeness": {
    "docs/rules/README.md": "# Rule reference\n",
    "docs/rules/new-rule.md": "# new-rule\n",
  },
  nodes: { "docs/rules/nodes.md": shown },
};

/** The fenced blocks of a page's `## Examples` section. */
function exampleBlocks(page: string): { language: string; body: string }[] {
  const section = page.split(/^## Examples$/m)[1]?.split(/^## Remediation$/m)[0] ?? "";
  return [...section.matchAll(/^```(\w+)\n([\s\S]*?)^```$/gm)].map((match) => ({
    language: match[1]!,
    body: match[2]!,
  }));
}

function onlyBlock(page: string, language: string): string {
  const found = exampleBlocks(page).filter((block) => block.language === language);
  expect(found, `${language} blocks under ## Examples`).toHaveLength(1);
  return found[0]!.body;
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

  it("has an input for every page that shows output", async () => {
    const withOutput: string[] = [];
    for (const file of await readdir(pagesDir)) {
      const type = path.basename(file, ".md");
      const blocks = exampleBlocks(await readPage(type));
      if (blocks.some((block) => block.language === "console")) withOutput.push(type);
    }
    expect(withOutput.sort()).toEqual(Object.keys(INPUTS).sort());
  });

  it.each(Object.keys(INPUTS))("%s prints the output its page shows", async (type) => {
    const page = await readPage(type);
    const files: Record<string, string> = { ".xlinter.yaml": onlyBlock(page, "yaml") };
    for (const [file, content] of Object.entries(INPUTS[type]!)) {
      files[file] = content === shown ? onlyBlock(page, "markdown") : content;
    }
    const dir = path.join(base, type);
    for (const [file, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), content);
    }

    const run = spawnSync(process.execPath, [cliPath], { cwd: dir, encoding: "utf8" });

    expect({ code: run.status, stderr: run.stderr }).toEqual({ code: 1, stderr: "" });
    expect(`$ xlinter\n${run.stdout}`).toBe(onlyBlock(page, "console"));
  });
});
