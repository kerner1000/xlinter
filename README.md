# xlinter

An **agent-first repository-policy linter**: it checks the *structure* of a repository — file
naming, required pairings, document frontmatter, index completeness, structured-file invariants —
rather than the code inside it. Its home niche is the **agent workspace**: repositories that carry
`AGENTS.md`/`CLAUDE.md` instruction files, skills, and machine-readable policy that today nothing
lints.

xlinter orchestrates established linters instead of reimplementing them (markdownlint ships as the
first adapter) and adds the repository-policy layer they don't model.

## Why another linter

- Repository-*policy* linting has no maintained incumbent (Repolinter is archived).
- Agent workspaces have real, checkable invariants — instruction files that must pair, budgets
  that must hold, docs that must stay indexed — currently enforced by ad-hoc shell.
- Agents are first-class users: stable rule IDs, machine-readable JSON output, per-finding
  remediation text, a published config JSON Schema, and one doc page per rule that
  `xlinter explain <rule>` prints.

## Install / run

```bash
npm install -D xlinter
npx xlinter .
```

Requires Node >= 22.

Upgrading from 0.6? See the [0.7 migration guide](docs/migrating-to-0.7.md).

Paths narrow the report to findings in those files or directories. Rules still read their whole
configured scope, so an index or a cross-file relation sees the files it needs. A rule instance
whose targets all lie outside the paths reports `n/a` unless it crashes or lacks a required
capability while checking an [exemption](docs/config-and-cli.md#exemptions). A path that does
not exist is a usage error (exit `2`). xlinter does not expand globs.

To lint changed files except deletions, save this as a Bash script and run it from the repository
root. Git separates paths with NUL bytes, so spaces, glob characters and newlines stay in the
same argument. The extra NUL marks a successful diff. If Git fails, the script returns its error
without running xlinter. If the list is empty, xlinter runs on the full configured scope.

```bash
set -o pipefail
paths=()
{ git diff -z --name-only --diff-filter=d origin/main... && printf '\0'; } |
  while IFS= read -r -d '' path; do
    if [[ -z $path ]]; then
      npx xlinter -- "${paths[@]}"
      exit "$?"
    fi
    paths+=("$path")
  done
```

A narrowed run does not replace a full one. A finding a change causes in a file it did not touch,
such as an index row removed for an existing page, is reported on that file, so only a run that
includes it reports it.

## Configuration

`.xlinter.yaml` at the repository root. Rule *types* are engine code; your config instantiates
them as named rule *instances*:

```yaml
version: 1
namespace: myrepo
rules:
  adr-frontmatter:
    type: nodes
    targets: { include: ["docs/decisions/*.md"] }
    parse: frontmatter
    select: "$"
    assert:
      - path: "$.status"
        required: true
        enum: [Proposed, Accepted, Rejected]
  agent-files:
    type: file-pairing
    left: AGENTS.md
    right: CLAUDE.md
adapters:
  markdownlint:
    config: .markdownlint.yaml
```

The schema checks each config file on its own. A typed built-in rule that supplies any options
must supply a complete option set, even if a later layer replaces it or disables the rule. A
control-only entry can omit options when inheritance is possible through `extends` or mixed bare
and qualified rule names in one file. The linter checks the effective options after merging.

In a file with no `extends` whose rule names are all bare or all qualified, the schema also checks
three option rules that span keys: `text` needs a non-empty `require`, `forbid`, `requireMatch` or
`forbidMatch`, `forbidden-tokens` needs `parse` with `select`, and `node-table` needs non-empty
`rows` with `closedWorld: true`. It flags such an entry even if a later layer replaces, completes
or disables it. In any other file, only `xlinter validate-config` reports these three.

See the [configuration and CLI reference](docs/config-and-cli.md) for all config keys, preset
layering, exemptions, command-line flags, and rule-pack authoring.

## Rule types

| type | invariant |
| --- | --- |
| `file-name` | basenames match a pattern, with an allow-list |
| `file-pairing` | sibling files must co-exist (e.g. `AGENTS.md` ⇄ `CLAUDE.md`) |
| `first-heading` | first H1 matches a pattern (`${stem}` substitution) |
| `index-completeness` | an index file and its directory stay bidirectionally complete |
| `nodes` | structured-file assertions over YAML / JSON / frontmatter via JSONPath selection |
| `node-table` | a keyed expectation table: every value bound to the node that owns the key |
| `cross-file` | a value in one file must relate to a value in another |
| `forbidden-tokens` | tokens that must not appear, with boundary semantics |
| `text` | literal and per-line pattern containment over plain text |

`nodes` and `node-table` can `decode` a document carried as a *string* inside a file — a Helm
`valuesContent` block, an embedded policy — and check the parsed inner document, with inner
findings reported at their real line in the outer file.

Plus the `markdownlint` adapter (exact-pinned upstream, config passthrough, findings normalized
into xlinter's output with severity overrides per upstream rule).

## Agent-first surface

- `xlinter --format json` — versioned envelope, config errors included.
- `xlinter explain <ruleId>` — the rule's doc page, offline.
- `xlinter rules` / `xlinter validate-config` — discovery and self-validation for config authors.
- Exit codes: `0` clean, `1` findings, `2` config or usage error, `3` internal error.
- Every finding: stable `ruleId` + `ruleType`, `kind`, locator (file/line/docPath), and a
  remediation sentence an agent can act on, plus `expected` / `found` when the rule supplies them.
- An audited exemption that suppressed nothing is an error. If a failed check leaves its
  effect uncertain, xlinter adds a note. Keep the entry and rerun after repairing the check.

## Status

Early. The engine, nine rule types, embedded-document decoding, the markdownlint adapter, and the
fixture harness are real and dogfooded on this repository (see [.xlinter.yaml](.xlinter.yaml)).
Planned: agent-workspace rule library, MCP server mode, GitHub Action packaging, SARIF.

## License

Apache-2.0.
