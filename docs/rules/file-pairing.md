---
ruleId: file-pairing
defaultSeverity: error
---

# file-pairing

## Summary

Checks that two named sibling files co-exist in the same directory: wherever a matched file with the
`left` basename exists, a file with the `right` basename must sit next to it. With `bidirectional`
(the default) the requirement also runs the other way. The directory entry must have the exact
expected spelling, even on a case-insensitive volume. A regular file or a symlink chain ending at
a regular file satisfies the check. A directory or a link to one fails.

## Why

Some files only make sense together — `AGENTS.md` next to its `CLAUDE.md` shim, a schema next to its
example, a template next to its config. When one half is added, renamed, or deleted without the
other, every consumer of the missing half silently gets nothing. This rule turns that silent drift
into a finding.

## Options

| Option          | Type      | Default | Description                                                  |
| --------------- | --------- | ------- | ------------------------------------------------------------ |
| `left`          | `string`  | —       | Required. Basename of the anchor file (e.g. `AGENTS.md`).    |
| `right`         | `string`  | —       | Required. Basename that must co-exist in the same directory. |
| `bidirectional` | `boolean` | `true`  | Also require `left` wherever a matched `right` exists.       |

Use plain basenames like `.gitignore` or `config.test.yaml`. Both options reject `/`, `\`,
and the names `.` and `..`.

The instance's `targets` patterns select anchors. Include the `right` basename to trigger the
reverse check. The rule looks up each expected sibling on disk even when that sibling falls
outside the target set. It caches the directory listing for the current run.

## Examples

A minimal `.xlinter.yaml` instance pairing agent instruction files anywhere in the tree:

```yaml
version: 1
rules:
  agent-files:
    type: file-pairing
    targets: { include: ["AGENTS.md", "CLAUDE.md"] }
    left: AGENTS.md
    right: CLAUDE.md
```

A violating input — `packages/api/AGENTS.md` exists but `packages/api/CLAUDE.md` does not. The rule
reports an `absence` finding on the file that is present:

```console
$ xlinter
packages/api/AGENTS.md: [error] local/agent-files — AGENTS.md has no sibling CLAUDE.md
    expected: packages/api/CLAUDE.md  found: missing
    fix: Create the missing sibling file next to its pair.

FAIL: 1 error(s), 0 warning(s) across 1 rule instance(s)
```

## Remediation

Create the missing sibling file next to its pair (for `absence` findings the `expected` field names
the exact root-relative path to create). When `found` is `directory`, a directory holds that path:
rename or remove it first. If the pair was intentionally removed, remove both halves
in the same change; if a whole directory is genuinely exempt, exclude it via the instance's
`targets.exclude` patterns.

## Migrating from 0.6

- Previously, paths in `left` could silently disable the check and paths in `right` could reach
  other directories. Lint and `validate-config` now exit 2 at the offending option. Move directory
  selection into `targets` and use a separate check for cross-directory requirements.
- A name that passed through filesystem case or Unicode normalization rules can now fail.
  Rename the entry to the exact spelling in `expected`, using a temporary name for a case-only
  rename if needed.
- A symlink used to pass regardless of its destination. Repair dangling links and loops, and
  repoint links to directories or devices. Ensure the target exists in CI even if it lives
  outside the checkout. An `inaccessible` finding means the check could not inspect the path.
  Allow listing the anchor directory and traversing the path through any links.
- Review exemptions on the anchor. Only a missing sibling produces an exemptible `absence`.
  A spelling variant, directory, invalid link or special file produces a `mismatch`. Fix the
  entry and remove obsolete exemptions. An unused exemption can fail the run even when the
  rule reports a warning.
- An inaccessible sibling produces `unobservable` at the rule's severity. Restore access and
  rerun. The finding stays visible and the matching exemption audit may be inconclusive.
- Use `lintProject` or `runRuleOnDir` to run this built-in. Calling its `check` directly
  with a custom filesystem that provides only `stat` and `readText` now raises
  `UnavailableError` when the rule needs a directory listing.
