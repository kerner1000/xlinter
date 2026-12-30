import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { loadConfig } from "../../src/config/extends.js";
import { lintProject } from "../../src/index.js";

const cli = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));

async function project(config: object) {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-globs-")));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(path.join(cwd, "pages"));
  const file = path.join(cwd, ".xlinter.yaml");
  await writeFile(file, JSON.stringify({
    version: 1, discovery: "walk", roots: [{ path: "pages" }], ...config,
  }));
  return { cwd, file };
}

function run(cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
}

const index = { type: "index-completeness", index: "README.md", scope: { include: ["*.md"] } };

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
    ? { rules: { docs: { ...index, [field]: { include: ["*.md"], [member]: patterns } } } }
    : { ignore: patterns });
  const location = key === "ignore" ? "ignore.1" : `rules.docs.${key}.1`;
  for (const args of [["validate-config"], []]) {
    const result = run(cwd, ...args, "--format", "json");
    expect(result.status, result.stderr).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual({
      schemaVersion: 1,
      configErrors: [{ file, path: location, message: expect.stringContaining(JSON.stringify(pattern)) }],
    });
  }
});

it("reports the preset and original index when listing a populated root", async () => {
  const { cwd } = await project({ extends: ["./preset.yaml"], ignore: ["*.md"] });
  const preset = path.join(cwd, "preset.yaml");
  await writeFile(preset, JSON.stringify({ version: 1, ignore: ["*.tmp", "[~-!]"] }));
  await writeFile(path.join(cwd, "pages", "a.md"), "# hi");
  const result = run(cwd, "--list-targets");
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(`"[~-!]" (${preset} ignore.1)`);
});

it.each(["off", { targets: { include: ["*.md"] } }])(
  "rejects a preset target even when disabled or replaced by %j", async (override) => {
    const { cwd } = await project({ extends: ["./preset.yaml"], rules: { "base/docs": override } });
    const preset = path.join(cwd, "preset.yaml");
    await writeFile(preset, JSON.stringify({
      version: 1, namespace: "base",
      rules: { docs: { ...index, targets: { include: ["![~-!]"] } } },
    }));
    await expect(lintProject({ cwd })).rejects.toMatchObject({
      details: [{ file: preset, path: "rules.docs.targets.include.0" }],
    });
  },
);

it("names the preset that supplied a scope despite a later severity override", async () => {
  const { cwd } = await project({
    extends: ["./preset.yaml"], rules: { "base/docs": { severity: "warn" } },
  });
  const preset = path.join(cwd, "preset.yaml");
  await writeFile(preset, JSON.stringify({
    version: 1, namespace: "base",
    rules: { docs: { ...index, scope: { include: ["*.md"], exclude: ["[~-!]"] } } },
  }));
  await expect(lintProject({ cwd })).rejects.toMatchObject({
    details: [{ file: preset, path: "rules.docs.scope.exclude.0" }],
  });
});

it("checks a scope that inherits its type, even outside --rules", async () => {
  const { cwd, file } = await project({
    extends: ["./preset.yaml"],
    rules: {
      "base/docs": { index: "index.md", scope: { include: ["![~-!]"] } },
      other: { type: "file-name", pattern: ".*" },
    },
  });
  await writeFile(path.join(cwd, "preset.yaml"), JSON.stringify({
    version: 1, namespace: "base", rules: { docs: index },
  }));
  await expect(lintProject({ cwd, rulesFilter: ["local/other"] })).rejects.toMatchObject({
    details: [{ file, path: "rules.base/docs.scope.include.0" }],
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
