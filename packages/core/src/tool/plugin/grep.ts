export * as GrepTool from "./grep.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Schema } from "effect"
import { realpath, stat } from "node:fs/promises"
import path from "path"
import { Config } from "../../config.js"
import { FileSystem } from "../../filesystem.js"
import { Location } from "../../location.js"
import { FileAccess } from "../../file-access.js"
import { Permission } from "../../permission.js"
import { Ripgrep } from "../../ripgrep.js"
import { ToolOutput } from "../../tool-output.js"
import { RelativePath } from "../../schema.js"
import { ToolSearch } from "../search.js"
import { BoundExternal } from "../bound/external.js"
import { BoundExternalFile } from "@opencode/util/bound/external-file"
import { BoundSearchDirectory } from "@opencode/util/bound/search-directory"
import { ReviewAction } from "@opencode/util/bound/review-action"
import { ExactSearchInclude } from "@opencode/util/bound/exact-search-include"
import { TrustedPathAlias } from "@opencode/util/bound/trusted-path-alias"

export const name = "grep"

export const Input = Schema.Struct({
  pattern: FileSystem.GrepInput.fields.pattern
    .check(Schema.isMinLength(1, { message: "Pattern must not be empty" }))
    .annotate({
      description: "Regular expression or literal text to match in file contents.",
    }),
  path: Schema.optionalKey(RelativePath).annotate({
    description: "File or directory to search. Defaults to the current working directory.",
  }),
  include: FileSystem.GrepInput.fields.include.annotate({
    description: 'Glob pattern to filter files (for example, "*.js" or "*.{ts,tsx}")',
  }),
  literal: FileSystem.GrepInput.fields.literal.annotate({
    description: "Treat `pattern` as exact text instead of a regular expression (default: false).",
  }),
  caseSensitive: FileSystem.GrepInput.fields.caseSensitive.annotate({
    description: "Use case-sensitive matching (default: true).",
  }),
  limit: FileSystem.GrepInput.fields.limit.annotate({
    description: `Maximum number of matching lines to return (default: ${FileSystem.DEFAULT_SEARCH_LIMIT})`,
  }),
})

export const Output = Schema.Array(FileSystem.Match)
type EncodedOutput = typeof Output.Encoded

// A line longer than the limit is previewed as a window around its first match, which can hide the others.
const note = (match: EncodedOutput[number]) => {
  const count = match.submatches.length
  if (count < 2 || match.text.length <= Ripgrep.MAX_LINE_CHARS) return ""
  return ` (${count < Ripgrep.MAX_SUBMATCHES ? count : `${count}+`} matches, showing the first)`
}

const pinnedFailure = (error: unknown) =>
  new ToolFailure({ message: error instanceof Error ? error.message : "Pinned search target changed", error })

type Bindings = {
  readonly file?: BoundExternalFile.Bound
  readonly directory?: BoundSearchDirectory.Bound
  readonly scope?: BoundExternal.Scope
}

const notice = (shown: number) =>
  `(Results are truncated: showing first ${shown} results. Consider using a more specific path or pattern.)`

// Shows whole matches up to the tool output byte limit, leaving room for the truncation notice.
const render = (matches: EncodedOutput, truncated: boolean, maxBytes = ToolOutput.MAX_BYTES) => {
  const lines = matches.length === 0 ? ["No matches found"] : [`Found ${matches.length} matches`]
  const budget = maxBytes - Buffer.byteLength(`\n\n${notice(matches.length)}`)
  let bytes = Buffer.byteLength(lines[0]!)
  let current = ""
  let shown = 0
  for (const match of matches) {
    const next = current === match.entry.path ? [] : [...(current ? [""] : []), `${match.entry.path}:`]
    next.push(`  Line ${match.line}${note(match)}: ${match.text}`)
    const size = next.reduce((total, line) => total + Buffer.byteLength(line) + 1, 0)
    if (bytes + size > budget) break
    bytes += size
    lines.push(...next)
    current = match.entry.path
    shown++
  }
  const cut = truncated || shown < matches.length
  if (cut) lines.push("", notice(shown))
  return { content: lines.join("\n"), truncated: cut }
}

/** Format raw search matches into concise model content. */
export const toModelContent = (matches: EncodedOutput, truncated = false) => render(matches, truncated).content

