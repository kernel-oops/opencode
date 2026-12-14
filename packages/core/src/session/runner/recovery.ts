export * as RetryRecovery from "./recovery.js"

import type { LLMRequest } from "@opencode/ai/effect"
import { Api, ProviderShared, RequestExecutor } from "@opencode/ai/internal"
import { AnthropicMessages } from "@opencode/ai/internal/protocols"
import type { SessionDomain } from "@opencode/plugin/effect/session"
import type { Location } from "@opencode/schema/location"
import { Hash } from "@opencode/util/hash"
import { Clock, Deferred, Duration, Effect, Exit, Option } from "effect"
import { HttpClientRequest } from "effect/http"

type Signal = Parameters<SessionDomain["wakeRetries"]>[0]
export type Route = Required<Signal> & { group: string }

// These vary between sessions or models without changing the credential or destination.
const metadata = new Set([
  "content-length", "anthropic-beta", "x-opencode-session-id", "x-opencode-parent-session-id",
  "x-session-affinity", "x-session-id", "x-parent-session-id", "x-opencode-project", "x-opencode-session",
])

// The compiler merges model defaults *after* session hooks. Neither layer may override the body or client identity.
export function native(request: LLMRequest) {
  const api = Api.record(request.model.api)
  const defaults = request.model.options?.http
  return (
    api.protocol === AnthropicMessages.api.protocol &&
    api.transport === AnthropicMessages.api.transport &&
    api.path === AnthropicMessages.api.path &&
    typeof api.baseURL === "string" &&
    defaults?.body === undefined &&
    defaults?.tls === undefined &&
    request.http?.body === undefined &&
    request.http?.tls === undefined &&
    request.http?.fetch === undefined
  )
}

/** Use the final, authenticated HTTP request, not catalogue defaults. Never retain a credential. */
export function route(providerID: string, request: LLMRequest, sent: HttpClientRequest.HttpClientRequest): Route | undefined {
  if (!native(request)) return
  const modelID = request.model.id
  const match = /^(?:([a-zA-Z0-9_-]+)\/)?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.exec(modelID)
  const baseURL = ProviderShared.baseURL(request.model)
  if (!providerID || !match || !baseURL || !URL.canParse(baseURL)) return
  const url = new URL(baseURL)
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return
  const endpoint = Option.getOrUndefined(HttpClientRequest.toUrl(sent))?.href
  if (sent.method !== "POST" || (endpoint !== `${baseURL}/messages` && endpoint !== `${baseURL}/messages?beta=true`))
    return
  const key = sent.headers["x-api-key"]
  const bearer = sent.headers.authorization
  if (key !== undefined ? bearer !== undefined || !/^[^\s,]+$/.test(key) : !bearer || !/^Bearer [^\s,]+$/.test(bearer))
    return
  const headers = Object.keys(sent.headers)
    .filter((name) => !metadata.has(name))
    .sort()
    .map((name) => [name, sent.headers[name]])
  const prefix = match[1] ?? ""
  const group = Hash.sha256(JSON.stringify([providerID, endpoint, prefix, headers]))
  return { providerID, baseURL, prefix, modelID, group }
}

interface Waiter {
  readonly at: number
  readonly location: Location.Ref
  readonly wake: Deferred.Deferred<number>
  readonly publish: (at: number) => Effect.Effect<void>
  selected: boolean
}

interface Lane {
  readonly route: Route
  readonly waiters: Set<Waiter>
  readonly sent: number[]
  next: number
  pending: number
  failed: boolean
  canary?: Location.Ref
}

// Process-local only. A selected waiter stays owned by its original step until its next attempt settles.
const lanes = new Map<string, Lane>()
const interval = 30_000
const key = (route: Route) => `${route.group}/${route.modelID}`
const byDeadline = (a: Waiter, b: Waiter) => a.at - b.at
const sameLocation = (a: Location.Ref, b: Location.Ref) => a.directory === b.directory && a.workspaceID === b.workspaceID

function prune(now: number) {
  for (const [id, lane] of lanes) {
    if (!lane.waiters.size && lane.next <= now && (lane.sent.at(-1) ?? -Infinity) <= now - interval) lanes.delete(id)
  }
}

function wave(lane: Lane, start: number, limit: number, canary?: Waiter) {
  const candidates = canary ? [canary] : [...lane.waiters].filter((item) => !item.selected).sort(byDeadline)
  const selected: [Waiter, number][] = []
  for (const item of candidates) {
    const slot = start + selected.length * 2_000
    if (slot + 2_000 >= item.at) continue // Never extend the ordinary deadline.
    selected.push([item, slot + 1 + Math.floor(Math.random() * 1_999)])
    if (selected.length === limit) break
  }
  if (!selected.length) return 0
  lane.next = start + interval + 2_000
  lane.failed = false
  lane.canary = canary?.location
  lane.pending = selected.length
  for (const [item, at] of selected) {
    item.selected = true
    Deferred.doneUnsafe(item.wake, Exit.succeed(at))
  }
  return selected.length
}

// Unlike a plugin hint, a completed stream proves the identical credential and endpoint across Locations.
function recovered(route: Route, now: number) {
  let probes = 0
  for (const lane of lanes.values()) {
    if (lane.route.group !== route.group || lane.pending || lane.next > now) continue
    if (lane.route.modelID === route.modelID) wave(lane, now, 8)
    // A sibling that kept serving traffic is not new evidence for a model whose probe failed.
    else if (!lane.failed) probes += wave(lane, now + probes * 2_000, 1)
  }
}

