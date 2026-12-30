# Public Launch Checklist

Use this checklist before pushing a public GitHub release or publishing an npm package.

## Required Commands

```bash
npm test
npm run typecheck:tools
npm run build
npm run privacy:check
npm run pricing:update
node src/cli.ts privacy-check --include-untracked
node src/cli.ts coverage --sources=claude,codex,workbuddy,codebuddy,cursor --json
npm view token-work version
npm audit --audit-level=low --registry=https://registry.npmjs.org
npm run smoke:npx
npm run smoke:browser
npm run desktop:smoke
npm pack --dry-run
git diff --check
```

## Screenshots

Public README screenshots:

- Use `npx token-work demo` after npm publication, or `npm run demo` from a cloned repository.
- Confirm the UI shows Demo Mode.
- Do not use real `data/usage.sqlite`.
- Do not include real project paths, local usernames, exported reports, or private output URLs.
- Current public screenshot assets:
  - `docs/assets/token-work-dashboard.png`
  - `docs/assets/token-work-trust.png`
  - `docs/assets/token-work-review.png`
  - `docs/assets/token-work-live-pulse.png`

Real local validation screenshots:

- May contain model names, project aliases, and aggregate token counts from a real local SQLite.
- Must not contain prompt, response, transcript, diff, full local path, local username, private output URL, or exported report content.
- Keep them out of `docs/assets` and public README content.
- Generate local QA screenshots only when needed:

```bash
TOKEN_WORK_CAPTURE_REAL=1 node scripts/capture-real-screenshots.ts
```

- Inspect local-only outputs under `tmp/qa-screenshots/` before any manual sharing.

## GitHub Release

- Repository name: `token-work-roi`.
- Current local version: `v2.0.0`.
- Suggested topics: `ai-coding`, `token-usage`, `cost-tracking`, `local-first`, `privacy-first`, `roi`, `codex-cli`, `claude-code`.
- Release notes should say cost is official public token-price conversion, not a provider invoice.
- Release notes must not claim complete historical coverage. Say Token Work covers local history that still exists and contains reliable token fields, with `coverage` reporting gaps and reasons.
- Keep `NOTICE.md` in the repository.

## npm

- Primary package name: `token-work`.
- Fallback package name if unavailable: `tokenroi`.
- Primary one-command real-data path: `npx token-work`.
- Demo-only path: `npx token-work demo`.
- Troubleshooting paths: use `npx token-work coverage --sources=claude,codex,workbuddy,codebuddy,cursor` to inspect source coverage, or `npx token-work --no-collect` to open the current SQLite without collection.
- Do not publish until `npm pack --dry-run` shows no SQLite databases, logs, `.env`, `.claude`, `.codex`, or `node_modules`; the built `dist/` directory is required.
- `prepack` builds `dist/` and generates `dist-runtime/` for the tarball. Both remain ignored by Git; Docker builds its own copies.
- Do not publish until the tarball includes `data/official-pricing.json`, `docs/demo-data/token-work-demo.json`, `LICENSE`, `COMMERCIAL-LICENSE.md`, `NOTICE.md`, `PRIVACY.md`, and no deprecated pricing cache files.
- Do not publish until the tarball excludes `docs/assets/`, `desktop/`, Electron icon bundles, and local QA screenshots. README screenshots should use repository-hosted demo/sanitized image URLs, not npm package-local image paths.
- Do not publish until `npm run smoke:npx` passes. This command installs the packed tarball in a fresh temp directory, runs the installed CLI, verifies event-level fixture collection, verifies UI/API readiness, and checks the auto-attribution proxy path.
- Do not publish until `npm run smoke:browser` passes on at least one Chromium-capable runner. This catches Dashboard `ReferenceError`, React duplicate-key warnings, and UI-port `/api` proxy connection failures.
- Do not publish until `token-work coverage` shows Claude/Codex event-level rows or explains why they are unavailable. Cursor detected-only must not be marketed as successful native usage collection.
- If the package name is unavailable, publish the fallback only after updating README, package metadata, and release notes consistently.
- `npm whoami` must succeed before running `npm publish --access public`.
- After publish, run `npm run smoke:published -- --version 2.0.0` and verify npm latest resolves to `2.0.0`.
- If using GitHub Trusted Publishing, trigger `.github/workflows/publish-npm.yml` manually only after `release-gate` is green.

## Deployment Boundary

- The Dashboard, Trust, Review, and Live APIs are local-only. Do not add a public web deployment descriptor for them.
- `docker-compose.yml` is an authenticated remote ingest node. It accepts structured writes with `INGEST_TOKEN`; it is not a remote Dashboard.

## Pricing Refresh

- `.github/workflows/update-pricing.yml` must run weekly at Tuesday 01:15 Asia/Shanghai (`15 17 * * 1` in UTC).
- `npm run pricing:update` must fetch provider-owned pricing pages, write `data/official-pricing.json`, and update `src/pricing.ts` only after at least one official source succeeds.
- After a USD/CNY change, verify both Step 5 Preview tiers in the generated cache and built-in table. The pre-2026-10-14 cache-hit price is CNY 0.35 per million tokens. Both tiers use the refreshed exchange rate, including when the StepFun preview row is missing.
- If all official sources fail, the workflow should fail and leave the existing cache and built-in table unchanged.
- RMB prices may be converted to internal USD cost math using the captured USD/CNY refresh rate, but README/release notes must keep the “not a provider invoice” boundary.

## Licensing

- `package.json` must use `AGPL-3.0-only`.
- `LICENSE` must contain GNU Affero General Public License v3.0.
- English docs must use: `AGPL-3.0-only license. Copyright © 2026 coderlishang. All rights reserved.`
- Chinese UI and docs must use: `AGPL-3.0-only 协议，版权所有 © 2026 coderlishang，All rights reserved.`
- `NOTICE.md` must not contain obsolete attribution wording.
