// Fork (B22' hook B): the acceptance tests of the session activity service. The idle trigger's review findings live
// here now: R1 (a settling child's report), the boot rule, short turns, descendants and background work.
import { describe, expect } from "bun:test"
import { Clock, Deferred, Effect, Stream } from "effect"
import { TestClock } from "effect/testing"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Job } from "@opencode/core/job"
import { JobTable } from "@opencode/core/job/sql"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionActivity } from "@opencode/core/session/activity"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionInboxTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { SessionActivityEvent } from "@opencode/schema/session-activity-event"
import {
  blink,
  busy,
  consume,
  drain,
  enabledDirectory,
  finish,
  insertSession,
  it,
  itReal,
  otherDirectory,
  recordActivity,
  reset,
  settle,
  shutdown,
  turns,
} from "./lib/automation-harness"

const a = Session.ID.make("ses_activity_a")
const parent = Session.ID.make("ses_activity_parent")
const child = Session.ID.make("ses_activity_child")
const state = (id: Session.ID) => SessionActivity.Service.use((activity) => activity.get(id)).pipe(Effect.map((value) => value?.state))
const is = (id: Session.ID, expected: string) => state(id).pipe(Effect.map((value) => value === expected))
const family = Effect.gen(function* () {
  yield* insertSession(parent)
  yield* insertSession(child, enabledDirectory, parent)
})

