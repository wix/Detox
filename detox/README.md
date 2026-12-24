# JenSoft Detox

`@jensoft-net/detox`

Graybox End-to-End Tests and Automation Library for Mobile

Fork of wix/Detox. Not affiliated with or endorsed by Wix.

For more information [Read The Docs](https://jensoftnet.github.io/Detox/docs).

## Release verification

Each release is built and published by the repository's release workflow. The workflow packs the tarball, lists the third-party packages inlined into the bundle in `dist/sbom.cdx.json`, scans them with the npm advisory service, and attests the scan report for the tarball digest. A maintainer approves the staged version before it becomes public.

To verify an installed or downloaded version:

```sh
npm pack @jensoft-net/detox@<version>
gh attestation verify jensoft-net-detox-<version>.tgz --repo JenSoftNet/Detox \
  --predicate-type https://github.com/JenSoftNet/Detox/release-evidence/v1
npm install @jensoft-net/detox@<version> --ignore-scripts
npm audit signatures
```

The attestation predicate is the scan report, `release-evidence.json`. The GitHub release of each version carries it with the component list.
