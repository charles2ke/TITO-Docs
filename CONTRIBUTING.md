# Contributing

## Development setup

Use Node.js 24 or later, then install the locked dependencies and run the app:

```sh
npm ci
npm run dev
```

Before opening a pull request, run:

```sh
npm run typecheck
npm test
npm run build
npx playwright install chromium
npm run test:e2e
```

Pull requests run these checks, a high/critical dependency audit, a Docker
build, and the GitHub Pages build. Playwright currently tests Chromium.

## Releases

Update the package version and `CHANGELOG.md`, then tag the release commit on
`main` as `v<version>`. Publish the source or Docker image from that tag; the
project does not publish an npm package.

## Changes and security

Keep changes focused, add tests for changed behavior, and summarize the change
and checks run in the pull request. Never commit credentials or real user data;
configure provider keys and deployment secrets through environment variables or
the deployment platform's secret store. See [the security policy](SECURITY.md)
to report a vulnerability privately.
