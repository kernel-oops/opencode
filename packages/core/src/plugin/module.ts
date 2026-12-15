export * as PluginModule from "./module.js"

import type { Plugin } from "@opencode/plugin/effect/plugin"
import { Host } from "@opencode/plugin/host"
import { GuiBundle, type Source } from "@opencode/schema/plugin"
import type { ConfigPolicy } from "@opencode/schema/config/policy"
import { createPluginSources } from "@opencode/plugin/source"
import { Hash } from "@opencode/util/hash"
import { Npm } from "@opencode/util/npm"
import { Deferred, Effect, FiberSet, Option, PubSub, Schema, Stream } from "effect"
import path from "path"
import { readFile, realpath, stat } from "node:fs/promises"
import { Global } from "@opencode/util/global"
import { fileURLToPath, pathToFileURL } from "url"
import { ConfigPluginSource } from "../config/plugin/source.js"
import type { Generation } from "../plugin.js"
import { PluginPromise } from "./promise.js"
import { Config } from "../config.js"
import { ManagedPolicy } from "../managed-policy.js"
import { Wildcard } from "../util/wildcard.js"
import { Watcher } from "../filesystem/watcher.js"

// Only the actual loader can enrol a generation; callers cannot mint reviewer provenance.
const sourceReviewers = new WeakMap<Generation, { id: string; revision: string; source: string; effect: Generation["effect"] }>()
export const isSourceReviewer = (generation: Generation) => {
  const origin = sourceReviewers.get(generation)
  return origin !== undefined && origin.id === generation.id && origin.revision === generation.revision &&
    origin.source === JSON.stringify(generation.source) && origin.effect === generation.effect
}
export const isModelReviewer = (generation: Generation) =>
  isSourceReviewer(generation) && generation.id === "opencode-luna-permission-reviewer"

export const make = Effect.fn("PluginModule.make")(function* () {
  const config = yield* Config.Service
  const watcher = yield* Watcher.Service
  const scope = yield* Effect.scope
  const runPromise = yield* FiberSet.makeRuntimePromise()
  const changes = yield* PubSub.unbounded<void>()
  const watched = new Set<string>()
  const watch = Effect.fn("PluginModule.watch")(function* (file: string) {
    if (watched.has(file)) return
    watched.add(file)
    const ready = yield* Deferred.make<void>()
    const target = yield* Effect.promise(() => watchTarget(file))
    const updates = yield* watcher.subscribe(target, Deferred.succeed(ready, undefined))
    yield* updates.pipe(
      Stream.runForEach(() => PubSub.publish(changes, undefined)),
      Effect.ensuring(Deferred.succeed(ready, undefined)),
      Effect.forkIn(scope, { startImmediately: true }),
    )
    yield* Deferred.await(ready)
  })
  const sources = yield* Effect.acquireRelease(
    Effect.sync(() => createPluginSources((file) => runPromise(watch(file)))),
    (sources) => Effect.sync(() => sources.dispose()),
  )
  return {
    load: (input: Extract<ConfigPluginSource.Operation, { type: "add" }>, options?: { readonly install?: boolean }) =>
      Effect.gen(function* () {
        // Resolve `..` in a local path so the policy check and the load see the same directory.
        const resolved = path.isAbsolute(input.target) ? path.resolve(input.target) : input.target
        // Only the scanner's exact operation carries reviewer provenance.
        const operation = resolved === input.target ? input : { ...input, target: resolved }
        const policies = ManagedPolicy.statements(yield* config.entries())
        const target = path.isAbsolute(operation.target)
          ? operation.target
          : yield* Effect.promise(() => Npm.installs(operation.target))
        // A spec npm can't parse names nothing a rule could match, so any plugin.use deny blocks it.
        const denied =
          target === undefined
            ? policies.some((policy) => policy.action === "plugin.use" && policy.effect === "deny")
            : policies.findLast((policy) => policy.action === "plugin.use" && matches(policy, target, operation.target))
                ?.effect === "deny"
        if (denied) return { blocked: true as const }
        return yield* load(operation, sources, watch, options)
      }),
    changes: () => Stream.fromPubSub(changes),
  }
})

