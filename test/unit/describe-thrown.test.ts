import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  describeThrown,
  describeThrownDetail,
  describeThrownReason,
} from "../../src/rule/describe-thrown.js";
import { builtinRegistry, loadPlugins } from "../../src/rule/registry.js";

const UNPRINTABLE = "<unprintable thrown value>";
const dirs: string[] = [];

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

function revokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

describe("describeThrown helpers", () => {
  it("formats Error stack, reason, and message", () => {
    const err = new Error("boom");
    expect(describeThrownDetail(err)).toMatch(/^Error: boom\n\s+at /);
    expect(describeThrownReason(err)).toBe("boom");
    expect(describeThrown(err)).toEqual({ detail: err.stack, message: "boom" });

    const noStack = Object.assign(new Error("plain"), { stack: undefined });
    expect(describeThrownDetail(noStack)).toBe("Error: plain");
    expect(describeThrownReason(noStack)).toBe("plain");
  });

  const cases: [name: string, value: () => unknown, detail: string, reason: string, message: string][] = [
    ["null", () => null, "null", "null", "undefined"],
    ["undefined", () => undefined, "undefined", "undefined", "undefined"],
    ["string", () => "missing env", "missing env", "missing env", "undefined"],
    ["number", () => 42, "42", "42", "undefined"],
    ["symbol", () => Symbol("s"), "Symbol(s)", "Symbol(s)", "undefined"],
    ["null-prototype object", () => Object.create(null), UNPRINTABLE, UNPRINTABLE, "undefined"],
    ["throwing stack getter", () => ({ get stack() { throw new Error("no"); } }), UNPRINTABLE, "[object Object]", "undefined"],
    ["throwing message getter", () => ({ get message() { throw new Error("no"); } }), "[object Object]", UNPRINTABLE, UNPRINTABLE],
    ["throwing toString", () => ({ toString() { throw new Error("no"); } }), UNPRINTABLE, UNPRINTABLE, "undefined"],
    ["symbol message", () => ({ message: Symbol("m") }), "[object Object]", "Symbol(m)", "Symbol(m)"],
    ["symbol stack", () => ({ stack: Symbol("s") }), "Symbol(s)", "[object Object]", "undefined"],
    ["unprintable message", () => ({ message: { toString() { throw new Error("no"); } } }), "[object Object]", UNPRINTABLE, UNPRINTABLE],
    ["Error with symbol message", () => Object.assign(new Error("x"), { message: Symbol("m") }), UNPRINTABLE, "Symbol(m)", "Symbol(m)"],
    ["revoked proxy", revokedProxy, UNPRINTABLE, UNPRINTABLE, UNPRINTABLE],
  ];

  it.each(cases)("handles %s safely", (_name, make, detail, reason, message) => {
    const value = make();
    expect(describeThrownDetail(value)).toBe(detail);
    expect(describeThrownReason(value)).toBe(reason);
    expect(describeThrown(value)).toEqual({ detail, message });
  });
});

describe("loadPlugins non-Error throws", () => {
  const cases: [name: string, body: string, expectedReason: string][] = [
    ["null", "throw null;", "null"],
    ["undefined", "throw undefined;", "undefined"],
    ["string", 'throw "missing env";', "missing env"],
    ["null-prototype object", "throw Object.create(null);", UNPRINTABLE],
    ["throwing message getter", 'throw { get message() { throw new Error("no"); } };', UNPRINTABLE],
    ["symbol message", 'throw { message: Symbol("m") };', "Symbol(m)"],
    ["Error", 'throw new Error("boom");', "boom"],
  ];

  it.each(cases)("wraps %s thrown at plugin import time in XlinterConfigError", async (_name, body, expectedReason) => {
    const dir = await mkdtemp(path.join(tmpdir(), "xlinter-plugin-throw-"));
    dirs.push(dir);
    await writeFile(path.join(dir, "bad.mjs"), `${body}\n`);
    const configFile = path.join(dir, ".xlinter.yaml");

    await expect(
      loadPlugins(builtinRegistry(), [{ specifier: "./bad.mjs", definedIn: configFile }]),
    ).rejects.toMatchObject({
      name: "XlinterConfigError",
      details: [{ message: `cannot load plugin "./bad.mjs": ${expectedReason}`, file: configFile }],
    });
  });
});
