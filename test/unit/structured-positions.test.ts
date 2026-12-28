import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lintProject } from "../../src/engine/engine.js";
import { nodesRule } from "../../src/rules/nodes/rule.js";
import { parseStructured } from "../../src/structured/parse.js";
import { runFixtureCase } from "../../src/testing/harness.js";

const fixtures = new URL("../../src/rules/nodes/fixtures/invalid/", import.meta.url);

describe("structured position and source lookups", () => {
  it("locates non-string scalar mapping keys and decodes literal blocks under them", () => {
    const yaml = `default:
  summary: fallback
200:
  summary: ok
true:
  flag: yes
1.5:
  ratio: high
0x1F:
  code: hex
null:
  empty: true
404:
  values: |
    mode: lax
`;
    const doc = parseStructured("responses.yaml", yaml, "yaml");

    expect(doc.select("$.default")[0]?.locator.line).toBe(2);
    expect(doc.select("$['200']")[0]?.locator.line).toBe(4);
    expect(doc.select("$.true.flag")[0]?.locator.line).toBe(6);
    expect(doc.select("$['1.5'].ratio")[0]?.locator.line).toBe(8);
    expect(doc.select("$['31'].code")[0]?.locator.line).toBe(10);
    expect(doc.roots[0]?.get("")?.get("empty")?.locator.line).toBe(12);

    const decoded = doc.select("$['404'].values")[0]!.decode("yaml");
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.degraded).toBe(false);
    expect(decoded.doc.select("$.mode")[0]?.locator).toMatchObject({
      line: 15,
      column: 11,
      embeddedIn: "$['404'].values",
      docPath: "$.mode",
    });
  });

  it("reports alias nodes and descendants at the alias site across yaml, yaml-multi, and frontmatter", () => {
    const yaml = `port: &p 8080
base: &base
  name: web
  nested:
    leaf: ok
copy: *base
copyPort: *p
items:
  - *base
`;
    const doc = parseStructured("alias.yaml", yaml, "yaml");

    expect(doc.select("$.copy")[0]?.locator).toMatchObject({ line: 6, column: 7 });
    expect(doc.select("$.copy.name")[0]?.locator).toMatchObject({ line: 6, column: 7 });
    expect(doc.select("$.copy.nested.leaf")[0]?.locator).toMatchObject({ line: 6, column: 7 });
    expect(doc.select("$.copyPort")[0]?.locator).toMatchObject({ line: 7, column: 11 });
    expect(doc.select("$.items[0]")[0]?.locator).toMatchObject({ line: 9, column: 5 });
    expect(doc.select("$.items[0].name")[0]?.locator).toMatchObject({ line: 9, column: 5 });
    // Inherited Object.prototype names must not fabricate an alias position.
    expect(doc.select("$.copy")[0]?.get("toString")?.locator.line).toBeUndefined();

    const multi = parseStructured(
      "multi.yaml",
      "first: 1\n---\nbase: &b\n  name: web\ncopy: *b\n",
      "yaml-multi",
    );
    expect(multi.select("$.copy")[0]?.locator).toMatchObject({ line: 5, column: 7, docIndex: 1 });
    expect(multi.select("$.copy.name")[0]?.locator).toMatchObject({
      line: 5,
      column: 7,
      docIndex: 1,
    });

    const fm = parseStructured(
      "doc.md",
      "---\nbase: &b\n  name: web\ncopy: *b\n---\n# Heading\n",
      "frontmatter",
    );
    expect(fm.select("$.copy")[0]?.locator).toMatchObject({ line: 4, column: 7 });
    expect(fm.select("$.copy.name")[0]?.locator).toMatchObject({ line: 4, column: 7 });
  });

  it("keeps cross-alias order violation lines consistent with alias ordering", async () => {
    const { result } = await runFixtureCase(
      nodesRule,
      fileURLToPath(new URL("order-mapping-keys", fixtures)),
    );
    const crossAlias = result.findings.find(
      (f) => f.message === "order violation: $.copy.late must precede $.defaults.early",
    );
    expect(crossAlias).toMatchObject({
      locator: { line: 10, docPath: "$.defaults.early" },
      found: "$.copy.late (line 11) at or after $.defaults.early (line 10)",
      remediation:
        "Move $.copy.late (line 11) above $.defaults.early (line 10), or change the order constraint.",
    });
  });

  it("decodes literal block scalars at or under an alias without degrading, and pins folded ones to the alias", () => {
    const yaml = `raw: &raw |
  mode: lax
base: &b
  literal: |
    mode: lax
  folded: >
    mode: lax
direct: *raw
copy: *b
`;
    const doc = parseStructured("alias-decode.yaml", yaml, "yaml");

    const direct = doc.select("$.direct")[0]!.decode("yaml");
    expect(direct.ok).toBe(true);
    if (!direct.ok) return;
    expect(direct.degraded).toBe(false);
    expect(direct.doc.select("$.mode")[0]?.locator).toMatchObject({
      line: 2,
      column: 9,
      embeddedIn: "$.direct",
    });

    const nested = doc.select("$.copy.literal")[0]!.decode("yaml");
    expect(nested.ok).toBe(true);
    if (!nested.ok) return;
    expect(nested.degraded).toBe(false);
    expect(nested.doc.select("$.mode")[0]?.locator).toMatchObject({
      line: 5,
      column: 11,
      embeddedIn: "$.copy.literal",
    });

    const folded = doc.select("$.copy.folded")[0]!.decode("yaml");
    expect(folded.ok).toBe(true);
    if (!folded.ok) return;
    expect(folded.degraded).toBe(true);
    expect(folded.doc.select("$.mode")[0]?.locator).toMatchObject({
      line: 9,
      column: 7,
      embeddedIn: "$.copy.folded",
    });
  });

  it("resolves YAML 1.1 and !!merge << keys for positions and decode while keeping order undefined", async () => {
    const yaml = `%YAML 1.1
---
grand: &g
  deep: 1
baseA: &a
  <<: *g
  shared: from-a
  config: |
    zeta: 1
  folded: >
    zeta: 2
baseB: &b
  shared: from-b
  onlyB: 2
svc:
  beforeOwn: own1
  <<: [*a, *b]
  afterOwn: own2
inlineMerge:
  <<:
    direct: 9
`;
    const doc = parseStructured("merge.yaml", yaml, "yaml");

    // Merged nodes have no document order of their own, but carry the merge-site line.
    expect(doc.select("$.svc.shared")[0]).toMatchObject({
      value: "from-a",
      order: undefined,
      locator: { line: 17, column: 8 },
    });
    expect(doc.select("$.svc.onlyB")[0]).toMatchObject({
      value: 2,
      order: undefined,
      locator: { line: 17, column: 12 },
    });
    expect(doc.select("$.svc.deep")[0]).toMatchObject({
      value: 1,
      order: undefined,
      locator: { line: 17, column: 8 },
    });
    expect(doc.select("$.inlineMerge.direct")[0]).toMatchObject({
      value: 9,
      order: undefined,
      locator: { line: 21 },
    });

    // Literal block scalar under << decodes with exact inner lines and no degradation.
    const mergedLit = doc.select("$.svc.config")[0]!.decode("yaml");
    expect(mergedLit.ok).toBe(true);
    if (!mergedLit.ok) return;
    expect(mergedLit.degraded).toBe(false);
    expect(mergedLit.doc.select("$.zeta")[0]?.locator).toMatchObject({
      line: 9,
      column: 11,
      embeddedIn: "$.svc.config",
    });
    expect(mergedLit.doc.select("$.zeta")[0]?.order).toBeUndefined();

    // Genuinely degraded scalar under << pins to the << alias site.
    const mergedFolded = doc.select("$.svc.folded")[0]!.decode("yaml");
    expect(mergedFolded.ok).toBe(true);
    if (!mergedFolded.ok) return;
    expect(mergedFolded.degraded).toBe(true);
    expect(mergedFolded.doc.select("$.zeta")[0]?.locator).toMatchObject({
      line: 17,
      column: 8,
      embeddedIn: "$.svc.folded",
    });

    // Own keys before/after << win over merged keys; merged null key matches yaml's String(null).
    const ownOverrideDoc = parseStructured(
      "override.yaml",
      "%YAML 1.1\n---\nbase: &b\n  a: from-base\n  b: from-base\n  '[ k ]': from-base\n  null: |\n    mode: lax\nseq: &seq [*b]\nsvc:\n  a: own-before\n  ? [k]\n  : own-unsupported\n  <<: *seq\n  b: own-after\n",
      "yaml",
    );
    expect(ownOverrideDoc.select("$.svc.a")[0]?.locator.line).toBe(11);
    expect(ownOverrideDoc.select("$.svc.a")[0]?.order).toEqual([0, 2, 0]);
    expect(ownOverrideDoc.select("$.svc.b")[0]?.locator.line).toBe(15);
    expect(ownOverrideDoc.select("$.svc.b")[0]?.order).toEqual([0, 2, 3]);
    expect(ownOverrideDoc.select("$.svc['[ k ]']")[0]?.locator.line).toBeUndefined();
    const mergedNull = ownOverrideDoc.select("$.svc.null")[0]!.decode("yaml");
    expect(mergedNull.ok).toBe(true);
    if (!mergedNull.ok) return;
    expect(mergedNull.degraded).toBe(false);
    expect(mergedNull.doc.select("$.mode")[0]?.locator.line).toBe(8);

    // End-to-end lintProject verifies no spurious degraded NOTE on YAML 1.1 << or YAML 1.2 !!merge.
    const dir = mkdtempSync(join(tmpdir(), "xlinter-merge-decode-"));
    try {
      writeFileSync(
        join(dir, ".xlinter.yaml"),
        `version: 1
discovery: walk
ignore: [.xlinter.yaml]
rules:
  embedded-merge:
    type: nodes
    targets: { include: [doc.yaml, explicit.yaml] }
    parse: yaml
    decode: { path: "$.svc.config", as: yaml }
    select: "$"
    assert:
      - { path: "$.zeta", eq: 2 }
`,
      );
      writeFileSync(
        join(dir, "doc.yaml"),
        "%YAML 1.1\n---\nbase: &b\n  config: |\n    zeta: 1\nsvc:\n  <<: *b\n",
      );
      writeFileSync(
        join(dir, "explicit.yaml"),
        "base: &b\n  config: |\n    zeta: 1\nsvc:\n  !!merge <<: *b\n",
      );

      const run = await lintProject({ cwd: dir });
      expect(run.notes).toEqual([]);
      expect(run.findings).toMatchObject([
        { locator: { file: "doc.yaml", line: 5, docPath: "$.zeta", embeddedIn: "$.svc.config" } },
        {
          locator: {
            file: "explicit.yaml",
            line: 3,
            docPath: "$.zeta",
            embeddedIn: "$.svc.config",
          },
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("follows yaml's merge precedence and keeps the outermost alias across nested aliases and merges", () => {
    const yaml = `%YAML 1.1
---
a: &a
  x: 1
b: &b
  inner: *a
  <<: {k: inline, <<: *a}
c: *b
t: &t
  ? [x]
  : from_t
m1:
  <<:
    - {<<: *t}
    - *a
m9:
  <<: {x: first}
  <<: {x: second}
z: {<<: {1: a, "1": b}}
`;
    const doc = parseStructured("precedence.yaml", yaml, "yaml");

    // The outermost alias (c: *b) places everything under it, also past an inner
    // alias or a merge that names an alias of its own.
    expect(doc.select("$.c.inner.x")[0]?.locator).toMatchObject({ line: 8, column: 4 });
    expect(doc.select("$.c.x")[0]?.locator).toMatchObject({ line: 8, column: 4 });
    expect(doc.select("$.c.k")[0]?.locator).toMatchObject({ line: 8, column: 4 });
    // An inline source that merges an alias reports that alias.
    expect(doc.select("$.b.x")[0]).toMatchObject({ value: 1, locator: { line: 7, column: 23 } });
    // A source that supplies the key from an unsupported pair ends the search.
    expect(doc.select("$.m1.x")[0]?.value).toBe("from_t");
    expect(doc.select("$.m1.x")[0]?.locator.line).toBeUndefined();
    // The first << entry wins.
    expect(doc.select("$.m9.x")[0]).toMatchObject({ value: "first", locator: { line: 17 } });
    // Within one source, the first key with a given string form wins.
    expect(doc.select("$.z['1']")[0]).toMatchObject({
      value: "a",
      locator: { line: 19, column: 13 },
    });
  });

  it.each([
    {
      name: "a nested numeric key occurs before a distinct string key",
      yaml: `%YAML 1.1
---
base: &base
  1: |
    field: nested
out:
  <<:
    <<: *base
    "1": |
      field: local
`,
      value: "nested",
      carrierLine: 8,
      fieldLine: 5,
    },
    {
      name: "an alias key overwrites a pair with the same raw key",
      yaml: `%YAML 1.1
---
one: &one 1
out:
  <<:
    1: |
      field: first
    *one : |
      field: second
`,
      value: "second",
      carrierLine: 8,
      fieldLine: 9,
    },
  ])("locates the winning literal block when $name", ({ yaml, value, carrierLine, fieldLine }) => {
    const doc = parseStructured("merge.yaml", yaml, "yaml");
    const carrier = doc.select("$.out['1']")[0]!;
    expect(carrier).toMatchObject({ value: `field: ${value}\n`, locator: { line: carrierLine } });
    const decoded = carrier.decode("yaml");
    expect(decoded).toMatchObject({ ok: true, degraded: false });
    if (!decoded.ok) return;
    expect(decoded.doc.select("$.field")[0]).toMatchObject({ value, locator: { line: fieldLine } });
  });

  it("does not locate a merged mapping key at a later source with the same property name", () => {
    const yaml = `%YAML 1.1
---
base: &base
  ? {x: 1}
  : |
    field: mapping
fallback: &fallback
  '[object Object]': |
    field: literal
out:
  <<: [*base, *fallback]
`;
    const doc = parseStructured("merge.yaml", yaml, "yaml");
    const carrier = doc.select("$.out['[object Object]']")[0]!;
    expect(carrier.value).toBe("field: mapping\n");
    expect(carrier.locator.line).toBeUndefined();
    expect(carrier.locator.column).toBeUndefined();
    const decoded = carrier.decode("yaml");
    expect(decoded).toMatchObject({ ok: true, degraded: true });
    if (!decoded.ok) return;
    const field = decoded.doc.select("$.field")[0]!;
    expect(field.value).toBe("mapping");
    expect(field.locator.line).toBeUndefined();
  });

  it("omits order and decoded positions when a winning merge key uses an in-progress anchor", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xlinter-merge-anchor-order-"));
    const carrierPath = "$.sequence[1].out.item";
    try {
      writeFileSync(
        join(dir, ".xlinter.yaml"),
        `version: 1
discovery: walk
rules:
  decoded:
    type: nodes
    targets: { include: [doc.yaml] }
    parse: yaml
    decode: { path: '${carrierPath}', as: yaml }
    select: '$'
    assert: [{ path: '$.field', eq: expected }]
  ordered:
    type: nodes
    targets: { include: [doc.yaml] }
    parse: yaml
    select: '$'
    assert: [{ path: '$.sequence', required: true }]
    order: [{ before: '${carrierPath}', after: '$.sequence[0]' }]
`,
      );
      writeFileSync(
        join(dir, "doc.yaml"),
        `%YAML 1.1
---
sequence: &keys
  - item
  - out:
      <<:
        - ? *keys
          : |
            field: winner
        - item: |
            field: fallback
`,
      );

      const run = await lintProject({ cwd: dir });
      expect(run.findings).toHaveLength(2);
      expect(run.findings.find((finding) => finding.ruleId === "local/ordered")).toMatchObject({
        kind: "other",
        locator: { file: "doc.yaml", docPath: carrierPath },
      });
      expect(run.findings.find((finding) => finding.ruleId === "local/decoded")).toMatchObject({
        kind: "mismatch",
        found: '"winner"',
        locator: { file: "doc.yaml", docPath: "$.field", embeddedIn: carrierPath },
      });
      for (const finding of run.findings) {
        expect(finding.locator.line).toBeUndefined();
        expect(finding.locator.column).toBeUndefined();
      }
      expect(run.notes).toEqual([expect.objectContaining({
        message: expect.stringContaining("positions degraded"),
        locator: { file: "doc.yaml", docPath: carrierPath },
      })]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps locations before an ambiguous key in nested merge sources", () => {
    const doc = parseStructured(
      "merge.yaml",
      `%YAML 1.1
---
sequence: &keys
  - item
  - out:
      <<:
        - known: kept
          <<:
            ? [*keys]
            : winner
        - item: fallback
`,
      "yaml",
    );

    expect(doc.select("$.sequence[1].out.known")[0]).toMatchObject({
      value: "kept",
      locator: { line: 7 },
    });
    const node = doc.select("$.sequence[1].out.item")[0]!;
    expect(node.value).toBe("winner");
    expect(node.locator.line).toBeUndefined();
    expect(node.locator.column).toBeUndefined();
  });

  it("locates no source when a mapping alias cannot be coerced after conversion", () => {
    const doc = parseStructured(
      "merge.yaml",
      `%YAML 1.1
---
mapping: &keys
  out:
    <<:
      - ? *keys
        : winner
      - '[object Object]': fallback
  toString: later
`,
      "yaml",
    );

    const node = doc.select("$.mapping.out['[object Object]']")[0]!;
    expect(node.value).toBe("winner");
    expect(node.locator.line).toBeUndefined();
    expect(node.locator.column).toBeUndefined();
  });

  it("follows transitive anchor references in tagged merge sources", () => {
    const doc = parseStructured(
      "merge.yaml",
      `%YAML 1.1
---
sequence: &keys
  - item
  - bound: &earlier [[*keys], winner]
    out: {<<: [!!set {? *earlier}, {item: fallback}]}
`,
      "yaml",
    );

    const node = doc.select("$.sequence[1].out.item")[0]!;
    expect(node.value).toBe("winner");
    expect(node.locator.line).toBeUndefined();
    expect(node.locator.column).toBeUndefined();
  });

  it("does not confuse a symbol key with a string of the same spelling", () => {
    const yaml = `%YAML 1.1
---
symbol: &key !!merge <<
out:
  <<:
    *key : hidden
    "Symbol(<<)": visible
`;
    const doc = parseStructured("merge.yaml", yaml, "yaml");
    expect(doc.select("$.out['Symbol(<<)']")[0]).toMatchObject({
      value: "visible",
      locator: { line: 7 },
    });
  });

  it("does not attribute a property supplied by a tagged merge source to a later map", () => {
    const yaml = `%YAML 1.1
---
base: &base !!set {ab}
fallback: &fallback {a: later}
out: {<<: [*base, *fallback]}
`;
    const doc = parseStructured("merge.yaml", yaml, "yaml");
    const node = doc.select("$.out.a")[0]!;
    expect(node.value).toBe("b");
    expect(node.locator.line).toBeUndefined();
  });

  it("leaves the line out of order messages for content decoded through an alias", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xlinter-alias-decode-order-"));
    try {
      writeFileSync(
        join(dir, ".xlinter.yaml"),
        `version: 1
discovery: walk
ignore: [.xlinter.yaml]
rules:
  ord:
    type: nodes
    targets: { include: [doc.yaml] }
    parse: yaml
    decode: { path: "$.carriers[*]", as: yaml }
    select: "$"
    assert:
      - { path: "$.first", eq: 2, required: false }
    order:
      - { before: "$.first", after: "$.second" }
`,
      );
      writeFileSync(
        join(dir, "doc.yaml"),
        "anchors:\n  t: &t |\n    first: 1\ncarriers:\n  - |\n    second: 2\n  - *t\n",
      );

      const run = await lintProject({ cwd: dir });
      // The decoded node keeps the anchor's exact line for its own findings...
      expect(run.findings.find((f) => f.kind === "mismatch" && f.locator.docPath === "$.first"))
        .toMatchObject({ locator: { line: 3, embeddedIn: "$.carriers[1]" } });
      // ...but orders at the alias, so the order message names it without that line.
      expect(
        run.findings.find((f) => f.message === "order violation: $.first must precede $.second"),
      ).toMatchObject({
        locator: { line: 6, docPath: "$.second" },
        found: "$.first in $.carriers[1] at or after $.second (line 6)",
        remediation: "Reorder the carriers at $.carriers[1] and $.carriers[0], or change the order constraint.",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("decode notes", () => {
  it("name the reason positions degraded, and none is emitted when they map", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xlinter-decode-notes-"));
    try {
      writeFileSync(
        join(dir, ".xlinter.yaml"),
        `version: 1
discovery: walk
ignore: [.xlinter.yaml]
rules:
  yaml:
    type: nodes
    targets: { include: ["*.yaml"] }
    parse: yaml
    decode: { path: '$.values', as: yaml }
    select: '$'
    assert: [{ path: '$.mode', eq: strict }]
  keyed:
    type: nodes
    targets: { include: [keyed.yml] }
    parse: yaml
    decode: { path: "$['[ k ]']", as: yaml }
    select: '$'
    assert: [{ path: '$.mode', eq: strict }]
  frontmatter:
    type: nodes
    targets: { include: [page.md] }
    parse: frontmatter
    decode: { path: '$.values', as: yaml }
    select: '$'
    assert: [{ path: '$.mode', eq: strict }]
`,
      );
      writeFileSync(join(dir, "folded.yaml"), "values: >\n  mode: lax\n");
      writeFileSync(join(dir, "bare-cr.yaml"), "values: |\n  mode: lax # a\rb\n");
      writeFileSync(join(dir, "crlf.yaml"), "values: |\r\n  pad: 0\r\n  mode: lax\r\n");
      writeFileSync(join(dir, "keyed.yml"), "? [k]\n: |\n  mode: lax\n");
      writeFileSync(join(dir, "page.md"), "---\nvalues: |\n  pad: 0\n  mode: lax\n---\n# Page\n");

      const run = await lintProject({ cwd: dir });
      const lines = Object.fromEntries(
        run.findings.map((finding) => [finding.locator.file, finding.locator.line]),
      );
      expect(lines).toEqual({
        "bare-cr.yaml": 1,
        "crlf.yaml": 3,
        "folded.yaml": 1,
        "keyed.yml": undefined,
        "page.md": 4,
      });
      const suffix = ", so inner line numbers cannot be mapped";
      expect(run.notes.map((note) => note.message).sort()).toEqual([
        "positions degraded to the containing scalar: $.values in bare-cr.yaml " +
          "contains a carriage return that does not end a CRLF line break" + suffix,
        "positions degraded to the containing scalar: $.values in folded.yaml " +
          "is not a literal block scalar (|)" + suffix,
        "positions degraded to the containing scalar: $['[ k ]'] in keyed.yml " +
          "cannot be traced to one place in the source (a key on its path is a collection, " +
          "timestamp or binary value, or a merge supplies it ambiguously)" + suffix,
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
