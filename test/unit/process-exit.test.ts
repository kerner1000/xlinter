import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * process.exit is called only in src/cli/main.ts, so a host that imports the engine keeps control
 * of its own process. This is a text match, not a parse. It finds a direct call, and it also finds
 * one spelled out in a comment or a string. It does not find an alias, a destructured or imported
 * `exit`, bracket access, or process.exit passed along without being called.
 */
const EXIT_CALL = /\bprocess\s*\??\.\s*exit\s*\(/;

const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "src");

/** The .ts files under `dir` that call process.exit. Fixture inputs are data, as they are to the build. */
async function filesCallingExit(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of await readdir(dir, { recursive: true })) {
    const file = name.split(path.sep).join("/");
    if (!file.endsWith(".ts") || /^rules\/[^/]+\/fixtures\//.test(file)) continue;
    if (EXIT_CALL.test(await readFile(path.join(dir, name), "utf8"))) found.push(file);
  }
  return found.sort();
}

describe("process.exit", () => {
  it("is called only in src/cli/main.ts", async () => {
    // Finding the entry point also shows that the scan reads the real sources.
    expect(await filesCallingExit(srcDir)).toEqual(["cli/main.ts"]);
  });

  it("is found in any other source file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "xlinter-exit-"));
    const files = {
      "cli/main.ts": "process.exit(code);\n",
      "engine/direct.ts": "if (failed) process.exit(1);\n",
      "engine/spaced.ts": "process\n  .exit (2);\n",
      "engine/optional.ts": "globalThis.process?.exit(3);\n",
      "engine/comment.ts": "/** A pure function: no process.exit, no direct stdout. */\n",
      "engine/exit-code.ts": "process.exitCode = 1;\n",
      "engine/other-object.ts": "subprocess.exit(1);\nprocessExit(1);\n",
      "engine/notes.md": "process.exit(1)\n",
      "rules/sample/fixtures/invalid/case/input.ts": "process.exit(1);\n",
    };
    try {
      for (const [file, text] of Object.entries(files)) {
        await mkdir(path.join(dir, path.dirname(file)), { recursive: true });
        await writeFile(path.join(dir, file), text);
      }
      expect(await filesCallingExit(dir)).toEqual([
        "cli/main.ts",
        "engine/direct.ts",
        "engine/optional.ts",
        "engine/spaced.ts",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
