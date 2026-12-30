# Releasing

A published version number can never be reused, so a release comes from a workflow and not from a
checkout. Pushing tag `v<version>` runs `.github/workflows/release.yml`, which stages the package on npm
through trusted publishing, with no long-lived token. Nothing is public until a maintainer approves it
with 2FA, and the published version carries a provenance attestation naming the commit.

## Compatibility and migrations

Before choosing a version, compare the proposed release commit with the previous release tag.
Check rule type IDs, config keys and their meaning, finding fields, JSON output (including
`schemaVersion`), exit codes and the public plugin and testing APIs. Even a bug fix can change
which files get linted, reject previously valid input or make a failing check pass.

Confirm that a patch preserves compatibility. An incompatible change requires the next minor
version before 1.0 and a major bump from 1.0 onward.

Keep `v0.6.0` at `c9994df`. Compatible fixes can ship in 0.6.x. The incompatible changes planned in
[#328](https://github.com/kerner1000/xlinter/issues/328) target 0.7.0.

Write migration notes for each incompatible change in the actual release diff. Identify affected
configurations or callers, describe the old and new behavior, and give concrete steps to migrate.

For example, if the release includes [#247](https://github.com/kerner1000/xlinter/pull/247),
check YAML targets that mix numeric or boolean keys with their string spellings across nested
merges. In [#237](https://github.com/kerner1000/xlinter/issues/237), `mid` inherits `80: old`
and overrides it with `"80": new`. When `top` merges `mid`, 0.6.0 reads `old` at `$.top['80']`.
The change preserves the explicit override, so the rule sees `new`. Use the same key
spelling in the anchor and override (for example, `"80"` in both) and recheck assertions on
the inherited value.

## Release workflow

The `build` job runs `npm run prepublishOnly`. `scripts/check-publish-source.mjs` refuses anything but a
checkout with no local changes at the commit tag `v<version>` names, with that commit on `main`, both in
the repository `repository.url` declares. `npm run verify` then rebuilds `dist/` from empty and runs the
test suite, self-lint, docs and schema checks. The source check runs again. Only the `publish` job can
get an OIDC token for npm. It stages the tarball that `build` packed. npm runs no scripts for a tarball.
The `release-workflow` self-lint rule pins that split because CI never runs this workflow.

The `package-contract` self-lint rule requires the package identity, license, module type, Node minimum,
repository URL, and release-gate scripts. It pins the exact `files` array; the packlist test separately
checks what npm actually packs. It forbids `prepack`, `prepare`, `postpack`, `publish`, and `postpublish`,
which run after `prepublishOnly`'s final source check. Intentional packaging or lifecycle changes must
update `.xlinter.yaml` in the same PR. Version and descriptive metadata remain free to change.

The trusted publisher on npmjs.com names `kerner1000/xlinter` and `release.yml`, with no environment, and
allows `npm stage publish` only. Renaming the workflow file stops releases until the publisher is
recreated. A new publisher expires unless its first publish succeeds within 2 days.

1. Merge the version bump to `main` and wait for CI. The Node 22 job also installs and tests the tarball
   on Node 22.0.0. This compatibility check runs only in CI, outside `prepublishOnly`.
2. Tag the version bump as it landed on `main`. Rebase and merge gives a pull request's commits new SHAs,
   so the pull request's head is not on `main` and `build` refuses it. Find the bump in the log, check
   that it is on `main` (exit 0) and declares the version, then push the tag:

   ```bash
   git fetch origin main
   git log --oneline -5 origin/main
   git merge-base --is-ancestor <sha> origin/main
   git show <sha>:package.json | jq -r .version
   git push origin <sha>:refs/tags/v<version>
   ```

3. Wait for the `release` workflow. If `build` refuses the source, nothing reached npm. Delete a wrong tag
   with `git push origin :refs/tags/v<version>` and tag the right commit. A local copy of the deleted tag
   stays until `git fetch --force origin refs/tags/v<version>:refs/tags/v<version>` replaces it, because
   `git fetch` does not move an existing tag. If `publish` fails with
   `ENEEDAUTH`, npm got no OIDC token and nothing reached npm: check the trusted publisher on npmjs.com,
   then rerun only that job with `gh run rerun <run-id> --failed`. It reuses the tarball `build` packed,
   which is kept for 7 days.
4. Run `npm stage list xlinter`, then `npm stage download <stage-id>` and check what it would ship. If
   `download` returns `E401`, find the successful `publish` job whose log matches both the staged ID
   and version. Download the `package` artifact from that run. Compare the `.tgz` file's SHA-1 with
   the `shasum` in that job's log, then inspect the tarball. If any of these checks cannot be completed
   or fails, stop before approving.
5. Run `npm stage approve <stage-id>`, or `npm stage reject <stage-id>` if it is wrong. Approval asks for a
   browser login with 2FA, and `E409` "automated review hasn't finished" means retry in a few minutes.
   Every staged version carries tag `latest` and approving it moves `latest`, so approve in version order.
6. Check that the provenance names the tag and commit. The registry can take a few minutes to show the
   new version.

   ```bash
   curl -fsS https://registry.npmjs.org/-/npm/v1/attestations/xlinter@<version> \
     | jq -r '.attestations[] | select(.predicateType == "https://slsa.dev/provenance/v1")
       | .bundle.dsseEnvelope.payload | @base64d | fromjson | .predicate.buildDefinition
       | [.externalParameters.workflow.ref, .resolvedDependencies[0].digest.gitCommit] | @tsv'
   ```

Only `main` can be released; a maintenance branch would need a change to the gate. The workflow's tag
filter does not match pre-release versions.

If the workflow cannot run, publish from a fresh detached worktree of the tag: `npm ci`, then
`npm publish --dry-run`, whose output must include the `publish source OK` line twice, then `npm publish`,
which prompts for 2FA and produces no attestation. `prepublishOnly` applies the same gate there, and it
does not look at `node_modules`, which is why this starts with `npm ci`.

The gate does not compare the version with what the commit contains. A breaking change needs its version
bump before any tag, and an older commit on `main` can still be tagged with the version it declares.

The gate catches mistakes rather than deliberate bypasses. `--ignore-scripts`, `ignore-scripts=true` in an
npm config, and publishing a prebuilt tarball all skip it locally without any message, so do not publish
that way. Check `npm config get ignore-scripts` if the dry run does not show the `publish source OK` line.
Local Git config such as `core.worktree` or `url.*.insteadOf` can mislead it.
