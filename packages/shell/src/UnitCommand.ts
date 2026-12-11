// @internal: the unit verb, for Cli
// `llm4ts unit` (ADR 0066): run one unit on a brief through the built-in
// `unit` flow, or forget one. Its exit code is the unit's: 0 accepted, pass
// or answered, 1 a review's fail, 2 question, 3 failed, and 4 when it never
// reached a verdict. So the verb
// reads its own arguments: a usage error from the command parser would exit
// 2, which a harness reads as a question.
import { rm, stat } from "node:fs/promises"
import { resolve } from "node:path"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { refuseNested, unitDir, UnitId, unitRefusedExitCode } from "@llm4ts/flow/Unit"
import { ShellUsageError } from "./ShellErrors.ts"

/** `.llm4ts/units/<id>/` is there but could not be removed. */
export class UnitDropFailed extends Schema.TaggedError<UnitDropFailed>()("UnitDropFailed", {
  dir: Schema.String,
  cause: Schema.Defect()
}) {
  get message(): string {
    return `could not remove ${this.dir}: ${String(this.cause)}`
  }
}

export const unitVerbUsage = [
  "usage: llm4ts unit --brief <file> [--answer <file>] [--json] [--repo <path>]",
  "       llm4ts unit --drop <id> [--repo <path>]"
].join("\n")

/** What `llm4ts unit` was asked to do. */
export type UnitVerb =
  | {
      readonly _tag: "Run"
      readonly brief: string
      readonly answer?: string
      readonly json: boolean
      readonly repo?: string
    }
  | { readonly _tag: "Drop"; readonly id: string; readonly repo?: string }

/** Reads the verb's arguments; the failure is the line to print above the usage. */
export const parseUnitVerb = (argv: ReadonlyArray<string>): Result.Result<UnitVerb, string> => {
  const values: { brief?: string; answer?: string; repo?: string; drop?: string } = {}
  let json = false
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? ""
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1
    const name = equals === -1 ? argument : argument.slice(0, equals)
    const inline = equals === -1 ? undefined : argument.slice(equals + 1)
    if (name === "--json") {
      json = true
      continue
    }
    const key =
      name === "--brief"
        ? "brief"
        : name === "--answer"
          ? "answer"
          : name === "--repo" || name === "-C"
            ? "repo"
            : name === "--drop"
              ? "drop"
              : undefined
    if (key === undefined) {
      return Result.fail(`unknown argument: ${argument}`)
    }
    const value = inline ?? argv[index + 1]
    if (value === undefined || value.length === 0) {
      return Result.fail(`${name} needs a value`)
    }
    if (inline === undefined) {
      index += 1
    }
    values[key] = value
  }
  const repo = values.repo === undefined ? {} : { repo: values.repo }
  if (values.drop !== undefined) {
    return values.brief !== undefined || values.answer !== undefined || json
      ? Result.fail("--drop takes only --repo")
      : Result.succeed({ _tag: "Drop", id: values.drop, ...repo })
  }
  if (values.brief === undefined) {
    return Result.fail("--brief or --drop is required")
  }
  return Result.succeed({
    _tag: "Run",
    brief: values.brief,
    json,
    ...(values.answer === undefined ? {} : { answer: values.answer }),
    ...repo
  })
}

/**
 * Forgets a unit: removes `.llm4ts/units/<id>/` and nothing else. The
 * working tree is the harness's to reset; the result named the base commit.
 */
export const dropUnit = (
  repo: string,
  id: string
): Effect.Effect<string, ShellUsageError | UnitDropFailed> =>
  Effect.gen(function* () {
    const valid = yield* Schema.decodeUnknownEffect(UnitId)(id).pipe(
      Effect.mapError(() => new ShellUsageError({ message: `not a unit id: ${id}` }))
    )
    const dir = unitDir(repo, valid)
    const present = yield* Effect.promise(() =>
      stat(dir).then(
        (found) => found.isDirectory(),
        () => false
      )
    )
    if (!present) {
      return `no unit ${valid} in ${repo}`
    }
    yield* Effect.tryPromise({
      try: () => rm(dir, { recursive: true, force: true }),
      catch: (cause) => UnitDropFailed.make({ dir, cause })
    })
    return `dropped unit ${valid}: removed ${dir}`
  })

/** What the verb needs from the shell: start the `unit` flow in `repo` with these arguments. */
export type UnitLaunch<R = never> = (
  repo: string,
  flowArgs: ReadonlyArray<string>
) => Effect.Effect<number, { readonly message: string }, R>

/** What the verb printed and the exit code it set. */
export interface UnitVerbIo {
  readonly error: (line: string) => Effect.Effect<void>
  readonly log: (line: string) => Effect.Effect<void>
  readonly exit: (code: number) => Effect.Effect<void>
  readonly environment: Readonly<Record<string, string | undefined>>
  readonly cwd: string
}

/** Runs `llm4ts unit …`; every way it stops sets the exit code, none fails. */
export const runUnitVerb = <R>(
  argv: ReadonlyArray<string>,
  launch: UnitLaunch<R>,
  io: UnitVerbIo
): Effect.Effect<void, never, R> =>
  Effect.gen(function* () {
    // Every kind and --drop too: an agent a unit started launches nothing (decision 9).
    yield* refuseNested(io.environment)
    const parsed = parseUnitVerb(argv)
    if (Result.isFailure(parsed)) {
      return yield* new ShellUsageError({ message: `${parsed.failure}\n${unitVerbUsage}` })
    }
    const verb = parsed.success
    const repo = resolve(io.cwd, verb.repo ?? ".")
    if (verb._tag === "Drop") {
      yield* io.log(yield* dropUnit(repo, verb.id))
      return yield* io.exit(0)
    }
    const code = yield* launch(repo, [
      "--brief",
      resolve(io.cwd, verb.brief),
      ...(verb.answer === undefined ? [] : ["--answer", resolve(io.cwd, verb.answer)]),
      ...(verb.json ? ["--json"] : []),
      "--repo",
      repo
    ])
    return yield* io.exit(code)
  }).pipe(
    Effect.catch((error) =>
      Effect.andThen(io.error(`llm4ts unit: ${error.message}`), io.exit(unitRefusedExitCode))
    )
  )
