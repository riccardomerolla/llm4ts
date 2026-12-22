// Legacy modernization phase 4: prove the implementation equivalent to its spec pack.
//
// Runs rooted at the TARGET repository (`--repo <target>`) behind the enforced
// clean-room wall: equivalence is proven against specs and vectors, never
// against the original code.
//
//   1. Per spec'd program, generate equivalence test vectors from the spec and
//      its BDD scenarios — resumable, one .jsonl per program (delete a file to
//      regenerate just that program).
//   2. Replay every vector through the pack's `replay:` command (a vector JSON
//      on stdin, the resulting observations as a JSON array on stdout) and diff
//      the observations under the pack's comparison policy.
//   3. Report rule-by-rule coverage against the frozen rules.txt — the rule
//      universe extraction wrote; the target side never re-enumerates it.
//   4. Triage the failures into fix specs plus plan tasks appended for
//      modernize-implement, extend the provenance manifest with the report
//      hash, commit, and fail while any vector is red or any verdict is not a
//      full pass: the stored judge verdicts count too (ADR 0039).
//
// Run: modernize-verify --repo ~/services/meridian-transfers
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { JsonSchema } from "@llm4ts/core/Models"
import {
  CurrentEquivSchema,
  EquivVector,
  Observations,
  canonicaliseFieldMap,
  readEquivVectors,
  replayEquivVector,
  diffObservations,
  writeEquivVectors,
  type EquivObservation
} from "@llm4ts/flow/Equiv"
import {
  capped,
  lostContext,
  renderTruncation,
  trackTruncations,
  truncations,
  withShrink
} from "@llm4ts/flow/Context"
import {
  VectorVerdict,
  countStatuses,
  programStatus,
  renderEquivReport,
  ruleVerdicts,
  type ProgramStatus
} from "@llm4ts/flow/EquivReport"
import { PlanParseError } from "@llm4ts/flow/FlowError"
import { structuredAndPublish } from "@llm4ts/flow/Usage"
import { FlowEvents } from "@llm4ts/flow/FlowEvents"
import type { Pack } from "@llm4ts/flow/Pack"
import {
  FlowAborted,
  Info,
  Plan,
  asReadOnly,
  coderFromEnvironment,
  makeNodeWorkspace,
  makePlanStore,
  nodePlainFileStore,
  nodeProcessExecutor,
  openPack,
  resolveFlowInput,
  runFlowMain,
  runNode,
  stage
} from "@llm4ts/runner"
import { Task } from "@llm4ts/flow/Plan"
import { Provenance, makeProvenanceStore } from "@llm4ts/flow/Provenance"
import {
  currentFiles,
  lookupVerdict,
  traceabilityLabel,
  unassignedLabel
} from "@llm4ts/flow/ProgramJudge"
import { aggregateStatus } from "@llm4ts/flow/Review"
import { parseRuleUniverse } from "@llm4ts/flow/RuleUniverse"
import { matchingFiles } from "@llm4ts/flow/SpecChecks"
import { checkWall, wallBreachMessage } from "@llm4ts/flow/Wall"
import type { WorkspaceShape } from "@llm4ts/flow/Workspace"
import { generateVectorsResumably } from "@llm4ts/flow/Artifacts"

const ModDir = "docs/modernization"

/**
 * The model-facing vector shape: flat maps only, so structured output stays
 * schema-simple. `kind` is "record" (an emitted record) or "db" (a mutation).
 */
/**
 * Values are accepted as any JSON scalar and rendered to strings by
 * `canonicaliseFieldMap`: asked for a numeric COBOL field a model answers
 * `"ZSTC": 0` as often as `"0"`, and rejecting that wastes a generation turn
 * over a difference the comparison does not care about.
 */
const GeneratedValue = Schema.Union([Schema.String, Schema.Number, Schema.Boolean])

class GeneratedObservation extends Schema.Class<GeneratedObservation>("GeneratedObservation")({
  kind: Schema.String,
  channel: Schema.String,
  op: Schema.String,
  key: Schema.Record(Schema.String, GeneratedValue),
  fields: Schema.Record(Schema.String, GeneratedValue)
}) {}

class GeneratedVector extends Schema.Class<GeneratedVector>("GeneratedVector")({
  id: Schema.String,
  rules: Schema.Array(Schema.String),
  inputs: Schema.Record(Schema.String, GeneratedValue),
  observations: Schema.Array(GeneratedObservation)
}) {}

