import { describe, expect, it } from "vitest";
import { textRule } from "../../src/rules/text/rule.js";
import { runInstanceForTesting } from "../../src/engine/engine.js";
import { realServices } from "../../src/engine/services.js";
import type { ResolvedRuleEntry } from "../../src/config/types.js";
import type { Target, TargetRoot } from "../../src/rule/types.js";

/**
 * Line endings are built here rather than in fixture files, because a checkout
 * with `core.autocrlf` rewrites them.
 */

async function runText(content: string, options: Record<string, string[]>) {
  const root: TargetRoot = { absPath: "/virtual", kind: "repo" };
  const target: Target = {
    absPath: "/virtual/file.txt",
    relPath: "file.txt",
    root,
    nodeType: "file",
  };
  const entry: ResolvedRuleEntry = {
    id: "test/text",
    type: "text",
    enabled: true,
    onEmpty: "na",
    params: {},
    definedIn: "/virtual/.xlinter.yaml",
    include: ["*.txt"],
  };
  const base = realServices();
  const services = { ...base, fs: { ...base.fs, readText: async () => content } };
  const { findings } = await runInstanceForTesting(
    textRule, entry, textRule.meta.optionsSchema.parse(options), root, [target], services,
  );
  return findings.map(({ kind, locator, found }) => ({ kind, line: locator.line, found }));
}

const absent = [{ kind: "absence", line: undefined, found: "no match" }];
const blankAt = (line: number) => [{ kind: "forbidden", line, found: "" }];

describe("text patterns and the final line terminator", () => {
  it.each([
    ["LF", "only line\n"],
    ["CRLF", "only line\r\n"],
    ["no terminator", "only line"],
    ["lone CR", "only line\r"],
  ])("sees no blank line after the last line: %s", async (_label, content) => {
    expect(await runText(content, { forbidMatch: ["^$"] })).toEqual([]);
    expect(await runText(content, { requireMatch: ["^$"] })).toEqual(absent);
  });

  it.each([
    ["LF", "first\n\n", 2],
    ["CRLF", "first\r\n\r\n", 2],
    ["mixed", "first\r\nsecond\n\r\n", 3],
    ["only a newline", "\n", 1],
    ["empty file", "", 1],
  ])("reports a blank last line where it is: %s", async (_label, content, line) => {
    expect(await runText(content, { forbidMatch: ["^$"] })).toEqual(blankAt(line));
    expect(await runText(content, { requireMatch: ["^$"] })).toEqual([]);
  });

  it("still matches the last line with and without a terminator", async () => {
    for (const content of ["first\nlast", "first\nlast\n", "first\r\nlast\r\n"]) {
      expect(await runText(content, { forbidMatch: ["^last$"] })).toEqual([
        { kind: "forbidden", line: 2, found: "last" },
      ]);
    }
  });
});

describe("multi-line text literals and CRLF", () => {
  const block = "line one\nline two";
  const forbiddenAt = (line: number, found: string) => [{ kind: "forbidden", line, found }];
  const missing = [{ kind: "absence", line: undefined, found: "missing" }];

  it("checks several literals against the same file and reports each original span", async () => {
    const content = "prefix\r\none\r\ntwo\nthree\r\none\ntwo\nend\r\n";
    expect(await runText(content, {
      require: ["prefix\r\none", "one\ntwo", "two\nthree\none", "end"],
      forbid: ["one\ntwo", "two\nthree\none", "one\r\ntwo\r\n", "three\none\ntwo\n", "end\r\n"],
    })).toEqual([
      ...forbiddenAt(2, "one\r\ntwo"),
      ...forbiddenAt(3, "two\nthree\r\none"),
      ...forbiddenAt(4, "three\r\none\ntwo\n"),
      ...forbiddenAt(7, "end\r\n"),
    ]);
  });

  it.each([
    ["LF", "line one\nline two\n", 1, "line one\nline two"],
    ["CRLF", "line one\r\nline two\r\n", 1, "line one\r\nline two"],
    ["LF block after CRLF lines", "a\r\nb\r\nline one\nline two\n", 3, "line one\nline two"],
    ["CRLF block after LF lines", "a\nb\nline one\r\nline two", 3, "line one\r\nline two"],
    ["lone CR before the block", "a\rb\r\nline one\r\nline two", 2, "line one\r\nline two"],
    ["first of two spellings", "line one\r\nline two\nline one\nline two", 1, "line one\r\nline two"],
  ])("matches %s and reports the file's own text", async (_label, content, line, found) => {
    expect(await runText(content, { forbid: [block] })).toEqual(forbiddenAt(line, found));
    expect(await runText(content, { require: [block] })).toEqual([]);
  });

  it.each([
    ["a lone CR", "line one\rline two"],
    ["a doubled CR", "line one\r\r\nline two"],
    ["a blank line in between", "line one\r\n\r\nline two"],
  ])("does not take %s for the line break", async (_label, content) => {
    expect(await runText(content, { forbid: [block] })).toEqual([]);
    expect(await runText(content, { require: [block] })).toEqual(missing);
  });

  it("matches line breaks at either end of the literal and in a row", async () => {
    const content = "a\r\n\r\nb\r\n";
    expect(await runText(content, { forbid: ["\n\nb\n"] })).toEqual(forbiddenAt(1, "\r\n\r\nb\r\n"));
  });

  it("keeps a literal with a carriage return byte-exact", async () => {
    expect(await runText("a\nb\r\n", { forbid: ["\r\n"] })).toEqual(forbiddenAt(2, "\r\n"));
    expect(await runText("a\nb\n", { forbid: ["\r\n"] })).toEqual([]);
    expect(await runText("a\nb\r\n", { require: ["a\r\nb"] })).toEqual(missing);
    expect(await runText("a\r\nb\r\n", { require: ["a\r\nb\n"] })).toEqual(missing);
  });

  it("takes every other character of the literal as it is", async () => {
    const special = "^$.*+?()[]{}|\\/-\ud83d\ude00 d";
    expect(await runText(`${special}\r\n${special}`, { forbid: [`${special}\n${special}`] }))
      .toEqual(forbiddenAt(1, `${special}\r\n${special}`));
    expect(await runText("aXb\r\nc", { forbid: ["a.b\nc"] })).toEqual([]);
    expect(await runText("a\r\n1", { forbid: ["a\n\\d"] })).toEqual([]);
  });
});
