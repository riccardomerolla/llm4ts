import { describe, it, assert } from "@effect/vitest"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import {
  commitAll,
  failureReport,
  git,
  initRepo,
  installStub,
  makeFixture,
  runFlow,
  stubProgram,
  write,
  type Fixture
} from "./support/smoke.ts"

/**
 * epic-stories end to end against a stubbed coding agent: the entry script,
 * its flags, the planner, the worktrees, the gates, the story review, the
 * judge, the merge into the epic branch and the landing, as one black box.
 *
 * This is the net under the refactor of `runEpicStories` and
 * `implementStory` (specs/pending/epic-stories-refactor.md): nothing here
 * names an internal, so it holds across every move.
 */
const epic = "Add two notes"

/** The stub: every seat is `claude`, told apart by what its prompt says. */
const responder = (
  options: { readonly judge?: string; readonly testFirst?: boolean } = {}
): string =>
  [
    "(prompt) => {",
    "  const log = process.env.SMOKE_CALLS",
    '  const note = (kind) => { if (log) fs.appendFileSync(log, kind + "\\n") }',
    `  const testFirst = ${options.testFirst === true}`,
    "  const story = (id, dependsOn, extra = {}) => ({",
    "    id, title: `Note ${id}`, description: `Write the note ${id}.`, dependsOn,",
    "    owned: [`notes/${id}.txt`, `notes/${id}.test.ts`], sharedReadOnly: [],",
    '    readFirst: ["README.md"],',
    "    acceptance: testFirst ? [`the note ${id} exists`, `the note ${id} names itself`] : [],",
    "    provides: [`notes/${id}.txt`], ...extra",
    "  })",
    '  if (prompt.includes("You supervise a team of coding agents")) {',
    '    note("supervisor")',
    "    return JSON.stringify({",
    '      diagnosis: "the note is incomplete",',
    '      tasks: [{ title: "Complete the note", description: "Write the missing line." }],',
    '      advice: "Keep the note to one line."',
    "    })",
    "  }",
    '  if (prompt.includes("The epic below is finished")) {',
    '    note("refine")',
    '    return JSON.stringify({ stories: [story("gamma", [])], notPlanned: [] })',
    "  }",
    '  if (prompt.includes("orchestrator of a parallel implementation")) {',
    '    note("plan")',
    "    return JSON.stringify({",
    '      epicId: "x", epic: "x",',
    '      stories: [story("alpha", [], testFirst ? { kind: "foundation" } : {}), story("beta", ["alpha"])]',
    "    })",
    "  }",
    '  if (prompt.includes("Red phase of the story")) {',
    '    note("red")',
    '    const id = path.basename(process.cwd()).replace(/^r\\d+-/, "")',
    "    const tags = prompt.match(/\\[[a-z-]+#\\d+\\]/g) ?? []",
    '    fs.mkdirSync("notes", { recursive: true })',
    '    fs.writeFileSync(`notes/${id}.test.ts`, tags.map((tag) => `it("${tag} holds", () => {})`).join("\\n") + "\\n")',
    '    return "Wrote the red tests."',
    "  }",
    '  if (prompt.includes("Test-first, task") && !prompt.includes("Your tests for this task are written")) {',
    '    note("task-tests")',
    '    const id = path.basename(process.cwd()).replace(/^r\\d+-/, "")',
    "    const tags = prompt.match(/\\[[a-z-]+#\\d+\\]/g) ?? []",
    '    fs.mkdirSync("notes", { recursive: true })',
    '    fs.writeFileSync(`notes/${id}.test.ts`, [...new Set(tags)].map((tag) => `it("${tag} holds", () => {})`).join("\\n") + "\\n")',
    '    return "Wrote the tests of the task."',
    "  }",
    '  if (prompt.includes("planning the implementation of ONE story") && prompt.includes("one task at a time")) {',
    '    note("tasks")',
    "    return JSON.stringify({",
    '      epicId: "x",',
    "      tasks: [",
    '        { title: "Write the note", description: "Write the note file.\\nSatisfies: 1, 2\\nTests: the note exists and names itself", completed: false },',
    '        { title: "Tidy the note", description: "Leave the note tidy.\\nTests: none, nothing to check", completed: false }',
    "      ]",
    "    })",
    "  }",
    '  if (prompt.includes("planning the implementation of ONE story")) {',
    '    note("tasks")',
    "    return JSON.stringify({",
    '      epicId: "x",',
    '      tasks: [{ title: "Write the note", description: "Write the note file.", completed: false }]',
    "    })",
    "  }",
    '  if (prompt.includes("Judge what it shows")) {',
    '    note("judge")',
    `    return (${options.judge ?? "() => JSON.stringify({ scores: ['provides', 'scope', 'house-style', 'tests'].map((name) => ({ name, score: 2, reasoning: 'ok' })) })"})(prompt)`,
    "  }",
    '  if (prompt.includes("Report problems as JSON")) {',
    '    note("lens")',
    '    return JSON.stringify({ issues: [], summary: "clean" })',
    "  }",
    '  note("coder")',
    '  const id = path.basename(process.cwd()).replace(/^r\\d+-/, "")',
    '  fs.mkdirSync("notes", { recursive: true })',
    "  fs.appendFileSync(`notes/${id}.txt`, `note ${id}\\n`)",
    '  return "Wrote the note."',
    "}"
  ].join("\n")

