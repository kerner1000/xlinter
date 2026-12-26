import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { z, type ZodType } from "zod";
import { defineRule, type RuleDescriptor } from "../../src/index.js";
import { runFixtureCase } from "../../src/testing/harness.js";

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function fixtureProblems(
  optionsSchema: ZodType<unknown>,
  options: Record<string, unknown>,
): Promise<string[]> {
  const dir = await mkdtemp(path.join(tmpdir(), "xlinter-opt-err-"));
  dirs.push(dir);
  await writeFile(path.join(dir, "case.yaml"), JSON.stringify({ options, expected: { outcome: "pass" } }));
  const rule = defineRule({
    type: "probe",
    meta: {
      summary: "Probe", docs: "https://example.com/probe", defaultSeverity: "error",
      remediation: "Fix options.", optionsSchema,
    },
    check() {},
  });
  return (await runFixtureCase(rule, dir)).problems;
}

const modeSchema = z.strictObject({
  mode: z.union([z.literal("all"), z.strictObject({ only: z.enum(["first", "last"]) })]),
});
const nestedSchema = z.strictObject({
  mode: z.union([
    z.literal("off"),
    z.strictObject({ inner: z.union([z.literal("auto"), z.strictObject({ count: z.number() })]) }),
  ]),
});
const discriminatedSchema = z.strictObject({
  kinded: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("a"), x: z.number() }),
    z.strictObject({ kind: z.literal("b"), y: z.string() }),
  ]),
});
const sharedKeySchema = z.strictObject({
  o: z.union([
    z.strictObject({ kind: z.literal("x"), n: z.number() }),
    z.strictObject({ kind: z.literal("y"), n: z.number() }),
  ]),
});

const p = (tail: string) => `options invalid for probe: ${tail}`;

describe("rule option union errors in the fixture harness", () => {
  it.each<[string, ZodType<unknown>, Record<string, unknown>, string[]]>([
    ["failing key inside an object branch", modeSchema, { mode: { only: "middle" } },
      [p('mode.only: Invalid option: expected one of "first"|"last"')]],
    ["no branch matching value kind", modeSchema, { mode: "none" },
      [p('mode: Invalid input: expected "all" or object')]],
    ["unknown key inside object branch", modeSchema, { mode: { only: "first", extra: 1 } },
      [p('mode: Unrecognized key: "extra"')]],
    ["multiple issues from one entered branch", modeSchema, { mode: { only: "middle", extra: 1 } },
      [p('mode.only: Invalid option: expected one of "first"|"last"'), p('mode: Unrecognized key: "extra"')]],
    ["nested union with full path", nestedSchema, { mode: { inner: { count: "two" } } },
      [p("mode.inner.count: Invalid input: expected number, received string")]],
    ["deduplicated expected types across object branches",
      z.strictObject({ target: z.union([z.strictObject({ a: z.string() }), z.strictObject({ b: z.number() })]) }),
      { target: 123 }, [p("target: Invalid input: expected object")]],
    ["all-value union rejection",
      z.strictObject({ level: z.union([z.enum(["low", "high"]), z.literal("off")]) }),
      { level: "medium" }, [p('level: Invalid option: expected one of "low"|"high"|"off"')]],
    ["discriminated union bad tag", discriminatedSchema, { kinded: { kind: "c" } },
      [p("kinded.kind: Invalid discriminator value. Expected 'a' | 'b'")]],
    ["discriminated union bad branch field", discriminatedSchema, { kinded: { kind: "a", x: "bad" } },
      [p("kinded.x: Invalid input: expected number, received string")]],
    ["an error that two entered branches share once", sharedKeySchema, { o: { kind: "x", n: "1" } },
      [p("o.n: Invalid input: expected number, received string"), p('o.kind: Invalid input: expected "y"')]],
    ["an error that nested unions share once",
      z.strictObject({ w: z.union([sharedKeySchema, sharedKeySchema.extend({ extra: z.string() })]) }),
      { w: { o: { kind: "x", n: "1" } } },
      [p("w.o.n: Invalid input: expected number, received string"), p('w.o.kind: Invalid input: expected "y"'),
        p("w.extra: Invalid input: expected string, received undefined")]],
    ["different errors at one path from two branches",
      z.strictObject({ o: z.union([z.strictObject({ n: z.number() }), z.strictObject({ n: z.boolean() })]) }),
      { o: { n: "1" } },
      [p("o.n: Invalid input: expected number, received string"), p("o.n: Invalid input: expected boolean, received string")]],
    ["one message at two paths",
      z.strictObject({ o: z.union([z.strictObject({ a: z.number(), b: z.number() }), z.literal("off")]) }),
      { o: { a: "1", b: "1" } },
      [p("o.a: Invalid input: expected number, received string"), p("o.b: Invalid input: expected number, received string")]],
    ["custom error message on union",
      z.strictObject({ mode: z.union([z.literal("all"), z.strictObject({ only: z.enum(["first", "last"]) })], { error: "custom union error" }) }),
      { mode: { only: "middle" } }, [p("mode: custom union error")]],
    ["constrained record key error",
      z.strictObject({ map: z.record(z.string().regex(/^[a-z]+$/, "key must be lowercase"), z.number()) }),
      { map: { BAD: 1 } }, [p("map.BAD: key must be lowercase")]],
  ])("formats %s", async (_name, schema, options, expected) => {
    expect(await fixtureProblems(schema, options)).toEqual(expected);
  });

  it("passes through issues from a custom non-Zod safeParse", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "xlinter-opt-err-"));
    dirs.push(dir);
    await writeFile(path.join(dir, "case.yaml"), JSON.stringify({ options: { x: 1 }, expected: { outcome: "pass" } }));
    const rule = {
      type: "probe",
      meta: {
        summary: "Custom", docsFile: "/dev/null", defaultSeverity: "error", remediation: "Fix.",
        onUnobservable: "error",
        optionsSchema: { safeParse: () => ({ success: false, error: { issues: [{ path: ["x"], message: "custom failure" }] } }) },
      },
      check() {},
    } as unknown as RuleDescriptor<unknown>;
    expect((await runFixtureCase(rule, dir)).problems).toEqual([p("x: custom failure")]);
  });
});
