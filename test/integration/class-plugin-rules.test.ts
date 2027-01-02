import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lintProject } from "../../src/index.js";
import { builtinRegistry, loadPlugins, resolveType } from "../../src/rule/registry.js";
import { defineRule } from "../../src/index.js";
import { runRuleOnDir } from "../../src/testing/harness.js";
import { z } from "zod";

const PACK = `
const meta = (extra = {}) => ({
  summary: "s", docsFile: "/dev/null", defaultSeverity: "warn", remediation: "r",
  onUnobservable: "error", optionsSchema: { safeParse: (data) => ({ success: true, data }) }, ...extra,
});
const say = (ctx, message) => ctx.report({ kind: "other", message, locator: { file: "." } });

class MethodRule {
  #prefix = "private";
  type = "method";
  meta = meta({ aliases: ["old-method"] });
  helper(word) { return this.#prefix + " " + word; }
  async check(ctx) {
    // Later than a microtask, so the report is lost if the engine does not wait for check.
    await new Promise((resolve) => setImmediate(resolve));
    say(ctx, this.helper("method"));
  }
}
class AccessorRule {
  #prefix = "private";
  get type() { return "accessor"; }
  get meta() { return meta(); }
  get check() { return function (ctx) { say(ctx, this.#prefix + " accessor"); }; }
}
class InheritedMetaRule {
  type = "inherited-meta";
  get meta() { return meta(); }
  helper() { return "own check"; }
  check = (ctx) => say(ctx, this.helper());
}
const hidden = Object.defineProperty({ type: "hidden", meta: meta() }, "check", {
  value(ctx) { say(ctx, "hidden check"); },
});
const plain = {
  type: "plain", meta: meta(), extra: "kept",
  check(ctx) { say(ctx, this.type + " " + this.extra + " " + (this === plain)); },
};
export const packs = {
  method: new MethodRule(), accessor: new AccessorRule(), "inherited-meta": new InheritedMetaRule(), hidden, plain,
};
`;

let cwd: string;

beforeAll(async () => {
  cwd = await realpath(await mkdtemp(path.join(tmpdir(), "xlinter-class-rules-")));
  await writeFile(path.join(cwd, "all.mjs"), PACK);
  for (const name of ["method", "accessor", "inherited-meta", "hidden", "plain"]) {
    await writeFile(
      path.join(cwd, `${name}.mjs`),
      `import { packs } from "./all.mjs";\nexport const rules = [packs[${JSON.stringify(name)}]];\n`,
    );
  }
});

afterAll(async () => {
  await rm(cwd, { recursive: true, force: true });
});

async function lintWith(pack: string, type = `./${pack}.mjs:${pack}`) {
  await writeFile(
    path.join(cwd, ".xlinter.yaml"),
    JSON.stringify({ version: 1, discovery: "walk", plugins: [`./${pack}.mjs`], rules: { probe: { type } } }),
  );
  return lintProject({ cwd });
}

describe("plugin rules that are not plain objects", () => {
  it.each([
    ["a check method with a helper and a private field", "method", "private method"],
    ["accessors for type, meta and check", "accessor", "private accessor"],
    ["an own check and an inherited meta", "inherited-meta", "own check"],
    ["a check that is not enumerable", "hidden", "hidden check"],
  ])("runs a rule with %s", async (_name, pack, message) => {
    const result = await lintWith(pack);
    expect(result.findings).toEqual([{
      ruleId: "local/probe", ruleType: `./${pack}.mjs:${pack}`, severity: "warn", kind: "other",
      message, locator: { file: "." }, remediation: "r",
    }]);
    expect(result.notes).toEqual([]);
  });

  it("resolves an alias of a class rule to its qualified type", async () => {
    const result = await lintWith("method", "old-method");
    expect(result.findings).toMatchObject([{ ruleType: "./method.mjs:method", message: "private method" }]);
  });

  it("keeps helper methods when a class instance is passed to defineRule", async () => {
    class HelperRule {
      type = "helper";
      seen: string[] = [];
      meta = {
        summary: "s", docs: new URL(import.meta.url), defaultSeverity: "warn" as const,
        remediation: "r", optionsSchema: z.unknown(),
      };
      check(ctx: { report: (input: { kind: "other"; message: string; locator: { file: string } }) => void }) {
        this.fail(ctx, "hi");
      }
      fail(ctx: { report: (input: { kind: "other"; message: string; locator: { file: string } }) => void }, message: string) {
        this.seen.push(message);
        ctx.report({ kind: "other", message, locator: { file: "." } });
      }
    }
    const rule = defineRule(new HelperRule());
    const result = await runRuleOnDir(rule, cwd, {});
    expect(result.findings).toMatchObject([{ message: "hi", kind: "other" }]);
    expect((rule as unknown as HelperRule).seen).toEqual(["hi"]);
  });

  it("still runs a plain rule on a copy that carries the qualified type", async () => {
    const result = await lintWith("plain");
    expect(result.findings).toMatchObject([{ message: "./plain.mjs:plain kept false" }]);

    const registry = builtinRegistry();
    await loadPlugins(registry, [{ specifier: "./plain.mjs", definedIn: path.join(cwd, ".xlinter.yaml") }]);
    const rule = resolveType(registry, "./plain.mjs:plain")?.rule;
    expect(Object.keys(rule ?? {})).toEqual(["type", "meta", "extra", "check"]);
  });
});
