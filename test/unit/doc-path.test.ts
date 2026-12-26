import { describe, expect, it } from "vitest";
import { SelectorError } from "../../src/selector/jsonpath.js";
import { parseStructured } from "../../src/structured/parse.js";

function docWith(key: string) {
  return parseStructured("data.json", JSON.stringify({ [key]: { v: 1 } }), "json");
}

function docPathOf(key: string): string | undefined {
  return docWith(key).roots[0]?.get(key)?.get("v")?.locator.docPath;
}

describe("docPath of quoted keys", () => {
  it.each([
    ["plain", "$.plain.v"],
    ["a.b", "$['a.b'].v"],
    ["", "$[''].v"],
    ["a]b", "$['a]b'].v"],
    ['say "hi"', "$['say \"hi\"'].v"],
    ["it's", '$["it\'s"].v'],
    ["a\nb", "$['a\nb'].v"],
  ])("selects the node again for key %j", (key, docPath) => {
    expect(docPathOf(key)).toBe(docPath);
    expect(docWith(key).select(docPath).map((n) => n.value)).toEqual([1]);
  });

  it.each([
    [`it's "x"`, `$['it's "x"'].v`],
    ["C:\\dir", "$['C:\\dir'].v"],
  ])("is not a selector for key %j", (key, docPath) => {
    expect(docPathOf(key)).toBe(docPath);
    expect(() => docWith(key).select(docPath)).toThrow(SelectorError);
  });

  it("names the carrier of an embedded document the same way", () => {
    const carrier = parseStructured("data.json", `{"it's": "mode: lax"}`, "json").roots[0]?.get("it's");
    const decoded = carrier!.decode("yaml");
    expect(decoded.ok && decoded.doc.select("$.mode")[0]?.locator.embeddedIn).toBe(`$["it's"]`);
  });
});
