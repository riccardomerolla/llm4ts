// @internal: seat settings for EpicStories
// Seat settings for epic-stories: a local coder server, its health, and where worktrees go. Part of the epic-stories shell (`epic-stories.ts` re-exports it).
import { httpProbe } from "./ExecutorRoster.ts"
import { join } from "node:path"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import { type FlowError } from "@llm4ts/flow/FlowError"
import { Info, type FlowEventsShape } from "@llm4ts/flow/FlowEvents"
import { settingValue } from "@llm4ts/flow/Settings"
import { FlowAborted } from "./index.ts"

/**
 * The local single-model server a coder seat points at, if any: pi's
 * `lmstudio/…` and `ollama/…` model specs, codex's `--config model_provider=lmstudio`,
 * a claude seat with `ANTHROPIC_BASE_URL` on a loopback host. Such a server serves
 * one generation at a time, so parallel coders queue and a queued request is cut
 * off after a few minutes — the flow warns when concurrency is above one.
 */
export const localCoderServer = (
  model: string | undefined,
  flags: Readonly<Record<string, string>>,
  environment: Readonly<Record<string, string | undefined>>
): string | undefined => {
  const spec = (model ?? "").trim().toLowerCase()
  for (const provider of ["lmstudio", "lm-studio", "ollama", "mlx"]) {
    if (spec.startsWith(`${provider}/`)) {
      return provider
    }
  }
  const configured = Object.entries(flags).find(
    ([key, value]) => key === "config" && /^model_provider=(lmstudio|ollama)/.test(value)
  )
  if (configured !== undefined) {
    return configured[1].slice("model_provider=".length)
  }
  const base = environment.ANTHROPIC_BASE_URL ?? environment.OPENAI_BASE_URL ?? ""
  return /^(https?:\/\/)?(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(:|\/|$)/.test(base)
    ? "local"
    : undefined
}

/**
 * Where an epic's story worktrees live: `LLM4TS_WORKTREE_ROOT/<epicId>`, by
 * default `<repo>.worktrees/<epicId>` BESIDE the repository. Nested inside
 * it, a coder's parent directory is the epic checkout, and coders cd there.
 */
export const worktreeRootFor = (
  workDir: string,
  epicId: string,
  environment: Readonly<Record<string, string | undefined>>
): string => {
  const root =
    settingValue("LLM4TS_WORKTREE_ROOT", environment) ??
    `${workDir.replace(/[\\/]+$/, "")}.worktrees`
  return join(root, epicId)
}

/**
 * The URL that answers when a local serving engine is up:
 * `LLM4TS_CODER_HEALTH_URL`, else the server's model list at its default
 * address. Undefined for a hosted provider — there is nothing to poll.
 */
export const serverHealthUrl = (
  server: string | undefined,
  environment: Readonly<Record<string, string | undefined>>
): string | undefined => {
  const configured = settingValue("LLM4TS_CODER_HEALTH_URL", environment)
  if (configured !== undefined) {
    return configured
  }
  switch (server) {
    case "lmstudio":
    case "lm-studio":
      return "http://127.0.0.1:1234/v1/models"
    case "ollama":
      return "http://127.0.0.1:11434/api/tags"
    case "local": {
      const base = (environment.ANTHROPIC_BASE_URL ?? environment.OPENAI_BASE_URL ?? "")
        .trim()
        .replace(/\/+$/, "")
        .replace(/\/v1$/, "")
      return base.length === 0 ? undefined : `${base}/v1/models`
    }
    default:
      return undefined
  }
}

/** Whether `url` answers 2xx within five seconds (the roster's health check). */
export { httpProbe }

export interface RecoveryTiming {
  readonly interval: Duration.Input
  readonly attempts: number
  /** Extra wait once the probe answers: an engine lists models before it can serve them. */
  readonly grace: Duration.Input
}

export const defaultRecoveryTiming: RecoveryTiming = {
  interval: "15 seconds",
  attempts: 60,
  grace: "30 seconds"
}

/**
 * The executor's `awaitRecovery`: polls `probe` until the engine answers
 * (then waits the grace period), or fails after `attempts`. Without a probe
 * (a hosted provider) it waits one interval-times-eight and lets the retry
 * find out.
 */
export const awaitServer =
  (
    probe: Effect.Effect<boolean> | undefined,
    events: FlowEventsShape,
    timing: RecoveryTiming = defaultRecoveryTiming
  ) =>
  (reason: string): Effect.Effect<void, FlowError> =>
    Effect.gen(function* () {
      yield* events.publish(
        Info.make({ message: `⏸ waiting for the coder's serving engine to recover: ${reason}` })
      )
      if (probe === undefined) {
        yield* Effect.sleep(Duration.times(Duration.fromInputUnsafe(timing.interval), 8))
        return
      }
      for (let attempt = 0; attempt < timing.attempts; attempt += 1) {
        if (yield* probe) {
          yield* Effect.sleep(timing.grace)
          yield* events.publish(
            Info.make({ message: "▶ the coder's serving engine answers again" })
          )
          return
        }
        yield* Effect.sleep(timing.interval)
      }
      return yield* FlowAborted.make({
        message: `the coder's serving engine did not answer after ${timing.attempts} probes`
      })
    })
