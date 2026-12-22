// Legacy modernization phase 3: implement the seeded plan behind the pack's gates.
//
// Runs rooted at the TARGET repository (`--repo <target>`), from the specs
// alone. The clean-room wall is ENFORCED, not advised: the flow refuses to
// start when anything matching the pack's legacy `sources:` regex sits in the
// target workspace, so the coder provably never reads legacy source.
//
// Per plan task: a shared chat implements it, the pack's reviewer lenses plus
// the minimal roster review the diff behind a gate (build for the first,
// tests-encoding task; test for the rest), and the task is committed. The
// first task must leave the acceptance tests RED — tests that pass before any
// implementation encode nothing, so the flow aborts. Pattern cards cited by
// the seeded specs are injected into the coder's brief as an advisory
// translation playbook (the specs still win).
//
// After the loop the verify gate must be green, then a spec-compliance judge
// scores the whole branch against the committed specs and feeds sub-bar
// reasoning back to the coder, bounded by LLM4TS_JUDGE_ROUNDS (default 2).
//
// Run: modernize-implement --repo ~/services/meridian-transfers
import { join } from "node:path"
import * as Effect from "effect/Effect"
import { withContract } from "@llm4ts/flow/AutonomyContract"
import { Dimension, Sample, type Evaluator } from "@llm4ts/core/eval/Eval"
import { judge } from "@llm4ts/core/eval/Judge"
import type { ReviewResult } from "@llm4ts/runner"
import {
  FlowAborted,
  FlowLlmError,
  Info,
  asReadOnly,
  coderFromEnvironment,
  implementTaskLoop,
  lintCommand,
  loadKitPatternCards,
  makeChat,
  makeNodeWorkspace,
  makePlanStore,
  mergeReviewResults,
  minimalReviewers,
  nodePlainFileStore,
  nodeProcessExecutor,
  openPack,
  resolveFlowInput,
  reviewAndFixLoop,
  runFlowMain,
  runNode,
  stage
} from "@llm4ts/runner"
import { capped, renderTruncation, truncations, withShrink } from "@llm4ts/flow/Context"
import { type FlowError } from "@llm4ts/flow/FlowError"
import { FlowEvents, type FlowEventsShape } from "@llm4ts/flow/FlowEvents"
import {
  committedFiles,
  inconclusive,
  judgeAllPrograms,
  judgeBase,
  storedVerdict,
  traceabilityFiles,
  traceabilityLabel,
  type FileBlobs,
  type ProgramVerdict
} from "@llm4ts/flow/ProgramJudge"
import { Provenance, makeProvenanceStore } from "@llm4ts/flow/Provenance"
import { ApprovedMarker, DraftApprovalMarker, requireApproval } from "@llm4ts/flow/Approval"
import { loadPatternCards, taggedPatternIds } from "@llm4ts/flow/Patterns"
import { nodePreflight } from "@llm4ts/flow/NodePreflight"
import type { ReviewIssue } from "@llm4ts/flow/Review"
import { checkWall, wallBreachMessage } from "@llm4ts/flow/Wall"
import { parseDecisions } from "@llm4ts/flow/Decisions"
import type { PlainFileStoreShape } from "@llm4ts/flow/Persistence"
import { settingValue } from "@llm4ts/flow/Settings"
import type { WorkspaceShape } from "@llm4ts/flow/Workspace"

const ModDir = "docs/modernization"

const judgeRounds = (): number => settingValue("LLM4TS_JUDGE_ROUNDS", process.env) ?? 2

const complianceDimensions = [
  Dimension.make({
    name: "spec-compliance",
    rubric:
      "Does the implementation satisfy every rule in the committed specs — exact values, " +
      "validation order, error paths — without weakening, deleting, or loosening any test or scenario?"
  }),
  Dimension.make({
    name: "scenario-coverage",
    rubric:
      "Is every BDD scenario in the seeded feature files exercised by an acceptance test in this diff?"
  })
]

