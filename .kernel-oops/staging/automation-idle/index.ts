import type { Plugin } from "@opencode/plugin/effect"
import type { TriggerProvider, TriggerUpdate } from "@opencode/plugin/effect/automation"
import { Clock, DateTime, Effect, Schedule, Stream } from "effect"
import { holds, parse, sessions } from "./condition"

export type Context = Pick<Plugin.Context, "event" | "session" | "experimental">
/**
 * Stored by core in the automation row: whether the current edge fired and when, and each watched Session's last seen
 * state, so a reopen (restart, reload, resume) fires only on a real busy-to-settled change.
 */
export type Position = {
  readonly fired: boolean
  readonly firedAt?: number
  readonly last?: Readonly<Record<string, "busy" | "settled">>
}

/** How often watched Sessions are read again, in case an activity event was missed. */
export const RECHECK = "30 seconds"
const MAX_DEPTH = 64

const isNotFound = (error: unknown) =>
  typeof error === "object" && error !== null && "_tag" in error && error._tag === "Session.NotFoundError"

const lookup = (ctx: Context, sessionID: string) =>
  ctx.session
    .get({ sessionID: sessionID as never })
    .pipe(Effect.catch((error) => (isNotFound(error) ? Effect.undefined : Effect.fail(error))))

/** The Session and its ancestors. */
const ancestry = Effect.fnUntraced(function* (ctx: Context, sessionID: string) {
  const chain = new Set<string>()
  for (let id: string | undefined = sessionID; id !== undefined && !chain.has(id) && chain.size < MAX_DEPTH; ) {
    chain.add(id)
    id = (yield* lookup(ctx, id))?.parentID
  }
  return chain
})

/**
 * The Sessions a run reaches, with their ancestors: a prompt's target, or else the creator, which subagent runs, code
 * hand-offs and shell jobs hang off. Their busy periods never re-arm the trigger, so watching one cannot loop.
 */
const reached = (ctx: Context, automation: Parameters<TriggerProvider["follow"]>[0]["automation"]) => {
  const action = automation.action
  const from = action.type === "prompt" && action.to.session !== undefined ? action.to.session : automation.sessionID
  return from === undefined ? Effect.succeed(new Set<string>()) : ancestry(ctx, from)
}

const decode = (position: unknown): Position | undefined => {
  if (typeof position !== "object" || position === null) return undefined
  const value = position as { fired?: unknown; firedAt?: unknown; last?: unknown }
  const last: Record<string, "busy" | "settled"> = {}
  if (typeof value.last === "object" && value.last !== null)
    for (const [id, state] of Object.entries(value.last)) last[id] = state === "busy" ? "busy" : "settled"
  return {
    fired: value.fired === true,
    ...(value.fired === true && typeof value.firedAt === "number" && { firedAt: value.firedAt }),
    last,
  }
}