const settings = (fixture: Fixture): Record<string, string> => ({
  LLM4TS_GATES: "true",
  LLM4TS_WORKTREE_SETUP: "",
  LLM4TS_ROSTER: "none",
  SMOKE_CALLS: join(fixture.root, "calls.log")
})

const start = (judge?: string, testFirst = false): Fixture => {
  const fixture = makeFixture()
  initRepo(fixture.target)
  write(fixture.target, "README.md", "# notes\n")
  commitAll(fixture.target, "init")
  installStub(
    fixture,
    stubProgram(responder({ ...(judge === undefined ? {} : { judge }), testFirst }))
  )
  return fixture
}

const run = (
  fixture: Fixture,
  flags: ReadonlyArray<string>,
  task: string | undefined = epic,
  more: Record<string, string> = {}
) =>
  runFlow(fixture, "epic-stories", fixture.target, { ...settings(fixture), ...more }, task, flags)

const calls = (fixture: Fixture): ReadonlyArray<string> => {
  const path = join(fixture.root, "calls.log")
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : []
}

const count = (all: ReadonlyArray<string>, kind: string): number =>
  all.filter((entry) => entry === kind).length

const epicDir = (fixture: Fixture): string => {
  const root = join(fixture.target, ".llm4ts", "epics")
  const [only] = readdirSync(root).filter((name) => existsSync(join(root, name, "plan.md")))
  return join(root, only ?? "")
}

const timeout = 120_000

