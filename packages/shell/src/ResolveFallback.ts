/**
 * Module-resolution fallback registered in flow child processes via
 * `--import`. Resolution is tried normally first, so a project-local
 * `node_modules` with its own `@llm4ts/*` pin always wins; only when a bare
 * specifier fails to resolve from the flow's own location is it retried
 * anchored at this file — the shell's installation, whose dependencies
 * include `@llm4ts/*` and `effect`. See ADR 0006.
 *
 * A built-in flow's shared library gets the same treatment (ADR 0062): a
 * flow saved from `llm4ts view` imports `./lib/<name>.ts`, which is not
 * beside the copy, so that specifier is retried in the shell's own
 * `flows/lib`. The hook is only registered for a project without its own
 * `@llm4ts/runner`, so the library and the flow share one installation.
 */
import { registerHooks } from "node:module"

const anchor = import.meta.url

/** The built-in flows' shared library, as the build ships it beside the shell. */
const builtinFlows = new URL("../flows/", import.meta.url).href
const builtinLibrary = /^\.\/lib\/([A-Za-z0-9._-]+)\.(?:ts|js)$/

const isBareSpecifier = (specifier: string): boolean =>
  !specifier.startsWith(".") &&
  !specifier.startsWith("/") &&
  !specifier.startsWith("file:") &&
  !specifier.startsWith("node:") &&
  !specifier.startsWith("data:")

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (isBareSpecifier(specifier) && context.parentURL !== anchor) {
        return nextResolve(specifier, { ...context, parentURL: anchor })
      }
      const library = builtinLibrary.exec(specifier)
      if (
        library !== null &&
        context.parentURL !== undefined &&
        !context.parentURL.startsWith(builtinFlows)
      ) {
        return nextResolve(new URL(`lib/${library[1] ?? ""}.js`, builtinFlows).href, context)
      }
      throw error
    }
  }
})
