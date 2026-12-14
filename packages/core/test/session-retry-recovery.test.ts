import { expect, test } from "bun:test"
import { ai, LanguageModel, Message } from "@opencode/ai/effect"
import { RequestExecutor } from "@opencode/ai/internal"
import { AnthropicMessages } from "@opencode/ai/internal/protocols"
import { AbsolutePath } from "@opencode/core/schema"
import { RetryRecovery } from "@opencode/core/session/runner/recovery"
import { SessionRunnerRetry } from "@opencode/core/session/runner/retry"
import { fromPromise } from "@opencode/plugin/promise/adapter"
import { Clock, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { HttpClientRequest } from "effect/http"
import { TestClock } from "effect/testing"
import { handlerLayer } from "../../ai/test/lib/http"
import { it } from "./lib/effect"
import { host } from "./plugin/host"

const location = { directory: AbsolutePath.make("/project") }
const other = { directory: AbsolutePath.make("/other") }

function route(id: string, key = "fixture", provider = "anthropic", baseURL = "https://fixture.invalid/v1") {
  const model = LanguageModel.make({ id, provider, api: AnthropicMessages.api.with({ baseURL }) })
  const request = ai.request({ model, messages: [Message.user("test")] })
  const sent = HttpClientRequest.post(`${baseURL}/messages?beta=true`, { headers: { "x-api-key": key } })
  return RetryRecovery.route(provider, request, sent)
}

function group(name: string, id = "opus") {
  const routeID = route(id, "fixture", "anthropic", `https://${name}.invalid/v1`)
  if (!routeID) throw new Error("Missing fixture route")
  return routeID
}

const sleeper = (route: RetryRecovery.Route, at = 900_000, ref = location, hold = Effect.void) =>
  Effect.gen(function* () {
    const recovery = yield* RetryRecovery.make
    const published: number[] = []
    const fiber = yield* recovery.wait(route, ref, at, (next) => {
      if (next === at) return Effect.void
      published.push(next)
      return hold
    }).pipe(
      Effect.andThen(recovery.dispatch(route)),
      Effect.andThen(Clock.currentTimeMillis),
      Effect.forkChild({ startImmediately: true }),
    )
    return {
      fiber,
      published,
      success: Fiber.join(fiber).pipe(Effect.andThen(recovery.settle(route))),
      failure: Fiber.join(fiber).pipe(Effect.andThen(recovery.settle())),
    }
  })

const success = (route: RetryRecovery.Route) =>
  RetryRecovery.make.pipe(Effect.flatMap((recovery) => recovery.settle(route)))

test("only long rate-limit waits before output are candidates", () => {
  const error = { type: "provider.rate-limit", message: "429" } as const
  expect(SessionRunnerRetry.eligible(error, 30_000)).toBe(true)
  expect(SessionRunnerRetry.eligible(error, 29_999)).toBe(false)
  expect(SessionRunnerRetry.eligible(error, 900_000, true)).toBe(false)
  expect(SessionRunnerRetry.eligible({ type: "provider.transport", message: "network" }, 900_000)).toBe(false)
})

test("binds the upstream prefix, provider, final endpoint and credential; opaque routes are ineligible", () => {
  const plain = route("opus")!
  expect(plain.group).toBe(route("sonnet")!.group)
  expect(plain.group).not.toBe(route("defence/opus")!.group)
  expect(plain.group).not.toBe(route("opus", "other")!.group)
  expect(plain.group).not.toBe(route("opus", "fixture", "claude-code")!.group)
  expect(plain.group).not.toBe(route("opus", "fixture", "anthropic", "https://other.invalid/v1")!.group)
  expect(route("defence/opus")!.group).toBe(route("defence/sonnet")!.group)
  expect(route("defence/a/b")).toBeUndefined()
  expect(route("opus", "")).toBeUndefined()
  expect(JSON.stringify(route("opus", "secret-token"))).not.toContain("secret-token")
})

test("rejects model HTTP overlays, client TLS and a different transport with the same protocol", () => {
  const baseURL = "https://opaque.invalid/v1"
  const api = AnthropicMessages.api.with({ baseURL })
  const opaque = { ...AnthropicMessages.api, baseURL, transport: { ...AnthropicMessages.api.transport } }
  const sent = HttpClientRequest.post(`${baseURL}/messages`, { headers: { "x-api-key": "fixture" } })
  const model = LanguageModel.make({ id: "opus", provider: "anthropic", api })
  for (const candidate of [
    LanguageModel.update(model, { options: { http: { body: { model: "defence/opus" } } } }),
    LanguageModel.update(model, { options: { http: { tls: { cert: "cert", key: "key" } } } }),
    LanguageModel.update(model, { api: opaque }),
  ]) {
    const request = ai.request({ model: candidate, messages: [Message.user("test")] })
    expect(RetryRecovery.route("anthropic", request, sent)).toBeUndefined()
  }
})

it.effect("retains one signal while the original publication is held and cleans up failed publications", () =>
  Effect.gen(function* () {
    const route = group("publishing")
    const registry = yield* RetryRecovery.make
    const events: number[] = []
    const held = yield* Deferred.make<void>()
    const run = yield* registry.wait(route, location, 900_000, (at) => {
      events.push(at)
      return at === 900_000 ? Deferred.await(held) : Effect.void
    }).pipe(Effect.forkChild({ startImmediately: true }))
    expect(yield* RetryRecovery.signal(location, route)).toBe(1)
    yield* TestClock.adjust("5 seconds")
    expect(events).toEqual([900_000])
    yield* Deferred.succeed(held, undefined)
    yield* Fiber.join(run)
    expect(events).toHaveLength(2)
    expect(events[1]).toBeLessThan(2_000)
    yield* registry.settle()
    for (const fail of [true, false]) {
      const other = group(`publish-${fail}`)
      const fiber = yield* registry.wait(other, location, 900_000, () => fail ? Effect.die("listener") : Effect.never)
        .pipe(Effect.forkChild({ startImmediately: true }))
      if (!fail) yield* Fiber.interrupt(fiber)
      expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true)
      expect(yield* RetryRecovery.signal(location, other)).toBe(0)
    }
  }),
)

