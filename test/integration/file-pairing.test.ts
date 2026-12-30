import { spawnSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runInstanceForTesting } from "../../src/engine/engine.js";
import { realServices } from "../../src/engine/services.js";
import { filePairingRule } from "../../src/rules/file-pairing/rule.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, readdir: vi.fn(fs.readdir), lstat: vi.fn(fs.lstat), stat: vi.fn(fs.stat) };
});

const cli = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const pair = { type: "file-pairing", left: ".gitignore", right: "config.test.yaml" };
let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(path.join(tmpdir(), "xlinter-pair-"));
});

afterEach(async () => {
  vi.resetAllMocks();
  await rm(cwd, { recursive: true, force: true });
});

async function configure(rules: object) {
  await writeFile(path.join(cwd, ".xlinter.yaml"), JSON.stringify({ version: 1, discovery: "walk", rules }));
}

function run(code: number, ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, "--format", "json", ...args], { cwd, encoding: "utf8" });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(code);
  return JSON.parse(result.stdout);
}

it("rejects paths and dot components at each offending option", async () => {
  const names = ["docs/file", "..\\shared", ".", ".."];
  await configure(Object.fromEntries(names.map((name, i) => ["bad" + i, { ...pair, left: name, right: name }])));
  const errors = names.flatMap((_, i) => ["left", "right"].map((key) => ({
    path: "rules.local/bad" + i + "." + key, message: expect.stringContaining("basename"),
  })));
  expect(run(2, "validate-config").configErrors).toMatchObject(errors);
  expect(run(2).configErrors).toMatchObject(errors);
  await configure({ pair: { ...pair, left: "" } });
  expect(run(2).configErrors).toMatchObject([{ path: "rules.local/pair.left" }]);
  await configure({ pair });
  run(0, "validate-config");
});

it.each([[pair.left, pair.right], [pair.right, pair.left]] as const)(
  "checks exact sibling entries with only %s targeted", async (anchor, sibling) => {
    await configure({ pair: { ...pair, targets: { include: [anchor] } } });
    async function example(dir: string, name: string = sibling) {
      await mkdir(path.join(cwd, dir));
      await writeFile(path.join(cwd, dir, anchor), "");
      return path.join(cwd, dir, name);
    }
    await writeFile(await example("file"), "");
    await symlink(anchor, await example("link"));
    await symlink(anchor, path.join(cwd, "link", "next"));
    await symlink("../link/next", await example("chain"));
    run(0);

    await writeFile(await example("case", sibling.toUpperCase()), "");
    await example("missing");
    await mkdir(await example("directory"));
    await symlink("nowhere", await example("dangling"));
    await symlink(".", await example("link-dir"));
    await symlink(sibling, await example("loop"));

    const failures = [
      ["case", sibling.toUpperCase(), /[Rr]ename/],
      ["dangling", "dangling symlink", /[Rr]epair/],
      ["directory", "directory", /Rename or remove the directory/],
      ["link-dir", "symlink to directory", /[Rr]epoint/],
      ["loop", "symlink loop", /[Bb]reak/],
      ["missing", "missing", /Create the missing sibling/],
    ] as const;
    expect(run(1).findings).toMatchObject(failures.map(([dir, found, fix]) => ({
      kind: "absence", locator: { file: dir + "/" + anchor }, expected: dir + "/" + sibling,
      found, remediation: expect.stringMatching(fix),
    })));
  },
);

// Exercise failures after discovery, even when running with permission to read every directory.
function check(services = realServices()) {
  const root = { absPath: cwd, kind: "repo" };
  return runInstanceForTesting(
    filePairingRule,
    { id: "local/pair", type: pair.type, enabled: true, onEmpty: "na", params: {}, definedIn: "test" },
    { left: pair.left, right: pair.right, bidirectional: true }, root,
    [{ root, relPath: pair.left, absPath: path.join(cwd, pair.left), nodeType: "file" }], services,
  );
}

it("lists a directory once across instances and refreshes the listing on the next run", async () => {
  const services = realServices();
  await writeFile(path.join(cwd, pair.right), "");
  expect((await check(services)).findings).toEqual([]);
  expect((await check(services)).findings).toEqual([]);
  expect(readdir).toHaveBeenCalledTimes(1);
  await rm(path.join(cwd, pair.right));
  expect((await check()).findings).toMatchObject([{ found: "missing" }]);
  expect(readdir).toHaveBeenCalledTimes(2);
});

it.each(["listing", "entry", "referent"])("distinguishes an inaccessible %s from absence", async (step) => {
  await symlink(pair.left, path.join(cwd, pair.right));
  const error = Object.assign(new Error("denied"), { code: "EACCES" });
  if (step === "listing") vi.mocked(readdir).mockRejectedValueOnce(error);
  if (step === "entry") vi.mocked(lstat).mockRejectedValueOnce(error);
  if (step === "referent") vi.mocked(stat).mockRejectedValueOnce(error);
  expect((await check()).findings).toMatchObject([{
    kind: "absence", locator: { file: pair.left }, found: "inaccessible",
    message: expect.stringMatching(/^cannot inspect .*EACCES/), remediation: expect.stringContaining("permissions"),
  }]);
});

it("reports an entry removed after listing as missing", async () => {
  await writeFile(path.join(cwd, pair.right), "");
  vi.mocked(lstat).mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "ENOENT" }));
  expect((await check()).findings).toMatchObject([{ found: "missing" }]);
});

it.skipIf(process.platform === "win32")("rejects links to a device", async () => {
  await symlink("/dev/null", path.join(cwd, pair.right));
  expect((await check()).findings).toMatchObject([{ found: "non-regular file" }]);
});

it("caches a failed listing only for the current run", async () => {
  const services = realServices();
  await writeFile(path.join(cwd, pair.right), "");
  vi.mocked(readdir).mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EPERM" }));
  expect((await check(services)).findings).toMatchObject([{ found: "inaccessible" }]);
  expect((await check(services)).findings).toMatchObject([{ found: "inaccessible" }]);
  expect(readdir).toHaveBeenCalledTimes(1);
  expect((await check()).findings).toEqual([]);
});

it("never falls through to the host disk for a custom filesystem without listings", async () => {
  const services = realServices();
  const fs = { readText: vi.fn(), stat: vi.fn() };
  expect((await check({ ...services, fs })).findings).toMatchObject([{
    kind: "unobservable", message: expect.stringContaining("directory listing"),
  }]);
  expect(readdir).not.toHaveBeenCalled();
  expect(lstat).not.toHaveBeenCalled();
  expect(stat).not.toHaveBeenCalled();
  expect(fs.stat).not.toHaveBeenCalled();
});
