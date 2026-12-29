---
ruleId: cross-file
defaultSeverity: error
---

# cross-file

## Summary

Asserts that a value in one file agrees with a value declared in another file: equality,
substring containment, or membership in a declared set. Both files are parsed as structured
documents and addressed with selectors.

## Why

Cross-file contracts — a dashboard uid referenced by alert rules, a service name that must
appear in a registry — silently drift when each file is linted alone. Checking the relation
directly locates the finding at the value to fix and names the declaring file in the expectation.

## Options

| Option     | Type     | Default | Description                                                |
| ---------- | -------- | ------- | ---------------------------------------------------------- |
| `left`     | `object` | —       | Required. The checked side (see fields below), plus `key`. |
| `right`    | `object` | —       | Required. The declaring side.                              |
| `relation` | `enum`   | —       | Required. `eq`, `contains`, or `memberOf`.                 |

Each side takes these fields:

| Field    | Type     | Default | Description                                                                                 |
| -------- | -------- | ------- | ------------------------------------------------------------------------------------------- |
| `file`   | `string` | —       | Required. Exact root-relative path. The instance's `targets.include` must cover it.         |
| `parse`  | `enum`   | —       | Required. `yaml`, `yaml-multi`, `json`, or `frontmatter`.                                   |
| `select` | `string` | `$`     | Selector for the anchor nodes.                                                              |
| `value`  | `string` | —       | Required. Node-relative selector for the compared value.                                    |
| `key`    | `string` | —       | Only on `left`. Node-relative selector for each checked node's identity (`nodeId` locator). |

With `contains`, the left value must contain the right value, both read as text. `eq` and `memberOf`
also compare types, so the string `"1"` does not equal the number `1`.

Multiplicity contract: for every relation (`eq`, `contains`, `memberOf`), the right side must
yield at least one scalar (zero → `absence` prerequisite finding on `right.file`). For
`eq`/`contains`, it must yield at most one scalar (several → `"right value ambiguous"`). For
`memberOf`, all flattened scalars form the member set. Every left node's `value` must resolve
to exactly one scalar.

YAML merge keys (`<<`) are applied on both sides, so `select`, `value` and `key` see merged fields.
See [nodes](nodes.md#options).

For `eq` and `memberOf`, the YAML number `.nan` equals `.nan`, and `-0.0` equals `0`.

Integers beyond 9007199254740991 (2^53 - 1) in magnitude may be rounded when a file is read, so
different integers can compare equal. For such an id, write it as a quoted string in both files.

## Examples

This `.xlinter.yaml` checks each alert's dashboard reference against the dashboard's declared uid.

```yaml
version: 1
rules:
  alert-dashboard-uid-agrees:
    type: cross-file
    targets: { include: ["alerting/alert-rules.yaml", "dashboards/overview.json"] }
    left:
      file: alerting/alert-rules.yaml
      parse: yaml
      select: "$.groups[*].rules[*]"
      value: "$.dashboardUid"
      key: "$.uid"
    right:
      file: dashboards/overview.json
      parse: json
      value: "$.uid"
    relation: eq
```

In `alerting/alert-rules.yaml`, the alert still points at the old dashboard uid.

```yaml
groups:
  - name: example-app
    rules:
      - uid: alert-errors
        dashboardUid: dash-old
```

The dashboard in `dashboards/overview.json` declares the new uid.

```json
{"uid": "dash-main"}
```

The `mismatch` points to the alert's `dashboardUid`. The expected value names its source.

```console
$ xlinter
alerting/alert-rules.yaml:5: [error] local/alert-dashboard-uid-agrees — left value does not equal the declared right value (relation: eq) at $.groups[0].rules[0].dashboardUid
    expected: "dash-main" (from dashboards/overview.json $.uid)  found: "dash-old"
    fix: Update the left file's value to agree with the value declared in the right file (or correct the declaration in the right file).

FAIL: 1 error(s), 0 warning(s) across 1 rule instance(s)
```

## Remediation

If the right value is missing or ambiguous, correct the declaration in the right file or adjust
`right.select` and `right.value`. Across all selected nodes, `eq` and `contains` need exactly one
scalar. For `memberOf`, supply at least one scalar.

If `left.select` matches nothing, add a matching node to the left file or correct the selector.
If a selected node yields no scalar or several, correct that node or adjust `left.value` to return
exactly one scalar per node.

Update the left file's value to agree with the declaration — or correct the declaration in the
right file if the estate genuinely moved. The finding's `expected` names the declaring file and
document path, so the fix site is always explicit.
