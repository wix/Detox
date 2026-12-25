# Releasing Detox

The [Release workflow](https://github.com/JenSoftNet/Detox/actions/workflows/release.yml) is the only supported npm publisher.
Repository admins start it manually on `master`.
Releases and snapshots publish `@jensoft-net/detox` with npm trusted publishing (GitHub OIDC); there is no npm token.
Native end-to-end CI is the `e2e on the m1max farm` job of `farm-e2e.yml`; see `nativeWorkflow` and `nativeJob` in `detox.cjs`.

The tooling is adapted from the React Native Navigation release workflow.
Detox-specific policy lives in `detox.cjs`, so the two copies can later be compared and shared.

## Flow

1. **Prepare** (Linux): checks that the actor is an admin, plans the version, and requires the farm e2e job to have passed on the exact source commit.
   The newest completed `farm-e2e.yml` run of that commit on `master` (push or manual) governs, and its farm job must have passed, not been skipped.
   A push whose tree equals the head of a pull request that passed the farm in the last 24 hours passes by reusing that run.
   Then it installs locked dependencies, sets the version in the root and `detox` manifests, refreshes the `<major>.x` docs snapshot (stable releases only), and runs lint and unit tests.
   It takes `Detox-ios-*.tbz` from that farm run, the files the e2e tests ran on, and builds the JS and type files.
   Finally, it creates a local release commit, packs the tarball, validates their contents, and uploads everything as one artifact.
   The tarball carries `dist/sbom.cdx.json`, a CycloneDX list of the third-party packages inlined into the bundle (name, version, license, lockfile resolution and checksum), derived from the esbuild metafiles.
   The same job scans those components with the npm advisory service and writes `release-evidence.json` into the artifact: package, tarball sha256 and sha512, components, advisory source and UTC time, advisories, result, commits and run URL.
   A scan that returns any advisory fails the job; a version bump is the fix.
   A fixed version younger than `npmMinimalAgeGate` is admitted by listing `name@version` (for example `ws@8.23.4`) under `npmPreapprovedPackages` in `.yarnrc.yml` and running `yarn up`.
   Each scan writes a table of components, versions, advisories and result to the job summary.
   A dry run stops after the gate (step 3).
2. **Attest** (`attestations: write`, `id-token: write`): signs `release-evidence.json` as the predicate of a GitHub artifact attestation, with the tarball digest as subject and the predicate type `https://github.com/JenSoftNet/Detox/release-evidence/v1`.
3. **Gate**: `scripts/release/publish-gate.cjs` checks that the tarball carries its component list, that the report is PASS and names no advisory, that its sha512 and sha256 are those of the tarball, that its components equal the list in the tarball, and that `gh attestation verify` accepts the attestation for this repository, this workflow and `refs/heads/master`.
   A report older than 24 hours makes the gate query the advisory service again; any advisory refuses.
   The gate job also runs `scripts/release/audit-lockfile.cjs` on the checked-out `yarn.lock`, so a resume scans the build tools again.
   The gate has no input, flag or variable that skips a check. Dry runs, publishes and resumes run it.
4. **Record**: pushes the release commit to `ci/update-version-<version>`.
5. **Publish** (`ubuntu-24.04`, `id-token: write`, operations `publish` and `resume` only): runs the gate again, then runs `npm stage publish <tarball> --ignore-scripts --access public --tag <tag> --provenance`.
   The version is staged with its final dist-tag, and it is not public. Approval makes it public under that tag.
6. **Check tarball**: runs the gate again, installs the tarball that was handed to npm with `--ignore-scripts` into an empty project, and checks that it brings exactly one package and the component list of the report.
   The job summary names the staged version and the approval procedure. The run is red when a check fails; then nothing is public.
7. **Approve** (maintainer, 2FA):
   1. Run `node scripts/release/verify-staged.cjs <stage-id>`. It downloads the staged bytes and checks them against the attested report.
   2. Run `npm stage approve <stage-id>`, or select **Approve** in the staged packages of the package page on npmjs.com.
8. **Complete** (scheduled, every 30 minutes, and `operation=complete`): the `detect` job lists the versions that are public on npm, whose publish run left the `release-<run>-<attempt>` and `evidence-<run>-<attempt>-<digest>` artifacts, and whose GitHub release has no `release-evidence.json`.
   The search covers the 50 newest completed `workflow_dispatch` runs of the Release workflow on `master`, publish runs created in the last 85 days (the artifacts are kept for 90 days), and the 10 newest versions among them. A version has no other age limit.
   `operation=complete` with `version` completes only that version, inside the same bounds.
   When there is none, the run ends after that one job.
   The `complete` job handles each version on its own. For each it takes the publish run attempt whose evidence digest equals the digest of the public tarball, compares the public tarball with the report and the registry, verifies the attestation, and runs `npm audit signatures` on an install.
   The job takes the native CI run from the manifest of that publish run attempt (`nativeCI`) and does not search for a run again; a manifest without that record uses the lookup of step 1.
   A difference fails the job with the version and the digests in the job summary.
   Then it tags the source commit with the bare version, creates a GitHub release with notes generated from conventional commits (`feat` and `fix` only, grouped by `ios`/`android` scope), and, for a stable release, opens the version PR labeled `release`, which carries the version and the docs snapshot. The PR body links the npm package, the source commit, the release notes, the farm e2e job and the release run.
   A prerelease gets no version PR: the step deletes its `ci/update-version-<version>` branch. The repository keeps the version of the last stable release or merged version PR.
   Last, it adds a "Release evidence" section to the notes and attaches `release-evidence.json` and `sbom.cdx.json` to the release. That asset marks the version as completed.
9. **Farm**: the highest completed version is deployed to the farm nodes by `farm-release.yml`. The farm skips a version that is older than the highest public release of any line (stable, `alpha`, `beta`, `rc`; the same set as `scripts/farm/pack-release.sh`; snapshots do not count). The line tag moves only for a version that is not older than the highest public version of its own line.
10. **Line tag** (`npm-release` environment, `id-token: write`): a prerelease published under `latest` moves the tag of its line (`alpha`, `rc` or `next`) to the new version. This is the last step and the only npm write after approval.

Snapshots skip steps 4 and 8 to 10: they get a `<base>-snapshot.gha.<run_id>` version and the `snapshot` dist-tag only. They are staged like releases and need the same approval.

`farm-release.yml` also runs by hand with a version. It never starts a node job unless a new public version exists. The farm e2e job also returns the nodes to the newest release (`scripts/farm/pack-release.sh`) after its tests, so a free farm never runs a branch build.

## One-time configuration

1. Create the GitHub environment `npm-release`, restricted to the `master` branch.
2. For `@jensoft-net/detox`, add an npm trusted publisher: organization `JenSoftNet`, repository `Detox`, workflow `release.yml`, environment `npm-release`, staged publish allowed.
   `npm trust github <package> --file release.yml --repo JenSoftNet/Detox --env npm-release --allow-stage-publish` (npm 11.15.0 or newer, 2FA).
   The configuration allows `npm stage publish` and no direct `npm publish`.
   For the line tag (step 10), tick **Allow npm dist-tag** for this configuration on npmjs.com.
3. Allow workflow-created pull requests, and make sure repository rules let GitHub Actions create `ci/update-version-*` branches and version tags.
4. Run a dry run and inspect its artifact.
   Then set the repository variable `RELEASE_PUBLISH_ENABLED=true`.
5. Publish a snapshot and check the version, provenance, and that `latest` did not move.
6. Restrict token publishing on npm.

## Start a release

Open **Actions → Release → Run workflow** on `master`:

| Input           | Meaning                                                           |
| --------------- | ----------------------------------------------------------------- |
| `operation`     | `dry-run` (default), `publish`, `resume`, or `complete`           |
| `kind`          | `release` or `snapshot`                                           |
| `version`       | Exact semver for releases; empty for snapshots                    |
| `npm_tag`       | `latest` for releases; `next`, `rc`, `alpha` for side lines        |
| `source_run_id` | Original publishing run ID, for resume only                       |

Examples: `version=20.52.0, npm_tag=latest`; `version=21.0.0-alpha.2, npm_tag=latest`; `kind=snapshot, npm_tag=snapshot`.
A release must be newer than npm `latest` and must not move its dist-tag backward.

Approve the staged version (step 7). The scheduled run then completes the release; `operation=complete` starts that run at once.
Review and merge the version PR afterwards.
GitHub does not start workflows for PRs created by `GITHUB_TOKEN`.
Merging the PR deploys the refreshed documentation through the Website workflow.

## Resume a partial release

Use **Re-run failed jobs** on the original run, or dispatch `operation=resume` with `source_run_id`.
**Re-run all jobs** builds a new tarball, and `npm stage publish` refuses a version that already exists.
Resume reuses the saved tarballs and their attestation, and runs the gate again. A package already on npm with the same integrity is skipped, and a conflicting one stops the run.
Never retry with a different version.
`E409` from `npm stage publish` means the version is already staged or public. A publish run fails on it. A resume run takes it as the staged version: list it with `npm stage list <package>`, check it with step 7, and approve it.
Artifacts are kept for 90 days.

## Validate changes to the release tooling

```sh
node --test scripts/release/*.test.cjs
```

To check changes to the release workflow or `.github/actions/build-release-packages`, run the Release workflow with `operation=dry-run` on `master`.