// A deny also matches the spec as written. A Git or URL source, which npm records with a scheme unlike a package name
// or path, is only allowed by its exact source or a bare `*`, since a wildcard over a URL is not a safe boundary.
function matches(policy: ConfigPolicy.Info, target: string, spec: string) {
  if (policy.effect === "deny") return Wildcard.match(target, policy.resource) || Wildcard.match(spec, policy.resource)
  if (policy.resource !== "*" && /[*?]/.test(policy.resource) && !path.isAbsolute(target) && target.includes(":"))
    return false
  return Wildcard.match(target, policy.resource)
}

// A local plugin's directory (or legacy standalone file), where clients resolve its other parts.
export function source(target: string, version?: string): Source {
  if (path.isAbsolute(target)) return { type: "local", path: target }
  return { type: "package", target, ...(version ? { version } : {}) }
}

// A missing dependency may have missing parents too. Watch the nearest existing
// ancestor recursively so creating the rest of the path can trigger recovery.
function watchTarget(file: string): Promise<Watcher.WatchInput> {
  return stat(file).then(
    (info) => ({ path: file, type: info.isDirectory() ? "directory" : "file" }),
    (cause) => {
      if (path.dirname(file) === file) throw cause
      return watchTarget(path.dirname(file))
    },
  )
}

const GuiOptions = GuiBundle.fields.options

const Module = Schema.Struct({
  default: Schema.Union([
    Schema.Struct({
      id: Schema.String,
      effect: Schema.declare<Plugin["effect"]>((input): input is Plugin["effect"] => typeof input === "function"),
    }),
    Schema.Struct({
      id: Schema.String,
      setup: Schema.declare<Parameters<typeof PluginPromise.fromPromise>[0]["setup"]>(
        (input): input is Parameters<typeof PluginPromise.fromPromise>[0]["setup"] => typeof input === "function",
      ),
    }),
  ]),
})