it.effect("a stalled deadline restoration listener is charged to the header timeout", () =>
  Effect.gen(function* () {
    const route = group("restore-timeout")
    const registry = yield* RetryRecovery.make
    const events: number[] = []
    const run = yield* registry.wait(route, location, 900_000, (at) => {
      events.push(at)
      return events.length === 3 ? Effect.never : Effect.void
    }).pipe(Effect.forkChild({ startImmediately: true }))
    expect(yield* RetryRecovery.signal(location, route)).toBe(1)
    yield* TestClock.adjust("2 seconds")
    yield* Fiber.join(run)
    const executor = yield* RequestExecutor.Service
    const execute = RequestExecutor.withTimeout(executor.execute, { headers: 1_000 })
    const fiber = yield* execute(HttpClientRequest.post("https://changed.invalid/messages"), (req, send) =>
      registry.dispatch().pipe(Effect.andThen(send(req))),
    ).pipe(RequestExecutor.withBackoff, Effect.flip, Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust("1 second")
    expect(events).toHaveLength(3)
    expect(events[2]).toBe(900_000)
    expect(fiber.pollUnsafe()).toBeDefined()
    expect((yield* Fiber.join(fiber)).reason).toMatchObject({ _tag: "Transport", operation: "request", code: "Timeout" })
    expect(registry.takeDeadline()).toBe(900_000)
  }).pipe(Effect.provide(RequestExecutor.layer.pipe(Layer.provide(handlerLayer(() => Effect.die("unexpected send")))))),
)

it.effect("delayed first wave cannot bunch up or spend a ninth slot in 30 seconds; ordinary timers still fire", () =>
  Effect.gen(function* () {
    const route = group("delayed")
    const held = yield* Deferred.make<void>()
    const wave = yield* Effect.forEach(Array.from({ length: 8 }), () => sleeper(route, 900_000, location, Deferred.await(held)))
    const ninth = yield* sleeper(route)
    yield* success(route)
    yield* TestClock.adjust("60 seconds")
    const ordinary = yield* sleeper(route, 61_000)
    yield* Deferred.succeed(held, undefined)
    yield* TestClock.adjust("15 seconds")
    expect(yield* Fiber.join(ordinary.fiber)).toBe(61_000)
    const times = yield* Effect.forEach(wave, (s) => Fiber.join(s.fiber))
    expect(times.sort((a, b) => a - b)).toEqual(Array.from({ length: 8 }, (_, i) => 60_000 + 2_000 * i))
    for (const s of wave) yield* s.success
    yield* TestClock.adjust("14999 millis")
    expect(ninth.fiber.pollUnsafe()).toBeUndefined()
    yield* TestClock.adjust("1 millis")
    expect(yield* Fiber.join(ninth.fiber)).toBe(90_000)
    yield* ninth.success
  }),
)

it.effect("the plugin canary is local, but confirmed success is shared across matching Locations", () =>
  Effect.gen(function* () {
    const route = group("locations")
    const sibling = group("locations", "sonnet")
    const earlier = yield* sleeper(route, 300_000, other)
    const local = yield* sleeper(route)
    const independent = yield* sleeper(sibling, 300_000, other)
    const separate = yield* sleeper({ ...route, group: "unrelated-credential" }, 300_000, other)
    expect(yield* RetryRecovery.signal(location, route)).toBe(1)
    yield* TestClock.adjust("2 seconds")
    expect(earlier.published).toEqual([])
    expect(local.published).toHaveLength(1)
    yield* Fiber.interrupt(separate.fiber)
    expect(yield* RetryRecovery.signal(other, sibling)).toBe(1)
    yield* TestClock.adjust("2 seconds")
    yield* independent.failure
    yield* local.success
    yield* TestClock.adjust("30 seconds")
    yield* earlier.success
  }),
)

it.effect("20 sleepers wake by deadline in bounded waves, never on duplicate successes alone", () =>
  Effect.gen(function* () {
    const route = group("waves")
    const sleepers = yield* Effect.forEach(Array.from({ length: 20 }, (_, i) => i), (i) => sleeper(route, 900_000 - i))
    sleepers.reverse()
    const awake = () => sleepers.filter((s) => s.fiber.pollUnsafe() !== undefined).length
    yield* success(route)
    yield* success(route)
    yield* TestClock.adjust("16 seconds")
    expect(awake()).toBe(8)
    for (const [i, s] of sleepers.slice(0, 8).entries()) {
      expect(s.published).toHaveLength(1)
      expect(s.published[0]).toBeGreaterThanOrEqual(i * 2_000)
      expect(s.published[0]).toBeLessThan((i + 1) * 2_000)
    }
    for (const s of sleepers.slice(0, 7)) yield* s.success
    yield* TestClock.adjust("20 seconds")
    yield* success(route)
    expect(awake()).toBe(8)
    yield* sleepers[7].success
    yield* TestClock.adjust("16 seconds")
    expect(awake()).toBe(16)
    for (const s of sleepers.slice(8, 16)) yield* s.success
    yield* TestClock.adjust("15 seconds")
    expect(awake()).toBe(16)
    yield* TestClock.adjust("9 seconds")
    expect(awake()).toBe(20)
    for (const s of sleepers.slice(16)) yield* s.success
  }),
)

it.effect("one probe per sibling model; failed probe stops, successful probe expands only its own model", () =>
  Effect.gen(function* () {
    const opus = group("mixed")
    const sonnet = group("mixed", "sonnet")
    const fable = group("mixed", "fable")
    const probe = yield* sleeper(sonnet)
    const blocked = yield* sleeper(sonnet)
    const first = yield* sleeper(fable)
    const next = yield* sleeper(fable)
    const isolated = yield* sleeper(group("mixed", "defence/opus"))
    const separate = yield* sleeper(group("different"))
    yield* success(opus)
    yield* TestClock.adjust("4 seconds")
    expect(blocked.published).toEqual([])
    expect(next.published).toEqual([])
    yield* probe.failure
    yield* first.success
    yield* TestClock.adjust("40 seconds")
    yield* next.success
    yield* success(opus)
    yield* TestClock.adjust("4 seconds")
    expect(blocked.published).toEqual([])
    expect(isolated.published).toEqual([])
    expect(separate.published).toEqual([])
  }),
)

it.effect("late failure in a wave vetoes the next wave and leaves the ordinary deadline intact", () =>
  Effect.gen(function* () {
    const route = group("failure")
    const sleepers = yield* Effect.forEach(Array.from({ length: 9 }), () => sleeper(route))
    yield* success(route)
    yield* TestClock.adjust("16 seconds")
    for (const s of sleepers.slice(0, 7)) yield* s.success
    yield* sleepers[7].failure
    yield* TestClock.adjust("883 seconds")
    expect(sleepers[8].published).toEqual([])
    expect(sleepers[8].fiber.pollUnsafe()).toBeUndefined()
    yield* TestClock.adjust("1 second")
    yield* sleepers[8].success
  }),
)

it.effect("plugin signal requires exact scope and an unambiguous credential, then schedules just one canary", () =>
  Effect.gen(function* () {
    const route = group("signal")
    const canary = yield* sleeper(route)
    const next = yield* sleeper(route)
    const sibling = yield* sleeper(group("signal", "sonnet"))
    const conflict = yield* sleeper({ ...route, group: "other-credential" })
    expect(yield* RetryRecovery.signal(location, route)).toBe(0)
    yield* Fiber.interrupt(conflict.fiber)
    expect(yield* RetryRecovery.signal(other, route)).toBe(0)
    expect(yield* RetryRecovery.signal(location, { ...route, prefix: "defence" })).toBe(0)
    expect(yield* RetryRecovery.signal(location, { ...route, modelID: "unknown" })).toBe(0)
    const plugin = fromPromise({
      id: "recovery-signal",
      async setup(ctx) {
        const signal = { providerID: route.providerID, baseURL: route.baseURL, prefix: "" }
        expect(await ctx.session.wakeRetries(signal)).toBe(1)
        expect(await ctx.session.wakeRetries(signal)).toBe(0)
      },
    })
    yield* plugin.effect(host({ session: { wakeRetries: (input) => RetryRecovery.signal(location, input) } }))
    yield* TestClock.adjust("2 seconds")
    expect(next.published).toEqual([])
    expect(sibling.published).toEqual([])
    yield* canary.success
    yield* TestClock.adjust("2 seconds")
    yield* sibling.success
    expect(next.fiber.pollUnsafe()).toBeUndefined()
    yield* TestClock.adjust("30 seconds")
    yield* next.success
  }),
)

it.effect("interrupting the stagger cancels the probe and does not advance its siblings", () =>
  Effect.gen(function* () {
    const route = group("interrupt")
    const first = yield* sleeper(route)
    const next = yield* sleeper(route)
    expect(yield* RetryRecovery.signal(location, route)).toBe(1)
    yield* Fiber.interrupt(first.fiber)
    yield* TestClock.adjust("40 seconds")
    expect(next.published).toEqual([])
    expect(yield* RetryRecovery.signal(location, route)).toBe(1)
    yield* TestClock.adjust("2 seconds")
    yield* next.success
  }),
)
