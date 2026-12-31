import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseEngineRange, satisfies } from "../../src/config/engine-range.js";
import { loadConfig } from "../../src/config/extends.js";
import { XlinterConfigError } from "../../src/config/types.js";

/** A range, versions it matches, and versions it does not. */
type Case = [range: string, matches: string[], rejects: string[]];

function expectCases(cases: Case[]): void {
  for (const [range, matches, rejects] of cases) {
    for (const version of matches) expect(satisfies(version, range), `${version} in ${range}`).toBe(true);
    for (const version of rejects) expect(satisfies(version, range), `${version} in ${range}`).toBe(false);
  }
}

describe("engine ranges with partial versions", () => {
  it("reads the documented partial forms as npm does", () => {
    expectCases([
      ["0", ["0.0.0", "0.6.1", "0.9.9"], ["1.0.0"]],
      ["0.6", ["0.6.0", "0.6.1", "0.6.9"], ["0.5.9", "0.7.0"]],
      ["=0.6", ["0.6.0", "0.6.1", "0.6.9"], ["0.5.9", "0.7.0"]],
      [">0.6", ["0.7.0", "1.0.0"], ["0.6.0", "0.6.1", "0.6.9"]],
      ["<=0.6", ["0.0.0", "0.6.0", "0.6.1", "0.6.9"], ["0.7.0"]],
      [">=0.6", ["0.6.0", "0.6.1", "1.0.0"], ["0.5.9"]],
      ["<0.7", ["0.6.9"], ["0.7.0", "0.7.1"]],
    ]);
  });

  it("applies every comparator to a major-only version", () => {
    expectCases([
      ["1", ["1.0.0", "1.9.9"], ["0.9.9", "2.0.0"]],
      ["=1", ["1.0.0", "1.9.9"], ["0.9.9", "2.0.0"]],
      [">1", ["2.0.0", "2.3.4"], ["1.0.0", "1.9.9"]],
      [">=1", ["1.0.0", "2.3.4"], ["0.9.9"]],
      ["<1", ["0.9.9"], ["1.0.0"]],
      ["<=1", ["0.9.9", "1.0.0", "1.9.9"], ["2.0.0"]],
      ["^1", ["1.0.0", "1.9.9"], ["0.9.9", "2.0.0"]],
      ["=0", ["0.0.0", "0.9.9"], ["1.0.0"]],
      [">0", ["1.0.0"], ["0.0.0", "0.9.9"]],
      ["<=0", ["0.0.0", "0.9.9"], ["1.0.0"]],
    ]);
  });

  it("applies every comparator to a minor-only version", () => {
    expectCases([
      ["1.2", ["1.2.0", "1.2.9"], ["1.1.9", "1.3.0"]],
      ["=1.2", ["1.2.0", "1.2.9"], ["1.1.9", "1.3.0"]],
      [">1.2", ["1.3.0", "2.0.0"], ["1.2.0", "1.2.9"]],
      [">=1.2", ["1.2.0", "2.0.0"], ["1.1.9"]],
      ["<1.2", ["1.1.9"], ["1.2.0"]],
      ["<=1.2", ["1.1.9", "1.2.9"], ["1.3.0"]],
      ["^1.2", ["1.2.0", "1.9.9"], ["1.1.9", "2.0.0"]],
    ]);
  });

  it("keeps the point comparison for a version with three components", () => {
    expectCases([
      ["0.6.0", ["0.6.0"], ["0.5.9", "0.6.1"]],
      ["=0.6.0", ["0.6.0"], ["0.5.9", "0.6.1"]],
      [">0.6.0", ["0.6.1", "0.7.0"], ["0.6.0"]],
      [">=0.6.0", ["0.6.0", "0.6.1"], ["0.5.9"]],
      ["<0.6.0", ["0.5.9"], ["0.6.0"]],
      ["<=0.6.0", ["0.5.9", "0.6.0"], ["0.6.1"]],
      ["^0.6.0", ["0.6.0", "0.6.9"], ["0.5.9", "0.7.0"]],
    ]);
  });

  it("keeps caret ranges on a zero major", () => {
    expectCases([
      ["^0", ["0.0.0", "0.9.9"], ["1.0.0"]],
      ["^0.0", ["0.0.0", "0.0.9"], ["0.1.0"]],
      ["^0.0.3", ["0.0.3"], ["0.0.2", "0.0.4"]],
      ["^0.6", ["0.6.0", "0.6.9"], ["0.5.9", "0.7.0"]],
      ["^0.6.1", ["0.6.1", "0.6.9"], ["0.6.0", "0.7.0"]],
    ]);
  });

  it("splits versions at one boundary for adjacent ranges", () => {
    const versions = ["0.0.0", "0.5.9", "0.6.0", "0.6.9", "0.7.0", "0.9.9", "1.0.0", "1.9.9", "2.0.0"];
    const same: [string, string][] = [["<=0.6", "<0.7"], [">0.6", ">=0.7"], ["<=1", "<2"], [">1", ">=2"]];
    for (const version of versions) {
      for (const [partial, full] of same) {
        expect(satisfies(version, partial), `${version} in ${partial}`).toBe(satisfies(version, full));
      }
      expect(satisfies(version, "<=0.6"), version).toBe(!satisfies(version, ">0.6"));
      expect(satisfies(version, "<=1"), version).toBe(!satisfies(version, ">1"));
    }
  });

  it("requires every clause of a combined range", () => {
    expectCases([
      [">=0.6 <1", ["0.6.0", "0.9.9"], ["0.5.9", "1.0.0"]],
      [">0.6 <=1", ["0.7.0", "1.9.9"], ["0.6.9", "2.0.0"]],
      [">0.5 <=0.6", ["0.6.0", "0.6.9"], ["0.5.9", "0.7.0"]],
      ["0.6 >=0.6.1", ["0.6.1", "0.6.9"], ["0.6.0", "0.7.0"]],
      ["^0.6 >0.6", [], ["0.6.0", "0.6.9", "0.7.0"]],
    ]);
  });

  it("ignores prerelease suffixes on versions and on bounds", () => {
    expectCases([
      ["0.6", ["0.6.0-rc.1", "0.6.1-rc.1"], ["0.7.0-rc.1"]],
      [">=0.6", ["0.6.0-rc.1"], ["0.5.9-rc.1"]],
      [">0.6", ["0.7.0-rc.1"], ["0.6.9-rc.1"]],
      ["<0.7", ["0.6.9-rc.1"], ["0.7.0-rc.1"]],
      ["<=0.6", ["0.6.9-rc.1"], ["0.7.0-rc.1"]],
      [">=0.6.0-rc.1", ["0.6.0"], ["0.5.9"]],
      ["=0.6.0-rc.1", ["0.6.0"], ["0.6.1"]],
      // A partial bound keeps its range when it carries a suffix.
      ["0.6-rc.1", ["0.6.0", "0.6.1"], ["0.5.9", "0.7.0"]],
      [">0.6-rc.1", ["0.7.0"], ["0.6.9"]],
      ["<=1-beta", ["1.9.9"], ["2.0.0"]],
    ]);
  });

  it.each(["0.6.x", "0.x", "*", "~0.6", ">= 0.6", "0.6 || 0.7", "0.6 - 0.7", "v0.6", "1.2.3.4"])(
    "still rejects the unsupported syntax %s",
    (range) => {
      const parsed = parseEngineRange(range);
      expect(parsed).toMatchObject({ ok: false, error: expect.stringContaining("unsupported syntax near") });
      expect(satisfies("0.6.1", range)).toBe(false);
    },
  );
});

