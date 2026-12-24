# What saved Claude Code workflows show

This local snapshot covers three sessions of one project. It uses workflow metadata, saved script syntax and journals only. No workflow or Claude process was launched. Counts describe this sample. Saved JavaScript describes the orchestration requested by callers. The engine implementation, default policies and guarantees cannot be recovered from these records alone.

## Run and agent states

All 162 run records contained `phases`, `workflowProgress` and `agentCount`. Each count matched its number of `workflow_agent` rows. There were also 559 `workflow_phase` rows, matching the declared phase counts.

| Run status | Runs | Done agents | Error agents | In-progress agents |
| --- | ---: | ---: | ---: | ---: |
| completed | 140 | 1,864 | 306 | 0 |
| killed | 21 | 84 | 0 | 72 |
| failed | 1 | 0 | 0 | 0 |

Of the completed runs, 25 contained agent errors, including six in which every agent row showed an error. Parent completion alone cannot certify success of any particular child. The largest recorded run had 248 agent rows.

## Scheduling and script structure

For the 2,048 rows with both `startedAt` and `durationMs`, the estimated active interval runs from the start timestamp up to, excluding, the start plus duration. Among 154 runs with such rows, 96 showed overlapping intervals and 80 showed overlap across different `phaseIndex` values. Thirteen runs reached the observed peak of 16 overlapping intervals. This measures recorded durations, which can include waits. It cannot establish simultaneous OS process counts or a fixed concurrency limit. Of 2,120 rows with `queuedAt`, 449 waited more than one second before their recorded start.

A local syntax walk found 78 distinct script bodies in the records. All 31 standalone script files matched a recorded body. Counts below use distinct bodies and can overlap.

| Direct call | Scripts |
| --- | ---: |
| `agent` | 78 |
| `log` | 48 |
| `Promise.all` | 34 |
| `phase` | 25 |
| `parallel` | 18 |
| `pipeline` | 16 |

Observed `parallel` calls took one argument. Observed `pipeline` calls took two to six. Literal agent option objects included `label`, `model`, `phase`, `schema` and `effort`. Syntax alone cannot establish option validation or runtime order.

## Journals and reuse

Ninety runs had matching journals with 2,136 events. All began with `launched`. Only two launch events included `inputSha256`. The remaining events were 1,137 `started`, 893 `result` and 16 `failed`. Every result and failure matched an earlier start in that journal by both `key` and `agentId`. Across 12 journals, 72 distinct pairs of run and key had repeated starts. Some starts lacked a corresponding terminal event, including in completed runs.

Eight completed runs mixed cached and fresh work. All 206 cached rows were marked done and had a result for that agent ID in the same run's journal. They lacked `queuedAt`, `attempt` and `durationMs`. These observations support partial reuse. They leave the cache key formula, retry policy, resume trigger and exactly-once guarantees unresolved.

## Static REA evidence

REA parsed five private, temporary copies spanning the call patterns above. The copies used redacted strings and identifiers, removed comments and an async wrapper to accommodate top-level workflow syntax. They were deleted after analysis. REA visited 3,713 syntax nodes with zero parse failures. Semantic coverage was partial. A forward trace from a shared redaction placeholder crossed five files and was ambiguous. It cannot identify the scheduler or prove runtime execution. Evidence IDs refer to that local REA session and the transformed inputs only.

- Application `ev_ce8ebe57ad656f6e7f9e11006ab623296cad6740fbab6cae53929914aed61539`
- Summary `ev_a465b2e2a0a1fc5b2add1f10693eba6180679970c8870dc8dfefa2fccc04f192`
- Trace `ev_4183b5fe42e5ecde820067388645903c8c1fec33224b1d829256a10113d5f326`

## Recommended local tests

Use synthetic jobs with controlled delays to check the configured concurrency bound, phase overlap and per-item pipeline order. Interrupt after one recorded success and one pending start, then verify the completed item can be reused and the pending item is handled explicitly. Check repeated keys, changed inputs, missing terminal events, child errors and cancellation separately. Assert parent status and individual child outcomes independently.
