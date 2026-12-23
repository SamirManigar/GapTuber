# GapTuber Chrome extension

The extension is a Manifest V3 side panel that runs on YouTube and uses the authenticated GapTuber engine at `https://www.gaptuber.app`.

## Production build

```bash
npm ci
npm run check
```

Load `dist/` as an unpacked extension for smoke testing. The `check` command type-checks, builds, and validates the release bundle. It rejects legacy hosts, localhost endpoints, remote scripts/stylesheets, missing assets, and version drift.

## Release smoke test

1. Sign in at `https://www.gaptuber.app` and complete channel onboarding.
2. Open a YouTube channel, click the GapTuber icon, and run Channel Analysis.
3. Open a YouTube video with comments and run Gap Scan.
4. Save one returned idea and verify it appears once in the web Vault.
5. Run the SEO and Tags tools, then confirm the header status dot reports the current credit balance.
6. Track a keyword and use the extension service-worker console to trigger `TRIGGER_TREND_CHECK` during QA.

The production bundle intentionally has no localhost permission and contains no remotely hosted extension code.
