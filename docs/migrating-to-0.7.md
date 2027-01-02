# Upgrading xlinter from 0.6 to 0.7

Install `xlinter@0.7.0` explicitly if your dependency range is `^0.6.0`. After upgrading,
run `npx xlinter validate-config` and then `npx xlinter . --format json`. Check findings,
notes and the files selected by `npx xlinter --list-targets`. Recheck any scripts that
select rules or lint only changed paths.

## Configuration and discovery

- **Engine versions.** Partial bounds used to fill missing components with zeros.
  Now `0.6` means the whole 0.6 series and `>0.6` starts at 0.7.0. Spell out all three
  components to keep a point comparison. Check that the effective `engine` range allows 0.7.0.
- **Symlinked entry configs.** Relative roots and exemption roots now resolve beside
  the entry link. In 0.6 they resolved beside its destination. To retain the old scope,
  pass the physical config to `--config` or adjust both sets of roots.
- **Layered rules.** A preceding `off` could hide an override without a definition.
  Define the instance with a `type` before overriding it. A later definition cannot
  supply a missing type retroactively.
- **Patterns.** A bad glob could go unnoticed until discovery. Configuration loading
  now rejects every uncompilable pattern left after merging, even on an empty root.
  Correct accumulated `ignore` entries. Replace a faulty inherited target or index
  scope list, or disable the rule entirely.
- **YAML aliases.** Cyclic rule options could reach rule code. Break recursive aliases
  in every config layer, including overridden options. Shared noncyclic aliases still work.
- **Editor schema.** Some invalid combinations used to pass editor validation. Supply
  a nonempty text check, specify `parse` with `forbidden-tokens.select`, and give a
  closed-world node table nonempty rows. Validate the consuming config to check inheritance.

## Rule results

- **File pairs.** Paths could silently skip checks or reach other directories. Use plain
  basenames and select directories via `targets`. Match spelling exactly and ensure
  symlinks resolve to regular files. Only a missing sibling counts as `absence`.
  A wrong spelling, bad link, directory or special file yields `mismatch` and can leave
  an unused exemption error. An inaccessible sibling yields `unobservable`. Restore
  access before deciding whether to delete the exemption.
- **Text assertions.** `nodes` and `node-table` previously converted containers into
  text, including comma-joined arrays. Only scalars now qualify. Use `containsElement`
  for membership, `eq` for structure or `$.items[*]` for per-element checks. For a required
  nonempty array also require `$.items[0]`. To cap its length at four, require
  `$.items[4]` to be absent. A set comparison alone ignores duplicates.
- **Assertion validation.** Empty or contradictory checks that previously loaded can
  now exit 2. Add a check to a bare assertion path, choose one of `required` and
  `absent`, and give scans a meaningful constraint such as `minCount: 1`.
- **Markdown indexes.** Relative paths now decode percent escapes once. Use `%20`
  for a space and `%2520` for the literal text `%20`. Encode literal filename
  characters `#` and `?` as `%23` and `%3F`.
- **YAML collections.** Ordered maps and sets could appear empty to structured token
  checks. They now expose pairs and members. Review newly reported tokens and update
  expected diagnostic text for these collections.
- **Nested YAML merges.** Mixing numeric or boolean keys with their quoted spellings
  could restore an older value when an override was inherited. The explicit override
  now survives. Quote keys consistently in both the anchor and the override.
- **Markdownlint.** Inline `extends` was ignored and now fails validation. Move inherited
  settings to a file. Nonempty `.json` files and parents now use JSON parsing. Remove
  comments, duplicate keys, trailing commas and any leading byte-order mark, or move
  YAML content to a `.yaml` file and update references.

## CLI and rule packs

- **Rule filters.** Only the last `--rules` used to apply. Lint now combines all
  occurrences and checks every listed ID. Remove unwanted earlier flags and disabled IDs.
- **Exemption audits.** A narrowed run could hide a failure in a rule invoked for
  an audit. Check its failure policy and inspect `notes` as well as `summary.exemptionErrors`.
  When a check cannot establish whether an exemption is still needed, the audit can now
  emit an advisory instead of an error. This includes file-specific `unobservable`
  findings from plugins. A warning alone can therefore exit 0. Use error severity
  for observations that must always fail CI.
- **Testing helpers.** `runRuleOnDir` now parses options once and includes `case.yaml`
  as an ordinary target. Remove manual schema parsing and pass raw options. Use
  `runFixtureCase` for fixture metadata or exclude `case.yaml` explicitly. Run
  `file-pairing` via the engine or testing helper so it can list directory entries.
