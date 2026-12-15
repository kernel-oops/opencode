export * as SessionModelRequest from "./model-request.js"

import { languageBinding } from "@opencode/ai/internal"
import {
  ai,
  AssistantMessage,
  GenerationOptions,
  type GenerationOptionsFields,
  LanguageModel,
  type LLMRequestInput,
  type LLMRequest,
  Media,
  type MediaPart,
  Message,
  SystemPart,
  ToolMessage,
  type ToolResultPart,
  UserMessage,
  TextPart,
  type StreamOptions,
} from "@opencode/ai/effect"
import type {
  SessionCompaction,
  SessionContext,
  SessionGenerate,
  SessionRequest,
  SessionRequestKind,
  SessionTitle,
} from "@opencode/plugin/effect/session"
import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { Content } from "@opencode/schema/tool"
import { Cause, Context, Effect, Layer, Option, Result, Stream } from "effect"
import { HttpClientRequest, HttpClientResponse } from "effect/http"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Hash } from "@opencode/util/hash"
import { App } from "../app.js"
import { Bus } from "../bus.js"
import { Instructions } from "../instructions/index.js"
import { Mime } from "../mime.js"
import { Pdf } from "../pdf.js"
import { Permission } from "../permission.js"
import { PluginHooks } from "../plugin/hooks.js"
import { QuestionTool } from "../tool/plugin/question.js"
import { Tool } from "../tool.js"
import { SessionAffinity } from "./affinity.js"
import { mediaBytes } from "./context-size.js"
export { mediaBytes } from "./context-size.js"
import { SessionHookMessage } from "./hook-message.js"
import { MediaLimit } from "./media-limit.js"
import { SessionModelTransport } from "./model-transport.js"
import { SessionRunnerModel } from "./runner/model.js"
import { RetryRecovery } from "./runner/recovery.js"
import { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"
import { SessionSystemPrompt } from "./system-prompt.js"
import { toLLMMessages } from "./runner/to-llm-message.js"
import type { SessionMessage } from "./message.js"
import { SessionContextBudget } from "./context-budget.js"
import { SessionEvent } from "./event.js"
import type { SessionBudgetReasoning } from "./context-budget-reasoning.js"
import type { AIError } from "@opencode/ai/effect"
import type { CheckpointBinding } from "@opencode/plugin/controller-state"

const IMAGE_BYTES_TRIGGER = 25 * 1024 * 1024 // 25 MiB
const IMAGE_BYTES_TARGET = 15 * 1024 * 1024 // 15 MiB
// Audio and video are larger and fewer, so they keep a few of the newest within a budget of their own. Together with the
// image budget a request stays under Gemini's 100 MB inline limit.
const AUDIO_VIDEO_TRIGGER = { bytes: 60 * 1024 * 1024, count: 4 }
const AUDIO_VIDEO_TARGET = { bytes: 30 * 1024 * 1024, count: 2 }
const IMAGE_REMOVED =
  "[This image was removed to reduce the request size and is no longer visible. Do not make claims about its contents from memory. If needed, retrieve it again with an available tool or ask the user to attach it again.]"
// Used when the catalog has no output limit for the model.
const OUTPUT_TOKEN_FALLBACK = 32_000
// No reply needs more, however much the model allows.
const OUTPUT_TOKEN_MAX = 256_000
// Prompt text is estimated at about 4 characters per token, which can run low on dense text such as code.
const ESTIMATE_ERROR = SessionContextBudget.INPUT_MARGIN
// Share of the window a turn leaves unused when its output limit is fitted to the room left. Providers count a few
// tokens more than we do (chat template, tool schemas), and strict ones reject input plus output past the window.
// Compaction sizes its summary against its own reserve instead.
const WINDOW_HEADROOM = 0.01
// Never ask for less; only reachable with automatic compaction off, since it keeps the window from filling this far.
const OUTPUT_TOKEN_MIN = 1_024

/** Tool errors, plus the user declining a permission or dismissing a question. */
export type ExecuteError = Tool.Error | Permission.DeclinedError | QuestionTool.CancelledError

export interface Prepared<Event = SessionRequest> {
  readonly event: Event
  readonly request: LLMRequest
  readonly options: StreamOptions
  readonly retryRoute?: () => RetryRecovery.Route | undefined
  readonly budget?: SessionContextBudget.Assessment
  /** Compaction may reshape a prepared transcript; admission always sees the exact request being sent. */
  readonly admit?: (request: LLMRequest) => Effect.Effect<void, AIError>
  readonly retry: (event: PluginHooks.Domains["session"]["retry"]) => Effect.Effect<void>
  /** Runs a tool call against the tools this request advertised. */
  readonly executeTool: (
    input: Parameters<Tool.Snapshot["execute"]>[0],
  ) => Effect.Effect<Tool.NormalizedResult, ExecuteError>
}

export interface Input {
  readonly session: SessionSchema.Info
  readonly agent: Agent.ID
  readonly model: SessionRunnerModel.Resolved
  readonly tools?: Tool.Snapshot
  readonly system: Array<SystemPart>
  readonly messages: Array<SessionHookMessage.RequestMessage>
  readonly toolChoice?: LLMRequestInput["toolChoice"]
  /** Only the durable runner may use a stateful WebSocket. */
  readonly webSocket?: "session"
  readonly retryDispatch?: <E = never>(route?: RetryRecovery.Route, admit?: Effect.Effect<void, E>) => Effect.Effect<void, E>
  /** Prompt size, measured by the provider or estimated. The default output limit leaves room for it. */
  readonly inputTokens?: { readonly measured: number; readonly estimated: number }
  readonly budgetBinding?: string
  readonly reasoning?: ReadonlyArray<SessionBudgetReasoning.Evidence>
  /** Compaction only: the reviewed controller-state checkpoint the hook must echo. */
  readonly checkpoint?: CheckpointBinding
}

/** The default output limit: the catalog limit, fitted to the room the prompt leaves in the context window. */
export const outputLimit = (limit: Model.Info["limit"], inputTokens?: Input["inputTokens"], headroom = 0) => {
  const requested = Math.min(limit.output > 0 ? limit.output : OUTPUT_TOKEN_FALLBACK, OUTPUT_TOKEN_MAX)
  if (inputTokens === undefined || limit.context <= 0) return requested
  const room =
    Math.floor(limit.context * (1 - headroom)) -
    inputTokens.measured -
    Math.ceil(inputTokens.estimated * (1 + ESTIMATE_ERROR))
  return Math.min(requested, Math.max(OUTPUT_TOKEN_MIN, room))
}

export const baseTranscript = (input: {
  readonly agent: Agent.Info
  readonly model: SessionRunnerModel.Resolved
  readonly tools: Tool.Snapshot
  readonly initial: ReadonlyArray<Instructions.Rendered>
  readonly messages: ReadonlyArray<SessionMessage.Info>
}) => {
  const metadataKey = input.model.model.api.metadataKey ?? input.model.model.provider
  return {
    metadataKey,
    system: [
      SystemPart.make(
        input.agent.system
          ? input.agent.system
          : SessionSystemPrompt.make(input.tools.definitions.map((tool) => tool.name)),
      ),
      {
        ...SystemPart.make(Instructions.join(input.initial)),
        metadata: { experimental: { instructions: input.initial } },
      },
    ].filter((part) => part.text.length > 0),
    // Hooks read each stored message's metadata on the messages built from it; `prepare` strips it before the request.
    messages: input.messages.flatMap((message) =>
      toLLMMessages([message], input.model.ref, metadataKey).map(
        (item): SessionHookMessage.RequestMessage =>
          message.metadata === undefined || item.id !== message.id ? item : { ...item, metadata: message.metadata },
      ),
    ),
  }
}

const mimeToModality = (mime: string) => {
  if (mime.startsWith("image/")) return "image"
  if (mime.startsWith("audio/")) return "audio"
  if (mime.startsWith("video/")) return "video"
  if (mime === "application/pdf") return "pdf"
}

// xAI rejects any other image type (e.g. GIF) with invalid_image, and the stored image would fail every later turn.
const XAI_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"])

// Only Gemini's protocols carry audio and video; other protocols reject them, even for a model that lists the modality
// (e.g. a Gemini model behind an OpenAI Chat-compatible route).
const AUDIO_VIDEO_APIS = new Set(["generate-content", "interactions"])

type MediaUpdate = string | { readonly mime: string } | undefined

const unsupportedMedia = (
  media: {
    readonly mime: string
    readonly name: string | undefined
    readonly inline:
      | { readonly kind: "base64"; readonly data: string }
      | { readonly kind: "bytes"; readonly data: Uint8Array }
      | undefined
    readonly data: () => Uint8Array | undefined
  },
  capabilities: Model.Capabilities,
  provider: string | undefined,
  api: string | undefined,
): MediaUpdate => {
  // Stored media can carry any case or parameters (MCP servers report them as-is), so classify the bare type.
  const declared = Mime.essence(media.mime)
  const modality = mimeToModality(declared)
  if (!modality) return
  const label = media.name ? `"${media.name}"` : modality
  let mime = declared
  if (modality === "image" && media.inline !== undefined) {
    const valid =
      media.inline.kind === "base64" ? Mime.isValidBase64(media.inline.data) : media.inline.data.byteLength > 0
    if (!valid) return `ERROR: Cannot read ${label} (the image data is empty or not valid base64). Inform the user.`
    const detected =
      media.inline.kind === "base64"
        ? Mime.detectMediaFromBase64(media.inline.data)
        : Mime.detectMedia(media.inline.data.subarray(0, 64))
    if (detected !== undefined && !detected.startsWith("image/"))
      return `ERROR: Cannot read ${label} (unsupported image format: ${detected}). Inform the user.`
    if (detected !== undefined) mime = detected
  }
  const unsupported =
    !capabilities.input.some((item) => item.startsWith(modality)) ||
    ((modality === "audio" || modality === "video") && api !== undefined && !AUDIO_VIDEO_APIS.has(api))
      ? modality
      : provider === "xai" && modality === "image" && !XAI_IMAGE_MIMES.has(mime)
        ? mime
        : undefined
  if (unsupported)
    return `ERROR: Cannot read ${label} (this model does not support ${unsupported} input). Inform the user.`
  // Providers reject a PDF that needs a password, and the stored one would fail every later turn.
  const bytes = modality === "pdf" ? media.data() : undefined
  if (bytes && Pdf.needsPassword(bytes))
    return `ERROR: Cannot read ${media.name ? `"${media.name}"` : "pdf"} (the PDF is password protected). Inform the user and ask for a copy without a password.`
  if (mime !== declared) return { mime }
}

// The inline budget counts base64 characters, which are ASCII, so a string's length is its size without scanning it.
// Remote and provider-referenced media carry no local payload and never count toward the inline budget.
const mapChanged = <T>(items: ReadonlyArray<T>, map: (item: T) => T): ReadonlyArray<T> => {
  let out: Array<T> | undefined
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    const next = map(item)
    if (out) {
      out.push(next)
      continue
    }
    if (next === item) continue
    out = items.slice(0, i)
    out.push(next)
  }
  return out ?? items
}

