// The idle plugin on real core: plugin triggers (hook A), session activity (hook B) and real Session execution.
import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Deferred, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { Automation } from "../../../packages/core/src/automation"
import { AutomationPluginTrigger } from "../../../packages/core/src/automation/plugin-trigger"
import { AutomationTable } from "../../../packages/core/src/automation/sql"
import { Bus } from "../../../packages/core/src/bus"
import { Database } from "../../../packages/core/src/database/database"
import { Job } from "../../../packages/core/src/job"
import { JobTable } from "../../../packages/core/src/job/sql"
import { AbsolutePath } from "../../../packages/core/src/schema"
import { Session } from "../../../packages/core/src/session"
import { SessionActivity } from "../../../packages/core/src/session/activity"
import { SessionExecution } from "../../../packages/core/src/session/execution"
import { SessionMessage } from "../../../packages/core/src/session/message"
import { SubagentJob } from "../../../packages/core/src/session/subagent-job"
import { SessionActivityEvent } from "../../../packages/schema/src/session-activity-event"
import {
  drain,
  enabledDirectory,
  insertSession,
  itReal,
  reset,
  sessionID,
  settle,
  turns,
} from "../../../packages/core/test/lib/automation-harness"
import { type Context, setup } from "./index"

const parent = Session.ID.make("ses_e2e_parent")
const child = Session.ID.make("ses_e2e_child")
const target = Session.ID.make("ses_e2e_target")

/** The plugin's context, from the real services, as the plugin host builds it in the project root. */
const load = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const activity = yield* SessionActivity.Service
  const bus = yield* Bus.Service
  const triggers = yield* AutomationPluginTrigger.Service
  const ctx = {
    session: { get: (input: { sessionID: Session.ID }) => sessions.get(input.sessionID), activity: (input: { sessionID: Session.ID }) => activity.get(input.sessionID) },
    event: { subscribe: () => bus.subscribe(SessionActivityEvent.Changed) },
    experimental: {
      automation: {
        trigger: (name: string, provider: never) =>
          triggers.register({ directory: AbsolutePath.make(enabledDirectory) }, name, provider),
      },
    },
  } as unknown as Context
  yield* setup(ctx)
})

const start = Effect.gen(function* () {
  yield* reset
  yield* insertSession(sessionID)
  yield* insertSession(target)
  yield* insertSession(parent)
  yield* insertSession(child, enabledDirectory, parent)
  yield* load
  const automations = yield* Automation.Service
  const runner = yield* Effect.forkChild(automations.run)
  yield* drain
  return { automations, runner }
})

const create = (automations: Automation.Interface, when: unknown) =>
  automations.create({
    sessionID,
    name: "idle",
    trigger: { type: "plugin", name: "idle", args: { when: when as never } },
    action: { type: "prompt", prompt: "carry on", to: { session: target } },
    expires: "in 1 day",
  })
const runs = (automations: Automation.Interface, id: Automation.ID) =>
  automations.get(id).pipe(
    Effect.map((info) => info.runCount),
    Effect.orDie,
  )
const idleNow = (id: Session.ID) => SessionExecution.Service.use((execution) => execution.awaitIdle(id))

