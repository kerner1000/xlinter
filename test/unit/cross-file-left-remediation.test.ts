import { describe, expect, it } from "vitest";
import { runInstanceForTesting } from "../../src/engine/engine.js";
import { realServices } from "../../src/engine/services.js";
import { crossFileRule } from "../../src/rules/cross-file/rule.js";

async function check(content: string, select: string, value: string) {
  const root = { absPath: "/virtual", kind: "repo" };
  const targets = ["left.yaml", "right.yaml"].map((relPath) => ({
    root, relPath, absPath: `/virtual/${relPath}`, nodeType: "file" as const,
  }));
  const services = realServices();
  const options = crossFileRule.meta.optionsSchema.parse({
    left: { file: "left.yaml", parse: "yaml", select, value },
    right: { file: "right.yaml", parse: "yaml", value: "$.port" },
    relation: "eq",
  });
  const { findings } = await runInstanceForTesting(
    crossFileRule,
    {
      id: "test/ports", type: "cross-file", enabled: true, onEmpty: "na",
      params: {}, definedIn: "/virtual/.xlinter.yaml",
    },
    options, root, targets,
    {
      ...services,
      fs: { ...services.fs, readText: async (file) => file.endsWith("left.yaml") ? content : "port: 8080" },
    },
  );
  return findings;
}

describe("cross-file left lookup remediation", () => {
  it("points to the anchor selector when no node is selected", async () => {
    expect(await check("ports: []", "$.services[*]", "$.port")).toMatchObject([{
      kind: "absence",
      message: "left selector matched nothing ($.services[*] in left.yaml)",
      locator: { file: "left.yaml" },
      expected: "at least one node at $.services[*]",
      found: "no match",
      remediation: expect.stringContaining("left.select"),
    }]);
  });

  it("explains the scalar requirement and still compares later nodes", async () => {
    const findings = await check(
      "- name: example\n- ports: [8080, 9090]\n- ports: 9090\n- ports: 8080",
      "$[*]", "$.ports",
    );
    const scalar = {
      expected: "exactly one scalar at $.ports",
      remediation: expect.stringMatching(/left\.value.*exactly one scalar/),
    };
    expect(findings).toMatchObject([
      {
        ...scalar, kind: "absence", message: "left value matched nothing ($.ports at $[0])",
        locator: { file: "left.yaml", docPath: "$[0]", line: 1 }, found: "no match",
      },
      {
        ...scalar, kind: "other", message: "ambiguous value: $.ports matched 2 scalars",
        locator: { file: "left.yaml", docPath: "$[1]", line: 2 }, found: "2 scalars",
      },
      {
        kind: "mismatch", locator: { file: "left.yaml", docPath: "$[2].ports", line: 3 },
        expected: "8080 (from right.yaml $.port)", found: "9090",
        remediation: crossFileRule.meta.remediation,
      },
    ]);
  });
});