/** Replaces media with text or a repaired MIME type; messages without changes are returned unchanged. */
const replaceMedia = (
  messages: LLMRequest["messages"],
  replace: (media: {
    mime: string
    name: string | undefined
    bytes: () => number
    inline:
      | { readonly kind: "base64"; readonly data: string }
      | { readonly kind: "bytes"; readonly data: Uint8Array }
      | undefined
    data: () => Uint8Array | undefined
  }) => MediaUpdate,
) => {
  const media = (part: MediaPart) => {
    const source = part.media.source
    const inline =
      source.type === "bytes"
        ? ({ kind: "bytes", data: source.data } as const)
        : source.type === "base64"
          ? ({ kind: "base64", data: source.data } as const)
          : undefined
    const update = replace({
      mime: part.media.mediaType,
      name: part.filename,
      bytes: () => mediaBytes(part.media),
      inline,
      data: () =>
        source.type === "bytes"
          ? source.data
          : source.type === "base64"
            ? Buffer.from(source.data, "base64")
            : undefined,
    })
    if (update === undefined) return part
    if (typeof update === "string") return TextPart.make(update)
    if (source.type !== "base64" && source.type !== "bytes") return part
    return { ...part, media: Media.from({ ...source, mediaType: update.mime }, part.media) }
  }
  const toolResult = (part: ToolResultPart) => {
    if (part.result.type !== "content") return part
    const result = part.result
    const value = mapChanged(result.value, (item): Content => {
      if (item.type !== "file") return item
      const base64 = /^data:[^,]*;base64,/i.test(item.uri) ? item.uri.slice(item.uri.indexOf(",") + 1) : undefined
      const update = replace({
        mime: item.mime,
        name: item.name,
        bytes: () => item.uri.length,
        inline: base64 === undefined ? undefined : { kind: "base64", data: base64 },
        data: () => (base64 === undefined ? undefined : Buffer.from(base64, "base64")),
      })
      if (update === undefined) return item
      if (typeof update === "string") return { type: "text", text: update }
      if (base64 === undefined) return { ...item, mime: update.mime }
      return { ...item, mime: update.mime, uri: `data:${update.mime};base64,${base64}` }
    })
    return value === result.value ? part : { ...part, result: { ...result, value } }
  }
  return mapChanged(messages, (message) => {
    switch (message.role) {
      case "system":
        return message
      case "user": {
        const content = mapChanged(message.content, (part) => (part.type === "media" ? media(part) : part))
        return content === message.content ? message : new UserMessage({ ...message, content })
      }
      case "assistant": {
        const content = mapChanged(message.content, (part) => {
          if (part.type === "media") return media(part)
          return part.type === "tool-result" ? toolResult(part) : part
        })
        return content === message.content ? message : new AssistantMessage({ ...message, content })
      }
      case "tool": {
        const content = mapChanged(message.content, toolResult)
        return content === message.content ? message : new ToolMessage({ ...message, content })
      }
    }
  })
}

