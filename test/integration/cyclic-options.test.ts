import { execFile } from "node:child_process";
import { copyFile, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { lintProject } from "../../src/index.js";

const cli = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const run = promisify(execFile);
const message = "cyclic rule option - replace the recursive alias with a finite value";
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function project(config: string, data = "a: 1") {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-cyclic-options-")));
  dirs.push(cwd);
  await writeFile(path.join(cwd, ".xlinter.yaml"), config);
  await writeFile(path.join(cwd, "data.yaml"), data);
  return cwd;
}

function nodes(assertion: string) {
  return `version: 1
discovery: walk
rules:
  shape:
    type: nodes
    targets: { include: ["data.yaml"] }
    parse: yaml
    select: "$"
    assert: [${assertion}]
`;
}

it.each([
  {
    name: "matching cyclic expected value",
    config: nodes('{path: "$.a", eq: &v {self: *v}}'),
    data: "a: &v {self: *v}",
    option: "assert.0.eq.self",
  },
  {
    name: "unused enum alternative",
    config: nodes('{path: "$.a", enum: [1, &v {nested: [*v]}]}'),
    option: "assert.0.enum.1.nested.0",
  },
  {
    name: "plugin option",
    config: `version: 1
plugins: [./pack.mjs]
rules:
  shape:
    type: ./pack.mjs:always-fails
    extra: &v [*v]
`,
    option: "extra.0",
  },
])("reports the $name consistently at load", async ({ config, data, option }) => {
  const cwd = await project(config, data);
  await copyFile(new URL("./repos/plugin-rule/rules/pack.js", import.meta.url), path.join(cwd, "pack.mjs"));
  const file = path.join(cwd, ".xlinter.yaml");
  const detail = { message, file, path: `rules.shape.${option}` };
  await expect(lintProject({ cwd })).rejects.toMatchObject({
    name: "XlinterConfigError", details: [detail],
  });
  for (const args of [[], ["validate-config"], ["explain", "local/shape"]]) {
    await expect(run(process.execPath, [cli, ...args], { cwd })).rejects.toMatchObject({
      code: 2, stdout: "", stderr: `config error: ${message} (${file} ${detail.path})\n`,
    });
    await expect(run(process.execPath, [cli, ...args, "--format", "json"], { cwd })).rejects.toMatchObject({
      code: 2, stderr: "",
      stdout: JSON.stringify({ schemaVersion: 1, configErrors: [detail] }, null, 2) + "\n",
    });
  }
});

it("names the defining preset even if a later layer disables the rule", async () => {
  const cwd = await project("version: 1\nextends: [./preset.yaml]\nrules: {local/shape: off}");
  const file = path.join(cwd, "preset.yaml");
  await writeFile(file, nodes('{path: "$.a", eq: &v {self: *v}}'));
  await expect(lintProject({ cwd })).rejects.toMatchObject({
    details: [{ message, file, path: "rules.shape.assert.0.eq.self" }],
  });
});

it("accepts shared option aliases and still follows a cycle in a lint target", async () => {
  const cwd = await project(
    nodes('{path: "$.a.self.n", enum: [&v {n: 2}, *v, *v, 1]}'),
    "a: &v {self: *v, n: 1}",
  );
  await run(process.execPath, [cli], { cwd });
  const { stdout } = await run(process.execPath, [cli, "explain", "local/shape", "--format", "json"], { cwd });
  expect(JSON.parse(stdout).markdown.match(/"n": 2/g)).toHaveLength(3);
});
