// Fork (B22' hook A): `{ type: "plugin" }` automation triggers, with a stub provider the test drives.
import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Clock, Effect, Exit, Fiber, Queue, Schema, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { Automation } from "@opencode/core/automation"
import { AutomationPluginTrigger } from "@opencode/core/automation/plugin-trigger"
import { AutomationTable } from "@opencode/core/automation/sql"
import { Database } from "@opencode/core/database/database"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionInboxTable } from "@opencode/core/session/sql"
import type { TriggerUpdate } from "@opencode/plugin/effect/automation"
import {
  drain,
  enabledDirectory,
  folders,
  insertSession,
  it,
  missingDirectory,
  reset,
  sessionID,
  settle,
} from "./lib/automation-harness"

const target = Session.ID.make("ses_trigger_target")
const toTarget = { type: "prompt" as const, prompt: "carry on", to: { session: target } }

/** A provider whose stream the test feeds; it records the positions it was opened with. */
const stub = Effect.fnUntraced(function* (directory = enabledDirectory, options?: { readonly refuse?: string }) {
  const updates = yield* Queue.unbounded<TriggerUpdate, Error>()
  const opened: Array<Schema.Json | null> = []
  const scope = yield* Scope.make()
  const registration = yield* AutomationPluginTrigger.Service.use((triggers) =>
    triggers.register({ directory: AbsolutePath.make(directory) }, "stub", {
      description: "test",
      check: () => (options?.refuse ? Effect.fail(new Error(options.refuse)) : Effect.void),
      follow: ({ position }) => {
        opened.push(position)
        return Stream.fromQueue(updates)
      },
    }),
  ).pipe(Scope.provide(scope))
  return { updates, opened, dispose: registration.dispose, close: Scope.close(scope, Exit.void) }
})

const setup = (directory = enabledDirectory) =>
  Effect.gen(function* () {
    yield* reset
    yield* insertSession(sessionID, directory)
    yield* insertSession(target, directory)
    return yield* Automation.Service
  })

const create = (automations: Automation.Interface, expires = "in 1 day") =>
  automations.create({
    sessionID,
    name: "stub",
    trigger: { type: "plugin", name: "stub", args: { x: 1 } },
    action: toTarget,
    ...(expires ? { expires } : {}),
  })

const row = (id: Automation.ID) =>
  Database.Service.use(({ db }) =>
    db.select().from(AutomationTable).where(eq(AutomationTable.id, id)).get().pipe(Effect.orDie),
  )
const runs = (automations: Automation.Interface, id: Automation.ID) =>
  automations.get(id).pipe(
    Effect.map((info) => info.runCount),
    Effect.orDie,
  )
const status = (automations: Automation.Interface, id: Automation.ID, expected: Automation.Status) =>
  automations.get(id).pipe(
    Effect.map((info) => info.status === expected),
    Effect.orDie,
  )
const clearInbox = Database.Service.use(({ db }) => db.delete(SessionInboxTable).run().pipe(Effect.orDie))