/**
 * Process-local identity of everything a prepared request was bound to: the resolved model (catalogue
 * ref, limits, capabilities, API host, defaults and settings), the agent policy and the tool
 * snapshot. Values are compared only as a digest within this process and never persisted or logged.
 * The API transport is compared by reference because it is code, not data.
 */
export interface Binding {
  readonly digest: string
  readonly transport: unknown
}

const bindingValue = (value: unknown, path: WeakSet<object>): unknown => {
  if (typeof value === "function" || typeof value === "symbol") return undefined
  if (typeof value === "bigint") return value.toString()
  if (value === null || typeof value !== "object") return value
  if (path.has(value)) return "[cycle]"
  path.add(value)
  const result = Array.isArray(value)
    ? value.map((item) => bindingValue(item, path) ?? null)
    : Object.fromEntries(
        Object.keys(value)
          .sort()
          .flatMap((key) => {
            const next = bindingValue((value as Record<string, unknown>)[key], path)
            return next === undefined ? [] : [[key, next]]
          }),
      )
  path.delete(value)
  return result
}

export const binding = (input: {
  readonly agent: { readonly id: Agent.ID; readonly info: unknown }
  readonly model: SessionRunnerModel.Resolved
  readonly tools: Tool.Snapshot
}): Binding => {
  const { model: language, ...resolved } = input.model
  const { api, ...model } = language
  const record = languageBinding(api)
  return {
    digest: Hash.sha256(
      JSON.stringify(
        bindingValue(
          {
            agent: input.agent.id,
            policy: input.agent.info,
            resolved,
            model,
            // API host data only; its codec and transport are code.
            api: {
              name: record.name,
              baseURL: record.baseURL,
              query: record.query,
              metadataKey: record.metadataKey,
              path: record.path,
            },
            tools: input.tools.definitions,
            catalog: input.tools.codeModeCatalog,
          },
          new WeakSet(),
        ),
      ),
    ),
    transport: record.transport,
  }
}