/** Concatenates the committed specs — the judge's contract text. */
const gatherSpecs = Effect.fn("modernize-implement.gatherSpecs")(function* (
  target: WorkspaceShape,
  specsDir: string
) {
  const paths = yield* target.discover(`${specsDir}/**`).pipe(Effect.orElseSucceed(() => []))
  const parts: Array<string> = []
  for (const path of [...paths].sort()) {
    const text = yield* target.read(path).pipe(Effect.orElseSucceed(() => ""))
    if (text.trim().length > 0) {
      parts.push(`===== ${path} =====\n${text}`)
    }
  }
  return parts.join("\n\n")
})

const issueText = (issues: ReadonlyArray<ReviewIssue>): string =>
  issues.map((issue) => `${issue.title}\n${issue.description}`.trim()).join("\n\n")

/** The spec'd programs: top-level `<NAME>.md` under the specs dir, indexes aside. */
const specPrograms = Effect.fn("modernize-implement.specPrograms")(function* (
  target: WorkspaceShape,
  specsDir: string
) {
  const paths = yield* target.discover(`${specsDir}/*.md`).pipe(Effect.orElseSucceed(() => []))
  return [...paths]
    .map((path) => path.split("/").at(-1) ?? path)
    .filter((name) => name.endsWith(".md"))
    .map((name) => name.slice(0, -".md".length))
    .filter((name) => !["traceability", "mapping", "README", "decisions", "domains"].includes(name))
    .sort()
})

/**
 * The decisions overlay seeded beside the specs (ADR 0015), rendered for a
 * brief: what is out of scope and must not be built or scored, and which
 * target capability a `provided` entry points at.
 */
const decisionsBrief = Effect.fn("modernize-implement.decisionsBrief")(function* (
  files: PlainFileStoreShape,
  specsDirAbs: string
) {
  const text = yield* files.read(join(specsDirAbs, "decisions.md"))
  if (text === undefined) {
    return undefined
  }
  const decisions = yield* parseDecisions(text, "decisions.md")
  const lines = [
    ...decisions.programs.map(
      (entry) =>
        `- ${entry.program} (whole program): ${entry.disposition} — ${entry.reason}` +
        (entry.pointer === undefined ? "" : ` [provided by ${entry.pointer}]`)
    ),
    ...decisions.scenarios.map(
      (entry) =>
        `- ${entry.program} / ${entry.scenario}: ${entry.disposition} — ${entry.reason}` +
        (entry.pointer === undefined ? "" : ` [provided by ${entry.pointer}]`)
    )
  ]
  return lines.length === 0
    ? undefined
    : "Out of scope by decision (do not implement, do not test, do not score their absence; " +
        "use the target capability a `provided` entry points at instead of rebuilding it):\n" +
        lines.join("\n")
})

/**
 * One bounded estate-wide pass: the traceability index plus the changed-file
 * NAMES (never contents). Per-program judging cannot see cross-program
 * problems — a rule that moved between programs, a scenario orphaned when two
 * programs were merged — because each of its calls only ever sees one
 * program's slice of the diff. This pass is the compensating check. Both
 * parts are capped, not just the index: on a full-estate branch the
 * changed-file name list alone can run to five figures of lines.
 */
const traceabilityPass = (
  options: {
    readonly judge: Evaluator<Sample>
    readonly dimensions: ReadonlyArray<Dimension>
    readonly files: PlainFileStoreShape
    readonly gateDir: string
  },
  covered: FileBlobs,
  trace: string,
  changedFiles: ReadonlyArray<string>,
  userPrompt: string
): Effect.Effect<ProgramVerdict, FlowError, FlowEvents> =>
  // Stored for modernize-verify, never reused: a fix can change file contents
  // without changing the names this pass sees.
  storedVerdict(
    options,
    traceabilityLabel,
    [trace, ...changedFiles],
    covered,
    withShrink(`judge[${traceabilityLabel}]`, (cap) =>
      Effect.gen(function* () {
        const cappedTrace = yield* capped("traceability", trace, Math.floor(cap / 2))
        const cappedNames = yield* capped(
          "changed files",
          `Files changed on this branch:\n${changedFiles.join("\n")}`,
          Math.floor(cap / 2)
        )
        return yield* options.judge
          .evaluate(Sample.make({ response: cappedNames, context: cappedTrace, query: userPrompt }))
          .pipe(Effect.mapError(FlowLlmError.from))
      })
    ),
    { reuse: false }
  )

