// The epic-stories program lives in `@llm4ts/runner/EpicStories` (ADR 0062).
// This is what the built-in flows and the kits import: the same names, with
// `runEpicStories` told where these flows are, so it finds the built-in kits.
import {
  runEpicStories as runEpicStoriesFrom,
  type EpicStoriesOptions
} from "@llm4ts/runner/EpicStories"

export * from "@llm4ts/runner/EpicStories"

export const runEpicStories = (options: EpicStoriesOptions) =>
  runEpicStoriesFrom({ flowDir: import.meta.dirname, ...options })