class GeneratedVectors extends Schema.Class<GeneratedVectors>("GeneratedVectors")({
  vectors: Schema.Array(GeneratedVector)
}) {}

const generatedVectorsJsonSchema: JsonSchema = {
  type: "object",
  properties: {
    vectors: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          rules: { type: "array", items: { type: "string" } },
          inputs: { type: "object", additionalProperties: { type: "string" } },
          observations: {
            type: "array",
            items: {
              type: "object",
              properties: {
                kind: { type: "string", enum: ["record", "db"] },
                channel: { type: "string" },
                op: { type: "string" },
                key: { type: "object", additionalProperties: { type: "string" } },
                fields: { type: "object", additionalProperties: { type: "string" } }
              },
              required: ["kind", "channel", "op", "key", "fields"]
            }
          }
        },
        required: ["id", "rules", "inputs", "observations"]
      }
    }
  },
  required: ["vectors"]
}

class FixSpec extends Schema.Class<FixSpec>("FixSpec")({
  title: Schema.String,
  spec: Schema.String,
  taskTitle: Schema.String,
  taskDescription: Schema.String
}) {}

class VerifyOutcome extends Schema.Class<VerifyOutcome>("VerifyOutcome")({
  fixes: Schema.Array(FixSpec)
}) {}

const verifyOutcomeJsonSchema: JsonSchema = {
  type: "object",
  properties: {
    fixes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          spec: { type: "string" },
          taskTitle: { type: "string" },
          taskDescription: { type: "string" }
        },
        required: ["title", "spec", "taskTitle", "taskDescription"]
      }
    }
  },
  required: ["fixes"]
}

const slug = (title: string): string =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60)

const toObservation = (
  vectorId: string,
  generated: GeneratedObservation
): Effect.Effect<EquivObservation, PlanParseError> => {
  switch (generated.kind.toLowerCase()) {
    case "record":
      return Effect.succeed(
        Observations.record(generated.channel, canonicaliseFieldMap(generated.fields))
      )
    case "db":
      return Effect.succeed(
        Observations.dbMutation(
          generated.channel,
          generated.op,
          canonicaliseFieldMap(generated.key),
          canonicaliseFieldMap(generated.fields)
        )
      )
    default:
      return Effect.fail(
        PlanParseError.make({
          message: `vector ${vectorId}: unknown observation kind '${generated.kind}' (expected record|db)`
        })
      )
  }
}

const toVector = Effect.fn("modernize-verify.toVector")(function* (
  program: string,
  generated: GeneratedVector,
  truncated: boolean
) {
  const observations: Array<EquivObservation> = []
  for (const observation of generated.observations) {
    observations.push(yield* toObservation(generated.id, observation))
  }
  return EquivVector.make({
    schemaVersion: CurrentEquivSchema,
    program,
    id: generated.id,
    tier: "generated",
    rules: generated.rules,
    inputs: canonicaliseFieldMap(generated.inputs),
    observations,
    // Persisted with the vector: a resumed run skips generation and would
    // otherwise forget the prompt had been cut.
    ...(truncated ? { truncated } : {})
  })
})

const generatePrompt = (
  pack: Pack,
  program: string,
  spec: string,
  feature: string,
  rules: ReadonlyArray<string>
): string =>
  [
    pack.prompt("vectors") ?? "",
    "",
    `Generate equivalence test vectors for the program ${program} from its behavioural spec and`,
    "BDD scenarios below. Vectors are the generated tier: they prove spec conformance, so cover",
    "every rule the spec states — normal paths, boundary values (thresholds exactly at/over/under),",
    "and error paths (rejects, insufficient funds, validation order).",
    "",
    "For each vector:",
    '- "id": short kebab-case name describing the case.',
    '- "rules": the source units it exercises, chosen ONLY from this list (use the exact names).',
    rules.join("\n"),
    '- "inputs": a flat string map — the fields the replay harness needs to drive one execution',
    "  (amounts as plain decimal strings, dates ISO, codes verbatim from the spec).",
    '- "observations": the EXACT outcomes the spec promises, in order. kind "record" for emitted',
    '  records ("channel" names the output, "fields" carries values, "op" and "key" empty); kind',
    '  "db" for database mutations ("channel" = table, "op" = insert/update/delete, "key" addresses',
    '  the row, "fields" = the values written). Every amount, status, and reason code must come',
    "  from the spec — never invent values.",
    "",
    "Aim for 5–8 vectors: the happy path, each boundary, each reject.",
    "",
    "Spec:",
    spec,
    "",
    "Scenarios:",
    feature
  ].join("\n")

