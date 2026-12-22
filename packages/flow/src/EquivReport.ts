import * as Schema from "effect/Schema"
import { EquivMismatch, type EquivObservation, EquivVector } from "./Equiv.ts"
import { aggregateStatus, type VerdictStatus } from "./ReviewModel.ts"

export class VectorVerdict extends Schema.Class<VectorVerdict>("VectorVerdict")({
  vector: EquivVector,
  mismatches: Schema.Array(EquivMismatch),
  /** The replay command failed, so nothing was compared. */
  crashed: Schema.optionalKey(Schema.Boolean)
}) {
  get passed(): boolean {
    return this.mismatches.length === 0
  }
}

export interface EquivVerdict {
  readonly vector: EquivVector
  readonly mismatches: ReadonlyArray<EquivMismatch>
  readonly crashed?: boolean
}

/** One rule of the universe. A rule no vector exercises is reported but does not gate. */
export interface RuleVerdict {
  readonly rule: string
  readonly status: VerdictStatus | "unexercised"
}

export interface ProgramStatus {
  readonly program: string
  readonly status: VerdictStatus
  readonly reason: string
}

const ruleStatus = (
  exercising: ReadonlyArray<EquivVerdict>,
  requiresCaptured: boolean
): RuleVerdict["status"] => {
  const red = exercising.filter(({ mismatches }) => mismatches.length > 0)
  if (red.length > 0) {
    return red.every(({ crashed }) => crashed === true) ? "unknown" : "fail"
  }
  if (requiresCaptured && !exercising.some(({ vector }) => vector.tier === "captured")) {
    return "unsupported"
  }
  return exercising.length === 0 ? "unexercised" : "pass"
}

export const ruleVerdicts = (
  verdicts: ReadonlyArray<EquivVerdict>,
  allRules: ReadonlyArray<string>,
  requiresCaptured: ReadonlySet<string> = new Set()
): ReadonlyArray<RuleVerdict> =>
  allRules.map((rule) => ({
    rule,
    status: ruleStatus(
      verdicts.filter(({ vector }) => vector.rules.includes(rule)),
      requiresCaptured.has(rule)
    )
  }))

/**
 * A program's standing: the judge's stored verdict, and whether its vectors
 * were generated from the whole spec. `judged` is undefined when there is no
 * stored verdict; `uncovered` lists files the verdict does not hold for.
 */
export const programStatus = (
  program: string,
  judged: VerdictStatus | undefined,
  vectors: ReadonlyArray<EquivVector>,
  uncovered: ReadonlyArray<string> = []
): ProgramStatus => {
  const partialVectors = vectors.some(
    (vector) => vector.program === program && vector.truncated === true
  )
  const judgeReason: Readonly<Record<VerdictStatus, string>> = {
    pass: "",
    fail: "the judge scored it below the bar",
    truncated: "the judge saw only part of its context",
    unsupported: "the judge's verdict lacks required evidence",
    unknown:
      judged === undefined
        ? "no judge verdict is stored"
        : uncovered.length > 0
          ? `the judge has not read the current ${uncovered.slice(0, 3).join(", ")}` +
            (uncovered.length > 3 ? ` and ${uncovered.length - 3} more` : "")
          : "the stored verdict has no usable status"
  }
  return {
    program,
    status: aggregateStatus([judged ?? "unknown", partialVectors ? "truncated" : "pass"]),
    reason: [
      judgeReason[judged ?? "unknown"],
      partialVectors ? "its vectors were generated from a truncated prompt" : ""
    ]
      .filter((reason) => reason.length > 0)
      .join("; ")
  }
}

/** `2 pass, 1 truncated`: every status present, by name. */
export const countStatuses = (statuses: ReadonlyArray<RuleVerdict["status"]>): string =>
  [...new Set(statuses)]
    .sort()
    .map((status) => `${statuses.filter((candidate) => candidate === status).length} ${status}`)
    .join(", ")

const observation = (value: EquivObservation): string => {
  const pairs = (fields: Readonly<Record<string, string>>): string =>
    Object.entries(fields)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${key}=${item}`)
      .join(", ")
  switch (value.type) {
    case "record":
      return `record ${value.kind} ${pairs(value.fields)}`
    case "message":
      return `message ${value.topic} ${value.key} ${pairs(value.fields)}`
    case "db":
      return `db ${value.table} ${value.op} ${pairs(value.key)} → ${pairs(value.set)}`
  }
}

const describe = (mismatch: EquivMismatch): string => {
  switch (mismatch._tag) {
    case "FieldDiff":
      return `- ${mismatch.at}: \`${mismatch.field}\` expected ${mismatch.expected}, actual ${mismatch.actual}`
    case "Missing":
      return `- missing: ${observation(mismatch.expected)}`
    case "Unexpected":
      return `- unexpected: ${observation(mismatch.actual)}`
  }
}

export interface EquivReportOptions {
  readonly requiresCaptured?: ReadonlySet<string>
  readonly programs?: ReadonlyArray<ProgramStatus>
}

export const renderEquivReport = (
  verdicts: ReadonlyArray<EquivVerdict>,
  allRules: ReadonlyArray<string>,
  options: EquivReportOptions = {}
): string => {
  const rows = ruleVerdicts(verdicts, allRules, options.requiresCaptured).map(
    ({ rule, status }) => {
      const exercising = verdicts.filter(({ vector }) => vector.rules.includes(rule))
      const cell = (tier: EquivVector["tier"]): string => {
        const values = exercising.filter(({ vector }) => vector.tier === tier)
        return values.length === 0
          ? "—"
          : `${values.filter(({ mismatches }) => mismatches.length === 0).length}/${values.length}`
      }
      return `| ${rule} | ${cell("generated")} | ${cell("captured")} | ${status} |`
    }
  )
  const programs = options.programs ?? []
  const programTable =
    programs.length === 0
      ? []
      : [
          "## Programs",
          "",
          "| Program | Status | Why |",
          "| ------- | ------ | --- |",
          ...programs.map(
            ({ program, status, reason }) =>
              `| ${program} | ${status} | ${reason.length === 0 ? "—" : reason} |`
          ),
          "",
          "## Rules",
          ""
        ]
  const failing = verdicts.filter(({ mismatches }) => mismatches.length > 0)
  const failures =
    failing.length === 0
      ? []
      : [
          "",
          "## Failing vectors",
          ...failing.flatMap(({ vector, mismatches }) => [
            "",
            `### ${vector.program} ${vector.id} (${vector.tier})`,
            ...mismatches.map(describe)
          ])
        ]
  return [
    "# Equivalence report",
    "",
    ...programTable,
    "| Rule | Generated | Captured | Status |",
    "| ---- | --------- | -------- | ------ |",
    ...rows,
    ...failures,
    "",
    "Generated vectors prove spec conformance; captured vectors prove behavioural equivalence.",
    "The two tiers are reported separately and never summed.",
    "Only `pass` counts as a pass; `unexercised` rules are listed but do not gate.",
    ""
  ].join("\n")
}
