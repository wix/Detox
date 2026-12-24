// Repository policy is separate from the release state machine. Other repositories
// must supply their own package/version/build policy before reusing the runner.
module.exports = {
  repository: 'JenSoftNet/Detox',
  branch: 'master',
  workflow: '.github/workflows/release.yml',
  // Published in this order. All packages share one version; the root package.json
  // only mirrors it and is never published.
  packages: [
    {
      name: '@jensoft-net/detox',
      directory: 'detox',
      // Detox 21: iOS simulators only, so no Android artifacts are required.
      requiredFiles: () => [
        'package.json',
        'README.md',
        'LICENSE',
        'index.js',
        'index.d.ts',
        'detox.d.ts',
        'globals.d.ts',
        'client.js',
        'server.js',
        'local-cli/cli.js',
        'runners/jest/index.d.ts',
        'dist/index.js',
        'dist/sbom.cdx.json',
        'dist/index.d.ts',
        'dist/client.d.ts',
        'dist/server.d.ts',
        'dist/client.js',
        'dist/server.js',
        'dist/cli/detox.js',
        'scripts/postinstall.js',
        'Detox-ios-src.tbz',
        'Detox-ios-framework.tbz',
        'Detox-ios-xcuitest.tbz',
      ],
    },
  ],
  versionFiles: ['package.json', 'detox/package.json'],
  // Only one docs snapshot per major (e.g. 20.x), refreshed by every stable release.
  documentationVersion: (version, npmTag) =>
    npmTag === 'latest' && !version.includes('-') ? `${version.split('.')[0]}.x` : '',
  prereleaseTags: ['next', 'rc', 'alpha'],
  // Native CI: the iOS e2e job of this workflow, run on the m1max farm for the exact source commit.
  nativeWorkflow: '.github/workflows/farm-e2e.yml',
  nativeJob: 'e2e on the m1max farm',
  label: 'release',
};