/**
 * Append this run's recorded context truncations to the manifest, so a
 * verdict rendered on a partially-read spec pack says so in the evidence
 * chain rather than only in the console log. A repo seeded before provenance
 * existed simply has no manifest — skip rather than fail.
 */
const recordTruncations = (
  manifestPath: string,
  events: FlowEventsShape
): Effect.Effect<void, FlowError> =>
  Effect.gen(function* () {
    const recorded = yield* truncations
    if (recorded.length === 0) {
      return
    }
    const store = makeProvenanceStore(nodePlainFileStore)
    yield* store
      .extend(manifestPath, (current) =>
        Provenance.make({
          ...current,
          contextTruncations: [...current.contextTruncations, ...recorded.map(renderTruncation)]
        })
      )
      .pipe(
        Effect.asVoid,
        Effect.catch(() =>
          events.publish(
            Info.make({ message: "no provenance.json — seeded by an older run; skipping" })
          )
        )
      )
  })

const program = Effect.gen(function* () {
  const input = yield* resolveFlowInput("Implement the seeded modernization plan")
  const coder = yield* coderFromEnvironment()
  const files = nodePlainFileStore
  const planPath = join(input.workDir, ModDir, "plan.md")

  yield* runNode(
    {
      workDir: input.workDir,
      workspace: input.workspace,
      userPrompt: input.prompt,
      coder,
      reasoning: asReadOnly(coder),
      reviewers: [asReadOnly(coder)],
      environment: process.env
    },
    (context) =>
      Effect.gen(function* () {
        const target = yield* makeNodeWorkspace(input.workDir)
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

        // A pack whose own README.md carries the draft/approved marker (a
        // fork from pack-fork, today — see docs/adr/0018-pack-fork.md) must
        // be approved before this flow touches anything. A plain pack with
        // no README.md, or one that never opted into the marker convention,
        // is unaffected.
        yield* stage(
          context.events,
          "approval",
          Effect.gen(function* () {
            const readmeAbs = join(opened.workspace.root, opened.dir, "README.md")
            const readmeContent = yield* files.read(readmeAbs)
            if (
              readmeContent !== undefined &&
              (readmeContent.includes(DraftApprovalMarker) ||
                readmeContent.includes(ApprovedMarker))
            ) {
              yield* requireApproval(files, readmeAbs)
            }
          })
        )

        yield* stage(
          context.events,
          "wall",
          Effect.gen(function* () {
            if (pack.sources === undefined) {
              return yield* context.events.publish(
                Info.make({ message: "pack has no sources regex — wall check skipped" })
              )
            }
            const result = yield* checkWall(target, pack.sources)
            if (result._tag === "Breached") {
              return yield* FlowAborted.make({
                message: wallBreachMessage(
                  result,
                  "The implementation must be driven by the specs alone; remove the files and rerun."
                )
              })
            }
            yield* context.events.publish(
              Info.make({ message: "clean-room wall: no legacy source in the target workspace" })
            )
          })
        )

        const store = makePlanStore(files)
        const plan = yield* store.load(planPath)
        if (plan === undefined) {
          return yield* FlowAborted.make({
            message: `no plan at ${planPath} — run modernize-seed first`
          })
        }

        // The pack's gates run on the node on PATH: check it against the target's pin first.
        yield* nodePreflight(nodeProcessExecutor, files, context.events, input.workDir, process.env)
        const gate = (name: string): Effect.Effect<ReviewResult, FlowError> | undefined => {
          const command = pack.gate(name)
          return command === undefined
            ? undefined
            : lintCommand(nodeProcessExecutor, context.events, command, input.workDir)
        }
        const buildGate = gate("build")
        const testGate = gate("test")
        const verifyGate = gate("verify") ?? testGate

        yield* stage(
          context.events,
          "branch",
          context.git.checkoutOrCreate(plan.epicId).pipe(Effect.asVoid)
        )

        // Pattern selection is deterministic: extraction tagged each program's
        // fragment with the cards its SOURCE matched, the specs carry those
        // ids, and only the cited cards reach the brief.
        const specText = yield* gatherSpecs(target, pack.specsDir)
        const cards = [
          ...(yield* loadPatternCards(opened.workspace, `${opened.dir}/patterns`)),
          ...(yield* loadKitPatternCards(opened))
        ]
        const cited = new Set(taggedPatternIds(specText))
        const playbook = cards.filter((card) => cited.has(card.id))
        const scope = yield* decisionsBrief(files, join(input.workDir, pack.specsDir))
        const system = [
          pack.prompt("implement"),
          scope,
          pack.lessons === undefined
            ? undefined
            : `Lessons from previous modernization runs — apply them:\n${pack.lessons}`,
          pack.conventions === undefined
            ? undefined
            : "This repository's own established conventions, captured from the real " +
              "target repository — reuse them, stay inside them:\n" +
              pack.conventions,
          playbook.length === 0
            ? undefined
            : "Pattern cards cited by the specs — the translation playbook (advisory, the specs win):\n\n" +
              playbook.map((card) => `### ${card.id}\n${card.body}`).join("\n\n")
        ]
          .filter((part) => part !== undefined)
          .join("\n\n")
        if (playbook.length > 0) {
          yield* context.events.publish(
            Info.make({ message: `${playbook.length} pattern card(s) cited by the specs` })
          )
        }

        const firstTitle = plan.tasks[0]?.title

        // One chat per task: `Chat` replays its full message list on each ask,
        // so a shared chat would carry every earlier task's transcript into
        // task N's prompt. The repo, not the transcript, carries state between
        // tasks.
        yield* implementTaskLoop(store, context.events, planPath, plan, (task) =>
          Effect.gen(function* () {
            const testsTask = task.title === firstTitle
            const coderChat = yield* makeChat(context.coder, { system: withContract(system) })
            yield* coderChat.ask(plan.taskPrompt(task))
            yield* reviewAndFixLoop({
              reviewers: [...minimalReviewers, ...pack.lenses],
              reviewerService: context.reviewers[0] ?? context.reasoning,
              coder: coderChat,
              taskTitle: task.title,
              currentDiff: context.git.diffAll,
              changedFiles: context.git.defaultBase.pipe(
                Effect.flatMap((base) => context.git.changedFilesVsBase(base))
              ),
              events: context.events,
              ...(testsTask
                ? buildGate === undefined
                  ? {}
                  : { lint: buildGate }
                : testGate === undefined
                  ? {}
                  : { lint: testGate }),
              oracle: {
                diff: context.git.diffAll,
                declared: testsTask,
                ...(pack.oracle === undefined ? {} : { rules: pack.oracle })
              },
              parallelism: 1
            })
            if (testsTask && testGate !== undefined) {
              const red = yield* testGate
              if (red.isClean) {
                return yield* FlowAborted.make({
                  message:
                    "the new acceptance tests pass before any implementation — they encode nothing"
                })
              }
            }
            yield* context.git.commitAll(`${plan.epicId}: ${task.title}`).pipe(Effect.asVoid)
          })
        )

        // The task loop marks each task complete AFTER its per-task commit, so
        // the final task's plan update would otherwise be left uncommitted.
        // A no-op when the loop already committed everything.
        yield* context.git.commitAll(`${plan.epicId}: plan state`).pipe(Effect.asVoid)

        if (verifyGate !== undefined) {
          yield* stage(
            context.events,
            "verify",
            Effect.gen(function* () {
              const result = yield* verifyGate
              if (!result.isClean) {
                return yield* FlowAborted.make({
                  message: `verify gate failed:\n${issueText(result.issues)}`
                })
              }
            })
          )
        }

        // The spec-compliance judge, decomposed: one ProgramJudge pass per
        // program's own slice of the diff (cached, resumable), plus one
        // bounded traceability pass over the whole estate — never the whole
        // spec pack times the whole branch diff in a single call. Bounded
        // rounds of feedback, each re-gated and committed, failing the flow
        // if the bar is never cleared.
        yield* stage(
          context.events,
          "judge",
          Effect.gen(function* () {
            const complianceJudge = judge(context.reasoning, complianceDimensions)
            const specsDirAbs = join(input.workDir, pack.specsDir)
            const gateDir = join(input.workDir, ModDir, "gate")
            const rounds = judgeRounds()
            for (let round = 1; round <= rounds; round += 1) {
              const base = yield* judgeBase(
                context.git,
                settingValue("LLM4TS_JUDGE_BASE", process.env)
              )
              const programs = yield* specPrograms(target, pack.specsDir)
              const perProgram = yield* judgeAllPrograms({
                pack,
                judge: complianceJudge,
                dimensions: complianceDimensions,
                git: context.git,
                files,
                gateDir,
                base,
                programs,
                specFor: (program) =>
                  files
                    .read(join(specsDirAbs, `${program}.md`))
                    .pipe(
                      Effect.map((text) =>
                        scope === undefined ? (text ?? "") : `${text ?? ""}\n\n${scope}`
                      )
                    ),
                query: input.prompt
              })
              const trace = yield* files
                .read(join(specsDirAbs, "traceability.md"))
                .pipe(Effect.map((text) => text ?? ""))
              const changed = yield* context.git.changedFilesVsBase(base)
              const traced = yield* traceabilityPass(
                { judge: complianceJudge, dimensions: complianceDimensions, files, gateDir },
                traceabilityFiles(pack, yield* committedFiles(context.git)),
                trace,
                changed,
                input.prompt
              )
              const merged = mergeReviewResults([perProgram, traced])
              if (merged.isClean) {
                const partial = inconclusive({
                  ...perProgram.statuses,
                  [traceabilityLabel]: traced.status
                })
                return yield* context.events.publish(
                  Info.make({
                    message:
                      partial.length === 0
                        ? "spec-compliance judge: branch cleared the bar"
                        : `spec-compliance judge: no findings, but not a full pass (${partial.join(", ")}) — ` +
                          "modernize-verify will refuse it; raise LLM4TS_CONTEXT_BUDGET or split the " +
                          "program's spec, then rerun"
                  })
                )
              }
              if (round >= rounds) {
                return yield* FlowAborted.make({
                  message:
                    `spec-compliance judge not cleared after ${rounds} round(s):\n` +
                    merged.issues.map((i) => `- ${i.title}: ${i.description}`).join("\n")
                })
              }
              // Feedback goes to a FRESH chat: the judge findings carry their
              // own context, and replaying the whole implementation transcript
              // is exactly the accumulation this flow no longer does.
              const feedbackChat = yield* makeChat(context.coder, { system })
              yield* feedbackChat.ask(
                [
                  "The final spec-compliance review scored the branch below the bar. Close these gaps",
                  "without weakening any test, then stop:",
                  ...merged.issues.map((i) => `- ${i.title}: ${i.description}`)
                ].join("\n")
              )
              if (verifyGate !== undefined) {
                const regated = yield* verifyGate
                if (!regated.isClean) {
                  return yield* FlowAborted.make({
                    message: "verify gate broke while addressing judge feedback"
                  })
                }
              }
              yield* context.git
                .commitAll(`${plan.epicId}: address spec-compliance feedback`)
                .pipe(Effect.asVoid)
            }
          }).pipe(Effect.provideService(FlowEvents, context.events))
        )

        // Truncations recorded while judging land in the evidence chain, and
        // the per-program verdict cache is committed with them: it is part of
        // the evidence, and a rerun on a fresh clone resumes from it.
        yield* recordTruncations(join(input.workDir, ModDir, "provenance.json"), context.events)
        yield* context.git.commitAll(`${plan.epicId}: judge verdicts`).pipe(Effect.asVoid)

        // Publishing is best-effort: a repository with no remote or forge is a
        // normal local run, not a failure.
        yield* stage(
          context.events,
          "publish",
          Effect.gen(function* () {
            const base = yield* context.git.defaultBase
            yield* context.git.push("origin", plan.epicId)
            const pr = yield* context.hosting.createPr(
              `modernize: ${plan.epicId}`,
              `Implements the approved spec pack. Plan: ${ModDir}/plan.md — all gates green.`,
              base
            )
            yield* context.events.publish(Info.make({ message: `PR: ${pr.url}` }))
          }).pipe(
            Effect.catch((error) =>
              context.events.publish(
                Info.make({
                  message: `publish skipped (no remote/forge configured): ${error.message}`
                })
              )
            )
          )
        )
      })
  )
})

runFlowMain(program)