export const unsupportedParts = (
  messages: LLMRequest["messages"],
  capabilities: Model.Capabilities,
  provider?: string,
  api?: string,
) => replaceMedia(messages, (media) => unsupportedMedia(media, capabilities, provider, api))

const mediaKind = (mime: string): MediaLimit.MediaKind | undefined => mimeToModality(Mime.essence(mime))

const removedNote = (media: { mime: string; name: string | undefined }) => {
  const kind = mediaKind(media.mime)
  if (kind === "image") return IMAGE_REMOVED
  const label = kind === "pdf" ? "PDF" : (kind ?? "attachment")
  return `[This ${label} was removed to reduce the request size and is no longer available. Do not make claims about its contents from memory. If needed, read ${media.name ?? "the file"} again or ask the user to attach it again.]`
}

const forEachMedia = (messages: LLMRequest["messages"], visit: (mime: string, size: number) => void) => {
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === "media") {
        visit(part.media.mediaType, mediaBytes(part.media))
        continue
      }
      if (part.type !== "tool-result" || part.result.type !== "content") continue
      for (const item of part.result.value) {
        if (item.type === "file") visit(item.mime, item.uri.startsWith("data:") ? item.uri.length : 0)
      }
    }
  }
}

/** Counts sendable media parts per kind and sums their inline byte size in `boundMedia` units. */
export const measureMedia = (messages: LLMRequest["messages"]) => {
  const counts = { image: 0, pdf: 0, video: 0, audio: 0 }
  let bytes = 0
  forEachMedia(messages, (mime, size) => {
    const kind = mediaKind(mime)
    if (kind === undefined) return
    counts[kind]++
    bytes += size
  })
  return { counts, bytes }
}

