export * as SessionTaskControl from "./task-control.js"

import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { SessionTask } from "@opencode/schema/session-task"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { Job } from "../job.js"
import { Permission } from "../permission.js"
import { SessionEvent } from "./event.js"
import { SessionExecution } from "./execution.js"
import { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"
import { NotFoundError } from "./error.js"
import { Instance } from "../instance/service.js"
import { Shell } from "../shell.js"
import { Session } from "../session.js"

export const Status = SessionTask.Status
export type Status = typeof Status.Type

export const StopResponseResult = SessionTask.StopResponseResult
export type StopResponseResult = typeof StopResponseResult.Type

export const StopAllResult = SessionTask.StopAllResult
export type StopAllResult = typeof StopAllResult.Type

export const ResumeResult = SessionTask.ResumeResult
export type ResumeResult = typeof ResumeResult.Type

export const CancelOneResult = SessionTask.CancelOneResult
export type CancelOneResult = typeof CancelOneResult.Type

/**
 * Separate response and work controls for a controller Session that owns
 * background subagents. "Stop response" pauses automatic completion delivery
 * and interrupts the current response while accepted background work survives;
 * "resume" releases that pause and rings the Session doorbell; "stop all" also
 * cancels persisted descendants, suppresses their running jobs' notifications
 * and stops their shells without deleting output. "Cancel one" does the same
 * for a persisted descendant subtree, refusing Sessions outside the tree.
 */
export interface Interface {
  readonly status: (sessionID: SessionSchema.ID) => Effect.Effect<Status, NotFoundError>
  readonly stopResponse: (sessionID: SessionSchema.ID) => Effect.Effect<StopResponseResult, NotFoundError>
  readonly resume: (sessionID: SessionSchema.ID) => Effect.Effect<ResumeResult, NotFoundError>
  readonly stopAll: (sessionID: SessionSchema.ID) => Effect.Effect<StopAllResult, NotFoundError>
  readonly cancelOne: (
    parentSessionID: SessionSchema.ID,
    childSessionID: SessionSchema.ID,
    authorise?: (targets: SessionSchema.ID[]) => ReturnType<Permission.Interface["assertTogether"]>,
  ) => Effect.Effect<CancelOneResult, NotFoundError | Permission.Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionTaskControl") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const jobs = yield* Job.Service
    const bus = yield* Bus.Service
    const { db } = yield* Database.Service
    const execution = yield* SessionExecution.Service
    const store = yield* SessionStore.Service
    const instances = yield* Instance.Service
    const sessions = yield* Session.Service

    const get = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      const session = yield* store.get(sessionID)
      if (!session) return yield* new NotFoundError({ sessionID })
      return session
    })

    const children = (parentSessionID: SessionSchema.ID) =>
      jobs.list.pipe(
        Effect.map((all) =>
          all.flatMap((job) =>
            job.recovery?.kind === "subagent" && job.recovery.parentSessionID === parentSessionID
              ? [{ job, recovery: job.recovery }]
              : [],
          ),
        ),
      )

    const tree = (sessionID: SessionSchema.ID, seen = new Set([sessionID])): Effect.Effect<Array<SessionSchema.Info>> =>
      Effect.gen(function* () {
        const descendants: Array<SessionSchema.Info> = []
        for (const child of yield* store.list({ parentID: sessionID })) {
          if (seen.has(child.id)) continue
          seen.add(child.id)
          descendants.push(...(yield* tree(child.id, seen)), child)
        }
        return descendants
      })

    const shells = Effect.fnUntraced(function* (sessions: Array<SessionSchema.Info>) {
      const found: Array<{ shell: Shell.Interface; info: typeof SessionTask.BackgroundShell.Type }> = []
      // Descendants may have different Locations; inspect each persisted placement once.
      const locations = new Set<string>()
      for (const session of sessions) {
        const key = JSON.stringify(session.location)
        if (locations.has(key)) continue
        locations.add(key)
        // Status polls must not boot historical worktrees; recovery already loads running shells' Locations.
        if (instances.live && !(yield* instances.live(session))) continue
        const shell = yield* Shell.Service.pipe(
          instances.provide(session),
          // A live/booting Location can disappear between the check and acquisition.
          Effect.catchTag("FileSystem.DirectoryNotFoundError", () => Effect.succeed(undefined)),
        )
        if (!shell) continue
        for (const info of yield* shell.list()) {
          const sessionID = sessions.find((session) => session.id === info.metadata.sessionID)?.id
          if (!sessionID) continue
          found.push({ shell, info: { id: info.id, sessionID, command: info.command } })
        }
      }
      return found
    })

    const stopShells = Effect.fnUntraced(function* (
      entries: Effect.Success<ReturnType<typeof shells>>,
      all: readonly Job.Listed[],
    ) {
      return yield* Effect.forEach(entries, (entry) =>
        Effect.gen(function* () {
          const job = all.find((job) => job.recovery?.kind === "shell" && job.recovery.shellID === entry.info.id)
          if (job?.status === "running") yield* jobs.cancel(job.id, { suppress: true })
          yield* entry.shell.stop(entry.info.id, "killed").pipe(Effect.orDie)
          return entry.info.id
        }),
      )
    })

    const recordStops = Effect.fnUntraced(function* (entries: Effect.Success<ReturnType<typeof shells>>) {
      for (const sessionID of new Set(entries.map((entry) => entry.info.sessionID))) {
        yield* sessions
          .synthetic({
            sessionID,
            description: "Background shells explicitly cancelled",
            text: [
              "Your controller explicitly stopped these background shells:",
              ...entries.filter((entry) => entry.info.sessionID === sessionID).map((entry) => `- ${entry.info.id}`),
              "Their output and logs are retained. No completion notification will arrive; do not wait for one.",
            ].join("\n"),
            resume: false,
          })
          .pipe(Effect.orDie)
      }
    })

    const status: Interface["status"] = Effect.fn("SessionTaskControl.status")(function* (sessionID) {
      const session = yield* get(sessionID)
      const owned = yield* children(sessionID)
      return Status.make({
        paused: yield* jobs.paused(sessionID),
        active: yield* execution.isActive(sessionID),
        shells: (yield* shells([session, ...(yield* tree(sessionID))])).map((entry) => entry.info),
        background: owned.map(({ job, recovery }) =>
          SessionTask.Background.make({
            sessionID: recovery.childSessionID,
            agent: recovery.agent,
            description: recovery.description,
            status: job.status,
          }),
        ),
      })
    })

    const stopResponse: Interface["stopResponse"] = Effect.fn("SessionTaskControl.stopResponse")(function* (sessionID) {
      yield* get(sessionID)
      // Pause before interrupting so a completion racing the interruption is retained, not delivered.
      yield* jobs.pause(sessionID)
      const interrupted = yield* execution.interrupt(sessionID)
      return StopResponseResult.make({ interrupted, paused: true })
    })

    const resume: Interface["resume"] = Effect.fn("SessionTaskControl.resume")(function* (sessionID) {
      yield* get(sessionID)
      const paused = yield* jobs.paused(sessionID)
      yield* jobs.unpause(sessionID)
      // The doorbell drains retained completions already admitted to the inbox.
      yield* execution.wake(sessionID)
      return ResumeResult.make({ resumed: paused })
    })

    const cancel = Effect.fnUntraced(function* (
      sessions: Array<SessionSchema.Info>,
      runningShells: Effect.Success<ReturnType<typeof shells>>,
      all: readonly Job.Listed[],
    ) {
      // Silence shell completions before interrupting their owner could settle foreground calls.
      const stoppedShells = yield* stopShells(runningShells, all)
      const cancelled: Array<SessionSchema.ID> = []
      // Depth first, with suppression before interruption can settle a job's notification.
      for (const session of sessions) {
        const job = all.find((job) => job.recovery?.kind === "subagent" && job.recovery.childSessionID === session.id)
        if (job?.status === "running") yield* jobs.cancel(job.id, { suppress: true })
        const interrupted = yield* execution.interrupt(session.id)
        if (job?.status === "running" || interrupted) cancelled.push(session.id)
      }
      yield* recordStops(runningShells)
      return { cancelled, stoppedShells }
    })

    const stopAll: Interface["stopAll"] = Effect.fn("SessionTaskControl.stopAll")(function* (sessionID) {
      const session = yield* get(sessionID)
      const descendants = yield* tree(sessionID)
      const result = yield* cancel(descendants, yield* shells(descendants), yield* jobs.list)
      const ownShells = yield* shells([session])
      const stoppedShells = [...result.stoppedShells, ...(yield* stopShells(ownShells, yield* jobs.list))]
      const interrupted = yield* execution.interrupt(sessionID)
      yield* recordStops(ownShells)
      return StopAllResult.make({ interrupted, cancelled: result.cancelled, stoppedShells })
    })

    // Read only the path to the caller and the target subtree, in one consistent view. Never hold a transaction over an ask.
    const cancellationScope = (parentID: SessionSchema.ID, targetID: SessionSchema.ID) =>
      db
        .transaction(() =>
          Effect.gen(function* () {
            if (targetID === parentID) return
            const child = yield* store.get(targetID)
            if (!child) return
            const path = [child]
            const ids = new Set([child.id])
            let cursor = child
            while (cursor.id !== parentID) {
              if (!cursor.parentID || ids.has(cursor.parentID)) return
              const parent = yield* store.get(cursor.parentID)
              if (!parent) return
              path.push(parent)
              ids.add(parent.id)
              cursor = parent
            }
            const descendants = yield* tree(child.id, ids)
            const stamp = JSON.stringify(
              [...path, ...descendants]
                .sort((a, b) => a.id.localeCompare(b.id))
                .map((item) => [
                  item.id,
                  item.parentID,
                  item.time.created,
                  item.projectID,
                  item.location,
                  item.subpath,
                  item.agent,
                  item.permissions,
                ]),
            )
            return { ids, stamp, targets: [...descendants, child] }
          }),
        )
        .pipe(Effect.orDie)

    const cancelOne: Interface["cancelOne"] = Effect.fn("SessionTaskControl.cancelOne")(function* (
      parentSessionID,
      childSessionID,
      authorise,
    ) {
      yield* get(parentSessionID)
      const scope = yield* cancellationScope(parentSessionID, childSessionID)
      if (!scope) return CancelOneResult.make({ owned: false, cancelled: [], stoppedShells: [] })
      // A replacement can have the same ID, parent and creation millisecond.
      let deleted = false
      yield* Effect.acquireRelease(
        bus.listen((event) =>
          Effect.sync(() => {
            if (
              event.type === SessionEvent.Deleted.type &&
              scope.ids.has((event as SessionEvent.Deleted).data.sessionID)
            )
              deleted = true
          }),
        ),
        (unsubscribe) => unsubscribe,
      )
      const verify = authorise ? yield* authorise(scope.targets.map((session) => session.id)) : Effect.void
      const runningShells = yield* shells(scope.targets)
      yield* verify
      const all = yield* jobs.list
      const current = yield* cancellationScope(parentSessionID, childSessionID)
      if (deleted || current?.stamp !== scope.stamp)
        return yield* new Permission.ReviewStaleError({ reasons: ["cancellationScopeChanged"] })
      const result = yield* cancel(current.targets, runningShells, all)
      return CancelOneResult.make({ owned: true, ...result })
    }, Effect.scoped)

    return Service.of({ status, stopResponse, resume, stopAll, cancelOne })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Job.node, Bus.node, Database.node, SessionExecution.node, SessionStore.node, Instance.node, Session.node],
})
