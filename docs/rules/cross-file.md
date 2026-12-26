---
ruleId: cross-file
defaultSeverity: error
---

# cross-file

## Summary

Asserts that a value in one file agrees with a value declared in another file: strict equality,
substring containment, or membership in a declared set. Both files are parsed as structured
documents and addressed with selectors.

## Why

Cross-file contracts — a dashboard uid referenced by alert rules, a service name that must
appear in a registry — silently drift when each file is linted alone. Checking the relation
directly locates the finding at the value to fix and names the declaring file in the expectation.

## Options

| Option     | Type     | Default | Description                                      |
| ---------- | -------- | ------- | ------------------------------------------------ |
| `left`     | `object` | —       | The checked side (see fields below), plus `key`. |
| `right`    | `object` | —       | The declaring side.                              |
| `relation` | `enum`   | —       | `eq`, `contains`, or `memberOf`.                 |

Each side: `file` (exact root-relative path — it must be covered by the instance's
`targets.include`), `parse` (`yaml`, `yaml-multi`, `json`, `frontmatter`), `select` (anchor
nodes, default `$`), `value` (node-relative selector for the compared value). `left.key`
optionally names each checked node's identity for `nodeId` locators.

Multiplicity contract: for `eq`/`contains` the right side must yield exactly one scalar (zero →
`absence`, several → "right value ambiguous"); for `memberOf` the flattened scalars form the
member set. Every left node's `value` must resolve to exactly one scalar.

YAML merge keys (`<<`) are applied on both sides, so `select`, `value` and `key` see merged fields.
See [nodes](nodes.md#options).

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

Update the left file's value to agree with the declaration — or correct the declaration in the
right file if the estate genuinely moved. The finding's `expected` names the declaring file and
document path, so the fix site is always explicit.