/** Keeps the newest media within default and learned budgets, replacing older items with a note to read them again. */
export const boundMedia = (messages: LLMRequest["messages"], overrides?: MediaLimit.Bounds) => {
  const base = bound(
    bound(
      messages,
      (mime) => mediaKind(mime) === "image",
      { bytes: IMAGE_BYTES_TRIGGER },
      { bytes: IMAGE_BYTES_TARGET },
    ),
    (mime) => {
      const kind = mediaKind(mime)
      return kind === "audio" || kind === "video"
    },
    AUDIO_VIDEO_TRIGGER,
    AUDIO_VIDEO_TARGET,
  )
  if (overrides === undefined) return base
  const counted = MediaLimit.KINDS.reduce((current, kind) => {
    const cap = overrides.counts?.[kind]
    if (cap === undefined) return current
    return bound(
      current,
      (mime) => mediaKind(mime) === kind,
      { bytes: Infinity, count: cap.trigger },
      { bytes: Infinity, count: cap.target },
    )
  }, base)
  if (overrides.totalBytes === undefined) return counted
  return bound(
    counted,
    (mime) => mediaKind(mime) !== undefined,
    { bytes: overrides.totalBytes.trigger },
    { bytes: overrides.totalBytes.target },
  )
}

type Budget = { readonly bytes: number; readonly count?: number }

const bound = (
  messages: LLMRequest["messages"],
  matches: (mime: string) => boolean,
  trigger: Budget,
  target: Budget,
) => {
  const sizes: Array<number> = []
  forEachMedia(messages, (mime, size) => {
    if (matches(mime)) sizes.push(size)
  })
  if (sizes.length === 0) return messages
  // Replay the media in order, dropping the oldest down to the target whenever the kept payload passes the trigger.
  // A new item then moves the cut only every (trigger - target) instead of on every request, so the replaced prefix,
  // and with it the provider's prompt cache, stays the same between cuts.
  let cut = 0
  let kept = 0
  for (let index = 0; index < sizes.length; index++) {
    kept += sizes[index]!
    if (kept <= trigger.bytes && index + 1 - cut <= (trigger.count ?? Infinity)) continue
    while (kept > target.bytes || index + 1 - cut > (target.count ?? Infinity)) kept -= sizes[cut++]!
  }
  if (cut === 0) return messages

  let index = 0
  return replaceMedia(messages, (media) => {
    if (!matches(media.mime)) return
    return index++ < cut ? removedNote(media) : undefined
  })
}

type Definitions = PluginHooks.Domains["session"]["context"]["tools"]

