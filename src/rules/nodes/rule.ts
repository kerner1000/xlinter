import { z } from "zod";
import { defineRule } from "../../rule/define.js";
import { compareDocOrder, lineFollowsOrder, type DocNode } from "../../structured/doc.js";
import { selectorString } from "../../selector/schema.js";
import { assertion, runAssertion } from "../shared/asserts.js";
import { applyDecode, decodeOption } from "../shared/decode.js";
import { readDocOrReport } from "../shared/read-doc.js";

const options = z.strictObject({
  parse: z.enum(["yaml", "yaml-multi", "json", "frontmatter"]),
  /** Parse a string node's content as its own document and check that instead. */
  decode: decodeOption.optional(),
  /** Selector for the nodes each assertion runs against. */
  select: selectorString,
  /** Fail (kind: absence) when `select` matches no node in a file. */
  requireMatch: z.boolean().default(false),
  assert: z.array(assertion).min(1),
  /**
   * Document-order constraints, evaluated against the document root: every
   * node matched by `before` must be written before every node matched by
   * `after`.
   */
  order: z
    .array(z.strictObject({ before: selectorString, after: selectorString }))
    .default([]),
});

type Options = z.infer<typeof options>;

export const nodesRule = defineRule<Options>({
  type: "nodes",
  meta: {
    summary: "Structured-document nodes satisfy scalar assertions (YAML/JSON/frontmatter)",
    docs: new URL("../../../docs/rules/nodes.md", import.meta.url),
    defaultSeverity: "error",
    remediation: "Set the named field on the named node to a value satisfying the assertion.",
    optionsSchema: options,
  },
  async check(ctx) {
    for (const target of ctx.targets) {
      const outer = await readDocOrReport(ctx, target, ctx.options.parse);
      if (!outer) continue;
      const doc = ctx.options.decode
        ? applyDecode(
            outer,
            ctx.options.decode,
            target.relPath,
            (f) => ctx.report(f),
            (m, l) => ctx.note(m, l),
          )
        : outer;
      if (!doc) continue;
      const selected = doc.select(ctx.options.select);
      if (selected.length === 0 && ctx.options.requireMatch) {
        ctx.report({
          kind: "absence",
          message: `selector ${ctx.options.select} matched no node`,
          locator: { file: target.relPath },
          expected: `at least one node at ${ctx.options.select}`,
          found: "no match",
          remediation: "Add a node that matches the selector, or correct select to match an existing node.",
        });
        continue;
      }
      for (const node of selected) {
        for (const a of ctx.options.assert) {
          runAssertion((f) => ctx.report(f), target.relPath, node, a);
        }
      }
      for (const o of ctx.options.order) {
        const befores = doc.select(o.before);
        const afters = doc.select(o.after);
        if (befores.length === 0 || afters.length === 0) {
          const operand = befores.length === 0 ? "before" : "after";
          const selector = o[operand];
          ctx.report({
            kind: "absence",
            message: `order constraint: ${selector} matched no node`,
            locator: { file: target.relPath },
            expected: "both order selectors match at least one node",
            found: `${selector}: no match`,
            remediation: `Add a node that matches the selector, or correct the order entry's ${operand} selector.`,
          });
          continue;
        }
        // A node without a place of its own in the source cannot be checked;
        // report it rather than let the constraint pass unenforced.
        for (const [selector, nodes] of [
          [o.before, befores],
          [o.after, afters],
        ] as const) {
          for (const n of nodes) {
            if (n.order !== undefined) continue;
            ctx.report({
              kind: "other",
              message:
                `order constraint: ${selector} matched ${n.locator.docPath ?? "$"}, ` +
                "which has no place of its own in the source",
              locator: { ...n.locator, file: target.relPath },
              expected: "a node written at its own place in the file",
              found: "no place of its own in the source",
              remediation:
                "Select nodes written at their own place in the file. Order cannot be checked " +
                "for keys merged in by a << key or anything under them, for nodes " +
                "under a key that is a collection or a YAML 1.1 timestamp or binary value, or " +
                "for decoded content whose carrier is one of these. Write such content out " +
                "where it is used, or change the order constraint.",
            });
          }
        }
        for (const b of befores) {
          for (const a of afters) {
            const cmp = compareDocOrder(b, a);
            if (cmp !== undefined && cmp >= 0) {
              ctx.report({
                kind: "mismatch",
                message: `order violation: ${o.before} must precede ${o.after}`,
                locator: { ...a.locator, file: target.relPath },
                expected: `${o.before} before ${o.after}`,
                found: `${where(b)} at or after ${where(a)}`,
                remediation: orderRemediation(b, a, cmp),
              });
            }
          }
        }
      }
    }
  },
});

function orderRemediation(b: DocNode, a: DocNode, cmp: number): string {
  if (cmp === 0) {
    return `Change the order constraint: ${where(b)} cannot precede itself.`;
  }
  if (isStrictPrefix(a.order, b.order)) {
    return `Change the order constraint: ${where(b)} is inside ${where(a)} and cannot precede it.`;
  }
  const beforeCarrier = b.locator.embeddedIn;
  const afterCarrier = a.locator.embeddedIn;
  if (beforeCarrier !== undefined && afterCarrier !== undefined && beforeCarrier !== afterCarrier) {
    return `Reorder the carriers at ${beforeCarrier} and ${afterCarrier}, or change the order constraint.`;
  }
  return `Move ${where(b)} above ${where(a)}, or change the order constraint.`;
}

function isStrictPrefix(
  prefix: readonly number[] | undefined,
  full: readonly number[] | undefined,
): boolean {
  if (!prefix || !full || prefix.length >= full.length) return false;
  return prefix.every((v, i) => v === full[i]);
}

/**
 * The line distinguishes documents in a file. For content decoded through an
 * alias, the carrier identifies the occurrence and the line points to the anchor.
 */
function where(n: DocNode): string {
  const { docPath = "$", line, embeddedIn } = n.locator;
  if (!lineFollowsOrder(n) && embeddedIn !== undefined) return `${docPath} in ${embeddedIn}`;
  return line === undefined ? docPath : `${docPath} (line ${line})`;
}
