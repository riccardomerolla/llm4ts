# ADR 0039: Grounds On Findings, And Verdicts That Never Aggregate To Pass

Status: Accepted (amended 2026-12-22) · Date: 2026-10-12 · Extends ADR 0027, ADR 0012, ADR 0017

## Context

Every finding in llm4ts arrives as a `ReviewIssue` with a severity, whether
it came from a red gate, the oracle guard, a reviewer lens reading a diff, or
a judge reading a spec. The fix prompt, the retro digest and the profile
cannot tell a measured failure from a model's opinion. ADR 0027 asks lenses
to cite `file:line`; nothing checks that they did. `ReviewIssue.confidence`
is a number the model wrote about itself.

A verdict has the same blindness one level up. `Provenance.contextTruncations`
records that a judge saw a capped spec (`Provenance.ts`), and the comment on
that field says the visibility is the whole reason truncation is allowed;
but the verdict rendered on the capped spec still counts as a verdict, and a
green `modernize-verify` run can rest on it. A coverage rule is satisfied by
any passing vector, so a `generated` vector (`Equiv.ts`) can close a rule
that needed a `captured` one, and a pack has no way to say so.

rea's evidence model (`docs/research/rea-gap-analysis.md`, section 1.4)
grades every record `observed`, `derived` or `inferred`, and its completion
ledgers hold that `fail`, `unknown`, `unsupported`, `truncated` and `skipped`
never aggregate to `pass`. Those two rules are portable; nothing else of the
model is.

## Decision

1. **Grounds, not confidence.** `ReviewIssue` gains `grounds: observed |
derived | inferred` and `via: gate | oracle | diff | transcript | model |
human`, both optional with no default so old results decode unchanged.
   The words are `grounds` and `via`: `Confidence` is already the
   glossary's name for a Judgment statistic (`CONTEXT.md`), `source` is a
   word the glossary avoids, `origin` is taken by gate triage, and
   `ReviewIssue.confidence` is the model's self-report, which stays as it
   is.
2. **Code sets grounds where it can.** Gate and oracle-guard issues are
   `observed` from `gate` or `oracle`; a fabricated-status finding is
   `derived` from `transcript`; a lens finding with a `file:line` that
   exists in the diff is `derived` from `diff`; one without is `inferred`
   from `model`. A lens may state its grounds in its structured reply; code
   downgrades, never upgrades, what the model claims.
3. **Grounds order findings.** The fix prompt, the retro digest and
   `profile` list `observed` before `derived` before `inferred`, and a
   judge's `JudgmentObserved` event carries the grounds of the finding it
   scored.
4. **Five verdict statuses.** `ProgramJudge` results and `modernize-verify`
   rule verdicts gain `status: pass | fail | truncated | unsupported |
unknown`. `truncated` is forced when text was cut from the judged context,
   whatever the findings say; `unsupported` when a coverage rule declares
   `required: captured` and no captured vector exercised it; `unknown` when
   the judge or the comparison did not run. Only `pass` aggregates to pass;
   the report prints every other status by name and `modernize-verify` exits
   non-zero on any of them, as it does on `fail`.
5. **The judge's status travels to verify.** `modernize-verify` runs no
   judge: `modernize-implement` and `modernize-review` do. They store the
   status with the cached verdict under `docs/modernization/gate/`, and
   verify reads it per program, plus the unassigned and traceability passes
   when those were judged. A verdict that is missing, or stored before this
   ADR, is `unknown`. Verify also marks a program `truncated` when its
   vectors were generated from a cut prompt, a fact kept on the vectors
   themselves so a resumed run still knows it.
6. **Packs opt in to `required`, and no shipped kit does yet.** A
   `## Coverage:` rule without `required` keeps today's meaning. The target
   side cannot see which rule captured a unit, so the legacy side lists the
   units under `# requires captured` in `rules.txt`; verify refuses a pack
   that requires captured vectors when that section is missing. No flow
   produces captured vectors, so a kit that set the key would stay red until
   somebody supplied them by hand.
7. **An unexercised rule is reported, not failed.** A rule no vector
   exercises prints `unexercised` and does not gate, as before, unless it
   requires a captured vector.

8. **A verdict covers named files.** Each stored verdict lists the git blob
   ids it holds for: the program's spec, scenarios and `decisions.md`, the
   files in the judged diff, and files an earlier passing verdict covered
   that have not changed since. Verify reports `unknown`, naming the paths,
   when a covered file was edited, added or removed, committed or not, and
   when a file that belongs to the program was never judged. The flows' own
   records under `docs/modernization/` and `fixes/` are neither covered nor
   judged.
9. **The base of a judgment can be named.** `LLM4TS_JUDGE_BASE`, set per run,
   is the commit `modernize-implement` and `modernize-review` judge from
   instead of the default branch. Naming the commit before the
   implementation gives an already merged target its diff back.

## Considered options

- Reuse `ReviewIssue.confidence` with a three-level scale. Rejected: it
  would overload a number the model writes with a grade the code assigns,
  and collide with the glossary.
- Fail the whole verify run on truncation instead of a status. Rejected: a
  partial verdict is still evidence; what must not happen is counting it as
  a full one.
- A separate `Evidence` record type as in rea. Rejected: `ReviewIssue` is
  the finding seam every consumer already reads (CLAUDE.md: no parallel
  result type).

## Consequences

- A `modernize-verify` that was green on a truncated judge verdict or on
  vectors from a cut prompt turns red. So does every target judged before
  this change, until `modernize-implement` or `modernize-review` judges it
  again. A target that has already merged is judged with `LLM4TS_JUDGE_BASE`
  (decision 9).
- An edit to a program's code, spec, scenarios or `decisions.md` after
  judging turns verify red until that program is judged again.
- The unassigned pass answers for every file no program claims, Markdown
  aside, although it read only the ones the diff contained: a scaffold file
  the branch never touched is taken as given, and only a later edit to it
  counts. When a branch has no such file to judge, no verdict is stored and
  verify cannot tell.
- Lens prompts change to state grounds; a harness change under ADR 0029,
  shipped with a light-fixture profile and a tuned-on model line.

## Amendment (2026-12-22)

Accepted with three changes to the proposal: decision 5 is new, because the
proposal assumed verify ran the judge; the kits no longer set
`required: captured`, because ADR 0012 does not ask for it and nothing
captures vectors; and decision 7 settles unexercised rules, which the
proposal left open. Decisions 4 to 7 are implemented by
`specs/pending/verdict-statuses-never-pass.md`. Decisions 1 to 3 are
accepted but not built; `specs/pending/finding-grounds.md` tracks them.

Later the same day decisions 8 and 9 closed the two limits the first
delivery left: verify trusted a verdict whatever had changed since, and a
merged target could not be judged.
