# markdownlint adapter

The markdownlint adapter runs [markdownlint](https://github.com/DavidAnson/markdownlint) over every
discovered `.md` target and folds its errors into xlinter's normal finding stream — orchestration,
not reimplementation. Upstream stays the authority on what each `MD###` rule means; xlinter adds
target discovery, severity policy, exemption-free aggregation, and uniform output.

## How it works

- **Native library, exact pin.** The adapter imports the upstream Node library in-process
  (`markdownlint/promise`); no subprocess and no separate install. The dependency is exact-pinned
  at `markdownlint@0.41.1`, so a behavior-changing upstream bump is always a deliberate xlinter
  release, never a drive-by.
- **Targets.** For each target root, the adapter lints every discovered target whose path ends in
  `.md` (after the config's `ignore` patterns and discovery mode are applied). With no markdown
  targets the invocation's outcome is `na`. A target that cannot be read, such as a dangling
  symlink, yields a `parse-error` finding on that file, and the other targets are still linted.
- **Config.** Set `config` to an inline object or a file path. A relative path resolves from the
  xlinter config that supplies it, including an inherited preset. Markdownlint loads YAML and
  JSON files and follows `extends` relative to the file containing it, with support for installed
  packages. Child values replace parent values for identically spelled keys. An empty file
  contributes no settings. An unreadable file, a malformed config, or an inheritance cycle yields
  a `parse-error` finding whose locator points to the selected config file relative to the target root.

## Migrating markdownlint settings from 0.6

Earlier versions ignored `extends` in an inline object. Lint and `validate-config` now exit 2
and identify the key and declaring xlinter config, even in a preset. Move the inline settings,
including `extends`, to a file beside that config and set `config: .markdownlint.yaml`.

Earlier versions parsed `.json` files as YAML, which could silently change settings near a
`//` comment. The adapter now uses `JSON.parse` for each non-empty `.json` file, including
parents. Remove comments, trailing commas and any leading byte-order mark. Remove duplicate
keys too. The last value now wins where the YAML parser reported an error. For YAML content
or comments, rename the file to `.yaml`, use `#` comments and update its `config` or `extends`
reference. Invalid JSON produces a `parse-error` when the adapter loads the file for linting.
`validate-config` does not open these files.

## Configuration

```yaml
adapters:
  markdownlint:
    config: .markdownlint.yaml
    severity: error
    rules:
      MD041: "off"
      line-length: warn
    onUnavailable: error
```

| Field           | Type                            | Default | Description                                        |
| --------------- | ------------------------------- | ------- | -------------------------------------------------- |
| `config`        | `string` or object              | —       | Upstream config: a path or an inline object.       |
| `severity`      | `error` \| `warn` \| `note`     | `error` | Severity for findings without a matching override. |
| `rules`         | map of rule → severity or `off` | `{}`    | Per-rule severity overrides.                       |
| `onUnavailable` | `error` \| `skipped`            | `error` | What an unloadable markdownlint library becomes.   |

A config inherits any fields it omits. A default applies only when no config sets the field.

## Severity overrides

In `adapters.markdownlint.rules`, a rule ID and its aliases identify the same rule, regardless
of case. Within one config, the first matching key wins. Across configs, the last config that
mentions the rule wins. Other rules keep their inherited overrides.

For example, if a preset sets `line-length: "off"` and the child sets `MD013: error`, xlinter
reports line-length violations as errors. Adding `line-length: "off"` after `MD013: error` in
that same child has no effect.

Only a winning `"off"` sets the rule to `false` in the upstream config and filters out any
remaining findings for it. A severity changes how xlinter reports a finding, leaving upstream
options and disabled rules intact. Findings without an override use the adapter's `severity`.

## Output

Each upstream error becomes a finding with:

- `ruleId: markdownlint/<canonical>` (upstream's primary rule name) and `ruleType: markdownlint`;
- kind `mismatch`, message = upstream rule description plus its error detail;
- a locator with the line number and, when upstream reports an error range, the column span;
- a remediation pointing at the upstream rule's documentation URL when available;
- `sourceRuleId` and `sourceRuleAliases` carrying upstream's native names;
- upstream `fixInfo` passed through verbatim as the finding's `fix` field in JSON output, so
  autofix tooling can apply it without re-linting.

The adapter owns the name `markdownlint` and the `markdownlint/` prefix, in any letter case, so
its rule IDs cannot collide with a config's own. A config namespace `markdownlint`, a rule instance
key starting with `markdownlint/`, or a plugin alias `markdownlint` or starting with `markdownlint/`
is a config error.

## Rule crashes

If an upstream rule crashes, because of a bug in markdownlint or an invalid option in its config,
the file has not been fully checked. The crash is an `unobservable` finding on that file, always at
error severity. `severity`, `rules` and `onUnavailable` do not lower it. Its `ruleId` is
`markdownlint/<canonical>`, or `markdownlint` when upstream does not say which rule crashed, and an
`internal error` note carries the stack trace. Other rules and files are still reported.

To keep linting until the cause is fixed, turn the rule off or exclude the file with `ignore`. A rule
that is off still runs in a file that turns it on with a `markdownlint-enable` or
`markdownlint-configure-file` comment.

## Availability

If the markdownlint library cannot be loaded, the `onUnavailable` contract decides the outcome:
`error` (the default) reports a single `unobservable` error finding, while `skipped` marks the
invocation skipped with the load failure as the reason — visible, but non-failing.
