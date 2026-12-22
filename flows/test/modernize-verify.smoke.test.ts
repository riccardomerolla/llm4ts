import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { assert, describe, it } from "@effect/vitest"
import {
  commitAll,
  failureReport,
  git,
  initRepo,
  installStub,
  makeFixture,
  runFlow,
  smokeTimeout,
  stubProgram,
  type Fixture,
  write,
  writeExecutable
} from "./support/smoke.ts"

/**
 * Phase 4 with the model stubbed but the equivalence machinery real: vectors
 * are generated, written as JSONL, replayed through the pack's own `replay:`
 * command as a subprocess, and diffed under the pack's comparison policy.
 *
 * The replay script is a genuine harness — it reads a vector on stdin and
 * prints observations on stdout — so the wiring under test is the same one a
 * production run uses. Whether the run proves equivalence or files fixes is
 * decided by that script alone.
 */
const vectors = {
  vectors: [
    {
      id: "happy-path",
      rules: ["0100-VALIDATE-INPUT"],
      inputs: { amount: "100.00" },
      observations: [
        { kind: "record", channel: "LEDGER", op: "", key: {}, fields: { amount: "100.00" } }
      ]
    },
    {
      id: "reject-overdraft",
      rules: ["0200-POST-LEDGER"],
      inputs: { amount: "-1.00" },
      observations: [
        { kind: "record", channel: "REJECT", op: "", key: {}, fields: { reason: "OVERDRAFT" } }
      ]
    }
  ]
}

const triage = {
  fixes: [
    {
      title: "Reject reason must be OVERDRAFT",
      spec: "The spec requires reason=OVERDRAFT; the implementation emits DECLINED.",
      taskTitle: "Emit OVERDRAFT as the reject reason",
      taskDescription: "Align the reject record with rule 0200-POST-LEDGER."
    }
  ]
}

const responder = [
  "(prompt) => {",
  // modernize-review, for the target that is judged after it merged.
  '  if (prompt.includes("Distill them:")) {',
  "    return JSON.stringify({ fixes: [], improvements: [], lessons: [] })",
  "  }",
  '  if (prompt.includes("Report problems as JSON")) {',
  '    return JSON.stringify({ issues: [], summary: "clean" })',
  "  }",
  '  if (prompt.includes("spec-compliance")) {',
  "    return JSON.stringify({",
  "      scores: [",
  '        { name: "spec-compliance", score: 2, reasoning: "ok" },',
  '        { name: "scenario-coverage", score: 2, reasoning: "ok" }',
  "      ],",
  '      summary: "ok"',
  "    })",
  "  }",
  '  if (prompt.includes("Generate equivalence test vectors")) {',
  `    return ${JSON.stringify(JSON.stringify(vectors))}`,
  "  }",
  '  if (prompt.includes("replayed test vectors against the implementation")) {',
  `    return ${JSON.stringify(JSON.stringify(triage))}`,
  "  }",
  '  return "{}"',
  "}"
].join("\n")

/**
 * A faithful replay harness: it echoes back each vector's own expected
 * observations, so equivalence holds. `REPLAY_BREAK` makes it emit a wrong
 * reason code instead, which is what a real regression looks like.
 */
const replayScript = [
  "#!/bin/sh",
  "exec node -e '",
  "const chunks = []",
  'process.stdin.on("data", (c) => chunks.push(c))',
  'process.stdin.on("end", () => {',
  '  const vector = JSON.parse(Buffer.concat(chunks).toString("utf8"))',
  "  const actual = vector.observations.map((observation) => {",
  "    if (process.env.REPLAY_BREAK && observation.fields && observation.fields.reason) {",
  '      return { ...observation, fields: { ...observation.fields, reason: "DECLINED" } }',
  "    }",
  "    return observation",
  "  })",
  "  process.stdout.write(JSON.stringify(actual))",
  "})",
  "'"
].join("\n")

