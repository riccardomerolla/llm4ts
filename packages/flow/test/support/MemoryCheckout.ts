import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import { FlowAborted, type FlowError } from "@llm4ts/flow/FlowError"
import { Committed, NothingToCommit, type GitToolShape } from "@llm4ts/flow/GitTool"
import { makeMemoryPlainFileStore, type PlainFileStoreShape } from "@llm4ts/flow/Persistence"

type Tree = Readonly<Record<string, string>>

/** One commit of the fake checkout: its sha, message and the tree it recorded. */
export interface MemoryCommit {
  readonly sha: string
  readonly message: string
  readonly tree: Tree
}

/**
 * A git checkout in memory for a unit's tests: the working tree is the file
 * store under `root` (its `.llm4ts/` left out, as git ignores it there), and
 * every commit records the tree it was made from. Only what a unit reads is
 * real: status, diffs, commits and HEAD.
 */
export interface MemoryCheckout {
  readonly root: string
  readonly git: GitToolShape
  readonly files: PlainFileStoreShape
  readonly commits: Effect.Effect<ReadonlyArray<MemoryCommit>>
  readonly read: (path: string) => Effect.Effect<string | undefined>
  readonly write: (path: string, text: string) => Effect.Effect<void>
}

const unused: Effect.Effect<never, FlowError> = Effect.fail(
  FlowAborted.make({ message: "unused by a unit" })
)

const changedBetween = (from: Tree, to: Tree): ReadonlyArray<string> =>
  [...new Set([...Object.keys(from), ...Object.keys(to)])]
    .filter((path) => from[path] !== to[path])
    .sort()

const lines = (text: string): ReadonlyArray<string> =>
  text.length === 0 ? [] : text.replace(/\n$/u, "").split("\n")

/** A unified diff git would print, whole files at a time. */
const diffOf = (from: Tree, to: Tree): string =>
  changedBetween(from, to)
    .map((path) => {
      const before = from[path]
      const after = to[path]
      const old = before === undefined ? [] : lines(before)
      const now = after === undefined ? [] : lines(after)
      return [
        `diff --git a/${path} b/${path}`,
        ...(after === undefined ? ["deleted file mode 100644"] : []),
        `--- ${before === undefined ? "/dev/null" : `a/${path}`}`,
        `+++ ${after === undefined ? "/dev/null" : `b/${path}`}`,
        `@@ -1,${old.length} +1,${now.length} @@`,
        ...old.map((line) => `-${line}`),
        ...now.map((line) => `+${line}`)
      ].join("\n")
    })
    .join("\n")

export const makeMemoryCheckout = (root: string, initial: Tree): Effect.Effect<MemoryCheckout> =>
  Effect.gen(function* () {
    const memory = yield* makeMemoryPlainFileStore(
      Object.fromEntries(Object.entries(initial).map(([path, text]) => [`${root}/${path}`, text]))
    )
    const base: MemoryCommit = { sha: "base", message: "initial", tree: initial }
    const log = yield* Ref.make<ReadonlyArray<MemoryCommit>>([base])
    const head = Effect.map(Ref.get(log), (commits) => commits.at(-1) ?? base)
    const treeAt = (sha: string) =>
      Effect.map(
        Ref.get(log),
        (commits) => commits.find((commit) => commit.sha === sha)?.tree ?? {}
      )
    const working = Effect.map(memory.files, (all) => {
      const tree: Record<string, string> = {}
      for (const [path, text] of Object.entries(all)) {
        if (path.startsWith(`${root}/`) && !path.startsWith(`${root}/.llm4ts/`)) {
          tree[path.slice(root.length + 1)] = text
        }
      }
      return tree
    })
    const uncommitted = Effect.gen(function* () {
      return changedBetween((yield* head).tree, yield* working)
    })
    const git: GitToolShape = {
      init: Effect.void,
      initBare: Effect.void,
      config: () => Effect.void,
      status: Effect.succeed(""),
      uncommittedFiles: uncommitted,
      currentBranch: Effect.succeed("main"),
      diff: Effect.gen(function* () {
        return diffOf((yield* head).tree, yield* working)
      }),
      diffAll: Effect.gen(function* () {
        return diffOf((yield* head).tree, yield* working)
      }),
      defaultBase: Effect.succeed("main"),
      diffVsBase: (sha) =>
        Effect.gen(function* () {
          return diffOf(yield* treeAt(sha), (yield* head).tree)
        }),
      diffVsBaseScoped: () => unused,
      listFiles: () => unused,
      changedFilesVsBase: (sha) =>
        Effect.gen(function* () {
          return changedBetween(yield* treeAt(sha), (yield* head).tree)
        }),
      addRemote: () => unused,
      checkout: () => unused,
      checkoutOrCreate: () => unused,
      createBranch: () => unused,
      commitAll: (message) =>
        Effect.gen(function* () {
          if ((yield* uncommitted).length === 0) {
            return NothingToCommit.make({})
          }
          const tree = yield* working
          yield* Ref.update(log, (commits) => [
            ...commits,
            { sha: `commit-${commits.length}`, message, tree }
          ])
          return Committed.make({})
        }),
      commitPaths: () => unused,
      push: () => unused,
      checkpoint: Effect.map(head, (commit) => commit.sha),
      rollback: () => unused,
      addWorktree: () => unused,
      addWorktreeNewBranch: () => unused,
      removeWorktree: () => unused,
      moveWorktree: () => unused,
      restorePaths: () => unused,
      branchExists: () => unused,
      deleteBranch: () => unused,
      isAncestor: () => unused,
      headBlobs: unused,
      resolveCommit: () => unused,
      commitsAhead: () => unused,
      merge: () => unused,
      mergeNoCommit: () => unused
    }
    return {
      root,
      git,
      files: memory.store,
      commits: Effect.map(Ref.get(log), (commits) => commits.slice(1)),
      read: (path) => memory.store.read(`${root}/${path}`).pipe(Effect.orDie),
      write: (path, text) => memory.store.writeAtomic(`${root}/${path}`, text).pipe(Effect.orDie)
    }
  })
