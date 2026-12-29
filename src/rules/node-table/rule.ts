import { z } from "zod";
import { configMapping } from "../../config/mapping.js";
import { defineRule } from "../../rule/define.js";
import { selectorString } from "../../selector/schema.js";
import {
  assertion,
  render,
  runAssertion,
  runValueChecks,
  valueChecks,
  type Reporter,
  type ValueChecks,
} from "../shared/asserts.js";
import { applyDecode, decodeOption } from "../shared/decode.js";
import { readDocOrReport } from "../shared/read-doc.js";
import { carrierDocIndex, type DocNode } from "../../structured/doc.js";

const BARE_FIELD = /^[A-Za-z_][A-Za-z0-9_-]*$/;

const options = z
  .strictObject({
    parse: z.enum(["yaml", "yaml-multi", "json", "frontmatter"]),
    /** Parse a string node's content as its own document and take rows from it. */
    decode: decodeOption.optional(),
    /** Selector for the row nodes. */
    select: selectorString,
    /** Node-relative selector for a row's identity; must resolve to one scalar. */
    key: selectorString,
    /** Every present key must appear in `rows` (and vice versa — always). */
    closedWorld: z.boolean().default(false),
    /** What zero selected rows means. (Named onNoRows: `onEmpty` is an instance control key.) */
    onNoRows: z.enum(["error", "pass"]).default("error"),
    /** Named sibling sub-selections, resolved per row; must bind exactly one node. */
    columns: configMapping(
      z.record(
        z.string(),
        z.strictObject({ path: selectorString, required: z.boolean().default(true) }),
      ),
    ).prefault({}),
    /** Assertions applied to every row node. */
    common: z.array(assertion).default([]),
    /** Per-key expectations: key value -> field/column name -> value checks. */
    rows: configMapping(z.record(z.string(), configMapping(z.record(z.string(), valueChecks)))).prefault({}),
  })
  .superRefine((o, ctx) => {
    if (o.closedWorld && Object.keys(o.rows).length === 0) {
      ctx.addIssue({
        code: "custom",
        message: "closedWorld: true requires a non-empty rows table",
      });
    }
    for (const [row, checks] of Object.entries(o.rows)) {
      for (const field of Object.keys(checks)) {
        if (Object.hasOwn(o.columns, field)) continue;
        if (field.startsWith("$")) {
          const parsed = selectorString.safeParse(field);
          if (parsed.success) continue;
          for (const issue of parsed.error.issues) {
            ctx.addIssue({ code: "custom", message: issue.message, path: ["rows", row, field] });
          }
          continue;
        }
        if (BARE_FIELD.test(field)) continue;
        ctx.addIssue({
          code: "custom",
          message: `field ${JSON.stringify(field)} is neither a declared column, a '$...' selector, nor a bare field name. Use a bracket selector such as $['name'] for a literal key.`,
          path: ["rows", row, field],
        });
      }
    }
  });

type Options = z.infer<typeof options>;
type ColumnBinding = DocNode | "reported";

