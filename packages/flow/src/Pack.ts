import { diagnosticsFormatOf, type DiagnosticsFormat } from "./Diagnostics.ts"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Dimension } from "@llm4ts/core/eval/Eval"
import type { ConsolidateRules } from "./Domains.ts"
import { PlanParseError } from "./FlowError.ts"
import { edgeKindsOf, parseGraphRules, type GraphRules } from "./GraphRules.ts"
import { oracleRulesFrom, type OracleRules } from "./OracleGuard.ts"
import { Reviewer, parseReviewer } from "./Reviewer.ts"
import { CoverageRule } from "./SpecChecks.ts"
import type { WorkspaceError, WorkspaceShape } from "./Workspace.ts"

export const ComparisonOrdering = Schema.Literals(["Ordered", "Unordered", "PerKey"])
export type ComparisonOrdering = typeof ComparisonOrdering.Type

export class ComparisonPolicy extends Schema.Class<ComparisonPolicy>("ComparisonPolicy")({
  ordering: ComparisonOrdering,
  ignore: Schema.ReadonlySet(Schema.String)
}) {}

export interface ToolPreset {
  readonly name: string
  /** The catalog tool, then its arguments, as written. */
  readonly command: ReadonlyArray<string>
}

export interface Pack {
  readonly name: string
  readonly source: string
  readonly scaffold: string | undefined
  readonly sources: string | undefined
  // Regex over repo-relative paths that `sources:` matches but the estate
  // does not own: vendored copies, generated exports, test doubles. Excluded
  // paths never enter the survey graph or the extraction inventory.
  readonly exclude: string | undefined
  readonly programs: string | undefined
  readonly specsDir: string
  readonly featuresDir: string
  readonly gates: Readonly<Record<string, ReadonlyArray<string>>>
  // The `## Gates` commands in the order written. `gates` is keyed by name,
  // and a record lists integer-like keys ("1", "2") first, whatever the
  // manifest says. Optional so a hand-built Pack still type-checks.
  readonly gateList?: ReadonlyArray<ReadonlyArray<string>>
  readonly replay: ReadonlyArray<string> | undefined
  // `setup:` prepares a fresh checkout of the target (an epic-stories
  // worktree) before its gates run; absent, the target needs no setup.
  // Optional so a hand-built Pack still type-checks.
  readonly setup?: ReadonlyArray<string>
  /**
   * `## Tools` presets (ADR 0048): `- name: tool --flag value`, a pack-level
   * name over a catalog tool that a story sees as the same command every
   * run (`llm4ts tool <name>`). Optional so a hand-built Pack still type-checks.
   */
  readonly tools?: ReadonlyArray<ToolPreset>
  readonly equivalence: ComparisonPolicy
  readonly judgeDimensions: ReadonlyArray<Dimension>
  readonly coverage: ReadonlyArray<CoverageRule>
  readonly survey: ReadonlyArray<CoverageRule>
  /**
   * The graph vocabulary (ADR 0030): `## Node:`, `## Edge:` (with every
   * `## Survey:` folded in as a file-to-file edge), `## Join:`, `## Probe:`
   * and the `## Graph` budgets.
   */
  readonly graph: GraphRules
  readonly prompts: Readonly<Record<string, string>>
  readonly lenses: ReadonlyArray<Reviewer>
  readonly lessons: string | undefined
  // The target repository's own established conventions, captured by the
  // pack-fork flow when this pack was forked from a real production repo
  // (docs/adr/0018-pack-fork.md). Absent for every pack that was never
  // forked. Loaded exactly like `lessons`, and injected into
  // modernize-implement's generation prompt the same way.
  readonly conventions: string | undefined
  // Regex template locating a program's TARGET implementation files (relative
  // paths), `<NAME>` substituted with the program name. The seam that makes
  // per-program judging possible.
  readonly programFiles: string | undefined
  /**
   * Regex template locating a DOMAIN FEATURE's target files (ADR 0012
   * addendum): `<NAME>` is the feature id, `<PAGES>` an alternation of its
   * page names. A feature's scope is this template plus every page's own
   * `program-files` scope.
   */
  readonly featureFiles: string | undefined
  /**
   * The schema every program spec must embed, validated deterministically
   * by the extraction gate: `pagespec` (a ```json pagespec block decodable
   * as `PageSpec`) is the only one today; absent means prose-only specs.
   */
  readonly specSchema: string | undefined
  /**
   * The `## Consolidate` section (ADR 0015): which survey edge kinds put two
   * units in one domain feature (`cluster:`) and which only attach a shared
   * fragment as context (`context:`). Absent: every program is its own feature.
   */
  readonly consolidate: ConsolidateRules | undefined
  /**
   * The `## Oracle` section (ADR 0027): `- tests: <regex>` for what a test
   * file is and `- markers: a, b` for extra skip or focus markers, merged
   * over the defaults. Absent: the defaults.
   */
  readonly oracle: OracleRules | undefined
  /**
   * The `## Review rules` section (ADR 0027 decision 9): extra rules every
   * pack lens carries after the shared preamble, or `- preamble: off`.
   */
  readonly reviewRules: { readonly text: string; readonly preamble: boolean } | undefined
  /**
   * `target:` (ADR 0028): the template of a source file's port
   * (`{{dir}}/{{base}}.rs`); present only in a porting pack.
   */
  readonly target: string | undefined
  /** `comment:` (ADR 0028): the target language's line-comment marker for the PORT STATUS trailer; default `//`. */
  readonly comment: string | undefined
  /**
   * `## Diagnostics` (ADR 0028): `- command: …` prints what is red after a
   * build, `- format: json | cargo | tsc | javac` says how to read it.
   * Present only in a porting pack.
   */
  /**
   * `## Ledger` (ADR 0028): what `port-ledger` classifies. `- unit: <regex>`
   * whose first capture group names a unit in a source file, `- classes: A,
   * B, UNKNOWN`, `- question: <what to decide for each unit>`.
   */
  readonly ledger:
    | { readonly unit: string; readonly classes: ReadonlyArray<string>; readonly question: string }
    | undefined
  /**
   * `## Differential` (ADR 0028): what `port-tests` compares. `- tests: <regex>`
   * over test files, `- legacy: <command with {{file}}>` run on the old
   * build, `- target: <command with {{file}}>` on the new, `- timeout: <s>`.
   */
  readonly differential:
    | {
        readonly tests: string
        readonly legacy: ReadonlyArray<string>
        readonly target: ReadonlyArray<string>
        readonly timeoutSeconds: number
      }
    | undefined
  /** `## Audit` (ADR 0028): `- dimensions: a, b, c` the rulebook auditors take; default list in the flow. */
  readonly audit: ReadonlyArray<string> | undefined
  readonly diagnostics:
    { readonly command: ReadonlyArray<string>; readonly format: DiagnosticsFormat } | undefined
  readonly dir: string
  readonly gate: (name: string) => ReadonlyArray<string> | undefined
  readonly prompt: (name: string) => string | undefined
  // The regex for `program`'s implementation files: the `programFiles:`
  // template with `<NAME>` substituted, or a case-insensitive "path contains
  // the program name" fallback.
  readonly filesFor: (program: string) => RegExp
  /** The regex for a feature's files: its template (when set) or any of its pages' scopes. */
  readonly filesForFeature: (feature: string, pages: ReadonlyArray<string>) => RegExp
}

