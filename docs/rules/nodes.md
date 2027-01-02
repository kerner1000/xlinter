---
ruleId: nodes
defaultSeverity: error
---

# nodes

## Summary

Parses each matched file as a structured document (YAML, multi-document YAML, JSON, or markdown
frontmatter), selects nodes with a JSONPath-style selector, and runs scalar assertions against each
selected node. It is the general-purpose "this field must look like that" rule for configuration
and metadata files.

## Why

Structured files carry contracts — a `package.json` license, a frontmatter key, a required field on
every list entry — that plain-text linting cannot see. Asserting on parsed nodes checks the actual
value at an actual path, yields findings located at the offending line, and keeps the invariant
robust against reformatting, reordering, and quoting changes.

## Options

| Option         | Type      | Default | Description                                                          |
| -------------- | --------- | ------- | -------------------------------------------------------------------- |
| `parse`        | `enum`    | —       | Required. `yaml`, `yaml-multi`, `json`, or `frontmatter`.            |
| `decode`       | `object`  | —       | Check a document carried as a string inside the file (see below).    |
| `select`       | `string`  | —       | Required. Selector for the nodes each assertion runs against.        |
| `requireMatch` | `boolean` | `false` | Report an `absence` finding when `select` matches no node in a file. |
| `assert`       | `array`   | —       | Required (min 1). Assertions, each applied to every selected node.   |
| `order`        | `array`   | `[]`    | Document-order constraints: `{before, after}` selector pairs.        |

Each entry of `assert` needs a node-relative `path` (`$` re-roots at the selected node) and
at least one of the options below. A path alone is a config error (exit 2). To require a field,
write `{ path: "$.name", required: true }`. To check a value only when present, use a check
such as `{ path: "$.name", eq: "example" }`. If both `required` and `absent` are true, remove
one of them before running lint.

| Assertion         | Type      | Fires when                                             | Finding kind |
| ----------------- | --------- | ------------------------------------------------------ | ------------ |
| `required`        | `boolean` | `true` and no value exists at `path`                   | `absence`    |
| `absent`          | `boolean` | `true` and any value exists at `path`                  | `forbidden`  |
| `eq`              | any       | the value is not deep-equal to the given value         | `mismatch`   |
| `regex`           | `string`  | the stringified value does not match the regex         | `mismatch`   |
| `enum`            | `array`   | the value is deep-equal to none of the entries         | `mismatch`   |
| `contains`        | `string`  | the stringified value lacks the substring              | `mismatch`   |
| `notContains`     | `string`  | the stringified value contains the substring           | `forbidden`  |
| `notMatch`        | `string`  | the stringified value matches the regex                | `forbidden`  |
| `containsCount`   | `object`  | `substring` occurs a number of times other than `eq`   | `mismatch`   |
| `containsElement` | any       | the value is not an array holding a deep-equal element | `absence`    |
| `scan`            | `object`  | extraction-based checks fail (see below)               | varies       |