describe("epic-stories smoke", () => {
  it(
    "--plan-only writes the plan and runs no coder",
    () => {
      const fixture = start()
      const result = run(fixture, ["--plan-only"])
      assert.strictEqual(result.status, 0, failureReport("plan-only", result))
      const plan = readFileSync(join(epicDir(fixture), "plan.md"), "utf8")
      assert.include(plan, '"alpha"')
      assert.include(plan, '"beta"')
      assert.include(result.stdout, "story plan: 2 stories")
      assert.deepStrictEqual(calls(fixture), ["plan"])
    },
    timeout
  )

  it(
    "runs the stories in dependency order, merges them into the epic branch, resumes, lists and lands",
    () => {
      const fixture = start()
      const first = run(fixture, ["--no-test-first"])
      assert.strictEqual(first.status, 0, failureReport("run", first))
      assert.include(first.stdout, "2 done, 0 failed, 0 waiting", failureReport("run", first))
      const dir = epicDir(fixture)
      const branch = `epic/${dir.split("/").pop() ?? ""}`
      assert.strictEqual(git(fixture.target, "show", `${branch}:notes/alpha.txt`), "note alpha\n")
      assert.strictEqual(git(fixture.target, "show", `${branch}:notes/beta.txt`), "note beta\n")
      for (const file of ["report.md", "board.md", "stories/alpha.findings.md"]) {
        assert.isTrue(existsSync(join(dir, file)), `${file} is written`)
      }
      // One plan, then per story: its tasks, a coder turn, the lenses, a judge.
      const ran = calls(fixture)
      assert.strictEqual(count(ran, "plan"), 1)
      assert.strictEqual(count(ran, "tasks"), 2)
      assert.strictEqual(count(ran, "coder"), 2)
      assert.strictEqual(count(ran, "judge"), 2)
      assert.isAbove(count(ran, "lens"), 0)
      // alpha is judged before beta's tasks are planned: beta waits for the merge.
      assert.isBelow(ran.indexOf("judge"), ran.lastIndexOf("tasks"))

      // A rerun finds every story merged and asks no seat anything.
      const again = run(fixture, ["--no-test-first"])
      assert.strictEqual(again.status, 0, failureReport("rerun", again))
      assert.include(again.stdout, "2 done, 0 failed, 0 waiting")
      assert.deepStrictEqual(calls(fixture), ran)

      const listed = run(fixture, ["--list"], undefined)
      assert.strictEqual(listed.status, 0, failureReport("list", listed))
      assert.include(listed.stdout, "2/2")

      const landed = run(fixture, ["--land", "main"], undefined)
      assert.strictEqual(landed.status, 0, failureReport("land", landed))
      assert.include(landed.stdout, "landed on main")
      assert.strictEqual(git(fixture.target, "show", "main:notes/beta.txt"), "note beta\n")
    },
    timeout
  )

  it(
    "a failed story goes to the supervisor, gets a task and is retried to done",
    () => {
      // The judge clears a story only once the supervisor has been asked about it.
      const afterSupervisor =
        "() => { const seen = fs.existsSync(process.env.SMOKE_CALLS) && fs.readFileSync(process.env.SMOKE_CALLS, 'utf8').includes('supervisor'); return JSON.stringify({ scores: ['provides', 'scope', 'house-style', 'tests'].map((name) => ({ name, score: name === 'provides' && !seen ? 1 : 2, reasoning: 'the note is incomplete' })) }) }"
      const fixture = start(afterSupervisor)
      const result = run(fixture, ["--no-test-first", "--no-rescue", "--review-rounds", "1"])
      assert.strictEqual(result.status, 0, failureReport("supervised", result))
      assert.include(result.stdout, "2 done, 0 failed, 0 waiting", failureReport("sup", result))
      assert.include(result.stdout, "supervisor — the note is incomplete; retrying with 1 task(s)")
      const ran = calls(fixture)
      // Asked once, about alpha; beta then passes on its own.
      assert.strictEqual(count(ran, "supervisor"), 1)
      const dir = epicDir(fixture)
      assert.include(
        readFileSync(join(dir, "stories", "alpha.plan.md"), "utf8"),
        "Supervisor 1: Complete the note"
      )
    },
    timeout
  )

  it(
    "--refine plans a follow-up round on a finished epic and runs it",
    () => {
      const fixture = start()
      const first = run(fixture, ["--no-test-first"])
      assert.strictEqual(first.status, 0, failureReport("run", first))
      const refined = run(fixture, ["--no-test-first", "--refine"], "Add a third note")
      assert.strictEqual(refined.status, 0, failureReport("refine", refined))
      assert.include(refined.stdout, "refine round 1: 1 follow-up stories")
      assert.include(refined.stdout, "round 1: 1 done, 0 failed, 0 waiting")
      const dir = epicDir(fixture)
      assert.isTrue(existsSync(join(dir, "rounds", "1", "plan.md")))
      const branch = `epic/${dir.split("/").pop() ?? ""}`
      assert.strictEqual(git(fixture.target, "show", `${branch}:notes/gamma.txt`), "note gamma\n")
      assert.strictEqual(count(calls(fixture), "refine"), 1)
    },
    timeout
  )

  it(
    "--defer-findings: non-blocking findings wait, then run as one refine round",
    () => {
      const warned =
        "() => JSON.stringify({ scores: ['provides', 'scope', 'house-style', 'tests'].map((name) => ({ name, score: name === 'house-style' ? 1 : 2, reasoning: 'a house rule is bent' })) })"
      const fixture = start(warned)
      const result = run(fixture, ["--no-test-first", "--defer-findings"])
      assert.strictEqual(result.status, 0, failureReport("defer", result))
      // The epic's two stories merge with their finding deferred, one verdict each.
      assert.include(result.stdout, "2 done, 0 failed, 0 waiting", failureReport("defer", result))
      assert.include(result.stdout, "refine round 1 plan (deferred findings)")
      assert.include(result.stdout, "round 1: 1 done, 0 failed, 0 waiting")
      const dir = epicDir(fixture)
      assert.include(readFileSync(join(dir, "stories", "alpha.deferred.md"), "utf8"), "house-style")
      const ran = calls(fixture)
      assert.strictEqual(count(ran, "refine"), 1)
      assert.strictEqual(count(ran, "judge"), 3)
      // The round's own deferral is listed, never planned again.
      assert.isTrue(existsSync(join(dir, "rounds", "1", "stories", "r1-gamma.deferred.md")))
    },
    timeout
  )

  it(
    "test-first by default: each task writes its tests, then its code; none for a foundation story",
    () => {
      const fixture = start(undefined, true)
      const result = run(fixture, [])
      assert.strictEqual(result.status, 0, failureReport("task tests", result))
      assert.include(result.stdout, "2 done, 0 failed, 0 waiting", failureReport("tt", result))
      const ran = calls(fixture)
      // No story-level red phase. alpha is a foundation story (ADR 0061): its tasks
      // write no tests first. beta's first task does, after its tasks are planned
      // and before its code; its second task says it has nothing to test.
      assert.strictEqual(count(ran, "red"), 0)
      assert.strictEqual(count(ran, "task-tests"), 1)
      const written = ran.indexOf("task-tests")
      assert.strictEqual(ran[written - 1], "tasks")
      assert.strictEqual(ran[written + 1], "coder")
      assert.include(result.stdout, 'task "Write the note" wrote and froze 1 test file(s)')
      const dir = epicDir(fixture)
      const branch = `epic/${dir.split("/").pop() ?? ""}`
      const tests = git(fixture.target, "show", `${branch}:notes/beta.test.ts`)
      assert.include(tests, "[beta#1]")
      assert.include(tests, "[beta#2]")
      assert.include(
        git(fixture.target, "log", "--format=%s", branch),
        'beta: tests for "Write the note"'
      )
      const red = readFileSync(join(dir, "stories", "beta.red.json"), "utf8")
      assert.include(red, '"notes/beta.test.ts"')
      assert.include(red, '"Write the note"')
    },
    timeout
  )

  it(
    "LLM4TS_TEST_FIRST_PER=story: red tests before the tasks, except for a foundation story",
    () => {
      const fixture = start(undefined, true)
      const result = run(fixture, [], epic, { LLM4TS_TEST_FIRST_PER: "story" })
      assert.strictEqual(result.status, 0, failureReport("test-first", result))
      assert.include(result.stdout, "2 done, 0 failed, 0 waiting", failureReport("tf", result))
      const ran = calls(fixture)
      // alpha is a foundation story (ADR 0061): no red phase. beta gets one, before its tasks.
      assert.strictEqual(count(ran, "red"), 1)
      assert.isBelow(ran.indexOf("red"), ran.lastIndexOf("tasks"))
      assert.isAbove(ran.indexOf("red"), ran.indexOf("tasks"))
      const dir = epicDir(fixture)
      const branch = `epic/${dir.split("/").pop() ?? ""}`
      assert.include(git(fixture.target, "show", `${branch}:notes/beta.test.ts`), "[beta#1]")
    },
    timeout
  )

  it(
    "a story the judge never clears fails, holds its dependent and fails the run",
    () => {
      const never =
        "() => JSON.stringify({ scores: ['provides', 'scope', 'house-style', 'tests'].map((name) => ({ name, score: name === 'provides' ? 1 : 2, reasoning: 'the note is incomplete' })) })"
      const fixture = start(never)
      const result = run(fixture, [
        "--no-test-first",
        "--no-rescue",
        "--no-supervisor",
        "--review-rounds",
        "2"
      ])
      assert.notStrictEqual(result.status, 0, failureReport("failing run", result))
      const out = `${result.stdout}\n${result.stderr}`
      assert.include(out, "0 done, 1 failed, 1 waiting", failureReport("failing run", result))
      assert.include(out, "judge not cleared after 2 story review rounds")
      assert.include(out, "llm4ts run epic-retro")
      // beta never started: one story's tasks, two judge verdicts.
      const ran = calls(fixture)
      assert.strictEqual(count(ran, "tasks"), 1)
      assert.strictEqual(count(ran, "judge"), 2)
    },
    timeout
  )
})
