import { z } from "zod";
import { defineRule } from "../../rule/define.js";
import { reportPrerequisite } from "../../rule/prerequisite.js";
import type { DocNode } from "../../structured/doc.js";
import type { Locator } from "../../rule/types.js";
import { selectorString } from "../../selector/schema.js";
import { render } from "../shared/asserts.js";
import { readDocOrReport } from "../shared/read-doc.js";

const parseFormat = z.enum(["yaml", "yaml-multi", "json", "frontmatter"]);

/** The declaring side: where the authoritative value lives. */
const rightSide = z.strictObject({
  /** Exact path (relative to the root) of the file, POSIX separators. */
  file: z.string().min(1),
  parse: parseFormat,
  /** Selector for the anchor node(s) the value selector runs against. */
  select: selectorString.default("$"),
  /** Node-relative selector resolving the compared value. */
  value: selectorString,
});

/** The checked side: adds `key`, which names each checked node for locators. */
const leftSide = rightSide.extend({
  /** Node-relative selector for the node's identity (sets locator.nodeId). */
  key: selectorString.optional(),
});

const options = z.strictObject({
  left: leftSide,
  right: rightSide,
  relation: z.enum(["eq", "contains", "memberOf"]),
});

type Options = z.infer<typeof options>;

/**
 * Flatten resolved nodes to scalar-valued nodes: arrays expand (recursively)
 * to their elements; objects are not scalars and are dropped.
 */
function flattenScalars(nodes: readonly DocNode[]): DocNode[] {
  const out: DocNode[] = [];
  const ancestors = new Set<object>();
  const visit = (n: DocNode): void => {
    const v = n.value;
    if (Array.isArray(v)) {
      if (ancestors.has(v)) return;
      ancestors.add(v);
      try {
        for (let i = 0; i < v.length; i++) {
          const child = n.get(i);
          if (child) visit(child);
        }
      } finally {
        ancestors.delete(v);
      }
      return;
    }
    if (v !== null && typeof v === "object") return;
    out.push(n);
  };
  for (const n of nodes) visit(n);
  return out;
}

/** Resolve a node's identity via `key`: exactly one scalar, else no identity. */
function resolveNodeId(node: DocNode, key: string | undefined): string | undefined {
  if (key === undefined) return undefined;
  const scalars = flattenScalars(node.select(key));
  if (scalars.length !== 1) return undefined;
  const value = scalars[0]?.value;
  if (value === null || value === undefined) return undefined;
  return String(value);
}