For unsupported inputs, even a negative check reports a `mismatch`. See [Text assertions](#text-assertions).

Evaluation notes:

- Selectors use the owned JSONPath subset: `$` (root), `.name` / `['name']` (named child),
  `[0]` (index; negative counts from the end), `[*]` / `.*` (wildcard), and filters
  `[?@.field]`, `[?@.field == 'value']`, `[?@.a != 3]`, conjoined with `&&` (`@.a` or `@.a.b`
  paths, number or quoted-string literals only). Recursive descent (`..`), slices, and unions
  are reserved and rejected as config errors.
- Quoted names and literals have no escapes, and a backslash inside quotes is a config error. Write
  a name that contains `'` in double quotes (`$["it's"]`) and one that contains `"` in single
  quotes. A key that contains a backslash or both quote characters cannot be selected by name.
  Indexes and filter numbers have no leading zero: `[01]`, `[-0]` and `== 01` are config errors.
- YAML merge keys (`<<`) are applied in every format except `json`, so a selector sees the
  merged mapping: with `web: { <<: *defaults, image: nginx }`, `$.web.restart` finds the value
  from `defaults`. A mapping's own keys win over merged ones, and an earlier merge source wins over
  a later one. The merge key itself is not a node, so `$.web['<<']` matches nothing; select
  the merged fields instead. A quoted `"<<"`, and `<<` in JSON, is an ordinary key. Other scalars
  still follow YAML 1.2: `yes` stays a string. Findings on merged values carry the line of the alias
  that merges them, or their own line when the merged mapping is written inline.
- A merge key is a `parse-error` when its value is not a mapping or a list of mappings, when it
  uses an alias with no anchor before it, when it merges a mapping that contains it, or when
  nested merges expand to more than 100,000 in one document.
- A single UTF-8 byte order mark at the start of a file is accepted by every format except `json`,
  where the file is a `parse-error`. It takes no column in findings or in YAML error messages. This
  covers only the first character of the file. A mark elsewhere, including at the start of a string
  read with `decode`, takes a column and can make the YAML invalid.
- `scan` requires `extract`, a regex applied globally to each supported value matched by the assertion's
  `path`. `each` and `first` accept `eq`, `regex`, `enum`, `contains` and `notContains`. They
  compare the extracted text, so `eq` and the entries of `enum` must be strings.
- For each selected node, `scan` collects extractions across supported values matched by the assertion's
  `path`. It keeps each regex match in full by default (`group: 0`). If the chosen capture group
  did not participate in a match, `scan` skips that match. It yields no extraction and does
  not count toward `minCount`. An empty capture counts as one extraction unless you use `split`.
- With `split`, `scan` splits each capture on the delimiter, trims each piece and discards empty
  pieces. For example, splitting `a, , b` on a comma yields two extractions, `a` and `b`.
- `first` checks the first extraction in the collection and `each` checks every extraction.
  Either requires at least one extraction unless `allowEmpty: true`. An explicit `minCount`
  overrides that minimum. `setEq` compares the set of distinct extractions with the expected set.
  An empty collection fails a non-empty `setEq` expectation.
- A scan with only `extract` or with just `extract` and `minCount: 0` is a config error.
  Use `minCount: 1` to require an extraction, `setEq: []` to forbid all extractions, or put a check
  inside `each` or `first`. Empty `each` and `first` objects still imply a minimum of one.
  If you lift that minimum, the scan needs a check inside either object or a `setEq`.
- `order` entries are evaluated against the document root of each file: every node matched by
  `before` must precede every node matched by `after` in document order. Either selector
  matching nothing is an `absence` finding.
- Document order is the order in which nodes are written in the file. Mapping keys compare by
  position, not by name, and integer-like keys stay where they are written. Sequence items compare
  by index. With `parse: yaml-multi`, an earlier document precedes a later one. Documents decoded
  from several carriers follow the order of their carriers. Because every match of `before` must
  precede every match of `after` across the whole file, a constraint whose two selectors both match
  in every document fails once a `yaml-multi` file has two or more documents (or `decode.path`
  matches two or more carriers); a per-document check needs one document per file. A node precedes
  its own descendants. Content reached through an alias is ordered where the alias is written and
  keeps the order written at the anchor: with `copy: *defaults` written after `defaults: &defaults`,
  every node under `$.copy` follows every node under `$.defaults`. Findings on such content carry
  the alias's line, so a violation between two nodes under one alias names that line for both:
  reorder them at the anchor. Content decoded from a literal block reached through an alias is the
  exception: its findings keep the lines where the anchor writes it, which are not where it is
  ordered, so order violations name such nodes without a line.
- A matched node with no place of its own in the source cannot be ordered and produces an
  `other` finding. Such nodes are keys merged in by a `<<` key and everything under them, nodes
  under a key that is a collection or a YAML 1.1 timestamp or binary value, and the content of a
  decoded document whose carrier is one of these nodes. When the winning merge source can be
  identified, findings carry the line of the first alias on the way to that source, or the node's
  own line for an inline source with no alias. Findings under a merged key can have no line if a
  key's spelling depends on an alias to a collection that is still being built.
- With `parse: yaml-multi`, `select` runs across all documents in the file.
- A `!=` filter such as `[?@.env != 'prod']` also selects a node that has no `env` field.
- A failing `required` or `absent` check skips the remaining checks of that assertion.
  Otherwise, `eq`, `regex`, `enum`, `contains`, `notContains`, `notMatch`, `containsCount` and
  `containsElement` each run against every value matched by `path`.
- Integers beyond 9007199254740991 (2^53 - 1) in magnitude may be rounded, in target files and in the
  config, so different integers can compare equal. This also applies to number literals in selector
  filters. For such an id, write it as a quoted string on both sides: in the target file and in the
  config.
- `containsCount` counts non-overlapping occurrences in the stringified value. For example,
  `aa` occurs once in `aaa` and twice in `aaaa`.
- A file that cannot be read or parsed, such as a dangling symlink or a YAML alias without an
  anchor, produces a `parse-error` finding, always at error severity. Other files are still checked.
- With `parse: frontmatter`, a file without a frontmatter block is also a `parse-error`, even when
  `requireMatch` is `false`. Exclude such files with the instance's `targets`.
- When `requireMatch` is `false`, `select` matching nothing in a parsed file is not a finding. The
  file's `order` constraints are still checked.
- `containsElement` compares whole elements. `contains` reads a string, never an array, and matches
  substrings, so it accepts `…ip=203.0.113.771` where `…ip=203.0.113.77` is expected.
  Object key order does not affect `eq`, `enum`, or `containsElement`; array order and scalar
  types remain significant.

## Text assertions

`regex`, `contains`, `notContains`, `notMatch`, `containsCount` and `scan` accept strings, numbers, booleans and
`null` only. A string is read unchanged. The others use JavaScript `String()` (`1.0` becomes `1`, `null` becomes
`null`). A finding can show the original value as JSON even when the check uses this string.

Every array is unsupported, even a flat or empty one, like mappings, cyclic containers and tagged objects. Joining
would lose element boundaries: `["a,b", "c"]` and `["a", "b,c"]` would both read `a,b,c`. Use `containsElement` for
membership, `eq` for structural equality, or select `$.items[*]` to check each value. A `scan` collects extractions
across those values. To search a subtree, use structured [forbidden-tokens](forbidden-tokens.md).

Each unsupported value produces one `mismatch` per assertion, even with multiple text checks. `eq`, `enum` and
`containsElement` still compare structured values independently. With mixed input, `scan` applies all its checks to
the supported values in selection order. If every selected value is unsupported, it reports only the input mismatches.
A path matching nothing still gives an empty collection for `scan` unless a failed presence check stops the assertion.

### Migrating from 0.6

- An array used to be read as its elements joined by commas, and now fails every text check. Check each element
  instead. For a required nonempty array, add an index check, because a wildcard also visits mapping values:

  ```yaml
  assert:
    - { path: "$.items[0]", required: true }
    - { path: "$.items[*]", scan: { extract: '.+', setEq: [a, b, c, d] } }
  ```

  Omit the index check where an empty array is allowed. `setEq` ignores repeats, so a four-item limit also needs
  `{ path: "$.items[4]", absent: true }`. Keep any existing element and length checks.
- A mapping used to match as `[object Object]`, so `notContains: secret` could miss a nested value. Select
  `$.env.TOKEN` instead of `$.env`. For arrays of mappings and nested arrays, select `$.items[*].name` or
  `$.groups[*][*]`. For cyclic containers, select a scalar outside the cycle.
- For YAML `!!set` and `!!omap`, use a plain list of scalars and check its elements. For `!!timestamp` and `!!binary`,
  supply untagged quoted text in the intended format. Checks previously used local time or decoded bytes.
- A `scan` that used to report an exemptible `absence` can now report a `mismatch`. Correct the selector and remove
  any exemption that no longer suppresses an absence. An unused exemption fails the audit.
- A `toString` key could cause a rule-wide error. The mismatch now follows the offending file and configured severity,
  so a narrowed run or a warning-level rule can pass. Use `severity: error` and the full scope for a repository-wide
  gate.

## Embedded documents (`decode`)

Some configuration is carried as a *string* inside structured configuration — a Helm
`valuesContent` block, an embedded policy, a serialized manifest. Text matching over that string
cannot bind a value to the key that owns it, which is the whole failure mode this rule type
exists to prevent. `decode` parses the string and re-roots the rule on the resulting document, so
the entire assertion vocabulary applies to it unchanged.

| Field      | Type      | Default | Description                                                                               |
| ---------- | --------- | ------- | ----------------------------------------------------------------------------------------- |
| `path`     | `string`  | —       | Required. Selector for the string node(s), against the outer file.                        |
| `as`       | `enum`    | —       | Required. `yaml`. Never defaulted, so it still reads correctly if more formats are added. |
| `required` | `boolean` | `true`  | When `false`, a file without the path is simply not covered.                              |

```yaml
rules:
  traefik-host-ports:
    type: nodes
    targets: { include: ["clusters/prod/traefik-config.yaml"] }
    parse: yaml
    decode: { path: "$.spec.valuesContent", as: yaml }
    select: "$"
    assert:
      - { path: "$.ports.web.hostPort", eq: 80, required: true }
      - { path: "$.ports.websecure.hostPort", eq: 443, required: true }
```

Notes:

- The lens is applied **before** `select`, so `select` addresses nodes inside the embedded
  document. In [node-table](node-table.md) this is what lets rows be selected from it.
- `decode.required` defaults to `true`. If `decode.path` matches nothing, the rule reports an
  `absence`. Add a string containing YAML to the outer document or correct the path.
- A carrier that is not a string is a `mismatch`. Put the YAML in a string, such as a literal
  block scalar, or point `decode.path` to the intended string.
- Embedded content that does not parse is a `parse-error` on the containing file, always at error
  severity even for a warning-level rule. None of these findings aborts the run.
- Findings inside an embedded document carry `embeddedIn` (the outer path of the carrier) while
  `docPath` stays relative to the embedded document. There it works as a selector, unless a key on
  the path contains a backslash or both quote characters.
- Positions map exactly for literal block scalars, including explicit indentation indicators
  such as `|2-`, CRLF line endings, and blocks in `parse: frontmatter` content. Folded (`>`) and
  quoted scalars re-wrap or unescape their source, so inner line N is not outer line N + k: those
  degrade to the carrier's own position and emit an advisory note saying so. A literal block reached
  through an alias or a `<<` merge key maps to the lines where the block is written when its source
  can be identified. A literal block also degrades, and the note names the reason, when a key on its
  path is a collection, timestamp or binary value, when a merge supplies it ambiguously, when it
  contains a carriage return that does not end a CRLF line break, or when it is empty.

## Examples

A minimal `.xlinter.yaml` instance asserting on markdown frontmatter:

```yaml
version: 1
rules:
  doc-frontmatter:
    type: nodes
    targets: { include: ["docs/rules/*.md"], exclude: ["docs/rules/README.md"] }
    parse: frontmatter
    select: "$"
    requireMatch: true
    assert:
      - path: "$.ruleId"
        required: true
        regex: '^[a-z0-9-]+$'
      - path: "$.defaultSeverity"
        required: true
        enum: [error, warn, note]
```

A violating input — `docs/rules/nodes.md` has frontmatter that misspells the key:

```markdown
---
ruleID: nodes
defaultSeverity: error
---
```

The rule reports an `absence` finding for the missing required value:

```console
$ xlinter
docs/rules/nodes.md:2: [error] local/doc-frontmatter — required value $.ruleId is missing at $
    expected: $.ruleId  found: missing
    fix: Set the named field on the named node to a value satisfying the assertion.

FAIL: 1 error(s), 0 warning(s) across 1 rule instance(s)
```

## Remediation

When `requireMatch` reports an empty selection, add a matching node or correct `select`.
When an order selector matches nothing, add the missing node or correct `before` or `after`
so both selectors match at least one node.

Set the named field on the named node to a value satisfying the assertion — the finding's
`expected`/`found` pair states the exact gap, and its locator carries the document path (and line,
when the parser can supply one) of the offending node.

For `absent: true`, remove the field. For `notContains` or `notMatch`, change the value to remove
the forbidden substring or avoid the pattern. If a `scan` extraction fails `notContains`, edit
the source text to remove the forbidden substring from that extraction. Keep a required field
in place: deleting it produces an `absence` finding.

For an order violation, move the `before` node above the `after` node, or correct the constraint.
For an `other` finding from an order constraint, write the merged or keyed content at its own place
in the file, or change the constraint so it does not select unorderable nodes.
For `parse-error` findings, check the reported cause. Fix invalid syntax or reduce excessive
nesting before rerunning the assertions.
