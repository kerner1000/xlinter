---
ruleId: first-heading
defaultSeverity: error
---

# first-heading

## Summary

Checks that the first level-one heading (`# ...`) of every matched markdown file matches a
configured pattern. A leading YAML frontmatter block is skipped before the scan, and a file with no
H1 at all is a violation in its own right.

## Why

The first H1 is a file's public name: it is what indexes, search results, and generated navigation
show. Tying it to a pattern — typically to the filename stem — guarantees that a file and its title
never disagree, so a reader landing from a link always sees the page they expected.

## Options

| Option    | Type     | Default | Description                                                  |
| --------- | -------- | ------- | ------------------------------------------------------------ |
| `pattern` | `string` | —       | Required. Regular expression the first H1 text must satisfy. |

Before compilation, every `${stem}` occurrence in the pattern is substituted with the
regex-escaped filename stem (the basename with its final extension removed), so
`^${stem}$` requires the H1 to equal the filename stem exactly — even when the stem contains regex
metacharacters. The pattern is not implicitly anchored; write `^...$` to match the whole heading.

Config validation checks the expanded regex using `stem` as the sample filename stem. The pattern
must compile with that sample and with the actual stems used at lint time. A file whose stem makes
the expanded regex fail to compile, such as `my-doc` inside a named group `(?<${stem}>...)`, gets an
`other` finding that names the stem, and the remaining files are still checked.

Scanning details:

- A leading UTF-8 BOM is stripped before scanning, and a leading frontmatter block (column-zero
  `---` closed by a column-zero `---` or `...`) is skipped; an unclosed leading `---` is treated as
  body content.
- The Markdown parser identifies backtick and tilde fenced code blocks. An unclosed fence ends with
  its containing block or the document. Fence markers inside HTML blocks are literal text.
- The first non-fenced line starting with `#` plus a space is taken as the H1. Its text drops an
  optional closing sequence and is then trimmed before matching. As in CommonMark, a closing
  sequence is a run of `#` that follows a space or tab, or forms the whole text, with only spaces
  or tabs after it. `# Title #` and `# Title ##` give `Title`, and `# #` gives an empty text.
  `# C#` keeps `C#`, and `# foo \#` keeps `foo \#`, because the text is not unescaped.
- If a lower-level heading (`##` through `######`) appears outside a fenced code block before any
  H1, the scan stops and the file is reported as having no first-level heading.

## Examples

A minimal `.xlinter.yaml` instance requiring each rule doc's title to equal its filename stem:

```yaml
version: 1
rules:
  rule-doc-title:
    type: first-heading
    targets: { include: ["docs/rules/*.md"], exclude: ["docs/rules/README.md"] }
    pattern: '^${stem}$'
```

A violating input — `docs/rules/file-name.md` starts with:

```markdown
# File name rule
```

The rule reports a `mismatch` finding at the heading's line (or an `absence` finding at line 1 when
no H1 exists at all):

```console
$ xlinter
docs/rules/file-name.md:1: [error] local/rule-doc-title — first heading "File name rule" does not match the required pattern
    expected: ^file-name$  found: File name rule
    fix: Add or fix the file's first `# ` heading to match the required pattern.

FAIL: 1 error(s), 0 warning(s) across 1 rule instance(s)
```

## Remediation

Add or fix the file's first level-one heading so it matches the required pattern — with the common
`^${stem}$` policy, make the H1 exactly the filename stem, or rename the file so the stem matches
the intended title. Ensure the H1 is the first heading in the body: move any `##`+ sections below
it.
