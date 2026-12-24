# Research evidence capture — free vidIQ extension, manual only

Owner decision (24 Dec 2026): competitor evidence is captured **by you,
manually**, with the free vidIQ extension — CSV exports and screenshots.
No vidIQ MCP/API/AI Coach, no credits, no paid features, no automated
YouTube browsing. The browser relay stays disabled/localhost-only
(see RESEARCH_BROWSER.md).

Related: [RESEARCH_MCP.md](RESEARCH_MCP.md) ·
[RESEARCH_STAGING.md](RESEARCH_STAGING.md) ·
[RESEARCH_ACCEPTANCE_TEST.md](RESEARCH_ACCEPTANCE_TEST.md)

## Target sample

- **20–30 relevant channels**, balanced across creator size, format,
  language, upload activity and sub-niche.
- **Up to 10 latest videos per channel** (free CSV export cap = 10 rows;
  one export/import per channel) → **200–300 candidate rows** before
  filtering, then dedupe/classify and select the strongest sample
  (target ~100 deep-reviewed; report actual counts, never inflate).
- Format first: the run's `contentMode` (`shorts` / `long_form` / `both`)
  decides what you collect. In `both` mode keep the cohorts separate —
  never compare raw Shorts views/VPH against long-form.

**Time estimate:** ~3–6 minutes per channel (open channel → export CSV →
1–3 screenshots → import), so ~1–3 hours for 20–30 channels. Screenshot
supplements add ~1 minute each. Do it in batches; imports are incremental.

## Free-plan surface you may use (checked 23 Dec 2026, plan-dependent)

Included free: Video/Shorts Scorecard, Real-Time Stats, Outlier Score,
VPH, Optimize Score, Search Panel (3 results), Keyword Inspector (1),
CSV Export (up to 10 videos), Channel Audit (3 sections / limited period),
Trending Videos (6), Top Keywords (3), Recommended Tags (3).
**Never invoke:** AI Coach, AI summarization/generation, vidIQ MCP/API,
or anything showing a credit cost. If a control asks for credits, stop —
that field is simply not captured.

## Step-by-step: CSV export per channel

1. Open the competitor channel in your own Chrome with the vidIQ
   extension signed in (free account). You navigate; no agent does.
2. Go to the channel's **Videos** tab, sorted by **Latest**. For a
   Shorts-focused run use the **Shorts** tab instead; for `both`, do one
   export per tab if the extension separates them, otherwise export once
   and let classification sort it out (see below).
3. Open the vidIQ panel's competitor/most-viewed/CSV export control and
   export. Free cap is **10 rows** — that is exactly the "10 latest"
   first-pass sample; do not page further or re-export to exceed it.
4. Save the file immediately with a clear name:
   `csv/<channel-handle>__latest10__<YYYY-MM-DD>.csv`
   (e.g. `csv/@example__latest10__2026-12-24.csv`).
5. Note the capture date/time — it becomes the evidence `observedAt`.
   Views/VPH/Outlier are point-in-time; stale exports mislead analysis.
6. Repeat per channel. Keep one folder per research run.

Fields to preserve when present in the export (never invent missing
columns): channel identity/handle, video URL/ID, title, publish date,
views, views/day or age, VPH, Outlier Score, engagement, duration.
Lifetime views are **not** 30-day views — never relabel them.

## Supplementing with screenshots (scorecard fields CSV misses)

CSV rows are metadata/scorecard depth only. Add screenshots for the
fields below; capture the whole panel, uncropped, with the video/channel
title visible so provenance is unambiguous.

**Video page Scorecard** (top outliers + a few typical videos per channel):
- Views tab: Engagement %, Outlier Score, VPH, Views Graph window
  (24h / 7d / 28d / all-time) and visible values.
- Overview tab: subscriber count, total videos, channel age, total
  views, tags/ranked tag positions if shown.
- Title/thumbnail as displayed (pattern analysis).

**Channel page:** subscribers, 7/30-day views if shown, upload frequency,
average video length, daily-views graph, Channel Audit sections the free
plan exposes (3 sections / limited timeframe).

**Search page** (keyword evidence, 3 free results): Keyword Score,
search volume, competition, keyword stats for your seed terms. This is
keyword-demand evidence, not proof of channel/video performance.

Naming: `shots/<channel-handle>__<video-id-or-page>__<panel>__<YYYY-MM-DD>.png`
e.g. `shots/@example__dQw4w9WgXcQ__scorecard-views__2026-12-24.png`,
`shots/@example__channel__overview__2026-12-24.png`,
`shots/search__<keyword-slug>__panel__2026-12-24.png`.
PNG/JPEG/WebP, ≤5 MiB each (upload limit). No OCR is performed — fields
are entered as manually-read values at import, so keep screenshots legible.

## Importing into GapTuber

Three equivalent paths, same service underneath:

1. **Research UI:** sign in, open `/research`, start/continue the run
   (segmented **Shorts | Long-form | Both** intake, no default), then
   import files against the run.
2. **Upload endpoint + MCP:** `POST /api/research/uploads` (session or
   `research:write` bearer token; multipart file + runId) returns a
   `research-upload://<userId>/<runId>/<uuid>.<ext>` fileRef — ownership
   is validated, other-tenant refs are rejected. Then call MCP tool
   `research_import_vidiq_evidence` with the CSV text (≤10 rows, extra
   rows truncated with a warning) or the screenshot fileRef plus the
   fields you read from it, classified as `search` / `video` / `channel`.
3. **Agent-assisted:** give Muse the files in chat; it imports via the
   same MCP tool. You still did the capturing — that is the compliance
   line. Never hand an agent your vidIQ/YouTube credentials, cookies or
   browser profile.

Import rules enforced by the system: provenance + observed-at recorded,
`vidIqAiCreditsUsed: false`, evidence private to you (no cross-tenant
sharing), untrusted text in titles/transcripts sanitized (it cannot
instruct agents), duplicates deduped by video identity within the run.

## Classification and honest labels

- Format classification: explicit field > `/shorts/` URL > duration
  (≤60s = Shorts, >180s = long-form, 61–180s = honestly `unknown`).
  Unknowns are reported, not guessed into a cohort.
- Review depth is labelled per sample: CSV row = metadata/scorecard;
  screenshot = scorecard-observed; transcript/notes you supply =
  content-reviewed. A sample is **never** labelled "watched" unless
  authorized content was actually reviewed.
- Outlier = relative to that channel's own baseline, VPH = views/hour at
  capture time. Both are signals, not success probabilities. Analysis
  reports evidence strength, sample size, and bias notes (survivorship,
  geography/language, capture-date effects).

## Checklist per channel

- [ ] Correct tab for the run's contentMode, sorted Latest
- [ ] CSV exported (≤10 rows), named, dated
- [ ] Scorecard screenshots for top outlier(s) + typical video
- [ ] Channel overview screenshot
- [ ] Imported into the run; row count + classification checked in
      `research_sample_plan` output (target vs actual by format/channel)
- [ ] No credit-consuming control touched