export const provider = (ctx: Context): TriggerProvider => ({
  description:
    'Runs once when sessions become idle: args.when is a session ID, { all: [...] } or { any: [...] }, nested up to three deep, 20 IDs at most. Idle means no turn, no queued input and no running subagents or shells; a deleted session counts as idle.',
  check: ({ args, automation }) =>
    Effect.gen(function* () {
      const when = yield* Effect.try({ try: () => parse(args.when), catch: (error) => error })
      for (const id of new Set(sessions(when))) {
        const session = yield* lookup(ctx, id)
        if (!session) return yield* Effect.fail(new Error(`Unknown session: ${id}`))
        if (session.projectID !== automation.projectID)
          return yield* Effect.fail(new Error(`Session ${id} is in another project`))
      }
    }),
  follow: ({ args, automation, position }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const when = yield* Effect.try({ try: () => parse(args.when), catch: (error) => error })
        const watched = new Set(sessions(when))
        const targets = yield* reached(ctx, automation)
        const stored = decode(position)
        let current: Position = stored ?? { fired: false }
        // Activity as last seen; "gone" for a deleted Session, which has nothing left to run.
        const states = new Map<string, string>()
        // Not read yet, or `recovering` (work from before a restart that may or may not resume), tells nothing: the
        // stored state stands, an unknown Session counting as settled on a reopen and as busy on the first open. So
        // the end of the boot grace is an edge only for a Session that was busy when the server stopped.
        const idle = (id: string): boolean => {
          const state = states.get(id)
          if (state === undefined || state === "recovering")
            return (current.last?.[id] ?? (stored ? "settled" : "busy")) === "settled"
          return state === "settled" || state === "gone"
        }
        const last = () => Object.fromEntries([...watched].map((id) => [id, idle(id) ? "settled" : "busy"] as const))
        // Whether the condition held when last evaluated. On the first open it is false, so a condition that is
        // already true fires; on a reopen only a stored busy Session that is now settled can make a new edge.
        let before = holds(when, idle)
        const opened: TriggerUpdate[] = []
        // Closed for a while (a reload or restart) after firing: a watched Session that finished a run since then
        // re-arms it, if the condition is false with that Session busy. So a missed edge is not lost, and a still-true
        // condition is not fired twice.
        if (current.fired && current.firedAt !== undefined) {
          const ran = new Set<string>()
          for (const id of watched) {
            if (targets.has(id)) continue
            const idleAt = (yield* lookup(ctx, id))?.time.idle
            if (idleAt !== undefined && DateTime.toEpochMillis(idleAt) > current.firedAt) ran.add(id)
          }
          if (!holds(when, (id) => !ran.has(id))) {
            current = { fired: false, last: current.last }
            before = false
            opened.push({ position: current })
          }
        }
        const step = Effect.gen(function* () {
          const now = holds(when, idle)
          const edge = now && !before
          before = now
          const changed = (next: Position) => JSON.stringify(next) !== JSON.stringify(current)
          if (current.fired) {
            // Reached Sessions count as idle here: the run's own turns must not re-arm it.
            const next = { ...current, fired: holds(when, (id) => targets.has(id) || idle(id)), last: last() }
            if (!next.fired) delete (next as { firedAt?: number }).firedAt
            if (!changed(next)) return [] as TriggerUpdate[]
            current = next
            return [{ position: current }] as TriggerUpdate[]
          }
          if (edge) {
            current = { fired: true, firedAt: yield* Clock.currentTimeMillis, last: last() }
            return [{ position: current, fire: true }] as TriggerUpdate[]
          }
          const next = { ...current, last: last() }
          if (!changed(next)) return [] as TriggerUpdate[]
          current = next
          return [{ position: current }] as TriggerUpdate[]
        })
        const read = Effect.forEach(
          watched,
          (id) =>
            ctx.session.activity({ sessionID: id as never }).pipe(Effect.map((activity) => states.set(id, activity?.state ?? "gone"))),
          { discard: true },
        )
        const events = ctx.event.subscribe({ types: ["session.activity"] }).pipe(
          Stream.filter((event) => watched.has(event.data.sessionID)),
          Stream.map((event) =>
            Effect.sync(() => states.set(event.data.sessionID, event.data.state)),
          ),
        )
        const rechecks = Stream.concat(Stream.succeed(read), Stream.fromSchedule(Schedule.spaced(RECHECK)).pipe(Stream.as(read)))
        return Stream.fromIterable(opened).pipe(
          Stream.concat(
            Stream.merge(events, rechecks).pipe(
              Stream.mapEffect((update) => update.pipe(Effect.andThen(step))),
              Stream.flatMap((updates) => Stream.fromIterable(updates)),
            ),
          ),
        )
      }),
    ),
})

export const setup = Effect.fn(function* (ctx: Context) {
  // Older cores have neither hook: stay inert rather than fail the plugin.
  const automation: { readonly trigger?: unknown } = ctx.experimental.automation
  if (typeof automation.trigger !== "function" || typeof ctx.session.activity !== "function")
    return yield* Effect.logWarning("automation-idle: this OpenCode has no plugin triggers; the idle trigger is unavailable")
  yield* ctx.experimental.automation.trigger("idle", provider(ctx))
})

export default {
  id: "automation-idle",
  effect: (ctx: Plugin.Context) => setup(ctx),
} satisfies Plugin.Plugin
