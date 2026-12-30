---
ruleId: node-table
defaultSeverity: error
---

# node-table

## Summary

A keyed expectation table over structured-document nodes: select row nodes, identify each by a
key, and bind per-key expectations to the node that owns the key. A value on row A can never
satisfy an expectation about row B — the binding is the data model, not a discipline.

## Why

Text-level checks over files with repeated structures are unsound: a threshold from one alert
rule can satisfy a check about another as long as both literals appear somewhere. Keying every
expectation to the owning node makes that class of false pass structurally impossible, and it is
regression-proven by this rule's threshold-swap fixture (two rows exchange values; both fail,
each citing its own key).

## Options

| Option        | Type      | Default | Description                                                                                                                                                |
| ------------- | --------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parse`       | `enum`    | —       | Required. `yaml`, `yaml-multi`, `json`, or `frontmatter`.                                                                                                  |
| `decode`      | `object`  | —       | Take rows from a document carried as a string in the file; same `{path, as, required}` shape and semantics as [nodes](nodes.md#embedded-documents-decode). |
| `select`      | `string`  | —       | Required. Selector for the row nodes.                                                                                                                      |
| `key`         | `string`  | —       | Required. Node-relative selector; must resolve to one scalar.                                                                                              |
| `closedWorld` | `boolean` | `false` | Every present key must appear in `rows` (requires non-empty rows).                                                                                         |
| `onNoRows`    | `enum`    | `error` | `error` or `pass` when `select` matches nothing.                                                                                                           |
| `columns`     | `object`  | `{}`    | Named sibling sub-selections: `{path, required (default true)}`.                                                                                           |
| `common`      | `array`   | `[]`    | Assertions (the shared vocabulary) applied to every row node.                                                                                              |
| `rows`        | `object`  | `{}`    | Per-key expectations: key → field/column name → value checks.                                                                                              |

Field names in `rows` cells resolve in this order: a name defined in `columns` → the bound
column node; a name starting with `$` → a node-relative selector; a bare identifier `name` →
shorthand for `$.name`. A field name that is not a declared column, a valid `$` selector, or a
bare identifier is a config error at load time (exit 2). A bare identifier starts with an ASCII
letter or `_`, followed by zero or more ASCII letters, digits, `_`, or `-`. For any other literal
key, use a bracket selector. For example, `$['a.b']` selects the literal key `a.b`, while `$.a.b`
selects the key `b` under `a`. A key that contains a backslash or both quote characters cannot be
selected by name. See [nodes](nodes.md#options).

The literal key `__proto__` is reserved for row IDs, column names and cell names in the config.
To check a document field with that name, use the cell selector `$['__proto__']`.

Value checks are the shared assertion vocabulary (`eq`, `regex`, `enum`, `contains`,
`notContains`, `notMatch`, `containsCount`, `containsElement`, `scan`, `absent`) — see
[nodes](nodes.md). In both `common` and row cells, [text assertions](nodes.md#text-assertions)
accept scalars only. An array, mapping or tagged object produces a `mismatch` on the row. When
migrating from 0.6, point the assertion, cell selector or named column's `path` at a scalar such as
`$.env.TOKEN`. To check each element, use a `common` assertion or a cell selector such as `$.args[*]`.

Integers beyond 9007199254740991 (2^53 - 1) in magnitude may be rounded, in target files and in the
config, so different integers can compare equal, also as row keys. For such an id, write it as a
quoted string on both sides: in the target file and in the config.

Each column must bind to exactly one node per row. Setting `required: false` on the column
allows zero matches. Multiple matches are always ambiguous.

Cells in `rows` require a match by default, even for an optional column. For example, `{ eq: 42 }`
requires the value to exist and equal `42`. With `{ required: false, eq: 42 }`, a missing value
passes and a present value must still equal `42`. This applies to bare fields, selectors and
named columns. An optional cell cannot excuse a missing row or a column binding error.
An empty cell `{}` requires presence. In `common`, a path alone is a config error. Add
`required: true` for presence or specify a value check.

In both `common` and cells, `absent: true` forbids a present value. Setting both `required`
and `absent` to true is a config error. Remove `required: true` to keep the previous cell
behavior, or remove `absent: true` to require the field. The [scan rules](nodes.md#options)
also apply in both places. If a scan only specifies `extract`, add `minCount: 1` to require
an extraction.

`rows` and `closedWorld` apply to each matched file separately. Every file where `select` matches
rows must contain every key in `rows`. Use one instance per file when files hold different rows.

YAML merge keys (`<<`) are applied before rows are selected, so a field that a row receives through
a merge satisfies its expectations like a field of its own. See [nodes](nodes.md#options).

## Examples

This `.xlinter.yaml` checks the threshold and time window of a specific alert.

```yaml
version: 1
rules:
  example-app-alert-bindings:
    type: node-table
    targets: { include: ["alerting/alert-rules.yaml"] }
    parse: yaml
    select: "$.groups[?@.name == 'example-app-orders'].rules[*]"
    key: "$.uid"
    closedWorld: true
    columns:
      threshold: { path: "$.data[?@.refId == 'C'].model.expression" }
      expr: { path: "$.data[?@.refId == 'A'].model.expr" }
    common:
      - { path: "$.noDataState", eq: OK }
    rows:
      example-app-orders-error-rate:
        threshold: { eq: "$B >= 15" }
        expr:
          scan: { extract: '\[[0-9]+[smhd]\]', setEq: ["[15m]"] }
```

In `alerting/alert-rules.yaml`, query `A` uses the required 15-minute window, but query `C`
has the wrong threshold.

```yaml
groups:
  - name: example-app-orders
    rules:
      - uid: example-app-orders-error-rate
        noDataState: OK
        data:
          - refId: A
            model: { expr: "rate(errors[15m])" }
          - refId: C
            model: { expression: "$B >= 10" }
```

The `mismatch` names the row and column. A threshold of `$B >= 15` on another row cannot
satisfy this check. The JSON locator also carries the row key in `nodeId`.

```console
$ xlinter
alerting/alert-rules.yaml:10: [error] local/example-app-alert-bindings — row "example-app-orders-error-rate": column "threshold" has the wrong value at $.groups[0].rules[0].data[1].model.expression
    expected: "$B >= 15"  found: "$B >= 10"
    fix: Fix the named field on the named row — expectations are bound per key; never copy values across rows.

FAIL: 1 error(s), 0 warning(s) across 1 rule instance(s)
```

Diagnostic contract: key missing → `absence`; key selector matching several values → `other`; key
that is `null`, a list or a mapping → `mismatch` (the row is excluded in all three cases);
duplicate key → names the first owner's document path; a required column matching zero nodes →
"binding missing"; more than one → "binding ambiguous"; a `rows` entry with no matching node →
`absence`; an unlisted key under `closedWorld` → `forbidden`.

## Remediation

If `select` matches no rows, add a matching row or correct the selector. For a missing expected
row, add a row with the expected key or update its entry in `rows`. With `closedWorld: true`,
remove an unexpected row or add its key to `rows` if it belongs in the table.

For a missing column binding, add the node to the row or correct the column path. If some rows
may omit the node, set `required: false` on the column. For an ambiguous binding, remove extra
matches or narrow the column path to one node. An optional column still rejects multiple matches.
The rule binds columns before checking cells, so an optional cell cannot waive a binding error.

For a cell with `absent: true`, remove the matching value or correct the cell's selector so it
matches nothing in that row. For a named column, correct the column path instead. To allow
zero matches on that row, set `required: false` on the column as well.

For a field mismatch, fix the named field on the named row. Expectations are bound per key —
never copy a value from another row to silence a finding.
