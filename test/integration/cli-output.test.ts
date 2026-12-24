import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunResult } from "../../src/index.js";

const cliPath = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));

/** How long a slow reader leaves the first output unread. */
const UNREAD_MS = 500;
/** Kill a CLI that does not exit by itself, so a hang is a failed assertion on `code`. */
const HANG_MS = 15_000;

/**
 * Output has to exceed what a pipe and the reader's own stream buffer hold together, or a CLI that
 * exits early still delivers all of it. Both are 64 KiB on Linux and macOS.
 */
const LARGE = 256 * 1024;

interface CliOutput {
  /** null when the CLI was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Run the built CLI with both outputs piped. Nothing is read until UNREAD_MS after the first
 * output, or until the CLI has exited, so output still pending at exit is reliably lost. A stream
 * named in `closed` has no reader from the start.
 */
function runPiped(
  args: string[],
  cwd: string,
  closed?: "stdout" | "stderr",
): Promise<CliOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: HANG_MS,
    });
    const chunks: Record<"stdout" | "stderr", Buffer[]> = { stdout: [], stderr: [] };
    let reading = false;
    const read = (): void => {
      if (reading) return;
      reading = true;
      for (const name of ["stdout", "stderr"] as const) {
        if (name === closed) continue;
        child[name].on("data", (chunk: Buffer) => chunks[name].push(chunk));
        child[name].resume();
      }
    };

    if (closed !== undefined) child[closed].destroy();
    for (const name of ["stdout", "stderr"] as const) {
      if (name !== closed) child[name].once("readable", () => setTimeout(read, UNREAD_MS));
    }
    // Synchronous, because Node discards unread output right after this event.
    child.once("exit", read);
    child.once("error", reject);
    child.once("close", (code) =>
      resolve({
        code,
        stdout: Buffer.concat(chunks.stdout).toString(),
        stderr: Buffer.concat(chunks.stderr).toString(),
      }),
    );
  });
}

/** A plugin with one rule `probe`; `safeParse` is the body that validates its options. */
function pluginSource(safeParse: string, setup = ""): string {
  return `${setup}
export const rules = [{
  type: "probe",
  meta: {
    summary: "Probe",
    docsFile: "/dev/null",
    defaultSeverity: "warn",
    remediation: "Example remediation.",
    onUnobservable: "error",
    optionsSchema: { safeParse(data) { ${safeParse} } },
  },
  check() {},
}];
`;
}

const PLUGIN_CONFIG = [
  "version: 1",
  "discovery: walk",
  "plugins: [./pack.js]",
  "rules:",
  "  probe: { type: ./pack.js:probe }",
  "",
].join("\n");

describe("piped output of the built CLI", () => {
  const FILES = 2000;
  const UNKNOWN_TYPES = 3000;
  const names = Array.from(
    { length: FILES },
    (_, i) => `${"n".repeat(150)}-${String(i).padStart(4, "0")}.md`,
  );
  let base: string;
  let tree: string;
  let badConfig: string;
  let crashing: string;
  let openHandle: string;

  async function createDir(name: string, files: Record<string, string>): Promise<string> {
    const dir = path.join(base, name);
    await mkdir(dir);
    await Promise.all(
      Object.entries(files).map(([file, text]) => writeFile(path.join(dir, file), text)),
    );
    return dir;
  }

  beforeAll(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-output-")));
    tree = await createDir("tree", {
      ...Object.fromEntries(names.map((name) => [name, "x\n"])),
      ".xlinter.yaml": [
        "version: 1",
        "discovery: walk",
        "rules:",
        "  names:",
        "    type: file-name",
        '    targets: { include: ["*.md"] }',
        '    pattern: "^never$"',
        "",
      ].join("\n"),
    });
    badConfig = await createDir("bad-config", {
      ".xlinter.yaml": [
        "version: 1",
        "discovery: walk",
        "rules:",
        ...Array.from({ length: UNKNOWN_TYPES }, (_, i) => `  r${i}: { type: unknown-type-${i} }`),
        "",
      ].join("\n"),
    });
    crashing = await createDir("crashing", {
      "pack.js": pluginSource(`throw new Error("crash " + "e".repeat(${LARGE}) + " end");`),
      ".xlinter.yaml": PLUGIN_CONFIG,
    });
    openHandle = await createDir("open-handle", {
      "pack.js": pluginSource("return { success: true, data };", "setInterval(() => {}, 1000);"),
      ".xlinter.yaml": PLUGIN_CONFIG,
    });
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  describe("reaches a slow reader in full", () => {
    it("for a target listing (exit 0)", async () => {
      const { code, stdout, stderr } = await runPiped(["--list-targets"], tree);
      expect(stdout.length).toBeGreaterThan(LARGE);
      expect(stdout.split("\n").filter((line) => line.endsWith(".md"))).toEqual(names);
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    });

    it("for a JSON lint result (exit 1)", async () => {
      const { code, stdout, stderr } = await runPiped(["--format", "json"], tree);
      expect(stdout.length).toBeGreaterThan(LARGE);
      expect((JSON.parse(stdout) as RunResult).findings).toHaveLength(FILES);
      expect({ code, stderr }).toEqual({ code: 1, stderr: "" });
    });

    it("for JSON config errors (exit 2)", async () => {
      const { code, stdout, stderr } = await runPiped(["--format", "json"], badConfig);
      expect(stdout.length).toBeGreaterThan(LARGE);
      expect((JSON.parse(stdout) as { configErrors: unknown[] }).configErrors)
        .toHaveLength(UNKNOWN_TYPES);
      expect({ code, stderr }).toEqual({ code: 2, stderr: "" });
    });

    it("for config errors on stderr (exit 2)", async () => {
      const { code, stdout, stderr } = await runPiped([], badConfig);
      expect(stderr.length).toBeGreaterThan(LARGE);
      expect(stderr.match(/^config error: .*\n/gm)).toHaveLength(UNKNOWN_TYPES);
      expect({ code, stdout }).toEqual({ code: 2, stdout: "" });
    });

    it("for an internal error on stderr (exit 3)", async () => {
      const { code, stdout, stderr } = await runPiped([], crashing);
      expect(stderr.length).toBeGreaterThan(LARGE);
      expect(stderr).toMatch(/^internal error: Error: crash e+ end\n/);
      expect({ code, stdout }).toEqual({ code: 3, stdout: "" });
    });
  });

  describe("keeps the exit code when the reader is gone", () => {
    // rules --check-docs writes, then reads files, so the write error arrives before it finishes.
    it("for a command that is still running (exit 0)", async () => {
      expect(await runPiped(["rules", "--check-docs"], base, "stdout"))
        .toEqual({ code: 0, stdout: "", stderr: "" });
    });

    it("for lint findings (exit 1)", async () => {
      expect(await runPiped(["--format", "json"], tree, "stdout"))
        .toEqual({ code: 1, stdout: "", stderr: "" });
    });

    it("for config errors on stderr (exit 2)", async () => {
      expect(await runPiped([], badConfig, "stderr")).toEqual({ code: 2, stdout: "", stderr: "" });
    });
  });

  it("does not keep the CLI running for a handle a plugin left open", async () => {
    const { code, stderr } = await runPiped([], openHandle);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  });
});