/** Builds the model request for each session flow. Each entry runs its own plugin hook. */
export interface Interface {
  readonly primary: (input: Input) => Effect.Effect<Prepared<SessionContext>>
  readonly compaction: (input: Input) => Effect.Effect<Prepared<SessionCompaction>>
  readonly generate: (input: Input) => Effect.Effect<Prepared<SessionGenerate>>
  readonly title: (input: Input) => Effect.Effect<Prepared<SessionTitle>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionModelRequest") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.Service
    const transport = yield* SessionModelTransport.Service
    const store = yield* SessionStore.Service
    const app = yield* App.Service
    const bus = yield* Bus.Service
    const mediaLimits = Option.getOrUndefined(yield* Effect.serviceOption(MediaLimit.Service))
    const prepare = Effect.fn("SessionModelRequest.prepare")(function* <
      S extends SessionRequest & { tools?: Definitions },
    >(kind: SessionRequestKind, input: Input, shape: (draft: SessionRequest, tools: Definitions) => Effect.Effect<S>) {
      const session = input.session
      const model = input.model
      const scope = { sessionID: session.id, agent: input.agent, model: model.ref, kind }
      const tools = input.tools ?? {
        definitions: [],
        execute: () => new Tool.Error({ message: "Tools are not available for this request" }),
      }
      // Remember which tool each definition object came from. Hooks rename a tool by moving
      // its definition to a new key, so after the hook we find the tool by object identity.
      // Definitions are shared across steps and sessions, and hooks may edit schemas in place,
      // so each hook gets a deep copy.
      const given = new Map(
        tools.definitions.map(
          (t) => [{ description: t.description, input: JSON.parse(JSON.stringify(t.inputSchema)) }, t] as const,
        ),
      )
      // Hooks see messages in hook shape; with none to run, the history isn't converted at all.
      const converted = yield* hooks.has("session", kind === "primary" ? "context" : kind, model.ref.providerID)
      // Hooks see the default output limit and may change or remove it. Titles and generate keep the provider default,
      // because their reasoning is hard to budget.
      const shaped = yield* shape(
        {
          sessionID: session.id,
          model: model.ref,
          system: input.system,
          messages: converted ? input.messages.map(SessionHookMessage.toHook) : input.messages,
          options:
            kind === "primary"
              ? { maxTokens: outputLimit(model.limit, input.inputTokens, WINDOW_HEADROOM) }
              : kind === "compaction"
                ? { maxTokens: outputLimit(model.limit, input.inputTokens) }
                : {},
        },
        Object.fromEntries(Array.from(given, ([d, t]) => [t.name, d])),
      )
      // Match by identity first, then by key. Entries matching neither were invented by a
      // hook and are dropped. `t.name` stays the real name so execution can map renames back.
      const byName = new Map(tools.definitions.map((t) => [t.name, t]))
      const hooked = new Map(
        Object.entries(shaped.tools ?? {}).flatMap(([name, d]) => {
          const t = given.get(d) ?? byName.get(name)
          return t ? [[name, { ...t, description: d.description, inputSchema: d.input }] as const] : []
        }),
      )
      const entries = Object.entries(shaped.options)
      const generation = Object.fromEntries(
        entries.filter(([k]) => Object.hasOwn(GenerationOptions.fields, k)),
      ) as GenerationOptionsFields
      const native = Object.fromEntries(entries.filter(([k]) => !Object.hasOwn(GenerationOptions.fields, k)))
      const affinity = SessionAffinity.get(session)
      const base = ai.request({
        model: model.model,
        http: {
          headers: {
            "x-opencode-session-id": session.id,
            ...(session.parentID ? { "x-opencode-parent-session-id": session.parentID } : {}),
            "x-session-affinity": affinity,
            "X-Session-Id": affinity,
            ...(session.parentID ? { "x-parent-session-id": session.parentID } : {}),
            "User-Agent": App.useragent(app),
            "x-opencode-project": session.projectID,
            "x-opencode-session": affinity,
            "x-opencode-client": app.name,
          },
        },
        // TODO: Persist cache lineage so nested forks reuse the root session's cache key.
        affinity: /^ses_[0-9a-f]{64}$/.test(affinity) ? affinity.slice(4) : affinity,
        cache: model.cache?.ttl === undefined ? undefined : { ttl: model.cache.ttl },
        system: shaped.system,
        messages: boundMedia(
          unsupportedParts(
            // Strip the stored metadata hooks could read, so it never reaches the provider.
            (converted ? shaped.messages.map(SessionHookMessage.fromHook) : input.messages).map((message) => {
              const { metadata, ...rest } = message
              return metadata === undefined ? message : Message.make(rest)
            }),
            model.capabilities,
            model.model.provider,
            model.model.api.name,
          ),
          mediaLimits?.bounds(session.id, model),
        ),
        tools: Array.from(hooked, ([name, t]) => ({ ...t, name })),
        toolChoice: input.toolChoice,
        ...generation,
        native: Object.keys(native).length === 0 ? undefined : native,
      })

      const baseURL = base.model.api.baseURL
      const modelHook = yield* hooks.trigger("session", "model.request", {
        ...scope,
        baseURL,
        headers: { ...base.http?.headers },
        cacheKey: base.affinity,
      })
      if (modelHook.cacheKey !== base.affinity && modelHook.cacheKey !== undefined && (typeof modelHook.cacheKey !== "string" || modelHook.cacheKey.length === 0 || Array.from(modelHook.cacheKey).length > 64))
        return yield* Effect.die(new Error("model.request cacheKey must be undefined or a non-empty string of at most 64 characters"))
      const request: LLMRequest = {
        ...base,
        affinity: modelHook.cacheKey,
        model:
          modelHook.baseURL !== undefined && modelHook.baseURL !== baseURL
            ? LanguageModel.update(base.model, { api: base.model.api.with({ baseURL: modelHook.baseURL }) })
            : base.model,
        http: { ...base.http, headers: Object.keys(modelHook.headers).length === 0 ? undefined : modelHook.headers },
      }
      let sending = request
      const admit = (candidate: LLMRequest, outbound?: string | (() => Effect.Effect<string, unknown>)) =>
        Effect.gen(function* () {
          sending = candidate
          const current = yield* store.get(session.id)
          const policy = current ? current.contextBudget : session.contextBudget
          if (!policy) return
          // An unreadable body is unknown counting evidence, not an empty provider request.
          const wire = typeof outbound === "function"
            ? yield* outbound().pipe(Effect.orElseSucceed(() => ""))
            : outbound
          const checked = SessionContextBudget.assess(policy, candidate, model.limit, wire, input.reasoning)
          if (wire !== undefined)
            yield* Effect.logDebug("session context budget admission", { sessionID: session.id, model: model.ref, raw: checked.raw, replayGenerated: checked.replayGenerated, inputMargin: SessionContextBudget.INPUT_MARGIN, output: checked.output, inputMaximum: checked.inputMaximum, contextMaximum: checked.contextMaximum, maximum: checked.maximum, total: checked.total })
          if (
            kind === "primary" &&
            wire !== undefined &&
            input.budgetBinding &&
            SessionContextBudget.shouldCompact(checked, current?.contextBudgetState, input.budgetBinding)
          )
            return yield* new SessionContextBudget.TargetReached(checked)
          if (!checked.reason) {
            // Only a verified complete primary payload can re-arm the floor. A small pre-hook view or
            // maintenance request must not reset a latch for a larger late-hook representation.
            if (
              kind === "primary" &&
              wire !== undefined &&
              checked.total < checked.target &&
              current?.contextBudgetState
            )
              yield* bus.publish(SessionEvent.ContextBudgetChanged, { sessionID: session.id, state: null })
            return
          }
          const blocked = {
            reason: checked.reason,
            model: model.ref,
            inputMargin: SessionContextBudget.INPUT_MARGIN,
            replayGenerated: checked.replayGenerated,
            ...(Number.isSafeInteger(checked.total) && checked.total >= 0
              ? { estimated: checked.total, raw: checked.raw, input: checked.input, output: checked.output }
              : {}),
            ...(Number.isFinite(checked.inputMaximum) && checked.inputMaximum >= 0
              ? { inputMaximum: checked.inputMaximum }
              : {}),
            ...(checked.contextMaximum >= 0 ? { contextMaximum: checked.contextMaximum } : {}),
            maximum: checked.maximum,
            selection: SessionContextBudget.selection(current ?? session),
          }
          if (
            current &&
            (!current.contextBudgetState?.blocked || current.contextBudgetState.blocked.selection !== blocked.selection)
          )
            yield* bus.publish(SessionEvent.ContextBudgetChanged, {
              sessionID: session.id,
              state: { ...current.contextBudgetState, blocked },
            })
          return yield* SessionContextBudget.error(checked.reason)
        })
      const hasHttpHooks =
        (yield* hooks.has("session", "http.request", model.ref.providerID)) ||
        (yield* hooks.has("session", "http.response", model.ref.providerID))
      let retryRoute: RetryRecovery.Route | undefined
      const http: StreamOptions["http"] = (req, handler) =>
        Effect.gen(function* () {
          retryRoute = undefined
          // The policy may have been enabled since preparation. Keep the unbudgeted/no-hook
          // path to one current-policy lookup without decoding or rebuilding its body.
          if (!hasHttpHooks) {
            const check = admit(sending, () => Effect.gen(function* () {
              const request = yield* HttpClientRequest.toWeb(req)
              return yield* Effect.tryPromise(() => request.clone().text())
            }))
            if (kind === "primary") retryRoute = RetryRecovery.route(model.ref.providerID, sending, req)
            yield* input.retryDispatch ? input.retryDispatch(retryRoute, check) : check
            return yield* handler(req)
          }
          const request = yield* HttpClientRequest.toWeb(req)
          const before = yield* hooks.trigger("session", "http.request", { ...scope, request, response: undefined })
          const reply = (sent: HttpClientRequest.HttpClientRequest, response: Response) =>
            hooks
              .trigger("session", "http.response", { ...scope, request: before.request, response })
              .pipe(Effect.map((after) => {
                if (after.response !== response) retryRoute = undefined
                return HttpClientResponse.fromWeb(sent, after.response)
              }))
          // A hook that answered the request itself sends nothing to the provider, so there is nothing to admit.
          if (before.response) {
            if (input.retryDispatch) yield* input.retryDispatch()
            return yield* reply(HttpClientRequest.fromWeb(before.request), before.response)
          }
          // A hook that kept the request object cannot have replaced its body, so the original body is sent as is.
          // Reading it back would hold a second full copy of the request, screenshots included, for the whole call.
          const sent =
            before.request === request
              ? HttpClientRequest.setBody(HttpClientRequest.fromWeb(request), req.body)
              : before.request.body
                ? HttpClientRequest.bodyUint8Array(
                    HttpClientRequest.fromWeb(before.request),
                    new Uint8Array(yield* Effect.promise(() => before.request.clone().arrayBuffer())),
                    before.request.headers.get("content-type") ?? undefined,
                  )
                : HttpClientRequest.fromWeb(before.request)
          const check = admit(sending, () => Effect.tryPromise(() => before.request.clone().text()))
          // A replaced request may carry a different upstream model in its body.
          if (kind === "primary" && before.request === request)
            retryRoute = RetryRecovery.route(model.ref.providerID, sending, sent)
          yield* input.retryDispatch ? input.retryDispatch(retryRoute, check) : check
          const res = yield* handler(sent)
          const response = new Response(
            [204, 205, 304].includes(res.status) ? null : yield* Stream.toReadableStreamEffect(res.stream),
            { status: res.status, headers: res.headers },
          )
          return yield* reply(sent, response)
        })
      // HTTP hooks wrap every HTTP request, including the WebSocket fallback path. The route decides
      // which transport actually carries the request, so both hook families are always offered.
      const webSocket =
        input.webSocket === "session" && model.transport === "websocket"
          ? transport.bind(
              session.id,
              {
                handshake: (connect) =>
                  hooks
                    .trigger("session", "experimental.ws.handshake", {
                      ...scope,
                      url: connect.url,
                      headers: connect.headers,
                    })
                    .pipe(Effect.map((event) => ({ url: event.url, headers: event.headers }))),
                send: (frame) =>
                  Effect.gen(function* () {
                    const event = yield* hooks.trigger("session", "experimental.ws.send", { ...scope, frame })
                    yield* admit(sending, event.frame)
                    return event.frame
                  }),
                receive: (frame) =>
                  hooks
                    .trigger("session", "experimental.ws.receive", { ...scope, frame })
                    .pipe(Effect.map((event) => event.frame)),
              },
              model.chunkTimeout,
            )
          : undefined

      return {
        event: shaped,
        request,
        options: { http, ...(webSocket ? { webSocket } : {}) },
        retryRoute: () => retryRoute,
        admit: (candidate: LLMRequest) => admit(candidate),
        ...(session.contextBudget
          ? {
              budget: SessionContextBudget.assess(session.contextBudget, request, model.limit, undefined, input.reasoning),
            }
          : {}),
        retry: (event: Parameters<Prepared["retry"]>[0]) =>
          hooks.trigger("session", "retry", event).pipe(Effect.asVoid),
        // Permission.assert and the question tool throw declines as defects so tools cannot
        // catch them and turn a "no" into model-visible output. Recover them here as failures,
        // including declines a tool rethrew and its wrapper attached to a Tool.Error, as Promise
        // plugin tools do.
        executeTool: (call: Parameters<Prepared["executeTool"]>[0]) =>
          tools.execute({ ...call, definitions: hooked }).pipe(
            Effect.catchCauseFilter(
              (cause) => {
                const decline = cause.reasons
                  .map((r) => (Cause.isDieReason(r) ? r.defect : Cause.isFailReason(r) ? r.error.error : undefined))
                  .find(
                    (value): value is Permission.DeclinedError | QuestionTool.CancelledError =>
                      value instanceof Permission.DeclinedError || value instanceof QuestionTool.CancelledError,
                  )
                return decline ? Result.succeed(decline) : Result.fail(cause)
              },
              (decline) => Effect.fail(decline),
            ),
          ),
      }
    })

    const agentHook =
      (name: "context" | "compaction" | "generate", agent: Agent.ID) => (draft: SessionRequest, tools: Definitions) =>
        hooks.trigger("session", name, { ...draft, agent, tools })

    return Service.of({
      primary: (input) => prepare("primary", input, agentHook("context", input.agent)),
      compaction: (input) =>
        prepare("compaction", input, (draft, tools) =>
          hooks.trigger("session", "compaction", {
            ...draft,
            agent: input.agent,
            tools,
            ...(input.checkpoint ? { checkpoint: input.checkpoint } : {}),
          }),
        ),
      generate: (input) => prepare("generate", input, agentHook("generate", input.agent)),
      title: (input) => prepare("title", input, (draft) => hooks.trigger("session", "title", draft)),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [PluginHooks.node, SessionModelTransport.node, SessionStore.node, App.node, Bus.node, MediaLimit.node],
})
