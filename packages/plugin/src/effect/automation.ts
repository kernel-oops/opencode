// Fork: plugin-provided automation triggers and the authoritative session activity query. Experimental.
import type { Automation } from "@opencode/schema/automation"
import type { Session } from "@opencode/schema/session"
import type { SessionActivityEvent } from "@opencode/schema/session-activity-event"
import type { Effect, Schema, Scope, Stream } from "effect"
import type { Registration } from "./registration.js"
import type { SessionIdleBackground } from "./session.js"

export interface SessionActivity {
  readonly state: SessionActivityEvent.State
  /** Running background work of the Session and its descendants, as `experimental.idle` lists it. */
  readonly background: ReadonlyArray<SessionIdleBackground>
}

export interface TriggerCheckInput {
  readonly args: Readonly<Record<string, Schema.Json>>
  readonly automation: {
    readonly sessionID?: Session.ID
    readonly projectID: string
    readonly directory: string
    readonly action: Automation.Action
  }
}

export interface TriggerFollowInput {
  readonly args: Readonly<Record<string, Schema.Json>>
  readonly automation: Automation.Info
  /** What the stream last emitted for this automation, or null on its first open. */
  readonly position: Schema.Json | null
}

/** Core stores `position` before anything else, and runs the action at most once for an update with `fire`. */
export interface TriggerUpdate {
  readonly position: Schema.Json
  readonly fire?: boolean
}

export interface TriggerProvider {
  readonly description: string
  /** Runs in the automation's directory at creation; a failure's message is the reason creation fails. */
  readonly check: (input: TriggerCheckInput) => Effect.Effect<void, unknown>
  /** Opened in the automation's directory while it is active; reopened with the stored position after a reload. */
  readonly follow: (input: TriggerFollowInput) => Stream.Stream<TriggerUpdate, unknown>
}

export type RegisterTrigger = (
  name: string,
  provider: TriggerProvider,
) => Effect.Effect<Registration, never, Scope.Scope>
