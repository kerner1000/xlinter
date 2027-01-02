# Configuration and CLI reference

xlinter looks for the nearest `.xlinter.yaml` or `.xlinter.yml` starting in the working directory.
It checks `.xlinter.yaml` first within each directory and stops after checking the Git root or
filesystem root. Use `--config <file>` to select a file explicitly. Its path is relative to the
working directory unless absolute. For editor assistance, the package exports `xlinter/schema.json`.

## Top-level keys

| Key | Default | Meaning |
| --- | --- | --- |
| `version` | Required | Config format version. Use `1`. |
| `namespace` | `local` | Prefix for bare rule instance names. Use lowercase letters, digits, and hyphens, starting with a letter or digit. `markdownlint` is reserved for the [markdownlint adapter](adapters/markdownlint.md). |
| `engine` | Unset | Range of xlinter versions that can load the config. |
| `extends` | `[]` | Config files or npm presets to load before this config. |
| `roots` | `[{ path: ".", kind: "repo" }]` when no config adds a root | Directories to scan. Each entry requires `path` and has an optional `kind` label, available to rules. |
| `discovery` | `auto` | File discovery mode for all roots. |
| `ignore` | `[]` | Gitignore-style patterns that exclude paths in every root. A walk skips excluded directories before reading them. |
| `rules` | `{}` | Map of rule instance names to settings or `"off"`. |
| `exemptions` | `[]` | Temporary exemptions for specific absence findings. |
| `adapters` | `{}` | External linter configuration. See the [markdownlint adapter](adapters/markdownlint.md). |
| `plugins` | `[]` | ESM rule packs to load. See [Rule packs](#rule-packs). |

Relative root paths and exemption roots resolve from the entry config's directory, including
those inherited from a preset. If `app/.xlinter.yaml` links to `../shared/base.yaml`, the default
root is `app`, even through a chain of links. Absolute roots stay absolute. Relative `extends`,
plugins and markdownlint config files still resolve from the physical file that declares them.
Diagnostics and `validate-config` identify that physical config file.

In 0.6 a linked entry used the target's directory (`shared` in this example). To keep that
scope in 0.7, select the physical config directly with `--config` or set the intended roots
explicitly. Update any relative exemption roots too. Replace inherited paths in the preset
if needed, since adding a root in the child keeps the inherited roots.

Patterns match root-relative paths with `/` separators. Those in `ignore`,
`targets.include` and `targets.exclude` match in any letter case, so `README.md` also matches
`readme.md`.

- `auto` uses `tracked` for a root with a `.git` entry or a root that Git discovers inside a work
  tree. It uses `walk` otherwise. Set `discovery: walk` to include untracked files in a work tree.
- `tracked` lists Git-tracked files that still exist under each root. A root can be the top of a
  Git work tree or a subdirectory where Git can discover that work tree.
- `walk` scans the filesystem without running Git and skips nested Git checkouts.

When walking, including when `auto` falls back to `walk`, xlinter reads patterns only from regular
`.gitignore` files in each configured root and its subdirectories. A symlink named `.gitignore` can
still be a lint target, but it supplies no patterns. The walk ignores `.gitignore` files above the
root, `.git/info/exclude`, and Git's global excludes file.

These `.gitignore` patterns are always case-sensitive, regardless of the filesystem or Git's
`core.ignorecase` setting. For example, `README.md` leaves `readme.md` in the target list.

In 0.7, loading a config checks the patterns that remain after all layers merge: every `ignore`
entry, each enabled rule's `targets.include` and `targets.exclude`, and the `index-completeness`
rule's `scope.include` and `scope.exclude`. In 0.6, validation could accept a pattern that
would fail to compile during discovery or lint. Now a remaining pattern, negated or not, is a
config error even on an empty root, when it matches no file or when `--rules` selects another
instance.

If compilation fails, commands that load the config, including `validate-config`, lint and
`--list-targets`, exit with code 2. `lintProject` rejects with `XlinterConfigError`. Correct or
remove the pattern at the reported zero-based index in the named file. For example, use
`[a-z].md` to match a single letter before `.md`. If the pattern is in a preset you cannot
change, set the rule to `"off"` or replace the list that contains it. Replacing
`targets.include` keeps an inherited `targets.exclude` and the reverse, and a severity change
keeps both. Supply the rule's options again to replace `scope`. Re-enabling the rule without
replacing the list fails again. An `ignore` entry from a preset always remains. A walk still
skips patterns it cannot compile in a repository's own `.gitignore` and applies the remaining
patterns.

Within a root, a regular file and each symlink to it are separate targets. A rule matching both
names checks both. A lint path naming just one selects findings for that name. When paths in
several roots resolve to the same file, the first root with a non-ignored path owns the file.
Discovery lists directory symlinks inside a root once per destination and never descends into them.

Git's discovery boundaries, including `GIT_CEILING_DIRECTORIES`, apply when finding a subdirectory's
work tree. When listing tracked files, xlinter uses the checkout's index and ignores caller overrides
such as `GIT_INDEX_FILE`, even when the configured root is the top of the work tree. If the Git
executable is missing, `auto` falls back to `walk` for a root without a `.git` entry. Listing
tracked files still requires Git. A broken gitdir or an ownership rejection stops discovery.

For both lint and `--list-targets`, Git command failures and denied access to a root or included
directory now produce a config error (exit `2`, previously `3`). The error names the affected
path and the cause. With `--format json`, it appears in `configErrors`. The run returns no partial
results. A tracked file missing from the working tree is skipped, but a path that cannot be
checked because of an inaccessible parent stops discovery. A file that a rule cannot read
after discovery still produces a finding on that file.

Quote `engine` ranges in YAML. The supported forms are a bare version, expressions with `=`, `>`,
`>=`, `<`, or `<=`, and caret ranges such as `"^0.4.0"`, with no space between an operator and its
version. Space-separated comparisons must all match, for example `">=0.4.0 <1.0.0"`. Caret ranges
lock on the leftmost non-zero component (`^1.2.0` matches `<2.0.0`, `^0.4.0` matches `<0.5.0`, and
`^0.0.3` matches `<0.0.4`). Comparisons use the numeric version components and ignore prerelease
suffixes. An unsupported range syntax or an unsatisfied range is a config error. When a config file
fails schema validation and its own range is unsatisfied, the range error comes before the schema
errors.

A version with fewer than three components names every version that starts with it, as in npm
ranges. A prerelease suffix on such a version, as in `0.6-rc.1`, is ignored like any other.

| Range | Equivalent |
| --- | --- |
| `0` | `>=0.0.0 <1.0.0` |
| `0.6` or `=0.6` | `>=0.6.0 <0.7.0` |
| `>0.6` | `>=0.7.0` |
| `<=0.6` | `<0.7.0` |
| `>=0.6` | `>=0.6.0` |
| `<0.7` | `<0.7.0` |

xlinter 0.6 and earlier compared a bare version, or one after `=`, `>`, or `<=`, with zeros in
place of the missing components. There `0.6` matched only `0.6.0`, and `>0.6` matched `0.6.1`.
Write all three components to keep that comparison, for example `>0.6.0`.

## Rule instances

A new rule instance has a `type`, such as `text` or `nodes`. Other than the control keys below,
keys in the instance are options for that type. See the [rule reference](rules/README.md) for
the options each built-in type accepts.

| Key | Default | Meaning |
| --- | --- | --- |
| `severity` | Rule type's default | Set the instance's default finding severity to `error`, `warn`, or `note`. |
| `targets.include` | All discovered targets | Keep paths matching these gitignore-style patterns. An empty list includes all targets. |
| `targets.exclude` | No exclusions | Drop paths matching these gitignore-style patterns after inclusion. |
| `onEmpty` | `na` | For each root with no matching targets, use `na` for a not-applicable outcome or `warn`/`error` for an empty-scope finding. |

A target that a built-in rule cannot read or parse gets a `parse-error` finding, always at error
severity, and the rule still checks the targets that do not depend on it.

The full instance ID is `<namespace>/<name>`, for example `local/doc-heading`. Use it in
exemptions and CLI filters. Quote patterns starting with `*` or `!` in YAML. IDs starting with
`markdownlint/`, in any letter case, belong to the markdownlint adapter's findings, so a rule key
with that prefix is a config error. Configure adapter rules under `adapters.markdownlint.rules`.

The literal key `__proto__` is reserved for rule instance names, direct rule options, and entries
in `adapters.markdownlint.rules` and inline `adapters.markdownlint.config`. Use a qualified ID such
as `local/__proto__` for that instance name. A reserved key produces a config error (exit 2).
Literal comparison values such as `eq: { __proto__: 1 }` can contain the key.

Rule options, including plugin options, may share YAML anchors but must not contain cycles.
Earlier versions accepted recursive options that could crash `explain`. Loading a config now
reports a config error (exit 2) with the option path, even in a preset whose
rule you override or disable. In the file named by the error, replace the recursive reference
with a finite value. For example, change `eq: &v {child: *v}` to `eq: {child: null}` if the
child should be null. YAML files being linted may still contain cycles.

## Presets and overrides

`extends` accepts absolute paths, paths starting with `./` or `../` relative to the declaring
config, and npm preset specifiers. A bare specifier such as `@acme/preset` resolves the package's
exported `./xlinter.yaml` from the declaring config's location, including when xlinter runs
globally or through npx. Preset resolution uses the `import`, `node`, and `default` export
conditions independently of Node's `--conditions` flag. A variant such as `@acme/preset/strict`
resolves the package's `./strict/xlinter.yaml` export.

Presets load left to right, including each preset's own parents before that preset. The entry
config loads last. For `discovery`, `engine`, and the markdownlint adapter's `config`,
`severity`, and `onUnavailable`, the last config that sets a value wins. A config that omits one
of these keys keeps the value from the configs it extends. Layers accumulate `ignore`,
`plugins`, `roots`, and `exemptions`. Duplicate ignore patterns keep their first occurrence.
Roots that name one directory count as one root, with the first declaration's spelling and
`kind`. This includes paths that reach the directory through a symlink or, on a case-insensitive
file system, in another letter case. A lint path can use any of those spellings.

In [`adapters.markdownlint.rules`](adapters/markdownlint.md#severity-overrides), rule IDs and
aliases match case-insensitively. The first matching key in each config wins, and the last
config that specifies the rule wins across layers. For example, a child's `MD013: error`
overrides a preset's `line-length: "off"`. Only a winning `"off"` disables the rule upstream.

Defaults apply after merging. `discovery` is `auto`, and the adapter's `severity` and
`onUnavailable` are `error`, when no config sets them. A config that omits `roots` or sets
`roots: []` adds no root, and when no config adds one, the only root is `.`. `namespace` is
the exception: it qualifies only its own config's bare instance names, and each config that
omits it uses `local`.

If the shared config declares namespace `shared` and instances named `doc-heading` and
`legacy-check`, the entry config can use their full IDs.

```yaml
version: 1
extends: [./shared.yaml]
rules:
  shared/doc-heading:
    severity: warn
    targets:
      exclude: ["docs/drafts/**"]
  shared/legacy-check: "off"
```

An override can omit `type` once an earlier layer defines the instance. The type is fixed across
layers. The example changes only severity and excludes, retaining the inherited includes and
rule options. Supplying any rule-specific
option replaces the whole option object. Include every option you still need, including any
required options.

Use `"off"` to disable an instance. A later layer can re-enable it by restating the entry.
If no earlier layer defines the instance, `"off"` alone supplies no type. An override without
`type` at that point is a config error (exit 2), even if a subsequent layer defines the instance.
An `"off"` with no definition in any layer stays valid and produces an advisory note in lint and
`validate-config`. This lets the same entry config disable an instance from an optional preset.
JSON output includes these diagnostics in `notes` when present.

## Exemptions

An exemption matches the full instance ID and exact finding path. Use the file as shown in the
finding's locator, typically a root-relative path. For a finding at the root (`.`) whose message
starts with `stopped at <file>`, use that file without the line number. `reason` is required and
non-empty. `issue` is an optional string for tracking the exception. `root` optionally limits the
entry to one configured root.

```yaml
exemptions:
  - rule: local/agent-files
    file: docs/AGENTS.md
    reason: The docs workspace still lacks its companion file.
    issue: "DOC-123"
  - rule: local/agent-files
    file: AGENTS.md
    root: packages/web
    reason: Only this root still lacks its companion file.
```

Exemptions suppress only `absence` findings reported by a rule. Each suppressed absence in the
report becomes a note with its root when the run emits root identifiers. An audited exemption
that suppresses nothing is an error when the check can establish that the entry is unused.

An exemption without `root` matches its rule and file in every configured root. One with `root`
matches only there and takes precedence in that root over an entry without `root`, which then covers
the remaining roots. The order of the two does not matter. If the entries with `root` leave the
other entry nothing to suppress, that entry is an error.

`root` resolves like the paths in `roots`, from the entry config's directory, also in an inherited
exemption. `a`, `./a/`, and the absolute path name the same root. When several `roots` entries name
one directory, any of their paths works. A `root` that names no configured root is a lint error.

A later entry for the same rule, file, and root, or for the same rule and file when neither sets
`root`, is a lint error, even if its reason or issue differs. The first entry in config layer order
supplies the reason and issue for the suppression note.

A lint run restricted by paths audits only the exemptions whose file is in its paths, including one
whose rule does not exist. An exemption with `root` counts only by its file in that root. A run
restricted by `--rules` audits only the exemptions for the listed instances. Run the full configured
scope when auditing exemptions.

If a built-in or plugin rule reports `unobservable` on the exempted file in a covered root,
the finding keeps its severity. The audit adds an advisory for that entry, even if the same
file also has a mismatch. A finding at `.` alone never defers audits for individual files.
Other files and entries for other roots are still audited.

If a rule crashes or throws `UnavailableError` in a root the entry covers, xlinter may be
unable to tell whether the exemption is still needed. It adds an advisory to `notes` for that
entry. Keep the entry, repair the check and rerun. An absence suppressed before the failure
or in another covered root still counts, even outside the lint paths. In that case the entry
needs no advisory. Duplicate entries, unknown roots and missing rules remain errors.

When upgrading from 0.6, check `notes` alongside `summary.exemptionErrors`. An inconclusive
audit used to add an error. With `meta.onUnobservable: "skipped"`, a skipped check alone
now exits `0`. Use the default `"error"` policy in a plugin if CI must fail on a crash or
unavailable capability.

## CLI

Use `xlinter [paths...]` to lint. Paths are existing files or directories relative to the working
directory, or absolute paths. With no paths, lint uses the full configured scope. The shell can
expand globs before invoking xlinter, which treats each argument as a literal path.

The first positional argument selects a subcommand if it is `explain`, `rules`, or
`validate-config`. Options can come before or after it. For example, `xlinter --format json rules`
and `xlinter rules --format json` both list rule types. Older versions treated the first form
as a lint run. To lint a path named `rules`, use `xlinter --format json -- rules` or
`xlinter --format json ./rules`. After `--`, every argument is literal.

All commands accept `--config` and `--format`. Only lint accepts `--fail-on`, `--rules`, and
`--list-targets`. Only `rules` accepts `--check-docs`. Using a command-specific option with
another command is a usage error (exit `2`). Help always prints text.

`rules` takes no positional arguments, `validate-config` takes at most one file, and `explain`
takes exactly one ID. xlinter reports the first extra argument and exits `2` before running
the subcommand. To check several configs or explain several IDs, run the command once per item.

Paths narrow the report, not what rules read. Each rule instance with a target in the paths (or
whose scope matches no targets at all) reads its whole configured scope, and the run reports its
findings located in the paths, plus findings at the root (`.`), which concern the instance
itself. The `targetsMatched` count includes only targets in the paths. The markdownlint
adapter reads only the Markdown files in the paths. A finding located outside the paths is left
to a full run, or to one whose paths include its file and a target of the instance, even when a
change in the paths caused it.

The exception is a failure outside the paths that may have kept a selected target from being
checked. The run reports it at the root (`.`), or notes it if it is exempted:

- A read or parse error that ends a rule.
- For `index-completeness`, a missing or unreadable index when a selected page must be listed in it.
- For `cross-file`, a missing, unreadable or malformed file on the other side, or a right side
  that does not yield the declared value.

An instance whose targets all lie outside the paths normally reports `n/a` with reason
`no targets in the lint paths`. Auditing an exemption can run that instance in every root.
If it crashes or throws `UnavailableError`, the report includes the error or skip and keeps
earlier findings and notes at the root or in the paths. In 0.6, `n/a` hid those failures.
A narrowed run can now exit `1` even when the exemption suppressed a finding. Earlier errors
and warnings still take precedence over a skip, and `--fail-on warn` makes warnings fail CI.

| Lint flag | Effect |
| --- | --- |
| `--config <file>` | Use an explicit config file instead of searching from the working directory. |
| `--format human\|json` | Choose human-readable output (default) or a JSON envelope with `schemaVersion`, including for config and usage errors. |
| `--fail-on error\|warn` | Fail on errors by default. Use `warn` to fail on both warnings and errors. |
| `--rules <id,id>` | Run only the listed config instances, by comma-separated full IDs. May be repeated to combine lists. Configured adapters still run. Only exemptions for the listed instances are audited. |
| `--list-targets` | Print all discovered target paths, one per line by default, and exit without running rules. Paths are root-relative when `.` is the only root and joined with their normalized root otherwise. Path arguments are checked for existence. The listing uses the full discovered set; path arguments do not filter it, and `--rules` is ignored without validating its IDs. |
| `--help`, `-h` | Print usage and exit. |

`--list-targets` sorts by its printed path. When `.` is the only root, findings sort by
`locator.file`. Other runs sort findings by the path formed by joining `root` and `locator.file`,
using `.` when `root` is absent. Joined paths use `/` separators and preserve Windows drive and
share roots. Ties break by numeric line (missing lines count as zero), rule ID, then `root`. Paths,
rule IDs, and roots use UTF-16 code-unit order regardless of the process locale.

Repeating `--rules` combines all listed IDs in the order written; a repeated ID is not an error.
Other options still keep the last value when repeated. In a lint run, `--rules` rejects an ID that
names no enabled instance, including a disabled one, as a usage error (exit `2`). It reports every
such ID together, before any plugin loads. In 0.6, repeating `--rules` kept only the last option
and skipped earlier IDs without validating them; commands that repeat `--rules` now run and
validate every listed ID. With `--list-targets`, `--rules` is ignored without validating its IDs.

| Command | Effect |
| --- | --- |
| `xlinter validate-config [file]` | Load, schema-check, and merge the config, including its preset chain and engine range. Then load its plugins and check every enabled instance's rule type and options, reporting the same type and option errors as lint. It does not check that roots exist or that file discovery works. An explicit positional file takes precedence over `--config`. |
| `xlinter rules` | List built-in rule types and any rule types from configured plugins (uses `--config` or the nearest `.xlinter.yaml`). Add `--check-docs` to verify built-in packaged doc pages. |
| `xlinter explain <id>` | Show built-in or plugin rule docs or resolved instance settings. Plugin types and instance IDs come from `--config` or the nearest `.xlinter.yaml`. |
| `xlinter explain markdownlint` | Print the packaged markdownlint adapter page. |
| `xlinter explain markdownlint/<id-or-alias>` | Link to the canonical rule page for the pinned markdownlint version. |

| Exit code | Meaning |
| --- | --- |
| `0` | Success. For lint, no findings meet the failure threshold. |
| `1` | Lint found a finding at or above the failure threshold, or `rules --check-docs` found a documentation problem. |
| `2` | Config or usage error. |
| `3` | Unhandled internal error. |

### JSON output

With `--format json` or `--format=json`, successful explanations, target listings, rule type
listings and config validations write a single JSON object to stdout. Omit the option for the
original text output.

- `explain` returns `schemaVersion: 1`, the requested `id`, and a `markdown` string containing
  the complete human-readable explanation.
- `--list-targets` returns `schemaVersion: 1` and a `targets` array of path strings in the same
  order as the human output. An empty listing returns an empty array.
- `rules` returns `schemaVersion: 1` and a `ruleTypes` array. Each entry has a `type`, a `summary`
  and a `defaultSeverity`.
- `validate-config` returns `schemaVersion: 1`, `valid: true`, the absolute path of the config
  `file`, and an `instances` array with the full IDs of the enabled instances. A `notes` array is
  present only when there are notes.

Config and usage errors use the existing `schemaVersion: 1` envelope with a `configErrors`
array and exit code `2`.

Human output is for reading. In `expected` and `found`, it escapes zero-width space (`U+200B`)
and `DEL` (`U+007F`). It escapes control characters in `found` and in `expected` for
`first-heading`, whose pattern can include the filename stem. Literal backslashes in raw
text remain unchanged. Two distinct raw values, such as a real `U+200B` and the six characters
`\u200b`, therefore print the same. `--format json` carries the exact strings and is the
reference when two values look the same.

### Lint result counts

In the schema-version 1 JSON lint result, `summary.errors`, `summary.warns`, and
`summary.noteFindings` count findings by severity. `summary.notes` counts the advisory messages
in the separate `notes` array, including messages for honored exemptions. A note finding contributes
to its instance's `findingCount` and leaves both the instance outcome and the exit code unaffected.

`summary.exemptionErrors` counts the audit's share of `summary.errors`. For findings with
`ruleType: "exemptions"`, `ruleId` identifies the rule referenced by the exemption. The audit
owns these findings, so they are counted outside the referenced rule's instance rollup.
The human footer displays nonzero note-finding and audit counts. Older version-1 lint results
may omit `noteFindings` and `exemptionErrors`.

### Multi-root output

In the schema-version 1 JSON lint result, `findings`, `notes`, and `instances` carry an optional
top-level `root` field. Its value is the configured `roots[].path` normalized lexically with `/`
separators, no leading `./`, no trailing `/`, and `.` for the entry config directory (relative roots
stay relative to the entry config directory, and absolute roots stay absolute). `locator.file` stays
relative to its root. A markdownlint config error on another Windows volume uses an absolute file
path.

When `.` is the run's only root, no item carries `root`, so default output is unchanged. Otherwise
every finding, note, and instance rollup tied to a root carries `root`. Run-level items (config
notes, deprecated-alias notes, and exemption audit findings) never carry `root`. Consumers should
read a missing `root` as `.`.

Human output prints the joined path for findings (`a/Bad_X.md`, or `a` for a root-level `.` finding)
and shows `[<root>]` on root-tied notes and on `n/a` and `skipped` rollups.

## Rule packs

A rule pack is an ESM module with a nonempty `rules` export or default array of rule descriptors.
Use `defineRule` from `xlinter` to declare a kebab-case type, summary, doc path, default severity,
remediation, Zod options schema, and `check(ctx)`. The context provides validated options, matched
targets, and helpers to read files and report findings.

Local `plugins` paths beginning with `./` or `../` resolve from the directory of the config that
declares the path. A plugin can also be an absolute path or a package specifier such as
`@acme/rules`. Like a preset in [`extends`](#presets-and-overrides), a package resolves from the
declaring config's location, including when xlinter runs globally or through npx, and uses the
`import`, `node`, and `default` export conditions independently of Node's `--conditions` flag. A
package installed only beside xlinter is not found, so install a plugin that a preset declares as a
dependency of that preset.

A repeated specifier for the same module is registered once. Distinct modules can use the same
specifier if their qualified rule type IDs differ. Two configs that declare one package therefore
share a single installed copy, while separate copies that define the same rule types are a config
error.

`ctx.targets` holds the instance's whole scope even when lint paths restrict the run, and findings
located outside the paths are then dropped. A rule that stops because of one file therefore passes
for targets it never checked, unless it reports the failure at the root (`.`) or lets the
`DocParseError` thrown by `ctx.readText` or `ctx.readDoc` escape. A rule that checks each target on
its own can instead catch `DocParseError`, report it on that file, and continue with the next target.

With xlinter and Zod 4 installed, save the following as `pack.mjs` beside the config. Create
`marker-prefix.md` to describe the rule and its remediation.

```js
import { defineRule } from "xlinter";
import { z } from "zod";

export const rules = [
  defineRule({
    type: "marker-prefix",
    meta: {
      summary: "Text files begin with the configured marker",
      docs: new URL("./marker-prefix.md", import.meta.url),
      defaultSeverity: "warn",
      remediation: "Add the configured marker at the start of the file.",
      optionsSchema: z.strictObject({ prefix: z.string().min(1) }),
    },
    async check(ctx) {
      for (const target of ctx.targets) {
        if ((await ctx.readText(target)).startsWith(ctx.options.prefix)) continue;
        ctx.report({
          kind: "mismatch",
          locator: { file: target.relPath },
          message: `Expected prefix ${ctx.options.prefix}`,
        });
      }
    },
  }),
];
```

The registry qualifies each plugin rule type with its plugin specifier as `<specifier>:<type>`,
so this rule registers as `./pack.mjs:marker-prefix`. Reference that qualified type in `rules:`;
findings carry the same `ruleType`. Quote scoped package specifiers such as
`"@acme/rules:marker-prefix"` in YAML. The qualified type keeps the specifier as the declaring
config spells it: if a preset in `presets/` declares `../shared/pack.mjs`, a config that extends it
references `../shared/pack.mjs:marker-prefix`. A module declared under two specifiers registers
its rules once per specifier.

`meta.aliases` lists former names of a rule type. A config that uses an alias still runs, with a
note that names the qualified type to use instead. Aliases are not qualified: rule types and
aliases share one namespace, and loading two that claim the same name is a config error. A rule
loaded under two specifiers claims its aliases once, for the qualified type registered first. An
alias equal to `markdownlint` or starting with `markdownlint/`, in any letter case, is reserved
for the markdownlint adapter.

```yaml
version: 1
discovery: walk
plugins: [./pack.mjs]
ignore: ["node_modules/", "fixtures/"]
rules:
  marker:
    type: ./pack.mjs:marker-prefix
    targets: { include: [note.txt] }
    prefix: "READY: "
```

Save that config as `.xlinter.yaml` and create `note.txt` containing `pending`.
This run exits `1` because the rule's warning meets the configured failure threshold.

```bash
npm exec -- xlinter --config .xlinter.yaml --rules local/marker --fail-on warn --format json
```

### Rule capabilities and outcomes

Use `ctx.readText`, `ctx.readDoc` and `ctx.stat` for matched targets. The filesystem service
(`ctx.services.fs`) also accepts absolute paths. All methods on `ctx.services.git`,
`ctx.services.http` and `ctx.services.exec` currently reject with `UnavailableError`.
`defineRule` preserves `meta.requires` as descriptive metadata. Listing a capability neither
enables it nor checks its availability before the rule runs.

When Git discovery identifies a work tree, `ctx.root.git?.present` is true. In `walk` mode
only a `.git` entry at the root sets this flag. The flag describes the root and says nothing
about the availability of the Git service.

If an `UnavailableError` escapes `check`, the default `meta.onUnobservable` policy reports an
`unobservable` error finding. Set it to `"skipped"` to record a skipped check instead.
The same policy applies when the rule throws `UnavailableError` itself.

The policy also covers a crash, meaning any other exception that escapes `check` except
`DocParseError`. By default a crash is an `unobservable` error finding. With `"skipped"` it is a
skipped check, which does not fail the run by itself. Either way the run adds an `internal error`
note with the details. An escaped `DocParseError` is always a `parse-error` finding at error severity.

Call `ctx.markNotApplicable(reason)` when the rule does not apply to this root, or
`ctx.markSkipped(reason)` when the rule applies but cannot finish. These calls set the outcome
directly, independent of `onUnobservable`. An error or warning takes precedence over either
mark, and `skipped` takes precedence over `na`. Neither mark alone fails a run.

`ctx.report` throws a `TypeError` that names the field if `locator.file` is not a string, `message`
is missing, or `severity` or `kind` is not a known value. `ctx.note` does the same for a missing
message, or for a locator whose `file` is not a string; its locator is optional. Such a call counts
as a rule crash even if the rule catches the error, unless another exception escapes `check` later;
then only that exception is reported. The crash is an `unobservable` error finding, or a skipped
check with `onUnobservable: "skipped"`. Findings and notes reported before the call are kept.

A rule must await its asynchronous work: an error in a callback that `check` does not await can end
the whole run without a report.

For a finding that spans lines, a rule can supply `locator.endLine` along with `locator.line`.
The JSON result preserves the supplied range.

A rule that needs an exact human display of `expected` or `found` can report
`JSON.stringify(value)`. Values from `nodes` and `node-table` assertions are quoted before they
are reported and stay distinct, while built-in rules that report raw text, such as the heading
text of `first-heading`, behave like plugin rules (see [JSON output](#json-output)).

Call `ctx.note(message, locator)` to add an advisory message to the result's `notes`. The locator is
optional. A valid note changes neither the outcome nor the exit code. When lint paths restrict the
run, a note located outside them is dropped, like a finding.

### Fixture cases

Put each case in `fixtures/valid/<name>/` or `fixtures/invalid/<name>/`, with the input files and a
`case.yaml`. The harness walks that case directory, excluding `case.yaml` from targets. For
`fixtures/invalid/missing-prefix/`, put `pending` in `note.txt` and add this `case.yaml`.

```yaml
options: { prefix: "READY: " }
include: [note.txt]
expected:
  outcome: warn
  findings:
    - file: note.txt
      kind: mismatch
      messageIncludes: Expected prefix
```

`options` defaults to an empty object. The optional `include` and `exclude` lists use the same
patterns as `targets`. The required `expected` object has an `outcome` of `pass` (default),
`error`, `warn`, `na`, or `skipped`. `findings` defaults to an empty list. Each expected finding
requires `file` and can also match `kind`, `line`, `messageIncludes`, `nodeId`, `docPath`, or
`embeddedIn`. The match is one-to-one. Unexpected findings and missing expected findings both fail
the case. A rule crash always fails the case, even if the outcome and findings match. A case
can expect `skipped` for `ctx.markSkipped(reason)` or for an `UnavailableError` when the rule
sets `onUnobservable: "skipped"`.

`runFixtureCase` returns the lint `result` and a `problems` array that should be empty. Save
this as `check-fixture.mjs` beside `pack.mjs` and run it from that directory.

```js
import assert from "node:assert/strict";
import { runFixtureCase } from "xlinter/testing";
import { rules } from "./pack.mjs";

const { problems } = await runFixtureCase(rules[0], "fixtures/invalid/missing-prefix");
assert.deepEqual(problems, []);
```

```bash
node check-fixture.mjs
```

Use `listFixtureCases(fixturesDir)` from `xlinter/testing` to discover the valid and invalid
case directories for a test suite.

### Testing a plain directory

Import `runRuleOnDir` from `xlinter/testing` to run a single rule without a config file.
`await runRuleOnDir(rule, dir, options)` returns the lint result. Pass raw options, just as
you would write them in a config. The helper applies the rule's schema once, including
defaults and transformations. If validation fails, the promise rejects with an
`XlinterConfigError` identifying the rule and failing option before the rule runs.

When migrating from 0.6 to 0.7, remove any manual `optionsSchema.parse` call. In 0.6 the
helper passed options directly to the rule. Preprocessing a timeout of 2 seconds into 2,000
milliseconds would now produce 2,000,000 milliseconds if the schema multiplies by 1,000 again.
The schema may also copy the object or strip undeclared keys.

In 0.7, `case.yaml` is a normal target in plain directories, including in subdirectories.
The optional fourth and fifth arguments are `include` and `exclude` patterns. For example,
`await runRuleOnDir(rule, dir, options, ["*.yaml"], ["case.yaml"])` checks YAML files
except those named `case.yaml`. To read fixture options and expectations and skip metadata
during discovery, use `runFixtureCase` as before.
