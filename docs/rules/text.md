---
ruleId: text
defaultSeverity: error
---

# text

## Summary

`require` and `forbid` check literal text anywhere in the file. `requireMatch` and `forbidMatch`
check regular expressions one line at a time. For token boundaries or allowed-form stripping,
use [forbidden-tokens](forbidden-tokens.md).

## Why

Some contracts are exactly "this file still says that": a runbook keeps its section headings, a
README keeps its install command. A literal check states the contract verbatim and cannot
misfire on syntax it does not try to understand.

## Options

| Option         | Type    | Default | Description                                      |
| -------------- | ------- | ------- | ------------------------------------------------ |
| `require`      | `array` | `[]`    | Literals that must appear in every matched file. |
| `forbid`       | `array` | `[]`    | Literals that must not appear.                   |
| `requireMatch` | `array` | `[]`    | Patterns of which at least one line must match.  |
| `forbidMatch`  | `array` | `[]`    | Patterns no line may match.                      |

A UTF-8 byte order mark at the start of a file is part of line 1, so `^TODO` does not match a first
line `TODO` that follows the mark. Write `^\uFEFF?TODO` to match it with or without the mark.

At least one of the four must be non-empty. A missing `require` literal or unmatched
`requireMatch` pattern is an `absence` finding (exemptable by design — right for documents in
transition); a present `forbid` literal or matching `forbidMatch` pattern is a `forbidden` finding
carrying the line of its first occurrence.

A `require` or `forbid` literal can span lines, for example `"[server]\nport = 8080"`. Its `\n`
matches both LF and CRLF line endings. A literal that contains `\r` is compared byte for byte, so
`forbid: ["\r\n"]` finds CRLF line endings.

Prefer the literal forms. Reach for the pattern forms only where a literal cannot express the
invariant because the rest of the line is legitimately open-ended — a Make target's prerequisite
list, for instance, where pinning the whole line would break the next time a prerequisite is
added. Patterns are matched per line, so `^` and `$` anchor to a line rather than to the file.
LF and CRLF line endings behave identically; line terminators are excluded from matching. A
terminator at the end of the file ends the last line and does not start another one, so
`forbidMatch: ['^$']` reports only blank lines the file really has. An empty file counts as one
empty line.

## Examples

### Required text

This `.xlinter.yaml` requires two literal heading strings in a runbook.

```yaml
version: 1
rules:
  runbook-sections:
    type: text
    targets: { include: ["apps/example-app/RUNBOOK.md"] }
    require:
      - "## Stuck jobs"
      - "## Queue saturation"
```

In `apps/example-app/RUNBOOK.md`, the second heading has been renamed.

```markdown
# Runbook

## Stuck jobs

## Queue backlog
```

```console
$ xlinter
apps/example-app/RUNBOOK.md: [error] local/runbook-sections — required text "## Queue saturation" not found
    expected: contains "## Queue saturation"  found: missing
    fix: Add the missing required text, or remove the forbidden text; the finding names the exact literal.

FAIL: 1 error(s), 0 warning(s) across 1 rule instance(s)
```

### Required pattern

This separate `.xlinter.yaml` checks a Make target's prerequisite list one line at a time.

```yaml
version: 1
rules:
  cluster-bootstrap-applies-traefik-config:
    type: text
    targets: { include: ["Makefile"] }
    requireMatch:
      - '^apply-cluster-example-app-prod:.*apply-traefik-config-example-app-prod'
```

The target in `Makefile` is missing `apply-traefik-config-example-app-prod`. Other prerequisites
can stay on the same line when you add it.

```makefile
apply-cluster-example-app-prod: example-app-prod-guard
```

```console
$ xlinter
Makefile: [error] local/cluster-bootstrap-applies-traefik-config — no line matches required pattern /^apply-cluster-example-app-prod:.*apply-traefik-config-example-app-prod/
    expected: a line matching /^apply-cluster-example-app-prod:.*apply-traefik-config-example-app-prod/  found: no match
    fix: Add or change a line so it matches the required pattern.

FAIL: 1 error(s), 0 warning(s) across 1 rule instance(s)
```

## Remediation

For `require` and `forbid`, add or remove the literal named in the finding. If a heading
legitimately moved, update the instance's `require` list in the same change that moves it.

For `requireMatch`, add or change a line to match the pattern. For `forbidMatch`, remove or
change each matching line. The finding points to the first match.
