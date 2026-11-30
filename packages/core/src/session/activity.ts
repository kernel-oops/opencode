export * as SessionActivity from "./activity.js"

import { eq, gte, isNotNull, or } from "drizzle-orm"
import { Clock, Context, Effect, Layer, Schedule, Semaphore, Stream } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { SessionActivityEvent } from "@opencode/schema/session-activity-event"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { Job } from "../job.js"
import { JobTable } from "../job/sql.js"
import { Session } from "../session.js"
import { SessionBackground } from "./background.js"
import { SessionEvent } from "./event.js"
import { SessionExecution } from "./execution.js"
import type { SessionSchema } from "./schema.js"
import { SessionInboxTable, SessionTable } from "./sql.js"

/**
 * Fork (B22' hook B): one authoritative answer to "has this Session anything left to run", counting its descendants
 * and background work, with change events. See `SessionActivityEvent.State` for the three states.
 */
export type State = SessionActivityEvent.State
export interface Activity {
  readonly state: State
  readonly background: ReadonlyArray<SessionBackground.OutstandingItem>
}

export interface Interface {
  /**
   * The Session's activity, or undefined when it does not exist. Asking also subscribes: later changes of this Session
   * are published as `session.activity` (unlocated), never before `get` would return the new state.
   */
  readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<Activity | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionActivity") {}

/** How often known Sessions are re-read, for changes no event announces (a child leaving `active`, the boot grace). */
export const RECONCILE = "30 seconds"
/** How long work from before a restart may hold its ancestors `recovering` without being picked up. */
export const BOOT_GRACE = 2 * 60_000
/**
 * How long a descendant's undelivered input holds its ancestors busy after admission: long enough for the hand-off to
 * its turn, short enough that input stranded in a paused or stopped descendant does not keep them busy for ever.
 */
export const RECENT_INPUT = 60_000
const MAX_DEPTH = 64

type Orphan = { readonly ancestors: ReadonlySet<SessionSchema.ID>; readonly pickedUp: Effect.Effect<boolean> }

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const bus = yield* Bus.Service
    const execution = yield* SessionExecution.Service
    const jobs = yield* Job.Service
    const sessions = yield* Session.Service
    const lock = yield* Semaphore.make(1)
    const booted = yield* Clock.currentTimeMillis
    // shortcut: every Session ever asked about stays here until deleted; fine while askers watch a few Sessions each.
    const known = new Map<SessionSchema.ID, State>()
    let orphans: Orphan[] | undefined

    const lookup = { get: (id: SessionSchema.ID) => sessions.get(id).pipe(Effect.catchTag("Session.NotFoundError", () => Effect.undefined)) }