export class LoadError extends Schema.TaggedError<LoadError>()("PluginModule.LoadError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const load = Effect.fn("PluginModule.load")(function* (
  operation: Extract<ConfigPluginSource.Operation, { type: "add" }>,
  sources: ReturnType<typeof createPluginSources>,
  watch: (file: string) => Effect.Effect<void>,
  options?: { readonly install?: boolean },
) {
  const local = path.isAbsolute(operation.target)
  const npm = yield* Npm.Service
  const installed = local
    ? undefined
    : options?.install === false
      ? yield* npm.resolve(operation.target)
      : yield* npm.add(operation.target)
  // Legacy auto-discovery still admits standalone server sources. Configured
  // local plugins always arrive here as directories.
  const entrypoints: Host.Entrypoints =
    local && (yield* Effect.promise(() => stat(operation.target))).isFile()
      ? { server: pathToFileURL(operation.target).href }
      : yield* Effect.sync(() => Host.resolve(installed ?? { directory: operation.target }))
  const entrypoint = entrypoints.server
  // A TUI-only package is not the server's to list; the TUI loads it from its own config.
  const found = entrypoint || entrypoints.gui
  if (!local && options?.install === false && !found) return { pending: true as const }
  if (!found) return yield* new LoadError({ message: `Plugin entrypoint not found: ${operation.target}` })
  yield* Effect.log({ msg: "loading plugin", id: operation.target, entrypoint: found })
  // A package with only a GUI part (and maybe a TUI part) has nothing to run here: its id is its package name, and its
  // other parts load from this listing.
  const server = entrypoint
    ? yield* loadServer(entrypoint, local ? sources : undefined, installed?.revision)
    : undefined
  const plugin = server?.plugin ?? {
    id: Host.packageID(installed ?? { directory: operation.target }),
    effect: () => Effect.void,
  }
  const revision = JSON.stringify([operation, server ? server.version : installed?.revision])
  // A local plugin's `./gui-experimental` bundle is outside the server entry's import graph: watch it, and let its
  // content change the GUI's revision, so an edit reloads the GUI like a server or TUI edit reloads theirs. A package's
  // bundle changes only with its installed version. The GUI's revision is a hash: windows receive it, and the operation
  // holds the options.
  const gui = local && entrypoints.gui ? fileURLToPath(entrypoints.gui) : undefined
  if (gui) yield* watch(gui)
  const bundle = gui ? Hash.sha256(yield* Effect.promise(() => readFile(gui))) : undefined
  // The GUI receives the same options as the server entry; they cross to the app, so they must be JSON.
  const guiOptions = entrypoints.gui
    ? yield* Schema.decodeUnknownEffect(GuiOptions)(operation.options).pipe(
        Effect.mapError(
          (cause) => new LoadError({ message: "Plugin options must be JSON to reach its ./gui-experimental", cause }),
        ),
      )
    : {}
  const pluginOptions = structuredClone(operation.options)
  const generation = {
    id: plugin.id,
    features: {
      ...(entrypoint ? { server: true as const } : {}),
      ...(entrypoints.tui ? { tui: true as const } : {}),
      ...(entrypoint && entrypoints.rpc ? { rpc: true as const } : {}),
      ...(entrypoints.gui ? { gui: true as const } : {}),
    },
    gui: entrypoints.gui
      ? { file: entrypoints.gui, revision: Hash.sha256(JSON.stringify([revision, bundle])), options: guiOptions }
      : undefined,
    revision,
    source: source(operation.target, installed?.version),
    effect: (host) => plugin.effect({ ...host, options: structuredClone(pluginOptions) }),
  } satisfies Generation
  const global = yield* Effect.serviceOption(Global.Service)
  const reviewers = [
    ["bash-permission-evaluator", "opencode-bash-permission-evaluator"],
    ["luna-permission-reviewer", "opencode-luna-permission-reviewer"],
  ] as const
  const reviewer = reviewers.find(([, id]) => id === plugin.id)
  const declaration = ConfigPluginSource.declaration(operation)
  if (reviewer && declaration && local && entrypoint && Option.isSome(global)) {
    const verified = yield* Effect.tryPromise({
      try: async () => {
        const root = await realpath(global.value.config)
        if (!["opencode.json", "opencode.jsonc"].some((name) =>
          path.resolve(declaration) === path.resolve(global.value.config, name))) return false
        const document = await realpath(declaration)
        if (![path.join(root, "opencode.json"), path.join(root, "opencode.jsonc")].includes(document)) return false
        const expected = path.join(root, "plugins", reviewer[0])
        // Directory symlinks, copied implementations and alternative entries are not the global reviewer.
        if ((await realpath(operation.target)) !== expected) return false
        return (await realpath(fileURLToPath(entrypoint))) === path.join(expected, "index.ts")
      },
      catch: () => false,
    }).pipe(Effect.orElseSucceed(() => false))
    if (verified) sourceReviewers.set(generation, {
      id: generation.id, revision: generation.revision, source: JSON.stringify(generation.source), effect: generation.effect,
    })
  }
  return generation
})

const loadServer = Effect.fn("PluginModule.loadServer")(function* (
  entrypoint: string,
  sources: ReturnType<typeof createPluginSources> | undefined,
  revision: string | undefined,
) {
  const loaded = yield* Effect.promise(() =>
    sources ? sources.read(entrypoint) : Host.load(entrypoint).then((module) => ({ module, version: revision })),
  )
  const value = (yield* Schema.decodeUnknownEffect(Module)(loaded.module).pipe(
    Effect.mapError(
      (cause) =>
        new LoadError({
          message: "Plugin must export a default definition with an id and an effect or setup function.",
          cause,
        }),
    ),
  )).default
  return { plugin: "effect" in value ? value : PluginPromise.fromPromise(value), version: loaded.version }
})