describe("SessionActivity", () => {
  it.effect("announces a turn too short to be seen as busy, then settled, in order (I3)", () =>
    Effect.gen(function* () {
      yield* reset
      yield* insertSession(a)
      const seen = yield* recordActivity
      expect(yield* state(a)).toBe("settled")
      yield* blink(a)
      yield* drain
      expect(seen).toEqual([`${a}:busy`, `${a}:settled`])
      // Unchanged state publishes nothing.
      yield* TestClock.adjust("30 seconds")
      yield* drain
      expect(seen.length).toBe(2)
    }),
  )

  it.effect("counts a claimed turn and queued input as busy", () =>
    Effect.gen(function* () {
      yield* reset
      yield* insertSession(a)
      yield* busy(a)
      expect(yield* state(a)).toBe("busy")
      yield* Session.Service.use((sessions) => sessions.prompt({ sessionID: a, text: "next", delivery: "queue" }))
      yield* finish(a)
      yield* drain
      expect(yield* state(a)).toBe("busy")
      yield* consume(a, "input")
      yield* blink(a)
      yield* drain
      expect(yield* state(a)).toBe("settled")
    }),
  )

  it.effect("a descendant's background shell keeps its ancestors busy and is listed", () =>
    Effect.gen(function* () {
      yield* reset
      yield* family
      const jobs = yield* Job.Service
      const done = yield* Deferred.make<void>()
      yield* jobs.start({
        id: "job_activity_shell",
        type: "shell",
        recovery: { kind: "shell", sessionID: child, shellID: "sh_1", command: "sleep 60" },
        background: true,
        run: Deferred.await(done).pipe(Effect.as("ok")),
      })
      const activity = yield* SessionActivity.Service.use((service) => service.get(parent))
      expect(activity).toMatchObject({ state: "busy", background: [{ kind: "shell", sessionID: child, shellID: "sh_1" }] })
      yield* Deferred.succeed(done, undefined)
      yield* jobs.wait({ id: "job_activity_shell" })
      yield* drain
      yield* TestClock.adjust(SessionActivity.RECONCILE)
      yield* settle(is(parent, "settled"))
      expect(yield* state(parent)).toBe("settled")
    }),
  )

  it.effect("reports a deleted session as gone", () =>
    Effect.gen(function* () {
      yield* reset
      yield* insertSession(a)
      const seen = yield* recordActivity
      expect(yield* state(a)).toBe("settled")
      yield* Session.Service.use((sessions) => sessions.remove(a))
      yield* drain
      expect(yield* SessionActivity.Service.use((activity) => activity.get(a))).toBeUndefined()
      expect(seen).toEqual([`${a}:settled`])
    }),
  )

  it.effect("reaches subscribers in every location, unlike the session's own events", () =>
    Effect.gen(function* () {
      yield* reset
      const worker = Session.ID.make("ses_activity_worker")
      yield* insertSession(worker, otherDirectory)
      const locations = yield* LocationServiceMap.Service
      const bus = yield* Bus.Service
      const seen: string[] = []
      // A plugin in the project root subscribes with its own Location in context.
      yield* bus.subscribe([SessionActivityEvent.Changed, SessionEvent.Execution.Started]).pipe(
        Stream.runForEach((event) => Effect.sync(() => seen.push(event.type))),
        Effect.provide(locations.get(LocationServiceMap.canonical({ directory: AbsolutePath.make(enabledDirectory) }))),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* drain
      expect(yield* state(worker)).toBe("settled")
      yield* blink(worker)
      yield* drain
      expect(seen).toEqual(["session.activity", "session.activity"])
      // Input that no event announces, first seen by a `get` running in the worker's own Location.
      const { db } = yield* Database.Service
      yield* db
        .insert(SessionInboxTable)
        .values({
          id: SessionMessage.ID.make("msg_activity_silent"),
          session_id: worker,
          type: "user",
          payload: {} as never,
          delivery: "queue",
          enqueued_seq: 1,
        })
        .run()
        .pipe(Effect.orDie)
      expect(
        yield* state(worker).pipe(
          Effect.provide(locations.get(LocationServiceMap.canonical({ directory: AbsolutePath.make(otherDirectory) }))),
        ),
      ).toBe("busy")
      yield* drain
      expect(seen).toEqual(["session.activity", "session.activity", "session.activity"])
    }),
  )

  // Re-review, smaller point 1: a turn cut by shutdown keeps its claim and is never published as settled.
  it.effect("a turn interrupted by shutdown is not published as settled", () =>
    Effect.gen(function* () {
      yield* reset
      yield* insertSession(a)
      expect(yield* state(a)).toBe("settled")
      const seen = yield* recordActivity
      yield* busy(a)
      yield* drain
      yield* shutdown(a)
      yield* drain
      expect(seen).toEqual([`${a}:busy`])
    }),
  )

  // Re-review: input stranded in a descendant (paused, stopped, never delivered) holds its ancestors only briefly.
  it.effect("a descendant's old undelivered input does not keep its ancestor busy; the session's own does", () =>
    Effect.gen(function* () {
      yield* reset
      yield* family
      const { db } = yield* Database.Service
      yield* db
        .insert(SessionInboxTable)
        .values({
          id: SessionMessage.ID.make("msg_activity_stranded"),
          session_id: child,
          type: "user",
          payload: {} as never,
          delivery: "queue",
          enqueued_seq: 1,
          time_created: yield* Clock.currentTimeMillis,
        })
        .run()
        .pipe(Effect.orDie)
      expect(yield* state(parent)).toBe("busy")
      yield* TestClock.adjust(SessionActivity.RECENT_INPUT + 1)
      expect(yield* state(parent)).toBe("settled")
      expect(yield* state(child)).toBe("busy")
    }),
  )

  describe("boot", () => {
    it.effect("work from before a restart holds its ancestors recovering until it is picked up (I2)", () =>
      Effect.gen(function* () {
        yield* reset
        yield* family
        // As a killed server leaves it: the child's turn is claimed but nothing runs it.
        yield* SessionStore.Service.use((store) => store.claim(child))
        expect(yield* state(child)).toBe("recovering")
        expect(yield* state(parent)).toBe("recovering")
        // Recovery picks it up; when that turn ends the parent has settled.
        yield* busy(child)
        yield* finish(child)
        yield* drain
        expect(yield* state(parent)).toBe("settled")
      }),
    )

    // Review 4, controller decision: a worker that died in the restart reads settled once the grace is over.
    it.effect("stale claims and durable running jobs stop counting after the boot grace", () =>
      Effect.gen(function* () {
        yield* reset
        yield* family
        yield* insertSession(a)
        yield* SessionStore.Service.use((store) => store.claim(child))
        const { db } = yield* Database.Service
        // A background shell `serve` never recovers: durable, running, unknown to this process.
        yield* db
          .insert(JobTable)
          .values({
            notification_id: SessionMessage.ID.make("msg_activity_stale"),
            id: "job_activity_stale",
            session_id: a,
            kind: "shell",
            status: "running",
            recovery: { kind: "shell", sessionID: a, shellID: "sh_stale", command: "sleep 60" },
            time_created: 0,
            time_updated: 0,
          })
          .run()
          .pipe(Effect.orDie)
        const seen = yield* recordActivity
        expect(yield* state(parent)).toBe("recovering")
        expect(yield* state(child)).toBe("recovering")
        expect(yield* state(a)).toBe("recovering")
        yield* TestClock.adjust(SessionActivity.BOOT_GRACE)
        yield* drain
        expect(yield* state(a)).toBe("settled")
        expect(yield* state(child)).toBe("settled")
        expect(yield* state(parent)).toBe("settled")
        expect(seen.toSorted()).toEqual([`${a}:settled`, `${child}:settled`, `${parent}:settled`].toSorted())
      }),
    )
  })

  describe("with real session execution", () => {
    const idleNow = (id: Session.ID) => SessionExecution.Service.use((execution) => execution.awaitIdle(id))

    // R1 (review 2): a parent is never settled between its job-backed child's terminal event and its report turn.
    itReal.effect("a settling subagent keeps its parent busy until the parent's report turn (I1)", () =>
      Effect.gen(function* () {
        yield* reset
        yield* family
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
        const seen = yield* recordActivity
        expect(yield* state(parent)).toBe("busy")
        let atReport: string[] | undefined
        turns.set(
          parent,
          Effect.sync(() => {
            atReport ??= [...seen]
          }),
        )
        turns.delete(child)
        yield* Deferred.succeed(gate, undefined)
        yield* settle(Effect.sync(() => atReport !== undefined))
        expect(atReport?.filter((item) => item.startsWith(parent))).not.toContain(`${parent}:settled`)
        yield* idleNow(parent)
        yield* settle(is(parent, "settled"))
        expect(seen.filter((item) => item.startsWith(parent)).at(-1)).toBe(`${parent}:settled`)
      }),
    )

    itReal.effect("a running descendant turn keeps its ancestor busy; the reconcile pass settles it (I4)", () =>
      Effect.gen(function* () {
        yield* reset
        yield* family
        const execution = yield* SessionExecution.Service
        const gate = yield* Deferred.make<void>()
        turns.set(child, Deferred.await(gate))
        yield* Session.Service.use((sessions) => sessions.prompt({ sessionID: child, text: "work" }))
        yield* settle(execution.isActive(child))
        expect(yield* state(parent)).toBe("busy")
        const seen = yield* recordActivity
        turns.delete(child)
        yield* Deferred.succeed(gate, undefined)
        yield* idleNow(child)
        yield* drain
        yield* TestClock.adjust(SessionActivity.RECONCILE)
        yield* settle(Effect.sync(() => seen.includes(`${parent}:settled`)))
        expect(yield* state(parent)).toBe("settled")
      }),
    )

    // Review 1 (F1): the notice of a descendant's finished shell starts the descendant's turn; its ancestor stays busy.
    itReal.effect("a descendant's admitted shell notice keeps its ancestor busy until the notice turn ends", () =>
      Effect.gen(function* () {
        yield* reset
        yield* family
        const execution = yield* SessionExecution.Service
        const jobs = yield* Job.Service
        const done = yield* Deferred.make<void>()
        yield* jobs.start({
          id: "job_activity_child_shell",
          type: "shell",
          recovery: { kind: "shell", sessionID: child, shellID: "sh_child", command: "sleep 60" },
          background: true,
          run: Deferred.await(done).pipe(Effect.as("ok")),
        })
        expect(yield* state(parent)).toBe("busy")
        const seen = yield* recordActivity
        yield* Deferred.succeed(done, undefined)
        yield* jobs.wait({ id: "job_activity_child_shell" })
        // The notice, as shell.ts admits it once the job has settled.
        const gate = yield* Deferred.make<void>()
        turns.set(child, Deferred.await(gate))
        yield* Session.Service.use((sessions) => sessions.prompt({ sessionID: child, text: "shell finished" }))
        yield* settle(execution.isActive(child))
        yield* drain
        expect(seen.filter((item) => item.startsWith(parent))).not.toContain(`${parent}:settled`)
        expect(yield* state(parent)).toBe("busy")
        turns.delete(child)
        yield* Deferred.succeed(gate, undefined)
        yield* idleNow(child)
        yield* drain
        yield* TestClock.adjust(SessionActivity.RECONCILE)
        yield* settle(is(parent, "settled"))
        expect(seen.filter((item) => item.startsWith(parent))).toEqual([`${parent}:settled`])
      }),
    )

    // Review 1 (F2) and 3: input to an idle child makes a settled parent busy, never busy then settled; and a change
    // first seen by `get` is still published.
    itReal.effect("input to an idle descendant is busy for its ancestor, and get publishes what it sees first", () =>
      Effect.gen(function* () {
        yield* reset
        yield* family
        const execution = yield* SessionExecution.Service
        expect(yield* state(parent)).toBe("settled")
        const seen = yield* recordActivity
        const gate = yield* Deferred.make<void>()
        turns.set(child, Deferred.await(gate))
        yield* Session.Service.use((sessions) => sessions.prompt({ sessionID: child, text: "work" }))
        yield* settle(execution.isActive(child))
        yield* drain
        expect(seen.filter((item) => item.startsWith(parent))).toEqual([`${parent}:busy`])
        turns.delete(child)
        yield* Deferred.succeed(gate, undefined)
        yield* idleNow(child)
        yield* drain
        // No reconcile pass yet: the child left `active` with no event, so `get` sees it first.
        expect(yield* state(parent)).toBe("settled")
        yield* drain
        expect(seen.filter((item) => item.startsWith(parent))).toEqual([`${parent}:busy`, `${parent}:settled`])
      }),
    )

    itReal.effect("a background shell keeps its session busy until its notice turn ends", () =>
      Effect.gen(function* () {
        yield* reset
        yield* insertSession(a)
        const jobs = yield* Job.Service
        const done = yield* Deferred.make<void>()
        yield* jobs.start({
          id: "job_activity_real_shell",
          type: "shell",
          recovery: { kind: "shell", sessionID: a, shellID: "sh_real", command: "sleep 60" },
          background: true,
          run: Deferred.await(done).pipe(Effect.as("ok")),
        })
        yield* Session.Service.use((sessions) => sessions.prompt({ sessionID: a, text: "start the shell" }))
        yield* idleNow(a)
        yield* drain
        expect(yield* state(a)).toBe("busy")
        yield* Deferred.succeed(done, undefined)
        yield* jobs.wait({ id: "job_activity_real_shell" })
        yield* Session.Service.use((sessions) => sessions.prompt({ sessionID: a, text: "shell finished" }))
        yield* idleNow(a)
        yield* settle(is(a, "settled"))
        expect(yield* state(a)).toBe("settled")
      }),
    )

    itReal.effect("a resumed orphan turn moves its ancestor from recovering to busy to settled", () =>
      Effect.gen(function* () {
        yield* reset
        yield* family
        yield* SessionStore.Service.use((store) => store.claim(child))
        expect(yield* state(parent)).toBe("recovering")
        const seen = yield* recordActivity
        yield* SessionExecution.Service.use((execution) => execution.resume(child))
        yield* idleNow(child)
        yield* drain
        yield* TestClock.adjust(SessionActivity.RECONCILE)
        yield* settle(is(parent, "settled"))
        const mine = seen.filter((item) => item.startsWith(parent))
        expect(mine[0]).toBe(`${parent}:busy`)
        expect(mine.at(-1)).toBe(`${parent}:settled`)
      }),
    )
  })
})
