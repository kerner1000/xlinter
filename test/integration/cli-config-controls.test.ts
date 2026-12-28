import { spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const cli = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));

function run(...args: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  expect(status).toBe(2);
  return { stdout, stderr };
}

it.each([
  ["missing\nfile.md", "missing\\nfile.md"],
  ["missing\tfile.md", "missing\\tfile.md"],
  ["missing file.md", "missing file.md"],
])("prints one human config error for %j and preserves the JSON message", (file, display) => {
  const message = (name: string) => `lint path not found: ${name} (${path.resolve(name)})`;
  expect(run("--", file)).toEqual({ stdout: "", stderr: `config error: ${message(display)}\n` });
  const json = run("--format", "json", "--", file);
  expect(json.stderr).toBe("");
  expect(JSON.parse(json.stdout)).toEqual({ schemaVersion: 1, configErrors: [{ message: message(file) }] });
});

it("escapes file and key locations and keeps separate errors on separate lines", async () => {
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), "xlinter-config-controls-"));
  try {
    const file = path.join(dir, "config\tfile.yaml");
    await writeFile(file, JSON.stringify({ version: 1, rules: { "bad\nkey": 42, other: 42 } }));
    const args = ["validate-config", file];
    const json = run(...args, "--format", "json");
    expect(json.stderr).toBe("");
    const message = 'Invalid input: expected object or "off"';
    expect(JSON.parse(json.stdout)).toEqual({
      schemaVersion: 1,
      configErrors: [{ message, file, path: "rules.bad\nkey" }, { message, file, path: "rules.other" }],
    });
    const display = path.join(dir, "config\\tfile.yaml");
    expect(run(...args)).toEqual({
      stdout: "",
      stderr: `config error: ${message} (${display} rules.bad\\nkey)\n` +
        `config error: ${message} (${display} rules.other)\n`,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