/** Grep leaf that defaults its filesystem root to the active Location. */
export const Plugin = {
  id: "opencode.tool.grep",
  effect: Effect.fn("GrepTool.Plugin")(function* (ctx: Context) {
    const ripgrep = yield* Ripgrep.Service
    const location = yield* Location.Service
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service
    // Descriptor pinning walks the host filesystem directly, so it only applies to the local environment.
    const bindable = location.workspaceID === undefined && process.platform === "linux"
    const config = yield* Config.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description:
            "Search file contents using ripgrep's regular expression syntax or literal text matching. Use it to locate specific code, symbols, or text patterns, and narrow searches with `path` or `include`. Returns matching file paths, line numbers, and line previews.",
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const initial = yield* access.resolve({ path: input.path ?? "." })
              yield* ToolSearch.available(initial.environment)
              // A machine target is searched by that machine's own ripgrep, so only a target on this server is pinned.
              const pinned = bindable && initial.machine === undefined

              // A root-owned ancestor alias (a home directory mounted elsewhere) is reviewed by its canonical name.
              const canonical = pinned
                ? yield* Effect.promise(() => realpath(initial.absolute).catch(() => undefined))
                : undefined
              const aliased =
                pinned &&
                initial.externalDirectory !== undefined &&
                canonical !== undefined &&
                canonical !== initial.absolute &&
                (yield* Effect.promise(() => TrustedPathAlias.trusted(initial.absolute, canonical)))
              const requested = aliased ? yield* access.resolve({ path: canonical }) : initial
              // Unlike upstream (which asks first, then stats), this type-check must precede the ask: it decides
              // whether `include` names an exact single file inside `requested` (below), which determines what
              // gets bound and, in turn, what the ask's resource/metadata actually describe. There is no way to
              // ask a well-formed question first and discover the answer's shape afterwards here, so an unapproved
              // request does learn whether `requested` exists and its type — a narrower, intentional trade-off for
              // the exact-file-search feature, not an accidental reorder.
              const requestedType = yield* ToolSearch.pathType(
                requested.environment.files,
                requested.absolute,
                input.path ?? ".",
              )

              // An `include` naming one plain file inside an external directory is an exact file search.
              const exact =
                pinned &&
                requested.externalDirectory !== undefined &&
                requestedType === "directory" &&
                (aliased || canonical === initial.absolute)
                  ? ExactSearchInclude.target({ path: requested.absolute, include: input.include }, location.directory)
                  : undefined
              const exactFile = exact ? path.join(requested.absolute, path.basename(exact)) : undefined
              const exactInfo = exactFile
                ? yield* Effect.promise(() =>
                    realpath(exactFile)
                      .then((real) => (real === exactFile ? stat(exactFile) : undefined))
                      .catch(() => undefined),
                  )
                : undefined
              const target =
                exactFile && exactInfo?.isFile() ? yield* access.resolve({ path: exactFile, kind: "file" }) : requested
              const kind: BoundExternal.Kind =
                target === requested ? (requestedType === "directory" ? "directory" : "file") : "file"
              const external = target.externalDirectory !== undefined
              const root = target.absolute
              const cwd = kind === "directory" ? root : path.dirname(root)

              const bind = Effect.promise(async (): Promise<Bindings> => {
                if (!pinned) return {}
                const file = external && kind === "file" ? await BoundExternalFile.bind(root) : undefined
                const directory =
                  kind === "directory"
                    ? await BoundSearchDirectory.bind(external ? root : location.directory, root)
                    : undefined
                const searchBinding: BoundExternal.SearchBinding | undefined = file
                  ? {
                      version: 1,
                      contract: "pinned-external-search-v1",
                      mode: "file",
                      executor: "ripgrep-bound-description-v1",
                      bindingId: file.bindingId,
                      effects: [],
                    }
                  : undefined
                const scope = external
                  ? await BoundExternal.inspect(target, {
                      kind,
                      tool: name,
                      searchBinding,
                      scopeIdentity: file
                        ? {
                            targetDevice: file.fileGeneration.dev.toString(),
                            targetInode: file.fileGeneration.ino.toString(),
                            rootDevice: file.rootGeneration.dev.toString(),
                            rootInode: file.rootGeneration.ino.toString(),
                          }
                        : undefined,
                    })
                  : undefined
                return { file, directory, scope }
              })

              return yield* Effect.acquireUseRelease(
                bind,
                (bindings) =>
                  Effect.gen(function* () {
                    const fileBinding = bindings.scope?.searchBinding ? bindings.file : undefined
                    const directoryBinding = bindings.directory
                    yield* access.authorizeExternal([target], context, BoundExternal.metadata(bindings.scope))
                    const boundArguments = fileBinding
                      ? {
                          contract: "pinned-external-search-v1",
                          mode: "bound",
                          kind: "file",
                          executor: "ripgrep-bound-description-v1",
                          bindingId: fileBinding.bindingId,
                          invocation: input,
                          effects: [],
                        }
                      : directoryBinding && !external
                        ? {
                            contract: "pinned-project-search-v1",
                            mode: "directory",
                            tool: name,
                            executor: "ripgrep-procfd-cwd-v1",
                            bindingId: directoryBinding.bindingId,
                            invocation: input,
                            effects: [],
                          }
                        : undefined
                    yield* permission.assert({
                      action: name,
                      resources: [input.pattern],
                      save: ["*"],
                      metadata: {
                        root: ".",
                        path: input.path,
                        include: input.include,
                        literal: input.literal,
                        caseSensitive: input.caseSensitive,
                        limit: input.limit,
                        // An external directory descriptor does not confine same-device descendant bind mounts, so
                        // only file and project bindings are attested as complete.
                        [ReviewAction.KEY]: ReviewAction.make({
                          identity: name,
                          arguments: boundArguments ?? input,
                          cwd,
                          complete: Boolean(boundArguments),
                        }),
                      },
                      ...Permission.invocation(context),
                    })
                    const verifyBindings = Effect.gen(function* () {
                      yield* BoundExternal.verify(bindings.scope).pipe(Effect.mapError(pinnedFailure))
                      if (directoryBinding)
                        yield* Effect.tryPromise({
                          try: () => BoundSearchDirectory.verify(directoryBinding),
                          catch: pinnedFailure,
                        })
                      if (fileBinding)
                        yield* Effect.tryPromise({
                          try: () => BoundExternalFile.verify(fileBinding),
                          catch: pinnedFailure,
                        })
                    })
                    yield* verifyBindings
                    const result = yield* ToolSearch.bounded(input.limit ?? FileSystem.DEFAULT_SEARCH_LIMIT, (limit) =>
                      ripgrep.grep({
                        environment: target.environment,
                        cwd: directoryBinding ? directoryBinding.cwd : cwd,
                        pattern: input.pattern,
                        file: fileBinding
                          ? BoundExternalFile.processPath(fileBinding)
                          : kind === "file"
                            ? path.basename(root)
                            : undefined,
                        include: fileBinding || target !== requested ? undefined : input.include,
                        literal: input.literal,
                        caseSensitive: input.caseSensitive,
                        limit,
                        oneFileSystem: Boolean(directoryBinding),
                      }),
                    )
                    const matches = result.items.map((match) =>
                      FileSystem.Match.make({
                        ...match,
                        entry: FileSystem.Entry.make({
                          ...match.entry,
                          path: RelativePath.make(
                            path.relative(location.directory, fileBinding ? root : path.resolve(cwd, match.entry.path)),
                          ),
                        }),
                      }),
                    )
                    yield* verifyBindings
                    return {
                      matches,
                      truncated: result.truncated,
                      maxBytes: Config.latest(yield* config.entries(), "tool_output")?.max_bytes,
                    }
                  }),
                (bindings) =>
                  Effect.promise(async () => {
                    if (bindings.directory) await BoundSearchDirectory.close(bindings.directory)
                    if (bindings.file) await BoundExternalFile.close(bindings.file)
                    await BoundExternal.release(bindings.scope)
                  }),
              )
            }).pipe(
              Effect.map((result) => {
                const rendered = render(
                  result.matches.map((match) => ({
                    ...match,
                    entry: { ...match.entry, path: path.resolve(location.directory, match.entry.path) },
                  })),
                  result.truncated,
                  result.maxBytes,
                )
                return {
                  output: result.matches,
                  content: rendered.content,
                  metadata: { matches: result.matches.length, truncated: rendered.truncated },
                }
              }),
              Effect.mapError((error) => {
                if (error instanceof ToolFailure) return error
                if (error instanceof Ripgrep.InvalidGlobError)
                  return new ToolFailure({ message: `Invalid glob in include ${error.message}` })
                if (error instanceof Ripgrep.InvalidPatternError)
                  return new ToolFailure({ message: `Invalid regex pattern: ${error.message}` })
                return new ToolFailure({ message: `Unable to grep for ${input.pattern}`, error })
              }),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
