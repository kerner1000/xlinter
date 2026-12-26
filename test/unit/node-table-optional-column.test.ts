import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { nodeTableRule } from "../../src/rules/node-table/rule.js";
import type { RuleDescriptor } from "../../src/rule/types.js";
import { runFixtureCase, runRuleOnDir } from "../../src/testing/harness.js";

const invalidFixtures = new URL("../../src/rules/node-table/fixtures/invalid/", import.meta.url);

function withTempYaml(yaml: string, run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "xlinter-node-table-opt-"));
  writeFileSync(join(dir, "services.yaml"), yaml, "utf8");
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("node-table optional columns", () => {
  it("reports absence with remediation when a row asserts on an absent optional column", async () => {
    const { problems, result } = await runFixtureCase(
      nodeTableRule as RuleDescriptor<unknown>,
      fileURLToPath(new URL("optional-column-missing", invalidFixtures)),
    );

    expect(problems).toEqual([]);
    expect(result.findings).toMatchObject([
      {
        kind: "absence",
        message: 'row "api": column "tls" matched nothing',
        expected: 'column "tls"',
        found: "missing",
        remediation: nodeTableRule.meta.remediation,
        locator: {
          file: "services.yaml",
          line: 2,
          docPath: "$.services[0]",
          nodeId: "api",
        },
      },
      {
        kind: "forbidden",
        message: 'row "legacy": forbidden value column "tls" is present',
        expected: "absent",
        found: '"strict"',
        locator: {
          file: "services.yaml",
          nodeId: "legacy",
        },
      },
    ]);
  });

  it("reports absence for non-eq checks on an absent optional column", async () => {
    await withTempYaml(
      `services:
  - name: api
    port: 443
`,
      async (dir) => {
        const parsed = nodeTableRule.meta.optionsSchema.parse({
          parse: "yaml",
          select: "$.services[*]",
          key: "$.name",
          columns: {
            tls: { path: "$.tls", required: false },
            mode: { path: "$.mode", required: false },
            tags: { path: "$.tags", required: false },
            expr: { path: "$.expr", required: false },
            banner: { path: "$.banner", required: false },
            notes: { path: "$.notes", required: false },
            header: { path: "$.header", required: false },
            count: { path: "$.count", required: false },
          },
          rows: {
            api: {
              tls: { regex: "^strict$" },
              mode: { enum: ["strict", "lax"] },
              tags: { containsElement: "edge" },
              expr: { scan: { extract: "[a-z]+", setEq: ["ok"] } },
              banner: { contains: "prod" },
              notes: { notContains: "debug" },
              header: { notMatch: "insecure" },
              count: { containsCount: { substring: "a", eq: 1 } },
            },
          },
        });

        const result = await runRuleOnDir(nodeTableRule as RuleDescriptor<unknown>, dir, parsed);
        expect(result.findings).toHaveLength(8);
        for (const f of result.findings) {
          expect(f.kind).toBe("absence");
          expect(f.locator.nodeId).toBe("api");
          expect(f.message).toMatch(/^row "api": column "[a-z]+" matched nothing$/);
          expect(f.remediation).toBe(nodeTableRule.meta.remediation);
        }
      },
    );
  });

  it("does not double-report an ambiguous optional column or a missing required column", async () => {
    await withTempYaml(
      `services:
  - name: ambig
    tls:
      - strict
      - lax
  - name: req-missing
    port: 443
`,
      async (dir) => {
        const parsed = nodeTableRule.meta.optionsSchema.parse({
          parse: "yaml",
          select: "$.services[*]",
          key: "$.name",
          columns: {
            tls: { path: "$.tls[*]", required: false },
            owner: { path: "$.owner", required: true },
          },
          rows: {
            ambig: { tls: { eq: "strict" } },
            "req-missing": { owner: { eq: "platform" } },
          },
        });

        const result = await runRuleOnDir(nodeTableRule as RuleDescriptor<unknown>, dir, parsed);
        expect(result.findings).toMatchObject([
          {
            kind: "other",
            locator: { nodeId: "ambig" },
            message: 'row "ambig": column "tls" binding ambiguous (2 nodes)',
          },
          {
            kind: "absence",
            locator: { nodeId: "ambig" },
            message: 'row "ambig": column "owner" binding missing ($.owner matched nothing)',
          },
          {
            kind: "absence",
            locator: { nodeId: "req-missing" },
            message: 'row "req-missing": column "owner" binding missing ($.owner matched nothing)',
          },
        ]);
      },
    );
  });
});