/**
 * One triage call per program (not one for the whole estate): mismatches
 * already carry their program, so each prompt needs only that program's spec —
 * never the whole estate's specs concatenated, which is what blows a real
 * estate's context budget.
 */
const triagePrompt = (
  pack: Pack,
  failing: ReadonlyArray<VectorVerdict>,
  specText: string
): string => {
  const details = failing
    .map((verdict) => {
      const mismatches = verdict.mismatches
        .map((mismatch) => {
          switch (mismatch._tag) {
            case "FieldDiff":
              return `  - ${mismatch.at}: ${mismatch.field} expected ${mismatch.expected}, actual ${mismatch.actual}`
            case "Missing":
              return `  - missing: ${JSON.stringify(mismatch.expected)}`
            case "Unexpected":
              return `  - unexpected: ${JSON.stringify(mismatch.actual)}`
          }
        })
        .join("\n")
      return `- ${verdict.vector.program} ${verdict.vector.id} (rules: ${verdict.vector.rules.join(", ")})\n${mismatches}`
    })
    .join("\n")
  return [
    pack.prompt("review") ?? "",
    "",
    "The equivalence harness replayed test vectors against the implementation and found the",
    "mismatches below. For each DISTINCT root cause produce one fix: a short spec document",
    "(Markdown: the rule violated, expected vs actual behaviour, the failing vector ids) and a",
    "plan task (title + description naming the spec rules). Group mismatches sharing a cause.",
    "If a mismatch reveals a wrong or ambiguous SPEC rather than wrong code, say so explicitly",
    "in that fix document — spec gaps go back to extraction, not to the coder.",
    "",
    "Mismatches:",
    details,
    "",
    "Specs under test:",
    specText
  ].join("\n")
}

/** The spec'd programs: top-level `<NAME>.md` files under the specs dir, indexes aside. */
const specPrograms = Effect.fn("modernize-verify.specPrograms")(function* (
  target: WorkspaceShape,
  specsDir: string
) {
  const paths = yield* matchingFiles(target, `^${specsDir}/[^/]+\\.md$`).pipe(
    Effect.orElseSucceed(() => [])
  )
  const excluded = new Set(["traceability", "mapping", "README", "decisions", "domains"])
  return paths
    .map((path) => (path.split("/").at(-1) ?? path).replace(/\.md$/, ""))
    .filter((name) => !excluded.has(name))
    .sort()
})