const judgedSpec = "# ACCTXFR\n\nRule 1: post the ledger.\n"

const blobOf = (contents: string): string =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(contents)}\0${contents}`)
    .digest("hex")

const storedVerdict = (status: string, issues: ReadonlyArray<object> = []): string =>
  JSON.stringify({
    fingerprint: "f",
    result: {
      issues,
      summary: "judge:ACCTXFR",
      status,
      files: {
        "docs/specs/ACCTXFR.md": blobOf(judgedSpec),
        "features/acctxfr.feature": blobOf("Feature: ACCTXFR\n")
      }
    }
  })

const seedTarget = (fixture: Fixture): void => {
  initRepo(fixture.target)
  write(fixture.target, "docs/specs/ACCTXFR.md", judgedSpec)
  write(fixture.target, "docs/specs/traceability.md", "0100-VALIDATE-INPUT — Rule 1\n")
  // The frozen rule universe extraction wrote; verify reports against it and
  // never re-enumerates from legacy source.
  write(
    fixture.target,
    "docs/specs/rules.txt",
    "0100-VALIDATE-INPUT\n0200-POST-LEDGER\n0300-AUDIT\n"
  )
  write(fixture.target, "features/acctxfr.feature", "Feature: ACCTXFR\n")
  write(
    fixture.target,
    "docs/modernization/plan.md",
    "# Plan: meridian-transfers\n\n## [x] Implement transfer posting\nDone.\n"
  )
  write(
    fixture.target,
    "docs/modernization/provenance.json",
    JSON.stringify({
      schema: 1,
      pack: "smoke",
      llm4tsVersion: "0.0.0-test",
      createdAt: "2026-01-01T00:00:00.000Z",
      seats: {},
      specs: {},
      gateVerdicts: {},
      fixSpecs: []
    })
  )
  // What modernize-implement's judge left behind for verify to read.
  write(fixture.target, "docs/modernization/gate/ACCTXFR.json", storedVerdict("pass"))
  writeExecutable(fixture.target, "scripts/replay.sh", replayScript)
  commitAll(fixture.target, "seeded target")
}

describe(
  "modernize-verify end to end (model stubbed, replay real)",
  { timeout: smokeTimeout },
  () => {
    it("generates vectors, replays them, and proves equivalence", () => {
      const fixture = makeFixture()
      try {
        seedTarget(fixture)
        installStub(fixture, stubProgram(responder))

        const result = runFlow(fixture, "modernize-verify", fixture.target)
        assert.strictEqual(result.status, 0, failureReport("verify", result))

        // Vectors are persisted per program so a rerun resumes.
        const vectorFile = join(fixture.target, "docs/modernization/vectors/ACCTXFR.jsonl")
        assert.isTrue(existsSync(vectorFile), "vectors should persist per program")
        const lines = readFileSync(vectorFile, "utf8").trim().split("\n")
        assert.lengthOf(lines, 2, "both generated vectors should be written")
        for (const line of lines) {
          const parsed: unknown = JSON.parse(line)
          assert.isObject(parsed)
        }

        // The report covers the FROZEN rule universe, including the rule no
        // vector exercises — that gap is the point of reporting against rules.txt.
        const report = readFileSync(
          join(fixture.target, "docs/modernization/equivalence.md"),
          "utf8"
        )
        assert.include(report, "0100-VALIDATE-INPUT")
        assert.include(report, "0200-POST-LEDGER")
        assert.include(report, "unexercised", "0300-AUDIT has no vector and must be flagged")

        // Provenance carries the equivalence report's hash: the clean-room receipt.
        const provenance = readFileSync(
          join(fixture.target, "docs/modernization/provenance.json"),
          "utf8"
        )
        assert.include(provenance, '"equivalenceReport"')

        // No failures, so no fix specs and no plan increment.
        assert.isFalse(existsSync(join(fixture.target, "docs/specs/fixes")))
        const plan = readFileSync(join(fixture.target, "docs/modernization/plan.md"), "utf8")
        assert.notInclude(plan, "Emit OVERDRAFT as the reject reason")
      } finally {
        rmSync(fixture.root, { recursive: true, force: true })
      }
    })

    it("triages a mismatch into fix specs and plan tasks, and fails the run", () => {
      const fixture = makeFixture()
      try {
        seedTarget(fixture)
        installStub(fixture, stubProgram(responder))

        // The harness now emits the wrong reason code for the reject vector.
        const result = runFlow(fixture, "modernize-verify", fixture.target, { REPLAY_BREAK: "1" })
        assert.notStrictEqual(result.status, 0, "a failing vector must fail the phase")
        assert.include(`${result.stdout}${result.stderr}`, "equivalence not proven")

        // The mismatch is reported, not swallowed.
        const report = readFileSync(
          join(fixture.target, "docs/modernization/equivalence.md"),
          "utf8"
        )
        assert.include(report, "DECLINED", "the actual value should appear in the report")

        // Triage filed a fix spec and appended a plan task for another pass.
        const fix = join(fixture.target, "docs/specs/fixes/fix-reject-reason-must-be-overdraft.md")
        assert.isTrue(existsSync(fix), "a fix spec should be filed for the root cause")
        assert.include(readFileSync(fix, "utf8"), "OVERDRAFT")
        const plan = readFileSync(join(fixture.target, "docs/modernization/plan.md"), "utf8")
        assert.include(plan, "## [ ] Emit OVERDRAFT as the reject reason")
      } finally {
        rmSync(fixture.root, { recursive: true, force: true })
      }
    })

    it("fails on a truncated or missing judge verdict although every vector is green", () => {
      const finding = { severity: "Critical", title: "judge[ACCTXFR]: gap", description: "" }
      const cases = [
        [storedVerdict("truncated"), "truncated"],
        [storedVerdict("truncated", [finding]), "truncated"],
        [JSON.stringify({ fingerprint: "f", result: { issues: [], summary: "" } }), "unknown"],
        [undefined, "unknown"]
      ] as const
      for (const [judged, status] of cases) {
        const fixture = makeFixture()
        try {
          seedTarget(fixture)
          if (judged === undefined) {
            rmSync(join(fixture.target, "docs/modernization/gate"), { recursive: true })
          } else {
            write(fixture.target, "docs/modernization/gate/ACCTXFR.json", judged)
          }
          commitAll(fixture.target, "judged")
          installStub(fixture, stubProgram(responder))
          const result = runFlow(fixture, "modernize-verify", fixture.target)
          const output = `${result.stdout}${result.stderr}`
          assert.notStrictEqual(result.status, 0, failureReport("verify", result))
          assert.include(output, "2/2 vectors green")
          assert.include(output, `equivalence not proven (${status})`)
          assert.include(output, `ACCTXFR: ${status}`)
          const read = (name: string) =>
            readFileSync(join(fixture.target, "docs/modernization", name), "utf8")
          assert.include(read("equivalence.md"), `| ACCTXFR | ${status} |`)
          assert.include(read("provenance.json"), `"verdictStatuses":{"ACCTXFR":"${status}"}`)
        } finally {
          rmSync(fixture.root, { recursive: true, force: true })
        }
      }
    })

    it("fails when vectors came from a truncated prompt, also on the resumed run", () => {
      const fixture = makeFixture()
      try {
        seedTarget(fixture)
        installStub(fixture, stubProgram(responder))
        const environment = { LLM4TS_CONTEXT_BUDGET: "1000" }
        for (const attempt of [environment, {}]) {
          const result = runFlow(fixture, "modernize-verify", fixture.target, attempt)
          assert.notStrictEqual(result.status, 0, failureReport("verify", result))
          assert.include(
            `${result.stdout}${result.stderr}`,
            "ACCTXFR: truncated — its vectors were generated from a truncated prompt"
          )
        }
      } finally {
        rmSync(fixture.root, { recursive: true, force: true })
      }
    })

    it("fails a rule that requires a captured vector and only has a generated one", () => {
      const fixture = makeFixture()
      try {
        seedTarget(fixture)
        installStub(fixture, stubProgram(responder))
        const manifest = join(fixture.packDir, "pack.md")
        writeFileSync(
          manifest,
          readFileSync(manifest, "utf8").replace(
            "## Coverage: cobol-paragraph\n\n",
            "## Coverage: cobol-paragraph\n\nrequired: captured\n"
          )
        )

        // A rules.txt from before the pack asked cannot be verified against it.
        const stale = runFlow(fixture, "modernize-verify", fixture.target)
        assert.notStrictEqual(stale.status, 0, failureReport("verify", stale))
        assert.include(`${stale.stdout}${stale.stderr}`, "does not say for which units")

        write(
          fixture.target,
          "docs/specs/rules.txt",
          "0100-VALIDATE-INPUT\n0200-POST-LEDGER\n# requires captured\n0200-POST-LEDGER\n"
        )
        const result = runFlow(fixture, "modernize-verify", fixture.target)
        const output = `${result.stdout}${result.stderr}`
        assert.notStrictEqual(result.status, 0, failureReport("verify", result))
        assert.include(output, "equivalence not proven (unsupported)")
        assert.include(output, "rules: 1 pass, 1 unsupported")
        const report = readFileSync(
          join(fixture.target, "docs/modernization/equivalence.md"),
          "utf8"
        )
        assert.include(report, "| 0100-VALIDATE-INPUT | 1/1 | — | pass |")
        assert.include(report, "| 0200-POST-LEDGER | 1/1 | — | unsupported |")
      } finally {
        rmSync(fixture.root, { recursive: true, force: true })
      }
    })

    it("judges a merged target from a named commit, then notices later edits", () => {
      const fixture = makeFixture()
      try {
        seedTarget(fixture)
        rmSync(join(fixture.target, "docs/modernization/gate"), { recursive: true })
        commitAll(fixture.target, "no verdict yet")
        const base = git(fixture.target, "rev-parse", "HEAD").trim()
        const source = "src/Acctxfr.java"
        const original = "class Acctxfr { void post() {} }\n"
        write(fixture.target, source, original)
        commitAll(fixture.target, "implementation, merged to main")
        installStub(fixture, stubProgram(responder))

        const verify = () => {
          const result = runFlow(fixture, "modernize-verify", fixture.target)
          return { result, output: `${result.stdout}${result.stderr}` }
        }
        assert.include(verify().output, "ACCTXFR: unknown — no judge verdict is stored")

        const plain = runFlow(fixture, "modernize-review", fixture.target)
        assert.notStrictEqual(plain.status, 0, "main has no diff against itself")
        assert.include(`${plain.stdout}${plain.stderr}`, "LLM4TS_JUDGE_BASE")

        const review = runFlow(fixture, "modernize-review", fixture.target, {
          LLM4TS_JUDGE_BASE: base
        })
        assert.strictEqual(review.status, 0, failureReport("review", review))
        const green = verify()
        assert.strictEqual(green.result.status, 0, failureReport("verify", green.result))

        // Uncommitted, then committed: neither is what the judge read.
        write(fixture.target, source, "class Acctxfr { }\n")
        const stale = `ACCTXFR: unknown — the judge has not read the current ${source}`
        assert.include(verify().output, stale)
        const committed = verify()
        assert.notStrictEqual(committed.result.status, 0, failureReport("verify", committed.result))
        assert.include(committed.output, stale)

        write(fixture.target, source, original)
        commitAll(fixture.target, "revert")
        const reverted = verify()
        assert.strictEqual(reverted.result.status, 0, failureReport("verify", reverted.result))
      } finally {
        rmSync(fixture.root, { recursive: true, force: true })
      }
    })
  }
)
