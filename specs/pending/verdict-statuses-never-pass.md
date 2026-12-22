# Verdict statuses that never aggregate to pass

Give `ProgramJudge` and `modernize-verify` five verdict statuses, `pass`,
`fail`, `truncated`, `unsupported`, `unknown`, of which only `pass`
aggregates to pass; force `truncated` when the judged context was cut and
`unsupported` when a coverage rule required a captured vector and got none.
ADR 0039 decisions 4 to 7; item 3 of `docs/research/rea-gap-analysis.md`
section 6.

Driver: `Provenance.contextTruncations` records that a judge saw part of a
spec, but the verdict still counts, and a pack cannot say that a generated
vector is not enough for a rule. Both were left to whoever read the report.

## Decisions (ADR 0039)

| Decision    | Choice                                                                                                                                                                                 |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status      | `VerdictStatus` and `aggregateStatus` in `ReviewModel.ts`, re-exported by `Review.ts`.                                                                                                 |
| Program     | `judgeAllPrograms` returns the merged `ReviewResult` plus `statuses` by label; the cached verdict file gains `status`, and an entry without it reads as `unknown` and is judged again. |
| Truncated   | Forced when text was cut from that program's judge call, whatever the findings say; the findings stay. A retry at a lower ceiling that cut nothing does not count.                     |
| Vectors     | Vectors generated from a cut prompt carry `truncated: true`, which makes their program `truncated`.                                                                                    |
| Unsupported | A `## Coverage:` rule with `required: captured` and no passing `captured` vector.                                                                                                      |
| Unknown     | The judge or comparison did not run: no stored verdict, an empty spec, a skipped program, a crashed replay.                                                                            |
| Unexercised | A rule without vectors is reported as `unexercised` and does not gate.                                                                                                                 |
| Aggregate   | `pass` only when every status is `pass`; otherwise the worst by the order `fail`, `unsupported`, `truncated`, `unknown`. Nothing to aggregate is `unknown`.                            |
| Exit        | `modernize-verify` reads the stored judge statuses and exits non-zero on any non-pass; the report has a status per program and per rule, and the summary counts them.                  |
| Pack        | `required: captured` is an optional key on a `## Coverage:` rule; any other value is a load error. No shipped kit sets it.                                                             |
| Rule file   | `RuleUniverse.ts` owns `rules.txt`; units that require captured vectors are listed under `# requires captured`.                                                                        |
| Provenance  | A new optional `verdictStatuses` per program; `gateVerdicts` keeps the hashes of the extraction gate.                                                                                  |

## Tasks

- [x] `VerdictStatus` and `aggregateStatus`; pure tests for the order.
- [x] `ProgramJudge` status with forced `truncated`; cache compatibility
      test (old entry reads as `unknown`, is re-judged).
- [x] `CoverageRule.required` parsed and checked; shown by
      `modernize-pack-check`.
- [x] `EquivReport` marks `unsupported`; report shows a status column.
- [x] `modernize-verify` exit and summary; provenance field.
- [x] `flows/README.md`, `docs/api.md`, pack authoring docs, CHANGELOG.

## Tests

Deterministic: a judge call whose spec is cut yields `truncated` with its
findings intact, also when reused from the cache; a rule with `required:
captured` exercised only by a generated vector is `unsupported` while an
unmarked rule passes; `modernize-verify` exits non-zero on a stored
`truncated` verdict, a missing one, and vectors from a cut prompt.

## Non-goals

Statuses on story verdicts (the story judge's dimensions already fail
below the bar); retrying truncated judges automatically; changing what is
truncated.