export const crossFileRule = defineRule<Options>({
  type: "cross-file",
  meta: {
    summary: "A value in one file agrees (eq/contains/memberOf) with a value declared in another",
    docs: new URL("../../../docs/rules/cross-file.md", import.meta.url),
    defaultSeverity: "error",
    remediation:
      "Update the left file's value to agree with the value declared in the right file " +
      "(or correct the declaration in the right file).",
    optionsSchema: options,
  },
  async check(ctx) {
    const { left, right, relation } = ctx.options;

    const leftTarget = ctx.targets.find((t) => t.relPath === left.file);
    const rightTarget = ctx.targets.find((t) => t.relPath === right.file);
    const missing = new Map<string, string>();
    if (!leftTarget) missing.set(left.file, right.file);
    if (!rightTarget) missing.set(right.file, left.file);
    for (const [file, dependentFile] of missing) {
      reportPrerequisite(ctx, [dependentFile], {
        kind: "absence",
        message: `declared file ${JSON.stringify(file)} is not among this instance's targets`,
        locator: { file },
        expected: `${file} among the instance's targets`,
        found: "not a target",
        remediation:
          "Ensure the instance's targets.include covers both left.file and right.file " +
          "(and that both files exist under the root).",
      });
    }
    if (!leftTarget || !rightTarget) return;

    // Right side: resolve the declared value (eq/contains: exactly one scalar;
    // memberOf: the flattened scalar list is the member set).
    const rightDoc = await readDocOrReport(ctx, rightTarget, right.parse, [left.file]);
    if (!rightDoc) return;
    const rightSelected = rightDoc.select(right.select);
    const rightScalars = flattenScalars(rightSelected.flatMap((n) => n.select(right.value)));
    const rightAnchor: Locator = rightSelected[0]?.locator ?? { file: right.file };
    const required = relation === "memberOf" ? "at least one scalar" : "exactly one scalar";
    const remediation =
      `Correct the declaration in the right file or adjust right.select and right.value to yield ${required}.`;

    if (rightScalars.length === 0) {
      reportPrerequisite(ctx, [left.file], {
        kind: "absence",
        message: `right value matched nothing (${right.select} then ${right.value} in ${right.file})`,
        locator: { ...rightAnchor, file: right.file },
        expected: `${required} at ${right.value}`,
        found: "no match",
        remediation,
      });
      return;
    }
    const firstRight = rightScalars[0];
    if (firstRight === undefined) return; // unreachable: length checked above
    if (relation !== "memberOf" && rightScalars.length > 1) {
      reportPrerequisite(ctx, [left.file], {
        kind: "other",
        message:
          `right value ambiguous (${rightScalars.length}): ` +
          `${right.select} then ${right.value} in ${right.file} must yield exactly one scalar`,
        locator: { ...firstRight.locator, file: right.file },
        expected: `${required} at ${right.value}`,
        found: `${rightScalars.length} scalars`,
        remediation,
      });
      return;
    }

    // Keep duplicates and declaration order for diagnostics. Set.has and Array.includes
    // both use SameValueZero: `===`, except that NaN equals NaN.
    const rightValues = rightScalars.map((n) => n.value);
    const members = relation === "memberOf" ? new Set(rightValues) : undefined;

    const provenance = ` (from ${right.file} ${firstRight.locator.docPath ?? "$"})`;
    const expectedRendered =
      relation === "memberOf"
        ? `${render(rightValues)}${provenance}`
        : `${render(firstRight.value)}${provenance}`;

    // Left side: check every selected node's value against the declaration.
    const leftDoc = await readDocOrReport(ctx, leftTarget, left.parse, [right.file]);
    if (!leftDoc) return;
    const leftSelected = leftDoc.select(left.select);
    if (leftSelected.length === 0) {
      ctx.report({
        kind: "absence",
        message: `left selector matched nothing (${left.select} in ${left.file})`,
        locator: { file: left.file },
        expected: `at least one node at ${left.select}`,
        found: "no match",
        remediation: "Add a matching node to the left file or correct left.select to select at least one node.",
      });
      return;
    }

    const leftValueRemediation =
      "Correct the selected node in the left file or adjust left.value to yield exactly one scalar per node.";
    for (const node of leftSelected) {
      const nodeId = resolveNodeId(node, left.key);
      const locate = (loc: Locator): Locator => ({
        ...loc,
        file: left.file,
        ...(nodeId !== undefined ? { nodeId } : {}),
      });

      const valueScalars = flattenScalars(node.select(left.value));
      if (valueScalars.length === 0) {
        ctx.report({
          kind: "absence",
          message: `left value matched nothing (${left.value} at ${node.locator.docPath ?? "$"})`,
          locator: locate(node.locator),
          expected: `exactly one scalar at ${left.value}`,
          found: "no match",
          remediation: leftValueRemediation,
        });
        continue;
      }
      const leftNode = valueScalars[0];
      if (valueScalars.length > 1 || leftNode === undefined) {
        ctx.report({
          kind: "other",
          message: `ambiguous value: ${left.value} matched ${valueScalars.length} scalars`,
          locator: locate(node.locator),
          expected: `exactly one scalar at ${left.value}`,
          found: `${valueScalars.length} scalars`,
          remediation: leftValueRemediation,
        });
        continue;
      }

      const leftValue = leftNode.value;
      let holds: boolean;
      let message: string;
      if (members) {
        holds = members.has(leftValue);
        message = "left value is not a member of the declared right set (relation: memberOf)";
      } else if (relation === "contains") {
        holds = String(leftValue).includes(String(firstRight.value));
        message = "left value does not contain the declared right value (relation: contains)";
      } else {
        holds = rightValues.includes(leftValue);
        message = "left value does not equal the declared right value (relation: eq)";
      }
      if (!holds) {
        ctx.report({
          kind: "mismatch",
          message,
          locator: locate(leftNode.locator),
          expected: expectedRendered,
          found: render(leftValue),
        });
      }
    }
  },
});
