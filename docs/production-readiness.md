# Production readiness

This checklist describes the repository's current capabilities and the
deployment responsibilities that remain with each self-hosting operator.

## Dependencies and CI

- [x] Direct npm dependencies are pinned exactly; `package-lock.json` pins the
  full dependency tree and `npm ci` installs it reproducibly.
- [x] Dependabot checks npm and GitHub Actions dependencies weekly.
- [x] CI runs on pull requests and pushes to `main`: dependency audit, typecheck,
  server tests, production build, Chromium end-to-end tests, and Docker build.
- [x] The current server and browser suites exercise authentication, sharing,
  authorization, collaboration, files, uploads, AI flows, and workspaces.
- [x] Code scanning is enabled for the repository.
- [x] Linting is N/A: the repository has no configured linter or lint rules;
  TypeScript typechecking, tests, and builds are CI gates instead.

## Security and operations

- [x] Provider credentials are read from server environment variables and are
  not sent to the browser. `.env` files are ignored by Git.
- [x] Changed files are scanned for credentials before they are committed.
  A full repository-history scan is N/A for this change; repository
  administrators should review GitHub Secret Scanning alerts separately.
- [x] HTTP inputs are validated, state-changing requests are origin-checked,
  session cookies are HTTP-only, and file access is role-checked. Proxy trust
  is limited to one hop; forwarded headers must be sanitized by the proxy. See
  the security policy for private vulnerability reports.
- [x] Collaboration sockets recheck the backing session on document
  authentication and heartbeats, so password resets and expired sessions are
  revoked without waiting for the socket to reconnect.
- [x] The health endpoint checks that SQLite can answer a query. Startup and
  unhandled HTTP errors are logged as structured JSON.
- [x] AI provider requests have timeouts, SQLite uses a bounded busy timeout,
  and SIGINT/SIGTERM trigger a graceful server shutdown.
- [x] Metrics and hosted error tracking are N/A for this self-hosted application:
  no third-party monitoring service is required or configured. Operators can
  collect JSON logs and monitor `/api/health` with their chosen infrastructure.
- [x] Staging and production environment provisioning is deployment-specific,
  not managed by this application. Use separate deployments, secrets, and
  `DATA_DIR` values; see [configuration](../#configuration).
- [x] Automatic retries are intentionally not used for AI requests because a
  retry can repeat a billable request. Provider timeouts return an error to the
  user instead.

## Documentation and releases

- [x] `README.md` documents setup, architecture, Docker deployment, environment
  variables, backups, and tests. The repository includes a license,
  contribution guide, and security policy.
- [x] Releases are versioned with Git tags; `CHANGELOG.md` records release
  notes. `npm ci` and the lockfile make dependency installation reproducible.
- [x] Automated package publishing is N/A: TitoDocs is a self-hosted application
  deployed from source or its Docker image, not a library distributed through
  npm.

## Known deployment limits

- [x] Horizontal scaling and multi-instance high availability are N/A for the
  current single-process, SQLite-backed architecture. Deploy one instance with
  persistent storage and back up its data directory.
- [x] A shared production-scale load target and cross-browser support matrix
  are N/A because no hardware profile or supported-browser target is defined.
  CI exercises Chromium; Firefox, Safari, real-device behavior, and
  production-scale load remain unverified. Validate the workload and browsers
  required by each deployment.
