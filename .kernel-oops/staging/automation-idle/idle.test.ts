// The idle trigger's logic against a mocked plugin context. Run from this directory with `bun test`.
import { describe, expect } from "bun:test"
import { DateTime, Effect, Fiber, Layer, PubSub, Stream } from "effect"
import { TestClock } from "effect/testing"
import type { TriggerFollowInput, TriggerUpdate } from "@opencode/plugin/effect/automation"
import { testEffect } from "../../../packages/core/test/lib/effect"
import { MAX_SESSIONS, parse } from "./condition"
import { type Context, provider, setup } from "./index"

const it = testEffect(Layer.empty)

type State = "busy" | "settled" | "recovering"
type Fake = { state: State; parentID?: string; projectID?: string; idle?: number }

/** A plugin context over fake Sessions; `set` changes a state and publishes it, as core does. */
const fake = Effect.fnUntraced(function* (sessions: Record<string, Fake>) {
  const events = yield* PubSub.unbounded<{ data: { sessionID: string; state: State } }>()
  const ctx = {
    session: {
      get: ({ sessionID }: { sessionID: string }) => {
        const session = sessions[sessionID]
        return session
          ? Effect.succeed({
              id: sessionID,
              parentID: session.parentID,
              projectID: session.projectID ?? "prj_1",
              time: { idle: session.idle === undefined ? undefined : DateTime.makeUnsafe(session.idle) },
            })
          : Effect.fail({ _tag: "Session.NotFoundError" })
      },
      activity: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed(sessions[sessionID] && { state: sessions[sessionID].state, background: [] }),
    },
    event: { subscribe: () => Stream.fromPubSub(events) },
    experimental: { automation: { trigger: () => Effect.die("unused") } },
  } as unknown as Context
  const set = (id: string, state: State) =>
    Effect.gen(function* () {
      sessions[id].state = state
      yield* PubSub.publish(events, { data: { sessionID: id, state } })
      yield* drain
    })
  const remove = (id: string) =>
    Effect.gen(function* () {
      delete sessions[id]
      yield* PubSub.publish(events, { data: { sessionID: id, state: "settled" as State } })
      yield* drain
    })
  return { ctx, set, remove, sessions }
})

const drain = Effect.repeat(Effect.yieldNow, { times: 200 })

type Opened = { updates: TriggerUpdate[]; fires: () => number; last: () => unknown; close: Effect.Effect<void> }
const automation = (to?: string, creator = "ses_creator") =>
  ({
    sessionID: creator,
    projectID: "prj_1",
    action: to ? { type: "prompt", prompt: "go", to: { session: to } } : { type: "shell", command: "true" },
  }) as unknown as TriggerFollowInput["automation"]

/** Opens the trigger as core does and collects what it emits. */
const open = (ctx: Context, when: unknown, options: { position?: unknown; to?: string } = {}) =>
  Effect.gen(function* () {
    const updates: TriggerUpdate[] = []
    const fiber = yield* provider(ctx)
      .follow({
        args: { when } as never,
        automation: automation(options.to),
        position: (options.position ?? null) as never,
      })
      .pipe(
        Stream.runForEach((update) => Effect.sync(() => updates.push(update))),
        Effect.forkChild,
      )
    yield* drain
    return {
      updates,
      fires: () => updates.filter((update) => update.fire).length,
      last: () => updates.at(-1)?.position,
      close: Fiber.interrupt(fiber),
    } satisfies Opened
  })

