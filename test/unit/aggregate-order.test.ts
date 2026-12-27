import { describe, expect, it } from "vitest";
import { aggregate, type InvocationResult } from "../../src/engine/aggregate.js";
import type { RawExemption } from "../../src/config/types.js";
import type { Finding, FindingKind } from "../../src/rule/types.js";

function mkFinding(
  ruleId: string,
  kind: FindingKind,
  file: string,
  extra: Partial<Finding> = {},
): Finding {
  return {
    ruleId,
    ruleType: "file-name",
    severity: "error",
    kind,
    message: `${kind} finding on ${file}`,
    locator: { file },
    remediation: "fix it",
    ...extra,
  };
}

function mkInv(
  ruleId: string,
  findings: Finding[],
  extra: Partial<InvocationResult> = {},
): InvocationResult {
  return {
    ruleId,
    ruleType: "file-name",
    findings,
    notes: [],
    targetsMatched: 1,
    onEmpty: "na",
    remediation: "fix it",
    ...extra,
  };
}

function exemption(rule: string, file: string, extra: Partial<RawExemption> = {}): RawExemption {
  return { rule, file, reason: "legacy debt", ...extra };
}

describe("aggregate — exemption filtering", () => {
  it("suppresses an absence finding and surfaces a NOTE naming the reason", () => {
    const inv = mkInv("ns/r", [mkFinding("ns/r", "absence", "docs/a.md")]);
    const result = aggregate([inv], [exemption("ns/r", "docs/a.md", { issue: "#42" })], "error");

    expect(result.findings).toHaveLength(0);
    expect(result.failed).toBe(false);
    expect(result.instances[0]?.outcome).toBe("pass");
    expect(result.summary).toMatchObject({ notes: 1, noteFindings: 0, exemptionErrors: 0 });

    const note = result.notes.find((n) => n.message.startsWith("exempted:"));
    expect(note).toBeDefined();
    expect(note?.message).toContain("legacy debt");
    expect(note?.message).toContain("#42");
    expect(note?.ruleId).toBe("ns/r");
    expect(note?.locator?.file).toBe("docs/a.md");
  });

  it("does NOT suppress a mismatch finding; the audit reports present-but-wrong", () => {
    const inv = mkInv("ns/r", [mkFinding("ns/r", "mismatch", "docs/a.md")]);
    const result = aggregate([inv], [exemption("ns/r", "docs/a.md")], "error");

    // The mismatch survives...
    const mismatch = result.findings.find((f) => f.kind === "mismatch");
    expect(mismatch).toBeDefined();
    expect(mismatch?.locator.file).toBe("docs/a.md");

    // ...and the zero-effect exemption entry becomes its own error.
    const audit = result.findings.find((f) => f.ruleType === "exemptions");
    expect(audit).toBeDefined();
    expect(audit?.severity).toBe("error");
    expect(audit?.message).toContain("present-but-wrong");
    expect(audit?.message).toContain("exemptions suppress absence only");

    expect(result.findings).toHaveLength(2);
    expect(result.summary).toMatchObject({ errors: 2, exemptionErrors: 1 });
    expect(result.instances[0]).toMatchObject({ outcome: "error", findingCount: 1 });
    expect(result.failed).toBe(true);
  });
});

describe("aggregate — findings outside the lint paths", () => {
  it("notes an exempted one that blocked a target, and counts its exemption as used", () => {
    const blocking = mkFinding("ns/r", "absence", "docs/index.md");
    const other = mkFinding("ns/r", "absence", "docs/a.md");
    const inv = mkInv("ns/r", [], {
      unreported: [blocking, other],
      blockedBy: new Set([blocking]),
    });
    const entries = [exemption("ns/r", "docs/index.md"), exemption("ns/r", "docs/a.md")];
    const result = aggregate([inv], entries, "error");

    expect(result.findings).toEqual([]);
    expect(result.notes.map((n) => n.message)).toEqual([
      "exempted: absence finding on docs/index.md (legacy debt)",
    ]);
  });
});

