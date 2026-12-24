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
   A dry run stops here.
   After the install step it also runs `node scripts/release/audit-bundled.cjs`: it fails when a package bundled into the tarball has an advisory of severity high or critical, and a version bump is the fix.
   A fixed version younger than `npmMinimalAgeGate` is admitted by listing `name@version` (for example `ws@8.23.4`) under `npmPreapprovedPackages` in `.yarnrc.yml` and running `yarn up`.
2. **Record**: pushes the release commit to `ci/update-version-<version>`.
3. **Publish** (`ubuntu-24.04`, `id-token: write`): publishes the saved tarballs in order, without installing or rebuilding anything.
   npm scans each new version before exposing it, so the job polls the registry (up to 30 minutes per package) until the version is visible.
   A prerelease published under `latest` also moves the tag of its line (`alpha`, `rc` or `next`), so that tag never points at an older build.
4. **Finalize**: verifies registry integrity, tags the source commit with the bare version, creates a GitHub release with notes generated from conventional commits (`feat` and `fix` only, grouped by `ios`/`android` scope), and, for a stable release, opens the version PR labeled `release`, which carries the version and the docs snapshot. The PR body links the npm package, the source commit, the release notes, the farm e2e job and the release run.
   A prerelease gets no version PR: the finalize step deletes its `ci/update-version-<version>` branch. The repository keeps the version of the last stable release or merged version PR.

Snapshots skip steps 2 and 4: they get a `<base>-snapshot.gha.<run_id>` version and the `snapshot` dist-tag only.

After a publish of a release, `farm-release.yml` deploys the published tarball to the farm nodes. The farm e2e job also returns the nodes to the newest release (`scripts/farm/pack-release.sh`) after its tests, so a free farm never runs a branch build.

## One-time configuration

1. Create the GitHub environment `npm-release`, restricted to the `master` branch.
2. For `@jensoft-net/detox`, add an npm trusted publisher: organization `JenSoftNet`, repository `Detox`, workflow `release.yml`, environment `npm-release`, direct `npm publish` allowed.
   From the CLI that needs an npm with `--allow-publish` (11.17.0 has it; 11.12.1 fails with an unexplained `E400`):
   `npm trust github <package> --file release.yml --repo JenSoftNet/Detox --env npm-release --allow-publish`.
   On npmjs.com, in the package's trusted publishing settings, also tick **Allow npm dist-tag** for this configuration.
3. Allow workflow-created pull requests, and make sure repository rules let GitHub Actions create `ci/update-version-*` branches and version tags.
4. Run a dry run and inspect its artifact.
   Then set the repository variable `RELEASE_PUBLISH_ENABLED=true`.
5. Publish a snapshot and check the version, provenance, and that `latest` did not move.
6. Restrict token publishing on npm.

## Start a release

Open **Actions → Release → Run workflow** on `master`:

| Input           | Meaning                                                           |
| --------------- | ----------------------------------------------------------------- |
| `operation`     | `dry-run` (default), `publish`, or `resume`                       |
| `kind`          | `release` or `snapshot`                                           |
| `version`       | Exact semver for releases; empty for snapshots                    |
| `npm_tag`       | `latest` for releases; `next`, `rc`, `alpha` for side lines        |
| `source_run_id` | Original publishing run ID, for resume only                       |

Examples: `version=20.52.0, npm_tag=latest`; `version=21.0.0-alpha.2, npm_tag=latest`; `kind=snapshot, npm_tag=snapshot`.
A release must be newer than npm `latest` and must not move its dist-tag backward.

Review and merge the version PR afterwards.
GitHub does not start workflows for PRs created by `GITHUB_TOKEN`.
Merging the PR deploys the refreshed documentation through the Website workflow.

## Resume a partial release

Use **Re-run failed jobs** on the original run, or dispatch `operation=resume` with `source_run_id`.
Resume reuses the saved tarballs, so a package already on npm with the same integrity is skipped, and a conflicting one stops the run.
Never retry with a different version.
`E409 Cannot publish over previously staged version` means npm still hides an earlier upload of that version; wait until it is visible and resume again.
Artifacts are kept for 90 days.

## Validate changes to the release tooling

```sh
node --test scripts/release/*.test.cjs
```

To check changes to the release workflow or `.github/actions/build-release-packages`, run the Release workflow with `operation=dry-run` on `master`.