    /** The Session and its ancestors, nearest first. */
    const ancestry = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      const chain = [sessionID]
      for (let id: SessionSchema.ID | null | undefined = sessionID; chain.length <= MAX_DEPTH; ) {
        id = (yield* db
          .select({ parent: SessionTable.parent_id })
          .from(SessionTable)
          .where(eq(SessionTable.id, id))
          .get()
          .pipe(Effect.orDie))?.parent
        if (!id || chain.includes(id)) break
        chain.push(id)
      }
      return chain
    })

    const claimed = (sessionID: SessionSchema.ID) =>
      db
        .select({ claimed: SessionTable.time_suspended })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)

    /**
     * Work this process did not start and has not picked up yet: a durable claim not in `active`, or a durable running
     * background job the job registry does not know. Execution and jobs are in memory, so after a restart only the
     * restart sweep (in `serve --service` mode) brings them back; plain `serve` never does, hence the boot grace.
     */
    const snapshot = Effect.gen(function* () {
      const active = yield* execution.active
      const found: Orphan[] = []
      const claims = yield* db
        .select({ id: SessionTable.id })
        .from(SessionTable)
        .where(isNotNull(SessionTable.time_suspended))
        .all()
        .pipe(Effect.orDie)
      for (const { id } of claims) {
        if (active.has(id)) continue
        found.push({
          ancestors: new Set(yield* ancestry(id)),
          pickedUp: Effect.gen(function* () {
            return (yield* claimed(id))?.claimed == null || (yield* execution.isActive(id))
          }),
        })
      }
      const running = yield* db
        .select({ notification: JobTable.notification_id, id: JobTable.id, sessionID: JobTable.session_id })
        .from(JobTable)
        .where(eq(JobTable.status, "running"))
        .all()
        .pipe(Effect.orDie)
      for (const job of running) {
        if ((yield* jobs.get(job.id)) !== undefined) continue
        found.push({
          ancestors: new Set(yield* ancestry(job.sessionID)),
          pickedUp: Effect.gen(function* () {
            if ((yield* jobs.get(job.id)) !== undefined) return true
            const row = yield* db
              .select({ status: JobTable.status })
              .from(JobTable)
              .where(eq(JobTable.notification_id, job.notification))
              .get()
              .pipe(Effect.orDie)
            return row?.status !== "running"
          }),
        })
      }
      return found
    })

    const recovering = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      if ((yield* Clock.currentTimeMillis) - booted >= BOOT_GRACE) {
        orphans = []
        return false
      }
      orphans ??= yield* snapshot
      for (const orphan of [...orphans]) {
        if (!orphan.ancestors.has(sessionID)) continue
        if (!(yield* orphan.pickedUp)) return true
        orphans = orphans.filter((item) => item !== orphan)
      }
      return false
    })

    /** Input waiting in the inbox of the Session, or recently admitted to a descendant: its turn is about to start. */
    const pending = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      const since = (yield* Clock.currentTimeMillis) - RECENT_INPUT
      const rows = yield* db
        .selectDistinct({ id: SessionInboxTable.session_id })
        .from(SessionInboxTable)
        .where(or(eq(SessionInboxTable.session_id, sessionID), gte(SessionInboxTable.time_created, since)))
        .all()
        .pipe(Effect.orDie)
      for (const { id } of rows) if (id === sessionID || (yield* ancestry(id)).includes(sessionID)) return true
      return false
    })

    /**
     * `ended` is a Session whose terminal event is being handled: it is published while the execution still settles,
     * so it no longer counts for its own Session. Its ancestors keep counting it until it leaves `active`, because a
     * settling child's report is not in their inbox yet. A durable claim is not read: in this process every claim is
     * in `active`, so one that is not is from before the restart, and only the boot grace counts it.
     */
    const compute = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, ended?: SessionSchema.ID) {
      const row = yield* claimed(sessionID)
      if (!row) return undefined
      const active = yield* execution.active
      const background = yield* SessionBackground.outstanding(jobs, lookup, sessionID, active)
      const busy =
        (active.has(sessionID) && sessionID !== ended) || background.length > 0 || (yield* pending(sessionID))
      const state: State = busy ? "busy" : (yield* recovering(sessionID)) ? "recovering" : "settled"
      return { state, background } satisfies Activity
    })

    /** A deleted Session (`gone`) is published as settled: it has nothing left to run. */
    const emit = (sessionID: SessionSchema.ID, state: State, gone = false) =>
      Effect.gen(function* () {
        if (gone) known.delete(sessionID)
        else known.set(sessionID, state)
        yield* bus.publish(
          SessionActivityEvent.Changed,
          { sessionID, state },
          // Session events reach only their own Location; this one is for watchers in any directory.
          { global: true },
        )
      })

    const refresh = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, ended?: SessionSchema.ID) {
      const next = yield* compute(sessionID, ended)
      if (!next) return yield* emit(sessionID, "settled", true)
      if (known.get(sessionID) !== next.state) yield* emit(sessionID, next.state)
    })

    const onEvent = (sessionID: SessionSchema.ID, kind: "started" | "input" | "ended" | "deleted") =>
      Effect.gen(function* () {
        if (known.size === 0) return
        if (kind === "deleted") {
          // Its ancestors cannot be walked any more; the reconcile pass picks them up.
          if (known.has(sessionID)) yield* emit(sessionID, "settled", true)
          return
        }
        for (const id of (yield* ancestry(sessionID)).filter((id) => known.has(id))) {
          // A turn may be over before this runs, so a start is announced as busy before the state is read again.
          if (kind === "started" && known.get(id) !== "busy") yield* emit(id, "busy")
          yield* refresh(id, kind === "ended" ? sessionID : undefined)
        }
      }).pipe(lock.withPermit)

    yield* bus
      .subscribe([
        SessionEvent.Execution.Started,
        SessionEvent.Execution.Succeeded,
        SessionEvent.Execution.Failed,
        SessionEvent.Execution.Interrupted,
        SessionEvent.InboxEnqueued,
        SessionEvent.Deleted,
      ])
      .pipe(
        // A turn cut by shutdown keeps its claim for the restart to resume, so its event publishes nothing; a later reconcile pass may still publish settled.
        Stream.filter((event) => !(event.type === SessionEvent.Execution.Interrupted.type && event.data.reason === "shutdown")),
        Stream.runForEach((event) =>
          onEvent(
            event.data.sessionID,
            event.type === SessionEvent.Deleted.type
              ? "deleted"
              : event.type === SessionEvent.Execution.Started.type
                ? "started"
                : event.type === SessionEvent.InboxEnqueued.type
                  ? "input"
                  : "ended",
          ).pipe(Effect.catchCause((cause) => Effect.logError("session activity update failed", { cause }))),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )

    yield* Effect.gen(function* () {
      for (const id of [...known.keys()]) yield* refresh(id)
    }).pipe(
      lock.withPermit,
      Effect.catchCause((cause) => Effect.logError("session activity reconcile failed", { cause })),
      Effect.schedule(Schedule.spaced(RECONCILE)),
      Effect.forkScoped,
    )

    return Service.of({
      get: (sessionID) =>
        Effect.gen(function* () {
          const activity = yield* compute(sessionID)
          // A change seen here first is still announced to the other subscribers.
          if (activity && known.has(sessionID) && known.get(sessionID) !== activity.state) yield* emit(sessionID, activity.state)
          else if (activity) known.set(sessionID, activity.state)
          return activity
        }).pipe(lock.withPermit),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, Bus.node, SessionExecution.node, Job.node, Session.node],
})