interface ParsedManifest {
  readonly name: string
  readonly fields: Readonly<Record<string, string>>
  readonly sections: ReadonlyArray<string>
}

const parseManifest = (markdown: string): Effect.Effect<ParsedManifest, PlanParseError> => {
  const chunks = markdown
    .trim()
    .split(/^(?=## )/m)
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length > 0)
  const head = chunks[0]
  const prefix = "# Pack: "
  if (head === undefined || !head.startsWith(prefix)) {
    return Effect.fail(
      PlanParseError.make({
        message: `expected a '${prefix}<name>' header`
      })
    )
  }
  const lines = head.split(/\r?\n/)
  const fields = Object.fromEntries(
    lines.slice(1).flatMap((line) => {
      const index = line.indexOf(":")
      return index < 0 || line.trim().startsWith("#") || line.trim().startsWith("-")
        ? []
        : [[line.slice(0, index).trim(), line.slice(index + 1).trim()]]
    })
  )
  return fields.source === undefined
    ? Effect.fail(
        PlanParseError.make({
          message: "pack manifest is missing a 'source:' field"
        })
      )
    : Effect.succeed({
        name: lines[0]?.slice(prefix.length).trim() ?? "",
        fields,
        sections: chunks.slice(1)
      })
}

const section = (sections: ReadonlyArray<string>, title: string): string | undefined =>
  sections
    .find((candidate) => candidate.split(/\r?\n/)[0]?.trim() === `## ${title}`)
    ?.split(/\r?\n/)
    .slice(1)
    .join("\n")
    .trim()

const namedEntries = (body: string | undefined): ReadonlyArray<readonly [string, string]> =>
  (body ?? "").split(/\r?\n/).flatMap((line) => {
    const match = /^- ([^:]+): (.+)$/.exec(line)
    return match?.[1] === undefined || match[2] === undefined
      ? []
      : [[match[1].trim(), match[2].trim()] as const]
  })

const namedItems = (body: string | undefined): Readonly<Record<string, string>> =>
  Object.fromEntries(namedEntries(body))

const rules = Effect.fn("@llm4ts/flow/Pack.rules")(function* (
  sections: ReadonlyArray<string>,
  kind: "Coverage" | "Survey"
): Effect.fn.Return<ReadonlyArray<CoverageRule>, PlanParseError> {
  const prefix = `## ${kind}: `
  const parsed: Array<CoverageRule> = []
  for (const candidate of sections) {
    const lines = candidate.split(/\r?\n/)
    const heading = lines[0]?.trim() ?? ""
    if (!heading.startsWith(prefix)) {
      continue
    }
    const fields = Object.fromEntries(
      lines.slice(1).flatMap((line) => {
        const index = line.indexOf(":")
        return index < 0 ? [] : [[line.slice(0, index).trim(), line.slice(index + 1).trim()]]
      })
    )
    // A misspelt value would silently drop the stricter gate the author asked for.
    const required = fields.required
    if (required !== undefined && (kind !== "Coverage" || required !== "captured")) {
      return yield* PlanParseError.make({
        message:
          `pack manifest '${heading}' has 'required: ${required}' ` +
          "(only 'required: captured' on a '## Coverage:' rule is supported)"
      })
    }
    if (fields.files === undefined || fields.unit === undefined) {
      continue
    }
    parsed.push(
      CoverageRule.make({
        name: heading.slice(prefix.length).trim(),
        files: fields.files,
        unit: fields.unit,
        ...(required === undefined ? {} : { required: "captured" })
      })
    )
  }
  return parsed
})

const dimensions = (body: string | undefined): ReadonlyArray<Dimension> =>
  (body ?? "").split(/\r?\n/).flatMap((line) => {
    const match = /^- ([^(]+)\(0\.\.(\d+)\): (.+)$/.exec(line)
    const name = match?.[1]?.trim()
    const maxScore = Number.parseInt(match?.[2] ?? "", 10)
    const rubric = match?.[3]?.trim()
    return name === undefined || rubric === undefined || !Number.isInteger(maxScore)
      ? []
      : [Dimension.make({ name, rubric, maxScore })]
  })

const commaList = (value: string | undefined): ReadonlyArray<string> =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const isValidRegExp = (source: string): boolean => {
  try {
    new RegExp(source)
    return true
  } catch {
    return false
  }
}

const markdownSidecars = Effect.fn("@llm4ts/flow/Pack.markdownSidecars")(function* (
  workspace: WorkspaceShape,
  directory: string
): Effect.fn.Return<Readonly<Record<string, string>>, WorkspaceError> {
  const paths = yield* workspace.discover(`${directory}/*.md`)
  const entries: Array<readonly [string, string]> = []
  for (const path of paths) {
    const file = path.split("/").at(-1) ?? path
    entries.push([file.replace(/\.md$/, ""), (yield* workspace.read(path)).trim()])
  }
  return Object.fromEntries(entries)
})

export const loadPack = Effect.fn("@llm4ts/flow/Pack.load")(function* (
  workspace: WorkspaceShape,
  directory: string
): Effect.fn.Return<Pack, WorkspaceError | PlanParseError> {
  const manifest = yield* parseManifest(yield* workspace.read(`${directory}/pack.md`))
  const prompts = yield* markdownSidecars(workspace, `${directory}/prompts`)
  const lensFiles = yield* markdownSidecars(workspace, `${directory}/reviewers`)
  const lessons = yield* workspace.read(`${directory}/lessons.md`).pipe(
    Effect.map((text) => text.trim()),
    Effect.catch(() => Effect.succeed(undefined))
  )
  const conventions = yield* workspace.read(`${directory}/conventions.md`).pipe(
    Effect.map((text) => text.trim()),
    Effect.catch(() => Effect.succeed(undefined))
  )
  const gateEntries = namedEntries(section(manifest.sections, "Gates"))
  const equivalenceValues = namedItems(section(manifest.sections, "Equivalence"))
  const ordering: ComparisonOrdering =
    equivalenceValues.ordering?.toLowerCase() === "unordered"
      ? "Unordered"
      : equivalenceValues.ordering?.toLowerCase() === "per-key"
        ? "PerKey"
        : "Ordered"
  const gateList = gateEntries.map(([, command]) => command.split(/\s+/))
  const tools = namedEntries(section(manifest.sections, "Tools")).map(
    ([name, command]): ToolPreset => ({ name, command: command.split(/\s+/) })
  )
  const gates = Object.fromEntries(
    gateEntries.map(([name, command]) => [name, command.split(/\s+/)])
  )
  const reviewRulesBody = section(manifest.sections, "Review rules")
  const reviewRulesValues = namedItems(reviewRulesBody)
  const reviewRules =
    reviewRulesBody === undefined
      ? undefined
      : {
          text: reviewRulesBody
            .split(/\r?\n/)
            .filter((line) => !/^- preamble:/iu.test(line.trim()))
            .join("\n")
            .trim(),
          preamble: reviewRulesValues.preamble?.toLowerCase() !== "off"
        }
  const lenses = Object.entries(lensFiles)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, text]) => parseReviewer(name, text))
    // The pack's own review rules ride on every lens; `preamble: off` leaves
    // the shared preamble out (ADR 0027 decision 9).
    .map((lens) =>
      reviewRules === undefined
        ? lens
        : Reviewer.make({
            ...lens,
            systemPrompt:
              reviewRules.text.length === 0
                ? lens.systemPrompt
                : `${lens.systemPrompt}\n\nPack review rules:\n${reviewRules.text}`,
            ...(reviewRules.preamble ? {} : { preamble: false })
          })
    )
  const fields = manifest.fields
  if (fields["programFiles"] !== undefined) {
    return yield* PlanParseError.make({
      message:
        "pack manifest 'programFiles:' was renamed 'program-files:' in llm4ts 2.0 — " +
        "rename the field (the value is unchanged)"
    })
  }
  const programFiles = fields["program-files"]
  // Validated at load so a mis-typed template fails the pack, not a later
  // phase; substitution cannot introduce invalid syntax because the fallback
  // probe uses an alphanumeric stand-in and real substitutions are escaped
  // only in the no-template fallback, mirroring the reference behavior.
  if (programFiles !== undefined && !isValidRegExp(programFiles.replaceAll("<NAME>", "PROBE"))) {
    return yield* PlanParseError.make({
      message: `pack manifest 'programFiles:' is not a valid regex template: ${programFiles}`
    })
  }
  const featureFiles = fields["feature-files"]
  if (
    featureFiles !== undefined &&
    !isValidRegExp(featureFiles.replaceAll("<NAME>", "PROBE").replaceAll("<PAGES>", "PROBE"))
  ) {
    return yield* PlanParseError.make({
      message: `pack manifest 'feature-files:' is not a valid regex template: ${featureFiles}`
    })
  }
  const specSchema = fields["spec-schema"]
  if (specSchema !== undefined && specSchema !== "pagespec") {
    return yield* PlanParseError.make({
      message: `pack manifest 'spec-schema:' must be 'pagespec' when set, got: ${specSchema}`
    })
  }
  const diagnosticsValues = namedItems(section(manifest.sections, "Diagnostics"))
  const diagnostics =
    diagnosticsValues.command === undefined
      ? undefined
      : {
          command: diagnosticsValues.command.split(/\s+/),
          format: diagnosticsFormatOf(diagnosticsValues.format)
        }
  const ledgerValues = namedItems(section(manifest.sections, "Ledger"))
  const ledger =
    ledgerValues.unit === undefined
      ? undefined
      : {
          unit: ledgerValues.unit,
          classes: commaList(ledgerValues.classes),
          question: ledgerValues.question ?? "Classify this unit."
        }
  const differentialValues = namedItems(section(manifest.sections, "Differential"))
  const differential =
    differentialValues.tests === undefined ||
    differentialValues.legacy === undefined ||
    differentialValues.target === undefined
      ? undefined
      : {
          tests: differentialValues.tests,
          legacy: differentialValues.legacy.split(/\s+/),
          target: differentialValues.target.split(/\s+/),
          timeoutSeconds: Number.parseInt(differentialValues.timeout ?? "", 10) || 120
        }
  const auditBody = section(manifest.sections, "Audit")
  const audit = auditBody === undefined ? undefined : commaList(namedItems(auditBody).dimensions)
  const oracleValues = namedItems(section(manifest.sections, "Oracle"))
  const oracle: OracleRules | undefined =
    section(manifest.sections, "Oracle") === undefined
      ? undefined
      : oracleRulesFrom({
          ...(oracleValues.tests === undefined ? {} : { tests: oracleValues.tests }),
          markers: commaList(oracleValues.markers)
        })
  const consolidateValues = namedItems(section(manifest.sections, "Consolidate"))
  const consolidate: ConsolidateRules | undefined =
    section(manifest.sections, "Consolidate") === undefined
      ? undefined
      : {
          cluster: commaList(consolidateValues.cluster),
          context: commaList(consolidateValues.context)
        }
  const coverage = yield* rules(manifest.sections, "Coverage")
  const survey = yield* rules(manifest.sections, "Survey")
  const graph = yield* parseGraphRules(manifest.sections, survey)
  if (consolidate !== undefined) {
    const knownKinds = new Set([...survey.map((rule) => rule.name), ...edgeKindsOf(graph)])
    const unknown = [...consolidate.cluster, ...consolidate.context].filter(
      (kind) => !knownKinds.has(kind) && !kind.startsWith("llm-") && !kind.endsWith("*")
    )
    if (unknown.length > 0) {
      return yield* PlanParseError.make({
        message:
          `pack manifest '## Consolidate' names edge kinds no '## Survey:', '## Edge:' or '## Join:' rule produces: ${unknown.join(", ")} ` +
          `(known: ${[...knownKinds].join(", ") || "none"}; 'llm-*' matches refined edges)`
      })
    }
    const both = consolidate.cluster.filter((kind) => consolidate.context.includes(kind))
    if (both.length > 0) {
      return yield* PlanParseError.make({
        message: `pack manifest '## Consolidate' lists ${both.join(", ")} as both cluster and context`
      })
    }
  }
  const exclude = fields.exclude
  if (exclude !== undefined && !isValidRegExp(exclude)) {
    return yield* PlanParseError.make({
      message: `pack manifest 'exclude:' is not a valid regex: ${exclude}`
    })
  }
  const pack: Pack = {
    name: manifest.name,
    source: fields.source ?? "",
    scaffold: fields.scaffold,
    sources: fields.sources,
    exclude,
    programs: fields.programs,
    specsDir: fields["specs-dir"] ?? "docs/specs",
    featuresDir: fields["features-dir"] ?? "features",
    gates,
    gateList,
    ...(tools.length === 0 ? {} : { tools }),
    replay: fields.replay?.split(/\s+/),
    ...(fields.setup === undefined || fields.setup.trim().length === 0
      ? {}
      : { setup: fields.setup.trim().split(/\s+/) }),
    equivalence: ComparisonPolicy.make({
      ordering,
      ignore: new Set(
        (equivalenceValues.ignore ?? "")
          .split(",")
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      )
    }),
    judgeDimensions: dimensions(section(manifest.sections, "Judge")),
    coverage,
    survey,
    graph,
    prompts,
    lenses,
    lessons: lessons === undefined || lessons.length === 0 ? undefined : lessons,
    conventions: conventions === undefined || conventions.length === 0 ? undefined : conventions,
    programFiles,
    featureFiles,
    specSchema,
    consolidate,
    oracle,
    reviewRules,
    target: fields["target"],
    comment: fields["comment"],
    ledger,
    differential,
    audit,
    diagnostics,
    dir: directory,
    gate: (name) => gates[name],
    prompt: (name) => prompts[name],
    // The template is anchored to the whole path (the reference full-matches);
    // the fallback is a deliberate substring "path contains the name" match.
    filesFor: (program) =>
      programFiles === undefined
        ? new RegExp(escapeRegExp(program), "i")
        : new RegExp(`^(?:${programFiles.replaceAll("<NAME>", program)})$`),
    filesForFeature: (feature, pages) => {
      const pageScopes =
        programFiles === undefined
          ? pages.map((page) => escapeRegExp(page))
          : pages.map((page) => programFiles.replaceAll("<NAME>", page))
      const own =
        featureFiles === undefined
          ? []
          : [
              featureFiles
                .replaceAll("<NAME>", feature)
                .replaceAll("<PAGES>", pages.map(escapeRegExp).join("|") || "PROBE")
            ]
      const alternatives = [...own, ...pageScopes]
      return programFiles === undefined && featureFiles === undefined
        ? new RegExp(alternatives.join("|"), "i")
        : new RegExp(`^(?:${alternatives.join("|")})$`)
    }
  }
  return pack
})

export const appendPackLesson = (
  workspace: WorkspaceShape,
  directory: string,
  lesson: string
): Effect.Effect<void, WorkspaceError> =>
  workspace.append(`${directory}/lessons.md`, `- ${lesson.trim()}\n`)
