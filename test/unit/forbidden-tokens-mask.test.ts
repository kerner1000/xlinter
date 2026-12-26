import { describe, expect, it } from "vitest";
import { forbiddenTokensRule } from "../../src/rules/forbidden-tokens/rule.js";
import { serializeValue } from "../../src/rules/shared/serialize.js";
import { runInstanceForTesting } from "../../src/engine/engine.js";
import { realServices } from "../../src/engine/services.js";
import type { ResolvedRuleEntry } from "../../src/config/types.js";
import type { Target, TargetRoot } from "../../src/rule/types.js";

async function runForbiddenTokens(relPath: string, content: string, rawOptions: Record<string, unknown>) {
  const options = forbiddenTokensRule.meta.optionsSchema.parse(rawOptions);
  const root: TargetRoot = { absPath: "/virtual", kind: "repo" };
  const target: Target = { absPath: `/virtual/${relPath}`, relPath, root, nodeType: "file" };
  const entry: ResolvedRuleEntry = {
    id: "test/forbidden-tokens",
    type: "forbidden-tokens",
    enabled: true,
    onEmpty: "na",
    params: {},
    definedIn: "/virtual/.xlinter.yaml",
  };
  const base = realServices();
  const services = { ...base, fs: { ...base.fs, readText: async () => content } };
  return runInstanceForTesting(forbiddenTokensRule, entry, options, root, [target], services);
}

