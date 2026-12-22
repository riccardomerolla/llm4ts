// Legacy modernization phase 1: reverse-engineer the estate into a judged, human-approved spec pack.
//
// Runs rooted at the LEGACY repository (`--repo <legacy>`), after modernize-survey's
// wave plan is approved. Extraction is PER PROGRAM and resumable
// (`extractProgramsResumably` skips every program whose spec already exists —
// delete `specs/<NAME>.md` to re-extract one program): each program gets a
// structured analyst call producing its four artifacts — `specs/<NAME>.md`,
// `features/<name>.feature`, `traceability/<NAME>.md`, `mapping/<NAME>.md` —
// and its own commit. The estate-wide indexes (`traceability.md`, `mapping.md`)
// are regenerated deterministically from the fragments before every gate round.
//
// The gate is layered and nothing auto-approves: deterministic `SpecChecks`
// (every legacy coverage unit must appear in the traceability matrix; features
// must be well-formed Gherkin; both indexes present), then an LLM-as-a-Judge
// pass per program against the pack's rubrics with full marks required.
// Findings feed one bounded fix round per sub-bar program plus one estate-wide
// residual turn; a still-dirty pack is committed as an explicit DRAFT and the
// flow halts for human triage. Even a clean pack only gets an unchecked
// `- [ ] Approved` marker in `docs/modernization/README.md`.
//
// Pack: LLM4TS_PACK=<name|kit/name|dir> (default cobol-springboot, resolved across
// the project, global, and built-in kits, or a directory holding pack.md).
// LLM4TS_WAVE=<name> scopes the run to one wave of the approved plan. Judge
// context is bounded by LLM4TS_CONTEXT_BUDGET (chars;
// The analyst is bounded
// by LLM4TS_ANALYST_TURNS and LLM4TS_MAX_CLOSURE_FILES.
// LLM4TS_EXTRACT_CONCURRENCY=<n> extracts and judges n programs at once (default
// 1): the programs of a wave are independent, each gets a commit scoped to its
// own files, and a failure lets in-flight programs finish before it surfaces.
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import * as Semaphore from "effect/Semaphore"
import { budget, capped } from "@llm4ts/flow/Context"
import { structuredAndPublish } from "@llm4ts/flow/Usage"
import { FlowEvents } from "@llm4ts/flow/FlowEvents"
import {
  FlowAborted,
  Info,
  ReviewResult,
  asReadOnly,
  coderFromEnvironment,
  defaultPlanInstructions,
  loadKitPatternCards,
  makeNodeWorkspace,
  mergeReviewResults,
  nodePlainFileStore,
  openPack,
  planFrom,
  resolveFlowInput,
  runFlowMain,
  runNode,
  stage,
  withTurnLimit
} from "@llm4ts/runner"
import { loadPatternCards, matchingPatternCards } from "@llm4ts/flow/Patterns"
import { legacySourceWorkspaceLimits, workspaceLimitsFromEnv } from "@llm4ts/flow/Workspace"
import { ReviewIssue } from "@llm4ts/flow/Review"
import { renderRuleUniverse } from "@llm4ts/flow/RuleUniverse"
import {
  coverageReport,
  coverageUnits,
  features,
  matchingFiles,
  specSchemaIssues
} from "@llm4ts/flow/SpecChecks"
import { SurveyGraph, closureFor } from "@llm4ts/flow/Survey"
import { freshGraph, graphCachePath } from "@llm4ts/flow/GraphCache"
import { withDraftApproval, requireApproval } from "@llm4ts/flow/Approval"
import {
  ProgramArtifacts,
  ProgramUnit,
  extractProgramsResumably,
  programArtifactPaths
} from "@llm4ts/flow/Artifacts"
import { settingValue } from "@llm4ts/flow/Settings"
import {
  ModDir,
  analystSystem,
  analystTurns,
  fixTurn,
  globalFixAsk,
  judgeIssueProgram,
  makeProgramJudge,
  maxClosureFiles,
  programArtifactsJsonSchema,
  programAsk,
  programFixAsk,
  programName,
  readmeFor,
  wavePrograms,
  closureSection
} from "./lib/modernize-extract.ts"