describe("loadConfig with a partial engine version", () => {
  const dirs: string[] = [];
  const unmet = (range: string) => `config requires engine "${range}" but this xlinter is 0.6.1`;

  afterAll(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  async function config(range: string, extra: string[] = []): Promise<string> {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-engine-partial-")));
    dirs.push(dir);
    const file = path.join(dir, "config.yaml");
    await writeFile(file, ["version: 1", `engine: ${JSON.stringify(range)}`, ...extra].join("\n"));
    return file;
  }

  it.each(["0", "0.6", "=0.6", "<=0.6", ">=0.6", "<0.7", ">0.6.0", "0.6-rc.1"])(
    "loads %s on 0.6.1",
    async (range) => {
      expect((await loadConfig(await config(range), "0.6.1")).engine).toBe(range);
    },
  );

  it.each([">0.6", ">0", "0.7", "<=0.5", "0.6.0", "<=0.6.0"])("rejects %s on 0.6.1", async (range) => {
    const file = await config(range);
    const error = await loadConfig(file, "0.6.1").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XlinterConfigError);
    expect((error as XlinterConfigError).details).toEqual([{ message: unmet(range), file }]);
  });

  it("reports an unmet partial range before the schema errors", async () => {
    const file = await config(">0.6", ["futureKey: true"]);
    const error = await loadConfig(file, "0.6.1").catch((e: unknown) => e);
    expect((error as XlinterConfigError).details).toEqual([
      { message: unmet(">0.6"), file },
      { message: 'Unrecognized key: "futureKey"', file },
    ]);
  });
});
