---
ruleId: forbidden-tokens
defaultSeverity: error
---

# forbidden-tokens

## Summary

Forbidden literal tokens must not appear in a file — with boundary semantics and an
allowed-forms pre-strip, so legitimate technical forms never trip the scan. Scans raw text by
default, or a selected structured subtree.

## Why

Naive substring scans over-fire (`status_code=` tripping a forbidden `code=`) and under-fire
(one allowed form on a line masking a real violation elsewhere on it). This rule checks the
character before (and optionally after) each hit, and strips *allowed* forms length-preservingly
before scanning, so offsets and line numbers stay exact.

## Options

| Option         | Type     | Default     | Description                                               |
| -------------- | -------- | ----------- | --------------------------------------------------------- |
| `tokens`       | `array`  | —           | Required (min 1). Literal substrings that must not occur. |
| `boundary`     | `enum`   | `word-left` | `word-left`, `word`, or `none` (see table below).         |
| `stripAllowed` | `array`  | `[]`        | Regexes; matches are masked before scanning.              |
| `parse`        | `enum`   | —           | Optional. Structured-scan format, used with `select`.     |
| `select`       | `string` | —           | Optional (requires `parse`). Subtree selector.            |

| Boundary    | A hit counts when                                                        |
| ----------- | ------------------------------------------------------------------------ |
| `word-left` | the char before the token is not `[A-Za-z0-9_]` (`status_code=` is safe) |
| `word`      | additionally the char after the token is not `[A-Za-z0-9_]`              |
| `none`      | always                                                                   |

With `parse` and `select`, each selected subtree is serialized deterministically and scanned
independently. `select: "$"` scans each whole parsed document. Findings point to the selected
node. Structured scans cover parsed values, which exclude comments and, with `parse: frontmatter`,
the Markdown body. A target that cannot be read or parsed yields a `parse-error` finding, and so does
a file without a frontmatter block under `parse: frontmatter`. YAML merge keys (`<<`) are applied, so
a token in a shared mapping is also reported at each selected node that merges it. See
[nodes](nodes.md#options).

`stripAllowed` matches the JSON serialization with keys and strings escaped. The scan applies
those masks to the decoded text and checks literal tokens and their boundaries there. A newline
stays a newline, so a token at the start of a line in a block scalar is found. A token that
contains `"` matches the parsed quote. The JSON report retains decoded characters in the excerpt,
and human-readable output escapes control characters.

Starting in 0.7.0, structured scans of `yaml`, `yaml-multi` and `frontmatter` include the
contents of YAML ordered maps and sets. An `!!omap` becomes an array of key-value pairs
and a `!!set` becomes an array of members, both in iteration order. For example,
`!!omap [a: acme, 2: !!set {z, b}]` becomes `[["a","acme"],[2,["z","b"]]]`.
The numeric key stays a number. [nodes](nodes.md) and [node-table](node-table.md)
also show these contents in diagnostics. The array representation leaves equality checks unchanged.

Earlier versions scanned both collections as `{}`. Previously missed tokens can now fail lint,
and matches on the literal `{}` can disappear. Review `stripAllowed` patterns for matches
they may gain or lose. For example, `'\["a","acme"\]'` masks the pair `["a","acme"]`
while leaving occurrences of `acme` outside that pair visible.

Raw-text scans include comments and the Markdown body. Setting `parse` without `select` keeps the
raw-text scan and emits an advisory note. Add `select: "$"` to scan the parsed documents, or remove
`parse` to keep the raw-text scan without the note.

## Examples

This `.xlinter.yaml` reserves the lowercase brand name for technical uses such as `acme.example`.

```yaml
version: 1
rules:
  brand-form:
    type: forbidden-tokens
    targets: { include: ["i18n/locales/*.json"] }
    tokens: [acme]
    boundary: word
    stripAllowed:
      - 'acme[-_/:.]'
```

`Try Acme today` passes because matching is case-sensitive. `acme.example` passes because
`stripAllowed` masks the prefix. The bare `acme` in `i18n/locales/en.json` triggers a `forbidden` finding.

```json
{"title": "Try acme today"}
```

```console
$ xlinter
i18n/locales/en.json:1: [error] local/brand-form — forbidden token "acme" found
    expected: no occurrence of "acme"  found: {"title": "Try acme today"}\n
    fix: Remove or rephrase the flagged occurrence; allowed forms belong in stripAllowed, not in prose.

FAIL: 1 error(s), 0 warning(s) across 1 rule instance(s)
```

The excerpt includes up to 20 characters on each side of the token. The JSON report also gives
the exact column (16 here). A UTF-8 byte order mark at the start of the file takes no column.

## Remediation

Remove or rephrase the flagged occurrence. If a *form* of the token is legitimately allowed,
add it to `stripAllowed` — do not weaken the boundary or delete the token.
