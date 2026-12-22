import type { CoverageRule } from "./SpecChecks.ts"

// rules.txt: the frozen rule universe the legacy side writes and
// modernize-verify reports against. The target side has no legacy source, so
// anything verify must know about a unit has to travel in this file.

const waivedHeader = "# waived"
const capturedHeader = "# requires captured"
const waivedSeparator = " — waived by "

export interface WaivedRule {
  readonly unit: string
  readonly by: string
}

export interface RuleUniverse {
  /** Units a vector is expected to exercise; waived ones are not among them. */
  readonly expected: ReadonlyArray<string>
  readonly waived: ReadonlyArray<string>
  /**
   * Units only a captured vector can prove (ADR 0039). `undefined` when the
   * file has no such section, so a reader can tell "none" from "written
   * before the pack asked for it".
   */
  readonly requiresCaptured: ReadonlySet<string> | undefined
}

/** The file's contents, or `undefined` when no rule captured a unit. */
export const renderRuleUniverse = (
  rules: ReadonlyArray<CoverageRule>,
  unitsByRule: Readonly<Record<string, ReadonlyArray<string>>>,
  waived: ReadonlyArray<WaivedRule> = []
): string | undefined => {
  const unitsOf = (selected: ReadonlyArray<CoverageRule>): ReadonlyArray<string> =>
    [...new Set(selected.flatMap((rule) => unitsByRule[rule.name] ?? []))].sort()
  const units = unitsOf(rules)
  if (units.length === 0) {
    return undefined
  }
  const requiring = rules.filter((rule) => rule.required === "captured")
  return (
    [
      ...units,
      ...(waived.length === 0
        ? []
        : [waivedHeader, ...waived.map(({ unit, by }) => `${unit}${waivedSeparator}${by}`)]),
      ...(requiring.length === 0 ? [] : [capturedHeader, ...unitsOf(requiring)])
    ].join("\n") + "\n"
  )
}

export const parseRuleUniverse = (text: string): RuleUniverse => {
  const units: Array<string> = []
  const waived: Array<string> = []
  const captured: Array<string> = []
  let section = units
  let sawCaptured = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === waivedHeader) {
      section = waived
    } else if (line === capturedHeader) {
      section = captured
      sawCaptured = true
    } else if (line.length > 0) {
      section.push(section === waived ? (line.split(waivedSeparator)[0] ?? line) : line)
    }
  }
  const dropped = new Set(waived)
  return {
    expected: units.filter((unit) => !dropped.has(unit)),
    waived,
    requiresCaptured: sawCaptured ? new Set(captured) : undefined
  }
}