describe("automation-idle", () => {
  it.effect("fires when all become idle, then again only after the condition was false", () =>
    Effect.gen(function* () {
      const { ctx, set } = yield* fake({ ses_a: { state: "busy" }, ses_b: { state: "busy" } })
      const run = yield* open(ctx, { all: ["ses_a", "ses_b"] })
      expect(run.fires()).toBe(0)
      yield* set("ses_a", "settled")
      expect(run.fires()).toBe(0)
      yield* set("ses_b", "settled")
      expect(run.fires()).toBe(1)
      yield* set("ses_a", "settled")
      expect(run.fires()).toBe(1)
      yield* set("ses_a", "busy")
      expect(run.last()).toMatchObject({ fired: false })
      yield* set("ses_a", "settled")
      expect(run.fires()).toBe(2)
    }),
  )

  it.effect("evaluates any and nested conditions, and recovering on a first open reads as busy", () =>
    Effect.gen(function* () {
      const { ctx, set } = yield* fake({
        ses_a: { state: "busy" },
        ses_b: { state: "recovering" },
        ses_c: { state: "settled" },
      })
      const run = yield* open(ctx, { any: ["ses_a", { all: ["ses_b", "ses_c"] }] })
      expect(run.fires()).toBe(0)
      yield* set("ses_b", "settled")
      expect(run.fires()).toBe(1)
      yield* set("ses_a", "settled")
      yield* set("ses_b", "busy")
      expect(run.fires()).toBe(1)
      expect(run.last()).toMatchObject({ fired: true })
      yield* set("ses_a", "busy")
      expect(run.last()).toMatchObject({ fired: false })
      yield* set("ses_a", "settled")
      expect(run.fires()).toBe(2)
    }),
  )

  it.effect("fires at once when already true at creation; the target's own turns never re-arm it", () =>
    Effect.gen(function* () {
      const { ctx, set } = yield* fake({ ses_a: { state: "settled" }, ses_t: { state: "settled" } })
      const run = yield* open(ctx, { all: ["ses_a", "ses_t"] }, { to: "ses_t" })
      expect(run.fires()).toBe(1)
      yield* set("ses_t", "busy")
      yield* set("ses_t", "settled")
      expect(run.fires()).toBe(1)
      yield* set("ses_a", "busy")
      yield* set("ses_a", "settled")
      expect(run.fires()).toBe(2)
    }),
  )

  it.effect("never re-arms on an ancestor of the target, and re-arms on the creator for a prompt elsewhere", () =>
    Effect.gen(function* () {
      const { ctx, set } = yield* fake({
        ses_parent: { state: "settled" },
        ses_t: { state: "settled", parentID: "ses_parent" },
        ses_creator: { state: "settled" },
      })
      const ancestor = yield* open(ctx, "ses_parent", { to: "ses_t" })
      const creator = yield* open(ctx, "ses_creator", { to: "ses_t" })
      expect([ancestor.fires(), creator.fires()]).toEqual([1, 1])
      yield* set("ses_parent", "busy")
      yield* set("ses_parent", "settled")
      yield* set("ses_creator", "busy")
      yield* set("ses_creator", "settled")
      expect([ancestor.fires(), creator.fires()]).toEqual([1, 2])
    }),
  )

  it.effect("for code, shell and subagent actions the creator and its ancestors are reached", () =>
    Effect.gen(function* () {
      const { ctx, set } = yield* fake({ ses_creator: { state: "settled" } })
      const run = yield* open(ctx, "ses_creator")
      expect(run.fires()).toBe(1)
      yield* set("ses_creator", "busy")
      yield* set("ses_creator", "settled")
      expect(run.fires()).toBe(1)
    }),
  )

  it.effect("counts a deleted session as idle", () =>
    Effect.gen(function* () {
      const { ctx, set, remove } = yield* fake({ ses_a: { state: "busy" }, ses_b: { state: "busy" } })
      const run = yield* open(ctx, { all: ["ses_a", "ses_b"] })
      yield* set("ses_b", "settled")
      yield* remove("ses_a")
      expect(run.fires()).toBe(1)
      // Already gone when it opens: core has no activity for it.
      const late = yield* open(ctx, { all: ["ses_a", "ses_b"] })
      expect(late.fires()).toBe(1)
    }),
  )

  it.effect("catches a missed event on its 30-second recheck", () =>
    Effect.gen(function* () {
      const { ctx, sessions } = yield* fake({ ses_a: { state: "busy" } })
      const run = yield* open(ctx, "ses_a")
      sessions.ses_a.state = "settled"
      yield* drain
      expect(run.fires()).toBe(0)
      yield* TestClock.adjust("30 seconds")
      yield* drain
      expect(run.fires()).toBe(1)
    }),
  )

  describe("reopening (restart, reload, resume)", () => {
    it.effect("a fired condition that is still true does not fire again", () =>
      Effect.gen(function* () {
        const { ctx } = yield* fake({ ses_a: { state: "settled", idle: 0 } })
        const first = yield* open(ctx, "ses_a")
        expect(first.fires()).toBe(1)
        yield* first.close
        const second = yield* open(ctx, "ses_a", { position: first.last() })
        yield* TestClock.adjust("30 seconds")
        yield* drain
        expect(second.fires()).toBe(0)
      }),
    )

    it.effect("an automation created while its session was idle does not fire because of a restart", () =>
      Effect.gen(function* () {
        const { ctx } = yield* fake({ ses_a: { state: "settled" } })
        // It fired once at creation, as the condition was already true.
        const first = yield* open(ctx, "ses_a")
        expect(first.fires()).toBe(1)
        yield* first.close
        // Even if the fired flag were lost: nothing stored as busy, so the restart itself is no edge.
        for (const position of [first.last(), { fired: false, last: { ses_a: "settled" } }, { fired: false }]) {
          const again = yield* open(ctx, "ses_a", { position })
          yield* TestClock.adjust("30 seconds")
          yield* drain
          expect(again.fires()).toBe(0)
          yield* again.close
        }
      }),
    )

    it.effect("a session stored busy and found settled after the restart fires once", () =>
      Effect.gen(function* () {
        const { ctx, set } = yield* fake({ ses_a: { state: "busy" } })
        const first = yield* open(ctx, "ses_a")
        expect(first.last()).toEqual({ fired: false, last: { ses_a: "busy" } })
        yield* first.close
        yield* set("ses_a", "settled")
        const second = yield* open(ctx, "ses_a", { position: first.last() })
        expect(second.fires()).toBe(1)
      }),
    )

    // Review 2: `recovering` tells nothing, so the end of the boot grace is no edge for a session stored settled.
    it.effect("the end of the boot grace fires only for a session stored busy", () =>
      Effect.gen(function* () {
        for (const [position, fires] of [
          [{ fired: true, firedAt: 100, last: { ses_a: "settled" } }, 0],
          [{ fired: false, last: { ses_a: "settled" } }, 0],
          [{ fired: false, last: { ses_a: "busy" } }, 1],
        ] as const) {
          const { ctx, set } = yield* fake({ ses_a: { state: "recovering", idle: 0 } })
          const run = yield* open(ctx, "ses_a", { position })
          yield* TestClock.adjust("30 seconds")
          yield* drain
          expect(run.fires()).toBe(0)
          expect(run.last() ?? position).toMatchObject({ fired: position.fired })
          yield* set("ses_a", "settled")
          expect(run.fires()).toBe(fires)
          yield* run.close
        }
      }),
    )

    it.effect("a busy period missed while closed re-arms it, unless the condition stayed true", () =>
      Effect.gen(function* () {
        const { ctx, sessions } = yield* fake({ ses_a: { state: "settled", idle: 0 }, ses_b: { state: "settled", idle: 0 } })
        const fired = { fired: true, firedAt: 100, last: { ses_a: "settled", ses_b: "settled" } }
        // b ran and finished after the fire, while nobody watched: for all: [a, b] that is a new edge.
        sessions.ses_b.idle = 200
        const all = yield* open(ctx, { all: ["ses_a", "ses_b"] }, { position: fired })
        expect(all.fires()).toBe(1)
        // For any: [a, b], a stayed idle throughout, so it was never false: no second fire.
        const any = yield* open(ctx, { any: ["ses_a", "ses_b"] }, { position: fired })
        expect(any.fires()).toBe(0)
      }),
    )
  })

  describe("check", () => {
    it.effect("refuses unknown, too many, other-project and malformed conditions", () =>
      Effect.gen(function* () {
        const { ctx } = yield* fake({ ses_a: { state: "settled" }, ses_x: { state: "settled", projectID: "prj_2" } })
        const check = (when: unknown) =>
          provider(ctx)
            .check({ args: { when } as never, automation: automation() })
            .pipe(Effect.flip, Effect.map((error) => (error as Error).message))
        expect(yield* check({ all: ["ses_a", "ses_missing"] })).toBe("Unknown session: ses_missing")
        expect(yield* check({ any: Array.from({ length: MAX_SESSIONS + 1 }, () => "ses_a") })).toBe(
          "An idle trigger watches at most 20 sessions",
        )
        expect(yield* check({ any: ["ses_a", "ses_x"] })).toBe("Session ses_x is in another project")
        expect(yield* check({ all: ["ses_a"], any: ["ses_a"] })).toBe("A condition group has exactly one of all or any")
        expect(yield* check({ all: [{ all: [{ all: [{ all: ["ses_a"] }] }] }] })).toBe(
          "A condition nests at most 3 groups deep",
        )
        expect(yield* check(42)).toBe("when must be a session ID, { all: [...] } or { any: [...] }")
        yield* provider(ctx).check({ args: { when: { all: [{ any: [{ all: ["ses_a"] }] }] } } as never, automation: automation() })
        expect(parse("ses_a")).toBe("ses_a")
      }),
    )
  })

  it.effect("stays inert on a core without plugin triggers", () =>
    Effect.gen(function* () {
      const ctx = { experimental: { automation: {} }, session: {} } as unknown as Context
      yield* setup(ctx)
    }),
  )
})