describe("forbidden-tokens out-of-band masking", () => {
  it("does not emit false positives for NUL token on stripAllowed spans or cyclic YAML", async () => {
    const raw = await runForbiddenTokens("notes.txt", "hello world\n", {
      tokens: ["\u0000"],
      boundary: "none",
      stripAllowed: ["hello"],
    });
    expect(raw.findings).toEqual([]);

    const cyclic = await runForbiddenTokens("cycle.yaml", "&a\nself: *a\n", {
      tokens: ["\u0000"],
      boundary: "none",
      parse: "yaml",
      select: "$",
    });
    expect(cyclic.findings).toEqual([]);
  });

  it("matches real NUL bytes while ignoring cyclic placeholders and keeps NUL in excerpts", async () => {
    const rawNul = await runForbiddenTokens("nul.txt", "hello\u0000world\n", {
      tokens: ["\u0000"],
      boundary: "none",
      stripAllowed: ["hello"],
    });
    expect(rawNul.findings).toHaveLength(1);
    expect(rawNul.findings[0]).toMatchObject({
      kind: "forbidden",
      locator: { file: "nul.txt", line: 1, column: 6 },
      found: "\u0000world\n",
    });

    const rawExcerpt = await runForbiddenTokens("excerpt.txt", "hello \u0000bad\u0000 end\n", {
      tokens: ["bad"],
      boundary: "word",
      stripAllowed: ["hello"],
    });
    expect(rawExcerpt.findings).toHaveLength(1);
    expect(rawExcerpt.findings[0]).toMatchObject({
      locator: { file: "excerpt.txt", line: 1, column: 8 },
      found: " \u0000bad\u0000 end\n",
    });

    const rawAllowedNul = await runForbiddenTokens("allowed-nul.txt", "hello\u0000world\n", {
      tokens: ["\u0000"],
      boundary: "none",
      stripAllowed: ["hello\\u0000"],
    });
    expect(rawAllowedNul.findings).toEqual([]);

    const cyclicAndReal = await runForbiddenTokens("both.yaml", '&a\nself: *a\nnul: "\\0"\n', {
      tokens: ["\u0000"],
      boundary: "none",
      parse: "yaml",
      select: "$",
    });
    expect(cyclicAndReal.findings).toHaveLength(1);
    expect(cyclicAndReal.findings[0]?.found).toBe('{"self":,"nul":"\u0000"}');

    const jsonExcerpt = await runForbiddenTokens("excerpt.json", '{"msg":"ok\\u0000bad\\u0000end"}', {
      tokens: ["bad"],
      boundary: "word",
      parse: "json",
      select: "$",
    });
    expect(jsonExcerpt.findings).toHaveLength(1);
    expect(jsonExcerpt.findings[0]?.found).toBe('{"msg":"ok\u0000bad\u0000end"}');

    const jsonAllowedNul = await runForbiddenTokens("allowed.json", '{"msg":"\\u0000"}', {
      tokens: ["\u0000"],
      boundary: "none",
      parse: "json",
      select: "$",
      stripAllowed: ["\\\\u0000"],
    });
    expect(jsonAllowedNul.findings).toEqual([]);
  });

  it("evaluates overlapping stripAllowed patterns independently of order in raw and structured scans", async () => {
    const patterns = ["acme\\.example", "https://acme\\.example/acme-docs"];
    for (const stripAllowed of [patterns, [...patterns].reverse()]) {
      const rawClean = await runForbiddenTokens("doc.txt", "See https://acme.example/acme-docs\n", {
        tokens: ["acme"],
        boundary: "word",
        stripAllowed,
      });
      expect(rawClean.findings).toEqual([]);

      const structuredClean = await runForbiddenTokens("doc.yaml", 'url: "https://acme.example/acme-docs"\n', {
        tokens: ["acme"],
        boundary: "word",
        parse: "yaml",
        select: "$",
        stripAllowed,
      });
      expect(structuredClean.findings).toEqual([]);
    }

    const rawTrailing = await runForbiddenTokens("doc.txt", "See https://acme.example/acme-docs and acme\n", {
      tokens: ["acme"],
      boundary: "word",
      stripAllowed: patterns,
    });
    expect(rawTrailing.findings).toHaveLength(1);
    expect(rawTrailing.findings[0]).toMatchObject({ locator: { file: "doc.txt", line: 1, column: 40 } });
  });

  it("preserves boundary semantics adjacent to masked spans and skips candidates crossing masks", async () => {
    const maskedLeft = await runForbiddenTokens("left.txt", "acme123", {
      tokens: ["123"],
      boundary: "word-left",
      stripAllowed: ["acme"],
    });
    expect(maskedLeft.findings.map((f) => f.locator.column)).toEqual([5]);

    const maskedRight = await runForbiddenTokens("right.txt", "123acme", {
      tokens: ["123"],
      boundary: "word",
      stripAllowed: ["acme"],
    });
    expect(maskedRight.findings.map((f) => f.locator.column)).toEqual([1]);

    const crossingMask = await runForbiddenTokens("cross.txt", "foo-foo-foo", {
      tokens: ["foo-foo"],
      boundary: "word",
      stripAllowed: ["^foo-"],
    });
    expect(crossingMask.findings.map((f) => f.locator.column)).toEqual([5]);

    const acrossCycle = await runForbiddenTokens("cycle.yaml", "&a\nself: *a\n", {
      tokens: [":}"],
      boundary: "none",
      parse: "yaml",
      select: "$",
    });
    expect(acrossCycle.findings).toEqual([]);
  });

  it("handles zero-length stripAllowed regexes without looping and tracks circular ranges after omitted keys", async () => {
    const raw = await runForbiddenTokens("zero.txt", "bad text\n", {
      tokens: ["bad"],
      boundary: "word",
      stripAllowed: ["^", "$", "(?=bad)", "z*"],
    });
    expect(raw.findings).toHaveLength(1);
    expect(raw.findings[0]).toMatchObject({ locator: { line: 1, column: 1 }, found: "bad text\n" });

    const structured = await runForbiddenTokens("zero.json", '{"msg":"bad"}', {
      tokens: ["bad"],
      boundary: "word",
      parse: "json",
      select: "$",
      stripAllowed: ["^", "z*"],
    });
    expect(structured.findings).toHaveLength(1);

    const cyclic: Record<string, unknown> = { skip: undefined };
    cyclic.self = cyclic;
    const ranges: Array<[number, number]> = [];
    const serialized = serializeValue(cyclic, {
      circular: "?",
      nonFinite: "null",
      onCircular: (start, end) => ranges.push([start, end]),
    });
    expect(serialized).toBe('{"self":?}');
    expect(ranges).toEqual([[8, 9]]);
  });
});
