# xlinter — agent brief

Public npm package (`xlinter`), Apache-2.0. TypeScript, ESM-only, Node >= 22, strict tsconfig
(`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`). Plain `tsc` build to `dist/`, vitest
for tests, zod 4 for config validation, `yaml` for parsing, `markdownlint` exact-pinned.

## Invariants

- **The engine contains zero consumer-specific policy.** Policy lives in consumer configs and
  preset packages. If a change encodes one user's convention into engine code, it is wrong.
- **Public compatibility** covers rule type IDs, config keys and semantics, finding fields, JSON
  output (including `schemaVersion`), exit codes (0 clean / 1 findings / 2 config or usage error /
  3 internal), and public plugin and testing APIs. Incompatible changes require the next minor
  before 1.0 and a major bump from 1.0 onward. Keep patches compatible and document
  [migrations](RELEASING.md#compatibility-and-migrations).
- **Fixture-first**: every rule type ships `fixtures/valid/**` and `fixtures/invalid/**` cases;
  `test/fixtures.test.ts` fails any registered rule missing either kind. New rule = new fixtures
  in the same change.
- **One doc page per rule** under `docs/rules/<type>.md`; `xlinter rules --check-docs` and the
  dogfood config enforce presence, naming, frontmatter, and index membership.
- **Fixtures and doc examples use generic names** (`acme`, `example-app`) and documentation
  addresses (`example.com`, RFC 5737), never names taken from a consumer's repository.
- **Findings carry remediation**: `report()` without an actionable message or the rule's default
  remediation is a defect, not a style issue.
- `process.exit` only in `src/cli/main.ts`; the engine is a pure library (`lintProject`).

## Working here

- Build: `npm run build` (empties `dist/` first, because `tsc` keeps output whose source is gone).
  Tests: `npm test`. Self-lint: `npm run lint:self` (must stay clean). Run `npm run verify`
  on Node 22.12+ or 24. CI also tests the installed tarball on Node 22.0.0.
- Regenerate the published config schema after changing config or rule option schemas:
  `npm run schema` (CI fails on a stale `schema/xlinter-config.schema.json`).
- Selector grammar is deliberately small: `$`, `.name`, `['name']`, `[index]`, `[*]`, and the
  RFC 9535 filter subset `[?@.field]` / `[?@.field == 'lit']` / `!=` / `&&` (max two path
  members, number or quoted-string literals). Recursive descent, slices, unions, `||`,
  ordering comparisons, and functions are reserved or rejected with explicit errors — do not
  "helpfully" extend the grammar ad hoc.
- Conventional Commits.

## Releasing

A published version number can never be reused. A release comes from the tag-triggered workflow
`.github/workflows/release.yml`, never from a checkout; the one exception is the fallback in
[RELEASING.md](RELEASING.md) for when the workflow cannot run. Read that file before releasing, or
before changing `release.yml`, the publish gate or packaging.

Intentional packaging or lifecycle changes must update `.xlinter.yaml` in the same PR.