describe("aggregate — exemption audit", () => {
  it("reports a duplicate by rule and file and uses the first entry's metadata", () => {
    const inv = mkInv("ns/r", [mkFinding("ns/r", "absence", "docs/a.md")]);
    const first = exemption("ns/r", "docs/a.md", { issue: "#42" });
    const second = exemption("ns/r", "docs/a.md", { reason: "another reason", issue: "#43" });
    const result = aggregate([inv], [first, second], "error");

    expect(result.findings).toEqual([
      expect.objectContaining({
        ruleType: "exemptions",
        severity: "error",
        message: expect.stringContaining("duplicate exemption"),
        remediation: expect.stringContaining("Remove"),
      }),
    ]);
    expect(result.notes.map((n) => n.message)).toEqual([
      "exempted: absence finding on docs/a.md (legacy debt, #42)",
    ]);
    expect(result.failed).toBe(true);
  });

  it("audits the first entry normally when the target passes and a duplicate exists", () => {
    const inv = mkInv("ns/r", []);
    const repeated = exemption("ns/r", "docs/a.md");
    const result = aggregate([inv], [repeated, repeated], "error");

    expect(result.findings.map((f) => f.message)).toEqual([
      expect.stringContaining("suppressed nothing"),
      expect.stringContaining("duplicate exemption"),
    ]);
  });

  it("errors on a stale entry whose rule never ran", () => {
    const unrelated = mkInv("ns/other", []);
    const result = aggregate([unrelated], [exemption("ns/ghost", "docs/a.md")], "error");

    expect(result.findings).toHaveLength(1);
    const audit = result.findings[0];
    expect(audit?.ruleType).toBe("exemptions");
    expect(audit?.severity).toBe("error");
    expect(audit?.message).toContain("stale exemption");
    expect(audit?.message).toContain('"ns/ghost"');
    expect(result.summary).toMatchObject({ errors: 1, exemptionErrors: 1 });
    expect(result.failed).toBe(true);
    // The unrelated instance itself still passes.
    expect(result.instances.find((i) => i.ruleId === "ns/other")?.outcome).toBe("pass");
  });

  it("errors on an entry whose target passes (suppressed nothing)", () => {
    const inv = mkInv("ns/r", [], { targetsMatched: 3 });
    const result = aggregate([inv], [exemption("ns/r", "docs/a.md")], "error");

    expect(result.findings).toHaveLength(1);
    const audit = result.findings[0];
    expect(audit?.message).toContain("suppressed nothing");
    expect(audit?.message).toContain("the list may only shrink");
    expect(result.failed).toBe(true);
  });

  it("ORDERING CONTRACT: empty input (0 targets, onEmpty na) never masks a stale entry", () => {
    const inv = mkInv("ns/r", [], { targetsMatched: 0, onEmpty: "na" });
    const result = aggregate([inv], [exemption("ns/r", "docs/a.md")], "error");

    // The empty instance itself is na...
    const rollup = result.instances.find((i) => i.ruleId === "ns/r");
    expect(rollup?.outcome).toBe("na");
    expect(rollup?.reason).toBe("no targets matched");

    // ...but its zero-effect exemption is still audited as an error.
    const audit = result.findings.find((f) => f.ruleType === "exemptions");
    expect(audit).toBeDefined();
    expect(audit?.severity).toBe("error");
    expect(audit?.message).toContain("suppressed nothing");
    expect(result.failed).toBe(true);
  });
});

describe("aggregate — onEmpty guard", () => {
  it("onEmpty warn produces a warn absence guard finding and a warn outcome", () => {
    const inv = mkInv("ns/r", [], { targetsMatched: 0, onEmpty: "warn" });
    const result = aggregate([inv], [], "error");

    expect(result.findings).toHaveLength(1);
    const guard = result.findings[0];
    expect(guard?.severity).toBe("warn");
    expect(guard?.kind).toBe("absence");
    expect(guard?.message).toContain("no targets matched this rule instance");
    expect(guard?.locator.file).toBe(".");
    expect(result.instances[0]?.outcome).toBe("warn");
    expect(result.failed).toBe(false); // warn does not fail under failOn error
    expect(aggregate([inv], [], "warn").failed).toBe(true);
  });

  it("onEmpty error produces an error guard finding and fails the run", () => {
    const inv = mkInv("ns/r", [], { targetsMatched: 0, onEmpty: "error" });
    const result = aggregate([inv], [], "error");

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.severity).toBe("error");
    expect(result.findings[0]?.kind).toBe("absence");
    expect(result.instances[0]?.outcome).toBe("error");
    expect(result.failed).toBe(true);
  });

  it("onEmpty na yields outcome na with no guard finding", () => {
    const inv = mkInv("ns/r", [], { targetsMatched: 0, onEmpty: "na" });
    const result = aggregate([inv], [], "error");

    expect(result.findings).toHaveLength(0);
    expect(result.instances[0]?.outcome).toBe("na");
    expect(result.instances[0]?.reason).toBe("no targets matched");
    expect(result.summary.na).toBe(1);
    expect(result.failed).toBe(false);
  });

  it.each(["error", "warn"] as const)(
    "does not emit an onEmpty %s guard finding when skippedReason is set",
    (onEmpty) => {
      const inv = mkInv("ns/r", [], {
        targetsMatched: 0,
        onEmpty,
        skippedReason: "capability unavailable: git-base",
      });
      const result = aggregate([inv], [], "warn");

      expect(result.findings).toEqual([]);
      expect(result.instances[0]).toMatchObject({
        outcome: "skipped",
        findingCount: 0,
        targetsMatched: 0,
        reason: "capability unavailable: git-base",
      });
      expect(result.summary).toMatchObject({ errors: 0, warns: 0, skipped: 1 });
      expect(result.failed).toBe(false);
    },
  );
});