/** An external signal is evidence for one probe, not a provider success. No wildcard credentials or prefixes. */
export const signal = (location: Location.Ref, input: Signal) =>
  Effect.gen(function* () {
    if (!input || typeof input.prefix !== "string") return 0
    const now = yield* Clock.currentTimeMillis
    prune(now)
    const matches = [...lanes.values()]
      .filter(({ route }) =>
        route.providerID === input.providerID && route.baseURL === input.baseURL && route.prefix === input.prefix,
      )
      .flatMap((lane) =>
        [...lane.waiters]
          .filter(({ location: ref }) => sameLocation(ref, location))
          .map((item) => ({ lane, item })),
      )
    if (new Set(matches.map(({ lane }) => lane.route.group)).size !== 1) return 0
    const group = matches[0].lane.route.group
    for (const lane of lanes.values()) {
      if (
        lane.route.group === group &&
        lane.canary &&
        sameLocation(lane.canary, location) &&
        (lane.pending || lane.next > now)
      )
        return 0
    }
    const first = matches
      .filter(
        ({ lane, item }) =>
          !lane.pending &&
          lane.next <= now &&
          item.at > now + 2_000 &&
          (input.modelID === undefined || input.modelID === lane.route.modelID),
      )
      .sort((a, b) => byDeadline(a.item, b.item))[0]
    return first ? wave(first.lane, now, 1, first.item) : 0
  })

export const make = Effect.gen(function* () {
  let active: { lane: Lane; item: Waiter } | undefined
  // Settling a failed probe releases its wave, not the original rate limit. Only admission spends that grant.
  let deadline = 0
  const settle = (success?: Route) =>
    Effect.gen(function* () {
      if (!active && !success) return
      const now = yield* Clock.currentTimeMillis
      const current = active
      active = undefined
      if (current) {
        const { lane, item } = current
        lane.waiters.delete(item)
        if (item.selected) {
          if (!success || key(success) !== key(lane.route)) lane.failed = true
          // Even a late failure vetoes the next wave. Unrelated successes cannot bypass the barrier.
          if (--lane.pending || lane.failed) return
          const canary = lane.canary
          wave(lane, Math.max(now, lane.next), 8)
          if (!canary) return
        }
      }
      if (success) recovered(success, now)
    })
  yield* Effect.addFinalizer(() => settle())

  const wait = (route: Route, location: Location.Ref, at: number, publish: (at: number) => Effect.Effect<void>) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      prune(now)
      const id = key(route)
      const lane: Lane = lanes.get(id) ?? {
        route,
        waiters: new Set(),
        sent: [],
        next: 0,
        pending: 0,
        failed: false,
      }
      const item: Waiter = { at, location, publish, selected: false, wake: Deferred.makeUnsafe() }
      active = { lane, item }
      lane.waiters.add(item)
      lanes.set(id, lane)
      // Register before notifying listeners, but never let a revised event overtake the initial one.
      yield* publish(at)
      const remaining = at - (yield* Clock.currentTimeMillis)
      if (remaining <= 0) return yield* settle()
      const early = yield* Deferred.await(item.wake).pipe(Effect.timeoutOption(Duration.millis(remaining)))
      if (Option.isNone(early)) return yield* settle()
      yield* publish(early.value)
      yield* Effect.sleep(Duration.millis(Math.max(0, early.value - (yield* Clock.currentTimeMillis))))
      deadline = at
    }).pipe(Effect.onExit((exit) => (Exit.isFailure(exit) ? settle() : Effect.void)))

  // Check the rebuilt request at the last HTTP boundary. Reuse it even on mismatch: no second round of hooks,
  // no extra attempt. Publication, compilation or an event-loop stall can bunch up otherwise staggered timers.
  const dispatch = <E = never>(route?: Route, admit: Effect.Effect<void, E> = Effect.void) =>
    Effect.gen(function* () {
      if (!active || !route || key(route) !== key(active.lane.route)) {
        const item = active?.item
        yield* settle()
        if (item) yield* item.publish(item.at)
        const remaining = deadline - (yield* Clock.currentTimeMillis)
        if (remaining > 0) yield* RequestExecutor.backoff(Duration.millis(remaining))
        deadline = 0
        return yield* admit
      }
      const { lane, item } = active
      while (true) {
        // Re-read policy after every wait, then claim the slot without a further asynchronous policy lookup.
        yield* admit
        const now = yield* Clock.currentTimeMillis
        if (now >= item.at) {
          deadline = 0
          return yield* settle()
        }
        const sent = lane.sent
        while (sent.length && sent[0] <= now - interval) sent.shift()
        const due = Math.max((sent.at(-1) ?? -Infinity) + 2_000, sent.length >= 8 ? sent[0] + interval : now)
        if (due <= now) {
          sent.push(now)
          deadline = 0
          return
        }
        yield* RequestExecutor.backoff(Duration.millis(Math.min(item.at, due) - now))
      }
    })

  const takeDeadline = () => {
    const at = deadline
    deadline = 0
    return at
  }
  return { wait, settle, dispatch, selected: () => deadline > 0, takeDeadline }
})
