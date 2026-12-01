// @internal: the story executor's replaceable dependencies as services, for Stories
/**
 * What the story executor runs but does not own (ADR 0062): the target's
 * gates, the test gate alone, the worktree setup and the story judge. Each
 * is a service with a `Live` layer over the function a flow has, and a
 * `Noop` for a caller that does not care. An option of the same name, when
 * given, wins: `implementStoriesFlow` reads a service only for what its
 * options leave unset.
 */
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { FlowAborted } from "./FlowError.ts"
import { ReviewResult } from "./ReviewModel.ts"
import type { StoriesOptions } from "./StoriesModel.ts"

/** The target's gates in a directory. */
export class StoryGateRunner extends Context.Service<
  StoryGateRunner,
  { readonly run: StoriesOptions["gates"] }
>()("@llm4ts/flow/Stories/StoryGateRunner") {}

/** The gate command that runs the tests, alone: the one flaky rerun and the red phase's proof. */
export class StoryTestGate extends Context.Service<
  StoryTestGate,
  { readonly run: NonNullable<StoriesOptions["testGate"]> }
>()("@llm4ts/flow/Stories/StoryTestGate") {}

/** What makes a story's worktree ready. */
export class StoryWorktreeSetup extends Context.Service<
  StoryWorktreeSetup,
  { readonly run: NonNullable<StoriesOptions["setup"]> }
>()("@llm4ts/flow/Stories/StoryWorktreeSetup") {}

/** The story judge. */
export class StoryJudge extends Context.Service<
  StoryJudge,
  { readonly judge: NonNullable<StoriesOptions["judge"]> }
>()("@llm4ts/flow/Stories/StoryJudge") {}

export const StoryGateRunnerLive = (run: StoriesOptions["gates"]) =>
  Layer.succeed(StoryGateRunner)({ run })

export const StoryTestGateLive = (run: NonNullable<StoriesOptions["testGate"]>) =>
  Layer.succeed(StoryTestGate)({ run })

export const StoryWorktreeSetupLive = (run: NonNullable<StoriesOptions["setup"]>) =>
  Layer.succeed(StoryWorktreeSetup)({ run })

export const StoryJudgeLive = (judge: NonNullable<StoriesOptions["judge"]>) =>
  Layer.succeed(StoryJudge)({ judge })

const clean = ReviewResult.make({ issues: [] })

/** Gates that are always green, for a caller that has none. */
export const StoryGateRunnerNoop = StoryGateRunnerLive(() => Effect.succeed(clean))

/** A judge that clears every story. */
export const StoryJudgeNoop = StoryJudgeLive(() => Effect.succeed(clean))

/** What `implementStoriesFlow` takes: the options, with the gates left to `StoryGateRunner` if unset. */
export type StoriesInput = Omit<StoriesOptions, "gates"> & {
  readonly gates?: StoriesOptions["gates"]
}

/**
 * The options with every service-backed one they leave unset read from its
 * service, when the caller provided it. No gates at all, as an option or a
 * service, stops the run before any story starts.
 */
export const resolveStoryServices = Effect.fnUntraced(function* (
  given: StoriesInput
): Effect.fn.Return<StoriesOptions, FlowAborted> {
  const gateRunner = yield* Effect.serviceOption(StoryGateRunner)
  const testGate = yield* Effect.serviceOption(StoryTestGate)
  const setup = yield* Effect.serviceOption(StoryWorktreeSetup)
  const judge = yield* Effect.serviceOption(StoryJudge)
  const gates = given.gates ?? Option.getOrUndefined(gateRunner)?.run
  if (gates === undefined) {
    return yield* FlowAborted.make({
      message: "the story executor has no gates: pass `gates`, or provide StoryGateRunner"
    })
  }
  return {
    ...(Option.isSome(testGate) ? { testGate: testGate.value.run } : {}),
    ...(Option.isSome(setup) ? { setup: setup.value.run } : {}),
    ...(Option.isSome(judge) ? { judge: judge.value.judge } : {}),
    ...given,
    gates
  }
})