export const nodeTableRule = defineRule<Options>({
  type: "node-table",
  meta: {
    summary: "Keyed expectation table: values bound to the node that owns the key",
    docs: new URL("../../../docs/rules/node-table.md", import.meta.url),
    defaultSeverity: "error",
    remediation:
      "Fix the named field on the named row — expectations are bound per key; never copy values across rows.",
    optionsSchema: options,
  },
  async check(ctx) {
    const o = ctx.options;
    for (const target of ctx.targets) {
      const report = (f: Parameters<typeof ctx.report>[0]): void => ctx.report(f);
      const file = target.relPath;
      const outer = await readDocOrReport(ctx, target, o.parse);
      if (!outer) continue;
      const doc = o.decode
        ? applyDecode(outer, o.decode, file, report, (m, l) => ctx.note(m, l))
        : outer;
      if (!doc) continue;
      const rowNodes = doc.select(o.select);

      if (rowNodes.length === 0) {
        if (o.onNoRows === "error") {
          ctx.report({
            kind: "absence",
            message: `selector ${o.select} matched no rows`,
            locator: { file },
            expected: `at least one row at ${o.select}`,
            found: "no rows",
            remediation: "Add a row that matches select or correct the select expression.",
          });
        }
        continue;
      }

      const firstOwner = new Map<string, DocNode>();
      const keyed: { key: string; node: DocNode }[] = [];

      for (const node of rowNodes) {
        const keyNodes = node.select(o.key);
        if (keyNodes.length === 0) {
          ctx.report({
            kind: "absence",
            message: `row key ${o.key} is missing`,
            locator: { ...node.locator, file },
            expected: `a scalar at ${o.key}`,
            found: "missing",
          });
          continue;
        }
        if (keyNodes.length > 1) {
          ctx.report({
            kind: "other",
            message: `ambiguous row key (${keyNodes.length} values at ${o.key})`,
            locator: { ...node.locator, file },
            expected: `exactly one scalar at ${o.key}`,
            found: `${keyNodes.length} values`,
          });
          continue;
        }
        const keyValue = keyNodes[0]?.value;
        if (
          typeof keyValue !== "string" &&
          typeof keyValue !== "number" &&
          typeof keyValue !== "boolean"
        ) {
          ctx.report({
            kind: "mismatch",
            message: `row key ${o.key} must be a scalar`,
            locator: { ...node.locator, file },
            expected: "a scalar key",
            found: render(keyValue),
          });
          continue;
        }
        const key = String(keyValue);
        const first = firstOwner.get(key);
        if (first !== undefined) {
          const { docPath, embeddedIn } = first.locator;
          const docIndex = first.locator.docIndex ?? carrierDocIndex(first);
          const carrier = embeddedIn === undefined ? "" : ` in ${embeddedIn}`;
          const document = docIndex === undefined ? "" : ` (document ${docIndex + 1})`;
          ctx.report({
            kind: "other",
            message: `duplicate key ${JSON.stringify(key)} — first defined at ${docPath ?? "?"}${carrier}${document}`,
            locator: { ...node.locator, file, nodeId: key },
            expected: "unique keys across the file",
            found: `duplicate occurrence of ${JSON.stringify(key)}`,
          });
        } else {
          firstOwner.set(key, node);
        }
        keyed.push({ key, node });
      }

      for (const { key, node } of keyed) {
        // Column binding.
        const bound = new Map<string, ColumnBinding>();
        for (const [name, col] of Object.entries(o.columns)) {
          const matches = node.select(col.path);
          if (matches.length === 0) {
            if (col.required) {
              ctx.report({
                kind: "absence",
                message: `row ${JSON.stringify(key)}: column "${name}" binding missing (${col.path} matched nothing)`,
                locator: { ...node.locator, file, nodeId: key },
                expected: `exactly one node at ${col.path}`,
                found: "no match",
                remediation: "Add the missing node to this row or correct the column path to select exactly one node.",
              });
              bound.set(name, "reported");
            }
            continue;
          }
          if (matches.length > 1) {
            ctx.report({
              kind: "other",
              message: `row ${JSON.stringify(key)}: column "${name}" binding ambiguous (${matches.length} nodes)`,
              locator: { ...node.locator, file, nodeId: key },
              expected: `exactly one node at ${col.path}`,
              found: `${matches.length} nodes`,
              remediation: "Remove extra matches from this row or narrow the column path to select exactly one node.",
            });
            bound.set(name, "reported");
            continue;
          }
          const only = matches[0];
          if (only !== undefined) bound.set(name, only);
        }

        for (const a of o.common) {
          runAssertion(report, file, node, a, key);
        }

        // Own keys only: a row keyed `constructor` is not listed in every table.
        const expectations = Object.hasOwn(o.rows, key) ? o.rows[key] : undefined;
        if (expectations !== undefined) {
          for (const [field, checks] of Object.entries(expectations)) {
            runCell(report, file, key, node, field, checks, bound, o);
          }
        } else if (o.closedWorld) {
          ctx.report({
            kind: "forbidden",
            message: `unexpected row ${JSON.stringify(key)} — the row set is closed`,
            locator: { ...node.locator, file, nodeId: key },
            expected: `one of: ${Object.keys(o.rows).join(", ")}`,
            found: key,
            remediation: "Remove the unexpected row or add its key to rows if it belongs in the table.",
          });
        }
      }

      const presentKeys = new Set(keyed.map((k) => k.key));
      for (const expectedKey of Object.keys(o.rows)) {
        if (!presentKeys.has(expectedKey)) {
          ctx.report({
            kind: "absence",
            message: `expected row ${JSON.stringify(expectedKey)} not found`,
            locator: { file, nodeId: expectedKey },
            expected: `a row with ${o.key} = ${JSON.stringify(expectedKey)}`,
            found: "missing",
            remediation: "Add a row with the expected key or update the corresponding entry in rows.",
          });
        }
      }
    }
  },
});

function runCell(
  report: Reporter,
  file: string,
  key: string,
  rowNode: DocNode,
  field: string,
  checks: ValueChecks,
  bound: Map<string, ColumnBinding>,
  o: Options,
): void {
  let values: readonly DocNode[];
  let label: string;
  const isColumn = Object.hasOwn(o.columns, field);
  if (isColumn) {
    const binding = bound.get(field);
    if (binding === "reported") return; // binding already reported
    values = binding === undefined ? [] : [binding];
    label = `column "${field}"`;
  } else if (field.startsWith("$")) {
    values = rowNode.select(field);
    label = field;
  } else {
    values = rowNode.select(`$.${field}`);
    label = `$.${field}`;
  }

  if (values.length === 0) {
    if (checks.absent === true || checks.required === false) return;
    report({
      kind: "absence",
      message: `row ${JSON.stringify(key)}: ${label} matched nothing`,
      locator: { ...rowNode.locator, file, nodeId: key },
      expected: label,
      found: "missing",
    });
    return;
  }
  if (checks.absent === true) {
    const remediation = isColumn
      ? "Remove the matching value or correct the column path. Set required: false on the column to allow no matches."
      : "Remove the matching value from this row or correct the selector so it matches no nodes.";
    for (const v of values) {
      report({
        kind: "forbidden",
        message: `row ${JSON.stringify(key)}: forbidden value ${label} is present`,
        locator: { ...v.locator, file, nodeId: key },
        expected: "absent",
        found: render(v.value),
        remediation,
      });
    }
    return;
  }
  runValueChecks(report, file, label, values, checks, rowNode.locator, key);
}