describe("automation-idle on real core", () => {
  itReal.effect("rejects bad conditions at creation through the plugin's check", () =>
    Effect.gen(function* () {
      const { automations, runner } = yield* start
      expect(yield* Effect.flip(create(automations, { all: [parent, "ses_e2e_missing"] }))).toMatchObject({
        reason: "Unknown session: ses_e2e_missing",
      })
      yield* Fiber.interrupt(runner)
    }),
  )

  // Review 2's R1 probe, now end to end: the settling child's report reaches its watched parent before anything fires.
  itReal.effect("a job-backed subagent's report reaches its watched parent before the automation fires", () =>
    Effect.gen(function* () {
      const { automations, runner } = yield* start
      const execution = yield* SessionExecution.Service
      const jobs = yield* Job.Service
      const gate = yield* Deferred.make<void>()
      turns.set(child, Deferred.await(gate))
      yield* SubagentJob.start(jobs, execution, {
        kind: "subagent",
        parentSessionID: parent,
        childSessionID: child,
        agent: "build",
        description: "probe child",
      })
      yield* settle(execution.isActive(child))
      const automation = yield* create(automations, parent)
      yield* drain
      expect(yield* runs(automations, automation.id)).toBe(0)
      let atReport = -1
      turns.set(
        parent,
        runs(automations, automation.id).pipe(
          Effect.map((n) => {
            if (atReport < 0) atReport = n
          }),
        ),
      )
      turns.delete(child)
      yield* Deferred.succeed(gate, undefined)
      yield* settle(Effect.sync(() => atReport >= 0))
      yield* idleNow(parent)
      yield* settle(runs(automations, automation.id).pipe(Effect.map((n) => n === 1)))
      yield* drain
      expect({ atReport, final: yield* runs(automations, automation.id) }).toEqual({ atReport: 0, final: 1 })
      yield* Fiber.interrupt(runner)
    }),
  )

  itReal.effect("a background shell keeps its session busy until its notice turn ends", () =>
    Effect.gen(function* () {
      const { automations, runner } = yield* start
      const jobs = yield* Job.Service
      const done = yield* Deferred.make<void>()
      yield* jobs.start({
        id: "job_e2e_shell",
        type: "shell",
        recovery: { kind: "shell", sessionID: parent, shellID: "sh_e2e", command: "sleep 60" },
        background: true,
        run: Deferred.await(done).pipe(Effect.as("ok")),
      })
      const automation = yield* create(automations, parent)
      yield* Session.Service.use((sessions) => sessions.prompt({ sessionID: parent, text: "start the shell" }))
      yield* idleNow(parent)
      yield* drain
      expect(yield* runs(automations, automation.id)).toBe(0)
      yield* Deferred.succeed(done, undefined)
      yield* jobs.wait({ id: "job_e2e_shell" })
      yield* Session.Service.use((sessions) => sessions.prompt({ sessionID: parent, text: "shell finished" }))
      yield* settle(runs(automations, automation.id).pipe(Effect.map((n) => n === 1)))
      yield* Fiber.interrupt(runner)
    }),
  )

  // Review 1 (F1): a watched parent whose child's background shell finished does not fire while the notice turn runs.
  itReal.effect("a descendant's shell notice turn holds its watched ancestor until it ends", () =>
    Effect.gen(function* () {
      const { automations, runner } = yield* start
      const execution = yield* SessionExecution.Service
      const jobs = yield* Job.Service
      const done = yield* Deferred.make<void>()
      yield* jobs.start({
        id: "job_e2e_child_shell",
        type: "shell",
        recovery: { kind: "shell", sessionID: child, shellID: "sh_e2e_child", command: "sleep 60" },
        background: true,
        run: Deferred.await(done).pipe(Effect.as("ok")),
      })
      const automation = yield* create(automations, parent)
      yield* drain
      yield* Deferred.succeed(done, undefined)
      yield* jobs.wait({ id: "job_e2e_child_shell" })
      const gate = yield* Deferred.make<void>()
      turns.set(child, Deferred.await(gate))
      yield* Session.Service.use((sessions) => sessions.prompt({ sessionID: child, text: "shell finished" }))
      yield* settle(execution.isActive(child))
      yield* drain
      expect(yield* runs(automations, automation.id)).toBe(0)
      turns.delete(child)
      yield* Deferred.succeed(gate, undefined)
      yield* idleNow(child)
      yield* TestClock.adjust("30 seconds")
      yield* settle(runs(automations, automation.id).pipe(Effect.map((n) => n === 1)))
      expect(yield* runs(automations, automation.id)).toBe(1)
      yield* Fiber.interrupt(runner)
    }),
  )

  // Review 2 (probe B): a stale durable job under the watched session holds it `recovering` for the boot grace; the end
  // of the grace is no edge, because the session was settled when the server stopped.
  itReal.effect("the end of the boot grace does not fire for a session stored settled", () =>
    Effect.gen(function* () {
      yield* reset
      yield* insertSession(sessionID)
      yield* insertSession(target)
      yield* insertSession(parent)
      yield* load
      const automations = yield* Automation.Service
      const { db } = yield* Database.Service
      const automation = yield* create(automations, parent)
      // As the row stood at shutdown: the parent was idle and the automation had fired for it.
      yield* db
        .update(AutomationTable)
        .set({ event_position: { position: { fired: true, firedAt: 0, last: { [parent]: "settled" } } } })
        .where(eq(AutomationTable.id, automation.id))
        .run()
        .pipe(Effect.orDie)
      // One of the durable running jobs plain `serve` never recovers.
      yield* db
        .insert(JobTable)
        .values({
          notification_id: SessionMessage.ID.make("msg_e2e_stale"),
          id: "job_e2e_stale",
          session_id: parent,
          kind: "shell",
          status: "running",
          recovery: { kind: "shell", sessionID: parent, shellID: "sh_e2e_stale", command: "sleep 60" },
          time_created: 0,
          time_updated: 0,
        })
        .run()
        .pipe(Effect.orDie)
      const runner = yield* Effect.forkChild(automations.run)
      yield* drain
      expect(yield* SessionActivity.Service.use((activity) => activity.get(parent))).toMatchObject({ state: "recovering" })
      for (let i = 0; i < 6; i++) {
        yield* TestClock.adjust("30 seconds")
        yield* drain
      }
      expect(yield* SessionActivity.Service.use((activity) => activity.get(parent))).toMatchObject({ state: "settled" })
      expect(yield* runs(automations, automation.id)).toBe(0)
      yield* Fiber.interrupt(runner)
    }),
  )

  itReal.effect("created while its session is idle, it fires once and not again after a restart", () =>
    Effect.gen(function* () {
      const { automations, runner } = yield* start
      const automation = yield* create(automations, parent)
      yield* settle(runs(automations, automation.id).pipe(Effect.map((n) => n === 1)))
      yield* Fiber.interrupt(runner)
      const again = yield* Effect.forkChild(automations.run)
      yield* drain
      yield* TestClock.adjust("30 seconds")
      yield* drain
      yield* TestClock.adjust("30 seconds")
      yield* drain
      expect(yield* runs(automations, automation.id)).toBe(1)
      // A real busy-to-settled change still fires.
      yield* Session.Service.use((sessions) => sessions.prompt({ sessionID: parent, text: "work" }))
      yield* idleNow(parent)
      yield* settle(runs(automations, automation.id).pipe(Effect.map((n) => n === 2)))
      yield* Fiber.interrupt(again)
    }),
  )
})
