import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { loadConfig } from "../../src/config/extends.js";

const cli = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));

/** An empty `pages` root with the entry config and any further layers, written as JSON. */
async function project(config: object, layers: Record<string, object> = {}) {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-globs-")));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(path.join(cwd, "pages"));
  const entry = { discovery: "walk", roots: [{ path: "pages" }], ...config };
  for (const [name, layer] of Object.entries({ ".xlinter.yaml": entry, ...layers })) {
    await writeFile(path.join(cwd, name), JSON.stringify({ version: 1, ...layer }));
  }
  return { cwd, file: path.join(cwd, ".xlinter.yaml"), preset: path.join(cwd, "preset.yaml") };
}

function run(cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
}

const commands = [["validate-config"], [], ["--rules", "local/other"], ["--list-targets"]];

/** Every command reports `pattern` at one place as a config error. Without a place, all exit 0. */
function expectEach(cwd: string, pattern: string, at?: { file: string; path: string }) {
  for (const args of commands) {
    const result = run(cwd, ...args, "--format", "json");
    expect(result.status, `${args.join(" ")}: ${result.stdout}${result.stderr}`).toBe(at ? 2 : 0);
    if (!at) continue;
    expect(JSON.parse(result.stdout)).toEqual({
      schemaVersion: 1,
      configErrors: [{ ...at, message: expect.stringContaining(JSON.stringify(pattern)) }],
    });
  }
}

const index = { type: "index-completeness", index: "README.md", scope: { include: ["*.md"] } };
const other = { type: "file-name", pattern: ".*" };
const warn = { severity: "warn" };
const targets = { include: ["*.md"], exclude: ["*.tmp"] };

it.each([
  { key: "ignore", pattern: "[\\d-a]" },
  { key: "ignore", pattern: "a" + "\\".repeat(3) },
  { key: "targets.include", pattern: "![~-!]" },
  { key: "targets.exclude", pattern: "[é-a]" },
  { key: "scope.include", pattern: "[~-!]" },
  { key: "scope.exclude", pattern: "![é-a]" },
])("rejects $key pattern $pattern without any targets", async ({ key, pattern }) => {
  const patterns = ["*", pattern, "!keep.md"];
  const [field, member] = key.split(".");
  const { cwd, file } = await project(field && member
    ? { rules: { docs: { ...index, [field]: { include: ["*.md"], [member]: patterns } }, other } }
    : { ignore: patterns, rules: { other } });
  expectEach(cwd, pattern, { file, path: member ? `rules.docs.${key}.1` : "ignore.1" });
});

type Layers = { docs?: object; mid?: unknown; entry?: unknown; at?: [file: string, path: string] };
const all = (p: string) => ({ targets: { include: [p], exclude: [p] }, scope: { include: [p], exclude: [p] } });

/**
 * `preset.yaml` declares `base/docs` with `docs`. `mid.yaml` and then the entry file set `mid`
 * and `entry` for it. `at` names the file and key that wrote the list which survives the merge.
 */
const layered: [string, (p: string) => Layers][] = [
  ["a severity change keeps targets.include", (p) => ({
    docs: { targets: { include: [p] } }, entry: warn, at: ["preset.yaml", "rules.docs.targets.include.0"],
  })],
  ["a severity change keeps targets.exclude", (p) => ({
    docs: { targets: { include: ["*.md"], exclude: ["*.tmp", p] } }, entry: warn,
    at: ["preset.yaml", "rules.docs.targets.exclude.1"],
  })],
  ["a severity change keeps scope.include", (p) => ({
    docs: { scope: { include: [p] } }, entry: warn, at: ["preset.yaml", "rules.docs.scope.include.0"],
  })],
  ["new targets keep scope.exclude", (p) => ({
    docs: { scope: { include: ["*.md"], exclude: [p] } }, entry: { targets },
    at: ["preset.yaml", "rules.docs.scope.exclude.0"],
  })],
  ["a new include keeps targets.exclude", (p) => ({
    docs: all(p), entry: { targets: { include: ["*.md"] } }, at: ["preset.yaml", "rules.docs.targets.exclude.0"],
  })],
  ["a new exclude keeps targets.include", (p) => ({
    docs: all(p), entry: { targets: { exclude: ["*.tmp"] } }, at: ["preset.yaml", "rules.docs.targets.include.0"],
  })],
  ["re-enabling restores the preset list", (p) => ({
    docs: { targets: { include: [p] } }, mid: "off", entry: warn,
    at: ["preset.yaml", "rules.docs.targets.include.0"],
  })],
  ["a later severity change keeps the file, key and index of the list", (p) => ({
    mid: { targets: { include: ["*.md", p] } }, entry: warn,
    at: ["mid.yaml", "rules.base/docs.targets.include.1"],
  })],
  ["a scope written in the entry file inherits its type", (p) => ({
    entry: { index: "index.md", scope: { include: [p] } },
    at: [".xlinter.yaml", "rules.base/docs.scope.include.0"],
  })],
  ["a disabled rule is accepted", (p) => ({ docs: all(p), entry: "off" })],
  ["a rule disabled in an earlier layer is accepted", (p) => ({ docs: all(p), mid: "off" })],
  ["replaced lists are accepted", (p) => ({ docs: all(p), entry: { ...index, ...warn, targets } })],
];

describe.each(["[~-!]", "![~-!]"])("layers with %s", (pattern) => {
  it.each(layered)("%s", async (_name, layers) => {
    const { docs, mid, entry, at } = layers(pattern);
    const { cwd } = await project(
      { extends: ["./preset.yaml", "./mid.yaml"], rules: { "base/docs": entry, other } },
      {
        "preset.yaml": { namespace: "base", rules: { docs: { ...index, ...docs } } },
        "mid.yaml": { rules: { "base/docs": mid } },
      },
    );
    expectEach(cwd, pattern, at && { file: path.join(cwd, at[0]), path: at[1] });
  });

  it("keeps a preset ignore entry on a populated root", async () => {
    const { cwd, preset } = await project(
      { extends: ["./preset.yaml"], ignore: ["*.md"], rules: { other } },
      { "preset.yaml": { ignore: ["*.tmp", pattern] } },
    );
    await writeFile(path.join(cwd, "pages", "a.md"), "# hi");
    expectEach(cwd, pattern, { file: preset, path: "ignore.1" });
    expect(run(cwd, "--list-targets")).toMatchObject({
      status: 2, stdout: "", stderr: expect.stringContaining(`${JSON.stringify(pattern)} (${preset} ignore.1)`),
    });
  });
});

it("leaves plugin scope options to the plugin", async () => {
  const { file } = await project({
    rules: { docs: { type: "pack:index-completeness", scope: { include: ["[~-!]"] } } },
  });
  await expect(loadConfig(file, "0.6.0")).resolves.toMatchObject({ file });
});

it("keeps array entries intact and applies valid case-insensitive patterns in order", async () => {
  const { cwd } = await project({ ignore: ["#comment\n[~-!]", "[a-z].md", "!A.md"] });
  await writeFile(path.join(cwd, "pages", "a.md"), "");
  await writeFile(path.join(cwd, "pages", "b.md"), "");
  expect(run(cwd, "--list-targets")).toMatchObject({ status: 0, stdout: "pages/a.md\n" });
});
