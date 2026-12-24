# First real research-run acceptance test

Concrete end-to-end test on **staging** (see RESEARCH_STAGING.md) with
real, manually captured free-vidIQ evidence (see
RESEARCH_EVIDENCE_CAPTURE.md). Small sample on purpose: prove the whole
loop honestly before scaling to 20–30 channels.

## Test setup

- **Niche (example):** "AI tools for small creators" — seed brief:
  `/research both AI tools that help small YouTube creators edit faster,
  English, global audience`. (`both` exercises dual cohorts; rerun with
  `shorts`/`longform` shortcuts as variants.)
- **Sample:** 5 competitor channels in the niche, mixed sizes
  (e.g. 2 under 50k subs, 2 at 50–500k, 1 over 500k), each with a free
  vidIQ CSV export of up to 10 latest videos → ≤50 candidate rows.
- **Structured screenshot observations (no file upload):** storage is
  deferred (owner decision 24 Dec 2026), so screenshot *files* are not
  uploaded in this test. Per channel, manually read 1 channel-overview
  + scorecard values for the top outlier and one typical video, plus
  1–3 search-panel keyword readings, and enter them as structured
  evidence fields (page type, observed-at, values actually seen).
  Keep the screenshot files locally with the naming convention in
  RESEARCH_EVIDENCE_CAPTURE.md for the later upload test.
- **Prereqs:** staging checklist green; research token minted
  (`research:write`); owner channel connected (for owner-sync step) or
  explicitly skipped and recorded.

## Steps, expected outputs, pass/fail

1. **Start + format.** `research_start` with the `/research both …`
   intake. *Expect:* runId, `contentMode: both`, no clarification.
   Variant: start with `/research AI tools…` (no format) → run in
   clarification state with blocker exactly "Should this research focus
   on Shorts, long-form videos, or both?", mutations blocked;
   `research_set_content_mode` clears it. *Fail:* silent default format.
2. **Worker execution.** Run advances via Inngest without manual poking
   (check `research_get_status` phase/progress). Pause → chaining stops;
   resume → re-enqueued and continues; cancel on a throwaway run is
   terminal. *Fail:* run only moves when a tool is called, or enqueue
   failure is invisible (must show `ENQUEUE_FAILED` blocker).
3. **Niche hierarchy.** `research_niche_tree`. *Expect:* broad →
   sub-niche → hyper-specific candidates, observations separated from
   interpretation, evidence links present. *Fail:* generic niche with
   no narrowing or invented metrics.
4. **Import evidence.** Import 5 CSVs plus the structured screenshot
   observations via `research_import_vidiq_evidence` (no file uploads
   in this run — see Later requirement). *Expect:* provenance + observed-at
   per record, `vidIqAiCreditsUsed: false`, ≤10 rows per CSV (extra
   rows truncated with warning), duplicates deduped. *Fail:* missing
   fields fabricated, lifetime views relabelled as 30-day.
5. **Classify + sample.** `research_sample_plan`. *Expect:* target vs
   actual by format and channel (5 × 10 = 50 candidates, then actual
   Shorts/long-form/`unknown` counts; 61–180s durations stay `unknown`),
   missing-evidence list honest about the small sample. *Fail:*
   unknowns guessed into cohorts, counts inflated.
6. **Owner channel (if connected).** `research_sync_owner_channel`.
   *Expect:* own channel/uploads/analytics only, 30-day expiry on
   evidence. *Fail:* any competitor data via API, token in output/logs.
7. **Analysis.** `research_analyze_sample`. *Expect:* separate
   Shorts/long-form baselines and evidence strength, blended medians
   null in both-mode, format/topic/title patterns from observed fields
   only, Outlier/VPH used only where captured, bias notes (small
   sample, survivorship). Nothing labelled "watched" beyond supplied
   content. *Fail:* raw Shorts vs long-form VPH/views compared.
8. **Ten-video plan.** `research_build_10_video_plan`. *Expect:* 10
   concepts, format labelled per idea, evidence-weighted allocation
   (not forced 5/5), strongest Shorts and long-form lists separately,
   each idea with hook, differentiated angle, structure, thumbnail
   concept, source evidence, confidence, production inputs.
   *Fail:* ideas with no evidence link or guaranteed-success claims.
9. **Report + production proposal.** `research_get_report`,
   `research_prepare_production`. *Expect:* full report with evidence
   table, limitations, next actions; proposal only — nothing installed,
   no accounts created, nothing published.
10. **Isolation + recovery.** Second staging user/token cannot read or
    mutate the run, imports or report (`not_found`, no existence leak);
    read-only token mutation → `forbidden`; kill/restart worker
    mid-run → stale-run recovery re-enqueues and completes without
    duplicate analysis/plan. *Fail:* any cross-tenant visibility.

## Failure modes to exercise deliberately

- Enqueue failure (remove `INNGEST_EVENT_KEY` in a scratch env):
  visible blocker, run recoverable via resume after fixing.
- Ambiguous format intake → clarification (step 1 variant).
- CSV with >10 rows, missing columns, duplicate videos, malformed rows:
  truncation warning, missing stays missing, dedupe, no crash.
- Structured evidence with fabricated/missing fields: missing stays
  missing, no invented scorecard values accepted as observed.
- Expired/revoked token: `401`, no session fallthrough.
- Production mode without Upstash and without the staging Postgres
  limiter opt-in: MCP `503` (fail-closed). With
  `RESEARCH_RATE_LIMITER=postgres` + `RESEARCH_ENV=staging`: 120/min
  enforced from `rate_limit_buckets`, then `429`; removing
  `RESEARCH_ENV` → `503` refused (production posture intact).

## Cleanup

- Delete test evidence and the test runs from staging (or drop
  the staging DB), revoke the test token, keep only the report
  export if the owner wants it. No production data involved at any point.

## Later requirement — screenshot-file upload testing (deferred)

When persistent storage is approved (RESEARCH_STAGING.md §4), rerun
step 4 with actual files: upload the retained screenshots via
`POST /api/research/uploads`, import their `research-upload://`
fileRefs, and verify PNG/JPEG/WebP ≤5 MiB magic-byte sniffing,
other-tenant runId → `404`, foreign fileRef rejected, private
(non-public) storage, and file persistence across redeploy. This is
explicitly **not** part of the first acceptance pass/fail.

## Pass criteria (all required)

All 10 steps produce the expected outputs; every deliberate failure
mode behaves as specified; counts/labels in report match the actual
imported evidence; no vidIQ credits spent, no YouTube automation, no
cross-tenant access. Anything else is a fail — record the step, output
and blocker verbatim and fix before scaling the sample.
