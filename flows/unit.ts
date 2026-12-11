// One unit for an outer harness: a typed brief → a verified change (code, fix) or a verified reading (review, explore) of this checkout → a typed result.
//
//   llm4ts unit --brief brief.json [--answer answer.txt] [--json] [--repo <path>]
//   llm4ts run unit -- --brief brief.json          # the same, through `run`
//
// A unit (ADR 0066) is what an outer coding harness (Claude Code, agy, pi)
// launches when it does its own planning: one small verified change on a
// brief (`code`, `fix`), or a review of commits or an answer about the code
// (`review`, `explore`) that writes nothing, in the directory it is given,
// with no worktree and no branch. It ends with a result at
// .llm4ts/units/<id>/result.json and an exit code: 0 accepted, pass or
// answered, 1 a review's fail, 2 question (run the same brief again with
// --answer), 3 failed, 4 refused before any verdict. The brief's `coder`
// names the agent that codes or reads; LLM4TS_REASONER reviews a writing
// unit's change and judges.
import * as Effect from "effect/Effect"
import { runFlowMain } from "@llm4ts/runner"
import { runUnit } from "@llm4ts/runner/Unit"

const program = Effect.flatMap(
  runUnit({
    argv: process.argv.slice(2),
    environment: process.env,
    // Built-in kits, for a brief that names a pack, are looked for from here.
    flowDir: import.meta.dirname
  }),
  (code) =>
    Effect.sync(() => {
      process.exitCode = code
    })
)

runFlowMain(program)