describe("plugin triggers", () => {
  it.effect("creation needs expires, a provider where it runs and a passing check", () =>
    Effect.gen(function* () {
      const automations = yield* setup()
      expect(yield* Effect.flip(create(automations))).toMatchObject({ reason: "No plugin provides trigger stub" })
      const refusing = yield* stub(enabledDirectory, { refuse: "Unknown session: ses_x" })
      expect(yield* Effect.flip(create(automations, ""))).toMatchObject({
        reason: 'A plugin trigger needs expires, such as "in 1 day"',
      })
      expect(yield* Effect.flip(create(automations))).toMatchObject({ reason: "Unknown session: ses_x" })
      yield* refusing.close
      yield* stub()
      expect(yield* create(automations)).toMatchObject({
        trigger: { type: "plugin", name: "stub", args: { x: 1 } },
        status: "active",
      })
      expect((yield* automations.list()).length).toBe(1)
    }),
  )

  it.effect("stores positions, and claims a fire before running it once", () =>
    Effect.gen(function* () {
      const automations = yield* setup()
      const provider = yield* stub()
      const automation = yield* create(automations)
      const runner = yield* Effect.forkChild(automations.run)
      yield* settle(Effect.sync(() => provider.opened.length === 1))
      expect(provider.opened).toEqual([null])

      yield* Queue.offer(provider.updates, { position: { n: 1 } })
      yield* settle(row(automation.id).pipe(Effect.map((value) => value?.event_position?.position !== undefined)))
      expect(yield* runs(automations, automation.id)).toBe(0)

      const at = yield* Clock.currentTimeMillis
      yield* Queue.offer(provider.updates, { position: { n: 2 }, fire: true })
      yield* settle(runs(automations, automation.id).pipe(Effect.map((n) => n === 1)))
      expect((yield* row(automation.id))?.event_position).toEqual({ position: { n: 2 }, recent: [at] })
      expect(yield* automations.get(automation.id)).toMatchObject({ lastOutcome: "fired", status: "active" })
      yield* Fiber.interrupt(runner)
    }),
  )

  it.effect("a fire whose run fails is not repeated: the claim came first", () =>
    Effect.gen(function* () {
      const automations = yield* setup()
      const provider = yield* stub()
      const automation = yield* create(automations)
      const runner = yield* Effect.forkChild(automations.run)
      yield* settle(Effect.sync(() => provider.opened.length === 1))
      yield* Session.Service.use((sessions) => sessions.remove(target))
      yield* Queue.offer(provider.updates, { position: { n: 1 }, fire: true })
      yield* settle(status(automations, automation.id, "paused"))
      expect(yield* automations.get(automation.id)).toMatchObject({
        runCount: 0,
        lastOutput: `Target session ${target} no longer exists`,
      })
      expect((yield* row(automation.id))?.event_position).toMatchObject({ position: { n: 1 }, recent: [expect.any(Number)] })
      yield* Fiber.interrupt(runner)
    }),
  )

  it.effect("waits while no plugin provides it, and reopens from the stored position after a reload", () =>
    Effect.gen(function* () {
      const automations = yield* setup()
      const first = yield* stub()
      const automation = yield* create(automations)
      const runner = yield* Effect.forkChild(automations.run)
      yield* settle(Effect.sync(() => first.opened.length === 1))
      yield* Queue.offer(first.updates, { position: "kept" })
      yield* settle(row(automation.id).pipe(Effect.map((value) => value?.event_position?.position === "kept")))

      // The plugin unloads: its stream closes, and the automation waits, active.
      yield* first.close
      yield* TestClock.adjust("30 seconds")
      yield* drain
      expect(yield* automations.get(automation.id)).toMatchObject({
        status: "active",
        lastOutput: "Waiting for a plugin to provide trigger stub",
      })

      // The reloaded plugin registers again; the next pass reopens from the stored position.
      const second = yield* stub()
      yield* TestClock.adjust("30 seconds")
      yield* settle(Effect.sync(() => second.opened.length === 1))
      expect(second.opened).toEqual(["kept"])
      yield* drain
      expect((yield* automations.get(automation.id)).lastOutput).toBeUndefined()
      yield* Queue.offer(second.updates, { position: "again", fire: true })
      yield* settle(runs(automations, automation.id).pipe(Effect.map((n) => n === 1)))
      yield* Fiber.interrupt(runner)
    }),
  )

  it.effect("pauses after 10 fires within 10 minutes; a resume counts afresh", () =>
    Effect.gen(function* () {
      const automations = yield* setup()
      const provider = yield* stub()
      const automation = yield* create(automations)
      const runner = yield* Effect.forkChild(automations.run)
      yield* settle(Effect.sync(() => provider.opened.length === 1))
      for (let run = 1; run <= 10; run++) {
        yield* Queue.offer(provider.updates, { position: run, fire: true })
        yield* settle(runs(automations, automation.id).pipe(Effect.map((n) => n === run)))
        yield* clearInbox
        yield* TestClock.adjust("50 seconds")
      }
      yield* Queue.offer(provider.updates, { position: 11, fire: true })
      yield* settle(status(automations, automation.id, "paused"))
      expect(yield* automations.get(automation.id)).toMatchObject({
        runCount: 10,
        lastOutcome: "failed",
        lastOutput: "Paused: fired 10 times within 10 minutes. Check for automations that wake each other.",
      })
      yield* automations.resume(automation.id)
      expect((yield* row(automation.id))?.event_position?.recent).toEqual([])
      yield* settle(Effect.sync(() => provider.opened.length === 2))
      yield* Queue.offer(provider.updates, { position: 12, fire: true })
      yield* settle(runs(automations, automation.id).pipe(Effect.map((n) => n === 11)))
      yield* Fiber.interrupt(runner)
    }),
  )

  it.effect("a provider that fails pauses the automation with its error", () =>
    Effect.gen(function* () {
      const automations = yield* setup()
      const provider = yield* stub()
      const automation = yield* create(automations)
      const runner = yield* Effect.forkChild(automations.run)
      yield* settle(Effect.sync(() => provider.opened.length === 1))
      yield* Queue.fail(provider.updates, new Error("plugin broke"))
      yield* settle(status(automations, automation.id, "paused"))
      expect(yield* automations.get(automation.id)).toMatchObject({ lastOutcome: "failed", lastOutput: "plugin broke" })
      yield* Fiber.interrupt(runner)
    }),
  )

  it.effect("pausing closes it, and it expires as done", () =>
    Effect.gen(function* () {
      const automations = yield* setup()
      const provider = yield* stub()
      const automation = yield* create(automations, "in 10 minutes")
      const runner = yield* Effect.forkChild(automations.run)
      yield* settle(Effect.sync(() => provider.opened.length === 1))
      yield* automations.pause(automation.id)
      yield* Queue.offer(provider.updates, { position: 1, fire: true })
      yield* drain
      expect(yield* runs(automations, automation.id)).toBe(0)
      // Resumed, it reopens and gets what the plugin still has to say.
      yield* automations.resume(automation.id)
      yield* settle(runs(automations, automation.id).pipe(Effect.map((n) => n === 1)))
      yield* TestClock.adjust("11 minutes")
      yield* settle(status(automations, automation.id, "done"))
      expect(yield* automations.get(automation.id)).toMatchObject({ lastOutcome: "expired", runCount: 1 })
      yield* Fiber.interrupt(runner)
    }),
  )

  it.effect("pauses when its directory is gone", () =>
    Effect.gen(function* () {
      const automations = yield* setup(missingDirectory)
      yield* stub(missingDirectory)
      const automation = yield* create(automations)
      folders.missingNow = true
      const runner = yield* Effect.forkChild(automations.run)
      yield* settle(status(automations, automation.id, "paused"))
      expect(yield* automations.get(automation.id)).toMatchObject({ runCount: 0, lastOutcome: "failed" })
      expect((yield* automations.get(automation.id)).lastOutput).toContain(missingDirectory)
      yield* Fiber.interrupt(runner)
    }),
  )
})