const program = Effect.gen(function* () {
  const input = yield* resolveFlowInput("Prove the implementation equivalent to its spec pack")
  const coder = yield* coderFromEnvironment()
  const files = nodePlainFileStore
  const planPath = join(input.workDir, ModDir, "plan.md")
  const vectorsDir = join(input.workDir, ModDir, "vectors")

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
        const target = yield* makeNodeWorkspace(input.workDir)
        const { pack } = yield* stage(
          context.events,
          "pack",
          openPack({
            environment: process.env,
            launchDir: input.workspace,
            flowDir: import.meta.dirname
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
                  "Equivalence is proven against specs and vectors, never against the original code."
                )
              })
            }
            yield* context.events.publish(
              Info.make({ message: "clean-room wall: no legacy source in the target workspace" })
            )
          })
        )

        const rulesText = (yield* files.read(join(input.workDir, pack.specsDir, "rules.txt"))) ?? ""
        // Units waived by a decision (ADR 0015) are neither expected nor flagged.
        const { expected: universe, waived, requiresCaptured } = parseRuleUniverse(rulesText)
        if (
          requiresCaptured === undefined &&
          pack.coverage.some((rule) => rule.required === "captured")
        ) {
          return yield* FlowAborted.make({
            message:
              `pack '${pack.name}' requires captured vectors, but ${pack.specsDir}/rules.txt does ` +
              "not say for which units — run modernize-pack-upgrade on the legacy side and reseed"
          })
        }
        if (waived.length > 0) {
          yield* context.events.publish(
            Info.make({
              message: `${waived.length} rule(s) waived by decision are left out of the universe`
            })
          )
        }
        if (universe.length === 0) {
          yield* context.events.publish(
            Info.make({
              message:
                "no rules.txt in the seeded spec pack — the report will use the vectors' own " +
                "rules and cannot flag unexercised ones"
            })
          )
        }

        const programs = yield* stage(
          context.events,
          "programs",
          specPrograms(target, pack.specsDir)
        )
        if (programs.length === 0) {
          return yield* FlowAborted.make({
            message: `no specs under ${pack.specsDir} — run modernize-seed first`
          })
        }

        // Read before this run writes anything of its own.
        const current = yield* currentFiles(context.git)

        // Generated-first and resumable per program: an existing .jsonl is kept.
        yield* stage(
          context.events,
          "vectors",
          Effect.gen(function* () {
            const summary = yield* generateVectorsResumably(
              files,
              programs,
              (name) =>
                Effect.gen(function* () {
                  const spec =
                    (yield* files.read(join(input.workDir, pack.specsDir, `${name}.md`))) ?? ""
                  const featurePaths = yield* matchingFiles(
                    target,
                    `^${pack.featuresDir}/.*\\.feature$`
                  ).pipe(Effect.orElseSucceed(() => []))
                  const featurePath = featurePaths.find(
                    (path) =>
                      (path.split("/").at(-1) ?? "").replace(/\.feature$/, "").toLowerCase() ===
                      name.toLowerCase()
                  )
                  const feature =
                    featurePath === undefined
                      ? ""
                      : yield* target.read(featurePath).pipe(Effect.orElseSucceed(() => ""))
                  // `universe` is every rule in the estate's rules.txt, sent
                  // once per program, so this is the largest prompt the phase
                  // builds — budget it like the rest.
                  const { value: generated, recorded } = yield* trackTruncations(
                    withShrink(`vectors[${name}]`, (cap) =>
                      Effect.gen(function* () {
                        const prompt = yield* capped(
                          `vectors[${name}]`,
                          generatePrompt(pack, name, spec, feature, universe),
                          cap
                        )
                        return yield* structuredAndPublish(
                          context.reasoning,
                          context.events,
                          prompt,
                          GeneratedVectors,
                          generatedVectorsJsonSchema
                        )
                      })
                    )
                  ).pipe(Effect.provideService(FlowEvents, context.events))
                  if (generated.vectors.length === 0) {
                    return yield* FlowAborted.make({
                      message: `generator produced no vectors for ${name}`
                    })
                  }
                  const vectors: Array<EquivVector> = []
                  for (const candidate of generated.vectors) {
                    vectors.push(yield* toVector(name, candidate, lostContext(recorded)))
                  }
                  // generateVectorsResumably persists the returned text, so the
                  // encoder writes into a scratch path and hands back its body.
                  const scratch = join(vectorsDir, `.${name}.tmp`)
                  yield* writeEquivVectors(files, scratch, vectors)
                  const encoded = (yield* files.read(scratch)) ?? ""
                  yield* files.remove(scratch)
                  yield* context.events.publish(
                    Info.make({ message: `${vectors.length} vector(s) generated for ${name}` })
                  )
                  return encoded
                }),
              vectorsDir
            )
            if (summary.skipped.length > 0) {
              yield* context.events.publish(
                Info.make({
                  message: `vectors exist for ${summary.skipped.join(", ")} — skipping`
                })
              )
            }
          })
        )

        if (pack.replay === undefined) {
          return yield* FlowAborted.make({
            message:
              `pack '${pack.name}' has no replay: command — add one (reads a vector JSON on ` +
              "stdin, prints the resulting observations as a JSON array on stdout)"
          })
        }
        const replayCommand = pack.replay

        const verdicts = yield* stage(
          context.events,
          "replay",
          Effect.gen(function* () {
            const vectorFiles = yield* matchingFiles(target, `^${ModDir}/vectors/.*\\.jsonl$`).pipe(
              Effect.orElseSucceed(() => [])
            )
            const vectors: Array<EquivVector> = []
            for (const path of [...vectorFiles].sort()) {
              vectors.push(...(yield* readEquivVectors(files, join(input.workDir, path))))
            }
            if (vectors.length === 0) {
              return yield* FlowAborted.make({
                message: `no vectors under ${vectorsDir} — nothing to replay`
              })
            }
            const results: Array<VectorVerdict> = []
            for (const vector of vectors) {
              const replayed = yield* replayEquivVector(
                nodeProcessExecutor,
                context.events,
                replayCommand,
                input.workDir,
                vector
              )
              if (replayed._tag === "Crashed") {
                yield* context.events.publish(
                  Info.make({
                    message:
                      `replay failed for ${vector.program}/${vector.id} ` +
                      `(exit ${replayed.exitCode}): ${replayed.problem.slice(0, 300)}`
                  })
                )
                results.push(
                  VectorVerdict.make({
                    vector,
                    mismatches: vector.observations.map((expected) => ({
                      _tag: "Missing" as const,
                      expected
                    })),
                    crashed: true
                  })
                )
              } else {
                results.push(
                  VectorVerdict.make({
                    vector,
                    mismatches: diffObservations(
                      vector.observations,
                      replayed.actual,
                      pack.equivalence
                    )
                  })
                )
              }
            }
            return results
          })
        )

        const allRules =
          universe.length > 0
            ? universe
            : [...new Set(verdicts.flatMap((verdict) => verdict.vector.rules))].sort()
        const failing = verdicts.filter((verdict) => !verdict.passed)

        // The judge runs in modernize-implement and modernize-review; what it
        // concluded, and on how much of its context, is stored per program.
        const lookup = {
          files,
          gateDir: join(input.workDir, ModDir, "gate"),
          pack,
          programs,
          current
        }
        const vectorsReplayed = verdicts.map((verdict) => verdict.vector)
        const programStatuses: Array<ProgramStatus> = []
        for (const name of programs) {
          const stored = yield* lookupVerdict(lookup, name)
          programStatuses.push(
            programStatus(name, stored?.status, vectorsReplayed, stored?.uncovered)
          )
        }
        // The cross-program passes only exist when the branch gave them
        // something to judge, so their absence says nothing.
        for (const label of [unassignedLabel, traceabilityLabel]) {
          const stored = yield* lookupVerdict(lookup, label)
          if (stored !== undefined) {
            programStatuses.push(programStatus(label, stored.status, [], stored.uncovered))
          }
        }
        const rules = ruleVerdicts(verdicts, allRules, requiresCaptured)
        const verdictStatus = aggregateStatus([
          ...programStatuses.map(({ status }) => status),
          ...rules.flatMap(({ status }) => (status === "unexercised" ? [] : [status])),
          ...(failing.length > 0 ? ["fail" as const] : [])
        ])

        yield* stage(
          context.events,
          "report",
          files.writeAtomic(
            join(input.workDir, ModDir, "equivalence.md"),
            renderEquivReport(verdicts, allRules, {
              ...(requiresCaptured === undefined ? {} : { requiresCaptured }),
              programs: programStatuses
            })
          )
        )

        if (failing.length > 0) {
          yield* stage(
            context.events,
            "triage",
            Effect.gen(function* () {
              // One triage call PER PROGRAM, each carrying only that program's
              // spec — not the whole estate's specs in one prompt.
              const byProgram = [
                ...new Set(failing.map((verdict) => verdict.vector.program))
              ].sort()
              const fixes: Array<VerifyOutcome["fixes"][number]> = []
              for (const name of byProgram) {
                const programFailing = failing.filter((verdict) => verdict.vector.program === name)
                const spec =
                  (yield* files.read(join(input.workDir, pack.specsDir, `${name}.md`))) ?? ""
                // Cap the WHOLE rendered prompt, not just the spec: the
                // mismatch detail block is unbounded too, and shrinking one
                // ingredient while another grows leaves the ladder failing
                // all three rungs and then advising a knob that cannot help.
                const outcome = yield* withShrink(`triage[${name}]`, (cap) =>
                  Effect.gen(function* () {
                    const prompt = yield* capped(
                      `triage[${name}]`,
                      triagePrompt(pack, programFailing, spec),
                      cap
                    )
                    return yield* structuredAndPublish(
                      context.reasoning,
                      context.events,
                      prompt,
                      VerifyOutcome,
                      verifyOutcomeJsonSchema
                    )
                  })
                ).pipe(Effect.provideService(FlowEvents, context.events))
                fixes.push(...outcome.fixes)
              }
              const outcome = VerifyOutcome.make({ fixes })
              for (const fix of outcome.fixes) {
                yield* files.writeAtomic(
                  join(input.workDir, pack.specsDir, "fixes", `fix-${slug(fix.title)}.md`),
                  `# ${fix.title}\n\n${fix.spec}\n`
                )
              }
              if (outcome.fixes.length > 0) {
                const store = makePlanStore(files)
                const plan = yield* store.load(planPath)
                if (plan === undefined) {
                  return yield* FlowAborted.make({
                    message: `no plan at ${planPath} — run modernize-seed first`
                  })
                }
                yield* store.save(
                  planPath,
                  Plan.make({
                    ...plan,
                    tasks: [
                      ...plan.tasks,
                      ...outcome.fixes.map((fix) =>
                        Task.make({
                          title: fix.taskTitle,
                          description: fix.taskDescription,
                          completed: false
                        })
                      )
                    ]
                  })
                )
                yield* context.events.publish(
                  Info.make({
                    message: `${outcome.fixes.length} fix task(s) appended — rerun modernize-implement`
                  })
                )
              }
            })
          )
        }

        yield* stage(
          context.events,
          "provenance",
          Effect.gen(function* () {
            const manifest = join(input.workDir, ModDir, "provenance.json")
            if ((yield* files.read(manifest)) === undefined) {
              return yield* context.events.publish(
                Info.make({ message: "no provenance.json — seeded by an older run; skipping" })
              )
            }
            const provenance = makeProvenanceStore(files)
            const hashes = yield* provenance.hashFiles(input.workDir, [`${ModDir}/equivalence.md`])
            const report = Object.values(hashes)[0]
            const recorded = yield* truncations
            // Spreading into a plain object would not satisfy the schema's
            // encoder — the manifest must stay a Provenance instance. The
            // truncations recorded while generating and triaging land here so
            // a verdict rendered on a partially-read spec pack says so in the
            // evidence chain.
            yield* provenance.extend(manifest, (current) =>
              Provenance.make({
                ...current,
                ...(report === undefined ? {} : { equivalenceReport: report }),
                verdictStatuses: Object.fromEntries(
                  programStatuses.map(({ program, status }) => [program, status])
                ),
                contextTruncations: [
                  ...current.contextTruncations,
                  ...recorded.map(renderTruncation)
                ]
              })
            )
          })
        )

        const generated = verdicts.filter((verdict) => verdict.vector.tier === "generated").length
        const captured = verdicts.filter((verdict) => verdict.vector.tier === "captured").length
        const summary =
          `${verdicts.filter((verdict) => verdict.passed).length}/${verdicts.length} vectors green ` +
          `(${generated} generated, ${captured} captured); ` +
          `programs: ${countStatuses(programStatuses.map(({ status }) => status))}; ` +
          `rules: ${countStatuses(rules.map(({ status }) => status))}`

        yield* stage(
          context.events,
          "commit",
          context.git
            .commitAll(
              `modernize(${pack.name}): verify — ${summary}` +
                (failing.length > 0 ? `; ${failing.length} failing triaged` : "")
            )
            .pipe(Effect.asVoid)
        )

        if (failing.length > 0) {
          return yield* FlowAborted.make({
            message:
              `equivalence not proven: ${failing.length} failing vector(s) — see ` +
              `${ModDir}/equivalence.md; fix specs filed, rerun modernize-implement`
          })
        }
        if (verdictStatus !== "pass") {
          return yield* FlowAborted.make({
            message: [
              `equivalence not proven (${verdictStatus}): ${summary}`,
              ...programStatuses
                .filter(({ status }) => status !== "pass")
                .map(({ program, status, reason }) => `- ${program}: ${status} — ${reason}`),
              ...rules
                .filter(({ status }) => status === "unsupported")
                .map(({ rule }) => `- ${rule}: unsupported — no captured vector exercises it`),
              `see ${ModDir}/equivalence.md. A judge verdict is refreshed by modernize-implement or ` +
                "modernize-review; on a target that has already merged, run modernize-review with " +
                "--set LLM4TS_JUDGE_BASE=<commit before the implementation>. A truncated one also needs a larger " +
                `LLM4TS_CONTEXT_BUDGET or a smaller spec, and truncated vectors their file under ` +
                `${ModDir}/vectors deleted`
            ].join("\n")
          })
        }
        yield* context.events.publish(Info.make({ message: summary }))
      })
  )
})

runFlowMain(program)