const MaxRounds = 3

/**
 * Programs extracted (and judged) at once. The programs of a wave are
 * independent — each analyst reads its source and resolved closure, writes
 * its own four files, and gets its own scoped commit — so this divides wall
 * time without changing tokens or cost. Default 1 keeps the sequential
 * narration; the bound is about the coder seat's quota, not correctness.
 */
const extractConcurrency = (): number => settingValue("LLM4TS_EXTRACT_CONCURRENCY", process.env)

const program = Effect.gen(function* () {
  const input = yield* resolveFlowInput(
    "Extract the complete behavioural spec pack for this legacy estate"
  )
  const coder = withTurnLimit(yield* coderFromEnvironment(), analystTurns())
  const files = nodePlainFileStore
  const modDirAbs = join(input.workDir, ModDir)

  yield* runNode(
    {
      workDir: input.workDir,
      workspace: input.workspace,
      userPrompt: input.prompt,
      coder,
      reasoning: asReadOnly(coder),
      environment: process.env
    },
    (context) =>
      Effect.gen(function* () {
        const repo = yield* makeNodeWorkspace(
          input.workDir,
          workspaceLimitsFromEnv(process.env, legacySourceWorkspaceLimits)
        )
        const opened = yield* stage(
          context.events,
          "pack",
          openPack({
            environment: process.env,
            launchDir: input.workspace,
            flowDir: import.meta.dirname
          })
        )
        const pack = opened.pack
        yield* stage(
          context.events,
          "branch",
          context.git.checkoutOrCreate("modernize/spec-pack").pipe(Effect.asVoid)
        )
        const system = analystSystem(pack)

        const all = yield* stage(
          context.events,
          "inventory",
          matchingFiles(repo, pack.programs ?? pack.sources ?? ".*", pack.exclude)
        )
        const wave = settingValue("LLM4TS_WAVE", process.env)
        const programs =
          wave === undefined
            ? all
            : yield* Effect.gen(function* () {
                yield* stage(
                  context.events,
                  "wave approval",
                  requireApproval(files, join(modDirAbs, "wave-plan.md"))
                )
                const planText = (yield* files.read(join(modDirAbs, "wave-plan.md"))) ?? ""
                const names = new Set(wavePrograms(planText, wave))
                const scoped = all.filter((rel) => names.has(programName(rel)))
                if (scoped.length === 0) {
                  return yield* FlowAborted.make({
                    message: `wave '${wave}' matches no programs in ${ModDir}/wave-plan.md`
                  })
                }
                return scoped
              })
        if (programs.length === 0) {
          return yield* FlowAborted.make({
            message: `no source units matched the pack's programs/sources regex under ${input.workDir}`
          })
        }
        const waveScope =
          wave === undefined
            ? undefined
            : ((): ((path: string) => boolean) => {
                const names = new Set(programs.map(programName))
                return (path) => names.has(programName(path))
              })()

        const units = programs.map((rel) =>
          ProgramUnit.make({ name: programName(rel), sourcePath: rel })
        )

        // Pattern cards are selected deterministically from the SOURCE, never by
        // the model: implementation later injects exactly the cards cited here.
        const cards = [
          ...(yield* loadPatternCards(opened.workspace, `${opened.dir}/patterns`)),
          ...(yield* loadKitPatternCards(opened))
        ]

        // The dependency graph the analysts' include closures are resolved
        // from: the cached code graph (ADR 0030), rebuilt from the pack's rules
        // when a file changed, with the survey's LLM edges carried along.
        const graph = yield* stage(
          context.events,
          "graph",
          pack.graph.edges.length === 0 && pack.graph.joins.length === 0
            ? context.events
                .publish(
                  Info.make({
                    message: "pack has no graph rules — the analyst gets no resolved closure"
                  })
                )
                .pipe(Effect.as(SurveyGraph.make({ nodes: [], edges: [] })))
            : freshGraph(files, graphCachePath(input.workDir, pack.name), pack, repo).pipe(
                Effect.tap((fresh) =>
                  context.events.publish(
                    Info.make({
                      message: fresh.reused
                        ? "graph cache reused"
                        : "graph rebuilt (scanner layer); LLM edges carried where their evidence is unchanged"
                    })
                  )
                ),
                Effect.map((fresh) => fresh.graph)
              )
        )

        // One structured analyst call per program, resumable per program: a rerun
        // skips every program whose spec exists, and each program gets its own
        // commit scoped to its four files. LLM4TS_EXTRACT_CONCURRENCY runs that
        // many programs at once; the commit is the one step serialised.
        const concurrency = extractConcurrency()
        yield* stage(
          context.events,
          "extract",
          Effect.gen(function* () {
            const started = yield* Ref.make(0)
            const commitLock = yield* Semaphore.make(1)
            if (concurrency > 1) {
              yield* context.events.publish(
                Info.make({
                  message: `extracting up to ${concurrency} program(s) at once (LLM4TS_EXTRACT_CONCURRENCY)`
                })
              )
            }
            const summary = yield* extractProgramsResumably(
              files,
              units,
              (target) =>
                Effect.gen(function* () {
                  const ordinal = yield* Ref.updateAndGet(started, (count) => count + 1)
                  yield* context.events.publish(
                    Info.make({
                      message: `extracting ${target.sourcePath} (${ordinal}/${units.length})`
                    })
                  )
                  return yield* structuredAndPublish(
                    context.coder,
                    context.events,
                    `${system}\n\n${programAsk(
                      pack,
                      target.sourcePath,
                      closureFor(graph, target.name, maxClosureFiles())
                    )}`,
                    ProgramArtifacts,
                    programArtifactsJsonSchema,
                    "coder"
                  ).pipe(
                    // The spec opens with the program's closure diagram (ADR 0030).
                    Effect.map((artifacts) =>
                      ProgramArtifacts.make({
                        ...artifacts,
                        spec: `${closureSection(graph, target.name)}\n\n${artifacts.spec}`
                      })
                    ),
                    // A turn-limit trip is the wedged-agent tail, not a
                    // failure: keep whatever the analyst already produced.
                    Effect.catchIf(
                      (error) => error.cause?._tag === "TurnLimitError",
                      (error) =>
                        Effect.gen(function* () {
                          const existing = yield* files.read(
                            join(modDirAbs, "specs", `${target.name}.md`)
                          )
                          if (existing === undefined) {
                            return yield* Effect.fail(error)
                          }
                          yield* context.events.publish(
                            Info.make({
                              message: `turn limit hit on ${target.sourcePath} after its spec was written — keeping the work`
                            })
                          )
                          return ProgramArtifacts.make({
                            spec: existing,
                            feature: "",
                            traceability: "",
                            mapping: ""
                          })
                        })
                    )
                  )
                }),
              modDirAbs,
              {
                concurrency,
                onCreated: (unit) =>
                  Effect.gen(function* () {
                    // Tag the traceability fragment with the cards this program's
                    // source matches — regex-decided, so implementation's playbook
                    // is reproducible.
                    const source = yield* files.read(join(input.workDir, unit.sourcePath))
                    const matched = source === undefined ? [] : matchingPatternCards(source, cards)
                    if (matched.length > 0) {
                      const fragmentPath = join(modDirAbs, "traceability", `${unit.name}.md`)
                      const fragment = (yield* files.read(fragmentPath)) ?? ""
                      yield* files.writeAtomic(
                        fragmentPath,
                        `${fragment.trimEnd()}\n\nPatterns: ${matched.map((card) => card.id).join(", ")}\n`
                      )
                    }
                    // Only this program's files, under one permit: a concurrent
                    // sibling's half-written artifacts must never ride along.
                    yield* commitLock.withPermit(
                      context.git
                        .commitPaths(
                          `modernize(${pack.name}): spec ${unit.name}`,
                          programArtifactPaths(unit, ModDir)
                        )
                        .pipe(Effect.asVoid)
                    )
                  })
              }
            )
            if (summary.skipped.length > 0) {
              yield* context.events.publish(
                Info.make({
                  message:
                    `resume: ${summary.skipped.length} program(s) already have a spec — skipped ` +
                    summary.skipped.join(", ")
                })
              )
            }
          })
        )

        // traceability.md / mapping.md are regenerated from the fragments — fixes
        // belong in the fragments, never the indexes.
        const rebuildIndexes = Effect.gen(function* () {
          for (const [fragmentDir, index] of [
            ["traceability", "traceability.md"],
            ["mapping", "mapping.md"]
          ] as const) {
            const parts: Array<string> = []
            for (const unit of units) {
              const text = yield* files.read(join(modDirAbs, fragmentDir, `${unit.name}.md`))
              if (text !== undefined && text.trim().length > 0) {
                parts.push(`===== ${unit.name} =====\n${text.trimEnd()}`)
              }
            }
            if (parts.length > 0) {
              yield* files.writeAtomic(join(modDirAbs, index), parts.join("\n\n") + "\n")
            }
          }
        })

        const writeRules = Effect.gen(function* () {
          const unitsByRule = yield* coverageUnits(repo, pack.coverage)
          const universe = renderRuleUniverse(pack.coverage, unitsByRule)
          if (universe !== undefined) {
            yield* files.writeAtomic(join(modDirAbs, "rules.txt"), universe)
          }
        })

        // Commit the (ungated) draft: extraction is the expensive step, and a gate
        // failure or crash must not cost it.
        yield* stage(
          context.events,
          "draft",
          rebuildIndexes.pipe(
            Effect.andThen(writeRules),
            Effect.andThen(
              context.git
                .commitAll(`modernize(${pack.name}): spec pack draft (ungated)`)
                .pipe(Effect.asVoid)
            )
          )
        )

        const limit = budget()
        const judgeProgram = makeProgramJudge({
          context,
          files,
          pack,
          modDirAbs,
          workDir: input.workDir,
          limit
        })

        const gateEvaluate = Effect.gen(function* () {
          yield* rebuildIndexes
          const trace = (yield* files.read(join(modDirAbs, "traceability.md"))) ?? ""
          const mapping = (yield* files.read(join(modDirAbs, "mapping.md"))) ?? ""
          // The pack's declared spec schema is checked by code, per program,
          // before any judge runs: a pagespec block the converter could not
          // decode is an incomplete extraction, not a page to guess at.
          const schemaIssues = yield* specSchemaIssues(
            pack.specSchema,
            yield* Effect.forEach(units, (unit) =>
              Effect.map(files.read(join(modDirAbs, "specs", `${unit.name}.md`)), (markdown) => ({
                name: unit.name,
                markdown
              }))
            )
          )
          const docs = ReviewResult.make({
            issues: [
              ...schemaIssues,
              ...(trace.trim().length === 0
                ? [
                    ReviewIssue.make({
                      severity: "Critical",
                      title: "missing traceability",
                      description: `no ${ModDir}/traceability/ fragments were written`
                    })
                  ]
                : []),
              ...(mapping.trim().length === 0
                ? [
                    ReviewIssue.make({
                      severity: "Critical",
                      title: "missing mapping",
                      description: `no ${ModDir}/mapping/ fragments were written`
                    })
                  ]
                : [])
            ],
            summary: "docs"
          })
          // A wave-scoped run gates only the units its own programs' files
          // capture; units of other waves (and of estate-wide descriptors such
          // as web.xml) are left to the run without LLM4TS_WAVE that closes
          // the estate — otherwise no wave but the last could ever clear.
          const scoped = yield* coverageReport(repo, pack.coverage, trace, {
            ...(waveScope === undefined ? {} : { inScope: waveScope })
          })
          if (scoped.outOfScope.length > 0) {
            yield* context.events.publish(
              Info.make({
                message:
                  `${scoped.outOfScope.length} uncovered unit(s) belong to other waves and do not gate ` +
                  `'${wave}' (${scoped.outOfScope.slice(0, 5).join(", ")}${scoped.outOfScope.length > 5 ? ", …" : ""}); ` +
                  "run modernize-extract without LLM4TS_WAVE after the last wave to enforce estate-wide coverage"
              })
            )
          }
          const covered = scoped.result
          const wellFormed = yield* features(repo, join(ModDir, "features"))
          // Verdicts are per program and cached per program, so they judge
          // under the same bound as extraction; the merge is order-stable.
          const judged = yield* Effect.forEach(units, (unit) => judgeProgram(unit), { concurrency })
          return mergeReviewResults([covered, wellFormed, docs, ...judged])
        })

        // One bounded fix turn per sub-bar program (own commit) plus one residual
        // estate-wide turn, then re-evaluate — up to MaxRounds evaluations.
        const fixOnce = (result: ReviewResult) =>
          Effect.gen(function* () {
            const relOf = new Map(units.map((unit) => [unit.name, unit.sourcePath]))
            const scoped = new Map<string, Array<ReviewIssue>>()
            const global: Array<ReviewIssue> = []
            for (const issue of result.issues) {
              const name = judgeIssueProgram(issue)
              if (name !== undefined && relOf.has(name)) {
                const bucket = scoped.get(name) ?? []
                bucket.push(issue)
                scoped.set(name, bucket)
              } else {
                global.push(issue)
              }
            }
            const turn = (ask: string, commitMessage: string) =>
              fixTurn(context, system, ask, commitMessage)
            for (const [name, issues] of [...scoped.entries()].sort()) {
              yield* context.events.publish(
                Info.make({ message: `fixing ${name} — ${issues.length} finding(s)` })
              )
              const relativePath = relOf.get(name)
              if (relativePath !== undefined) {
                yield* turn(
                  programFixAsk(name, relativePath, issues),
                  `modernize(${pack.name}): gate fixes ${name}`
                )
              }
            }
            if (global.length > 0) {
              yield* context.events.publish(
                Info.make({ message: `fixing estate-wide findings — ${global.length}` })
              )
              yield* turn(globalFixAsk(global), `modernize(${pack.name}): gate fixes (estate-wide)`)
            }
          })

        let result = yield* stage(context.events, "gate", gateEvaluate)
        for (let round = 2; round <= MaxRounds && result.issues.length > 0; round += 1) {
          yield* stage(context.events, `gate fixes (round ${round})`, fixOnce(result))
          result = yield* stage(context.events, `gate (round ${round})`, gateEvaluate)
        }

        if (result.issues.length === 0) {
          yield* stage(
            context.events,
            "plan",
            Effect.gen(function* () {
              const specTexts: Array<string> = []
              for (const unit of units) {
                const spec = yield* files.read(join(modDirAbs, "specs", `${unit.name}.md`))
                if (spec !== undefined) {
                  specTexts.push(spec)
                }
              }
              const plannerSpecs = yield* capped("plan specs", specTexts.join("\n\n"), limit).pipe(
                Effect.provideService(FlowEvents, context.events)
              )
              const plan = yield* planFrom(
                context.reasoning,
                plannerSpecs,
                `${defaultPlanInstructions}\n\n${pack.prompt("plan") ?? ""}`
              )
              yield* files.writeAtomic(join(modDirAbs, "plan.md"), plan.render)
            })
          )
        }

        const verdict =
          result.issues.length === 0
            ? "PASSED — pending human approval"
            : `DRAFT — ${result.issues.length} open issue(s)`
        yield* stage(
          context.events,
          "commit",
          files
            .writeAtomic(join(modDirAbs, "README.md"), withDraftApproval(readmeFor(pack, verdict)))
            .pipe(
              Effect.andThen(
                context.git
                  .commitAll(`modernize(${pack.name}): spec pack (${verdict})`)
                  .pipe(Effect.asVoid)
              )
            )
        )

        if (result.issues.length > 0) {
          return yield* FlowAborted.make({
            message:
              `extraction gate not cleared after ${MaxRounds} round(s) — spec pack committed as draft:\n` +
              result.issues.map((issue) => `- ${issue.title}`).join("\n")
          })
        }
        yield* context.events.publish(
          Info.make({
            message:
              `spec pack ready — review ${ModDir}/README.md, set '- [x] Approved', ` +
              "then run the seed phase"
          })
        )
      })
  )
})

runFlowMain(program)