describe("aggregate — finding order", () => {
  it("sorts findings by file, then line (missing line first), then ruleId", () => {
    const invZ = mkInv("ns/z", [
      mkFinding("ns/z", "mismatch", "b.md", { locator: { file: "b.md", line: 2 } }),
      mkFinding("ns/z", "mismatch", "a.md", { locator: { file: "a.md", line: 5 } }),
      mkFinding("ns/z", "mismatch", "a.md", { locator: { file: "a.md" } }),
    ]);
    const invA = mkInv("ns/a", [
      mkFinding("ns/a", "mismatch", "a.md", { locator: { file: "a.md", line: 5 } }),
      mkFinding("ns/a", "mismatch", "a.md", { locator: { file: "a.md", line: 1 } }),
    ]);
    const result = aggregate([invZ, invA], [], "error");

    const order = result.findings.map(
      (f) => `${f.locator.file}:${f.locator.line ?? 0}:${f.ruleId}`,
    );
    expect(order).toEqual([
      "a.md:0:ns/z", // no line sorts as 0, before line 1
      "a.md:1:ns/a",
      "a.md:5:ns/a", // same file+line: ruleId breaks the tie
      "a.md:5:ns/z",
      "b.md:2:ns/z",
    ]);
  });
});

describe("aggregate — multiple invocations sharing a ruleId", () => {
  it("keeps findings, counts, and rollups isolated per invocation", () => {
    const failingRoot = mkInv("local/names", [mkFinding("local/names", "mismatch", "Bad_A.md")]);
    const cleanRoot = mkInv("local/names", []);
    const result = aggregate([failingRoot, cleanRoot], [], "error");

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.locator.file).toBe("Bad_A.md");
    expect(result.instances).toEqual([
      {
        ruleId: "local/names",
        ruleType: "file-name",
        outcome: "error",
        findingCount: 1,
        targetsMatched: 1,
      },
      {
        ruleId: "local/names",
        ruleType: "file-name",
        outcome: "pass",
        findingCount: 0,
        targetsMatched: 1,
      },
    ]);
    expect(result.summary).toMatchObject({
      errors: 1,
      warns: 0,
      instances: 2,
      pass: 1,
      na: 0,
      skipped: 0,
    });
    expect(result.failed).toBe(true);
  });

  it("isolates markdownlint-shaped invocations sharing ruleId 'markdownlint'", () => {
    const dirtyRoot = mkInv(
      "markdownlint",
      [mkFinding("markdownlint/MD018", "mismatch", "dirty.md", { ruleType: "markdownlint" })],
      { ruleType: "markdownlint" },
    );
    const cleanRoot = mkInv("markdownlint", [], { ruleType: "markdownlint" });
    const result = aggregate([dirtyRoot, cleanRoot], [], "error");

    expect(result.findings.map((f) => [f.ruleId, f.locator.file])).toEqual([
      ["markdownlint/MD018", "dirty.md"],
    ]);
    expect(result.instances.map((i) => [i.outcome, i.findingCount])).toEqual([
      ["error", 1],
      ["pass", 0],
    ]);
    expect(result.summary).toMatchObject({ errors: 1, instances: 2, pass: 1 });
  });

  it("isolates onEmpty guard findings to each empty invocation", () => {
    const emptyRoot = mkInv("ns/r", [], { targetsMatched: 0, onEmpty: "error" });
    const matchedRoot = mkInv("ns/r", [], { targetsMatched: 2, onEmpty: "error" });
    const mixed = aggregate([emptyRoot, matchedRoot], [], "error");

    expect(mixed.findings).toHaveLength(1);
    expect(mixed.instances.map((i) => [i.outcome, i.findingCount, i.targetsMatched])).toEqual([
      ["error", 1, 0],
      ["pass", 0, 2],
    ]);
    expect(mixed.summary).toMatchObject({ errors: 1, instances: 2, pass: 1 });

    const bothEmpty = aggregate(
      [
        mkInv("ns/r", [], { targetsMatched: 0, onEmpty: "warn" }),
        mkInv("ns/r", [], { targetsMatched: 0, onEmpty: "warn" }),
      ],
      [],
      "error",
    );
    expect(bothEmpty.findings).toHaveLength(2);
    expect(bothEmpty.instances.map((i) => [i.outcome, i.findingCount])).toEqual([
      ["warn", 1],
      ["warn", 1],
    ]);
    expect(bothEmpty.summary).toMatchObject({ errors: 0, warns: 2, instances: 2, pass: 0 });
  });

  it("detects present-but-wrong exemption audit across invocations of the same rule", () => {
    const mismatchRoot = mkInv("ns/r", [mkFinding("ns/r", "mismatch", "docs/a.md")]);
    const cleanRoot = mkInv("ns/r", []);
    const result = aggregate([mismatchRoot, cleanRoot], [exemption("ns/r", "docs/a.md")], "error");

    expect(result.findings).toHaveLength(2);
    expect(result.findings.find((f) => f.ruleType === "exemptions")?.message).toContain(
      "present-but-wrong",
    );
    expect(result.instances.map((i) => [i.outcome, i.findingCount])).toEqual([
      ["error", 1],
      ["pass", 0],
    ]);
    expect(result.summary).toMatchObject({ errors: 2, exemptionErrors: 1, instances: 2, pass: 1 });
  });
});

describe("aggregate — root identification and ordering", () => {
  it("omits root on findings, notes, and rollups when '.' is the only root", () => {
    const inv = mkInv("ns/r", [mkFinding("ns/r", "mismatch", "a.md")], {
      root: ".",
      notes: [{ message: "rule note", ruleId: "ns/r" }],
    });
    const result = aggregate([inv], [], "error", { configNotes: [{ message: "config note" }] });

    expect(result.findings[0]).not.toHaveProperty("root");
    expect(result.instances[0]).not.toHaveProperty("root");
    for (const note of result.notes) expect(note).not.toHaveProperty("root");
  });

  it("emits root for a single non-'.' root and sorts root-level findings before '!'-prefixed files", () => {
    const fFile = mkFinding("ns/r", "mismatch", "!first.md");
    const fRoot = mkFinding("ns/r", "mismatch", ".");
    const invNote = { message: "rule note", ruleId: "ns/r" };
    const inv = mkInv("ns/r", [fFile, fRoot], { root: "docs", notes: [invNote] });
    const result = aggregate([inv], [], "error", {
      configNotes: [{ message: "run note" }],
      emitRoot: true,
    });

    expect(result.findings.map((f) => [f.root, f.locator.file])).toEqual([
      ["docs", "."],
      ["docs", "!first.md"],
    ]);
    expect(result.instances[0]?.root).toBe("docs");
    expect(result.notes).toEqual([
      { message: "run note" },
      { message: "rule note", ruleId: "ns/r", root: "docs" },
    ]);
    // Input objects are not mutated.
    expect(fFile).not.toHaveProperty("root");
    expect(invNote).not.toHaveProperty("root");
  });

  it("emits root (including '.') on multi-root items while leaving run-level notes and exemption audits without root", () => {
    const dotInv = mkInv("ns/r", [mkFinding("ns/r", "mismatch", "z.md")], {
      root: ".",
      notes: [{ message: "dot note", ruleId: "ns/r" }],
    });
    const aInv = mkInv("ns/r", [mkFinding("ns/r", "mismatch", "a.md")], {
      root: "a",
      notes: [{ message: "a note", ruleId: "ns/r" }],
    });
    const result = aggregate(
      [dotInv, aInv],
      [exemption("ns/r", "stale.md")],
      "error",
      { configNotes: [{ message: "alias note", ruleId: "ns/r" }], emitRoot: true },
    );

    const audit = result.findings.find((f) => f.ruleType === "exemptions");
    expect(audit).toBeDefined();
    expect(audit).not.toHaveProperty("root");
    expect(result.findings.map((f) => [f.root, f.locator.file, f.ruleType])).toEqual([
      ["a", "a.md", "file-name"],
      [undefined, "stale.md", "exemptions"],
      [".", "z.md", "file-name"],
    ]);
    expect(result.instances.map((i) => i.root)).toEqual([".", "a"]);
    expect(result.notes).toEqual([
      { message: "alias note", ruleId: "ns/r" },
      { message: "dot note", ruleId: "ns/r", root: "." },
      { message: "a note", ruleId: "ns/r", root: "a" },
    ]);
  });

  it("sorts findings by joined path, line, ruleId, then root on colliding joined paths", () => {
    const invB = mkInv(
      "ns/r",
      [
        mkFinding("ns/r", "mismatch", "../shared.md", { locator: { file: "../shared.md", line: 2 } }),
        mkFinding("ns/r", "mismatch", "c.md"),
      ],
      { root: "b" },
    );
    const invAB = mkInv("ns/r", [mkFinding("ns/r", "mismatch", "c.md")], { root: "a/b" });
    const invA = mkInv(
      "ns/r",
      [
        mkFinding("ns/r", "mismatch", "../shared.md", { locator: { file: "../shared.md", line: 2 } }),
        mkFinding("ns/r", "mismatch", "b/c.md"),
      ],
      { root: "a" },
    );
    const result = aggregate([invB, invAB, invA], [exemption("ns/r", "a/b/c.md")], "error", {
      emitRoot: true,
    });

    expect(result.findings.map((f) => [f.root, f.locator.file, f.ruleType])).toEqual([
      [undefined, "a/b/c.md", "exemptions"],
      ["a", "b/c.md", "file-name"],
      ["a/b", "c.md", "file-name"],
      ["b", "c.md", "file-name"],
      ["a", "../shared.md", "file-name"],
      ["b", "../shared.md", "file-name"],
    ]);
  });

  it("keeps one note per suppressed absence when one exemption matches several roots", () => {
    const findings = [
      mkFinding("ns/r", "absence", "AGENTS.md", { message: "first required text is missing" }),
      mkFinding("ns/r", "absence", "AGENTS.md", { message: "second required text is missing" }),
    ];
    const invA = mkInv("ns/r", findings, { root: "a" });
    const invB = mkInv("ns/r", findings, { root: "b" });
    const result = aggregate([invA, invB], [exemption("ns/r", "AGENTS.md")], "error", {
      emitRoot: true,
    });

    expect(result.findings).toEqual([]);
    expect(result.notes).toEqual(["a", "b"].flatMap((root) =>
      findings.map(({ message }) => ({
        message: `exempted: ${message} (legacy debt)`,
        ruleId: "ns/r",
        root,
        locator: { file: "AGENTS.md" },
      })),
    ));
  });

  it("attaches root to blocked unreported findings, their exempted notes, and onEmpty guards", () => {
    const blocked = mkFinding("ns/r", "mismatch", "index.md");
    const blockedExempt = mkFinding("ns/r", "absence", "exempt.md");
    const invA = mkInv("ns/r", [], {
      root: "a",
      unreported: [blocked, blockedExempt],
      blockedBy: new Set([blocked, blockedExempt]),
    });
    const invB = mkInv("ns/r", [], { root: "b", targetsMatched: 0, onEmpty: "error" });
    const result = aggregate([invA, invB], [exemption("ns/r", "exempt.md")], "error", {
      emitRoot: true,
    });

    expect(result.findings.map((f) => [f.root, f.locator.file, f.kind])).toEqual([
      ["a", ".", "mismatch"],
      ["b", ".", "absence"],
    ]);
    expect(result.notes).toEqual([
      {
        message: "exempted: absence finding on exempt.md (legacy debt)",
        ruleId: "ns/r",
        root: "a",
        locator: { file: "exempt.md" },
      },
    ]);
  });
});
