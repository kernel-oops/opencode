export * as SessionActivityEvent from "./session-activity-event.js"

import { Schema } from "effect"
import { Event } from "./event.js"
import { SessionID } from "./session-id.js"

/**
 * Fork: whether a Session has anything left to run. `busy`: a claimed or active turn, promotable input, or running
 * background work (subagents, shells, jobs) of the Session or its descendants. `recovering`: it would be settled, but
 * work it or a descendant had before the server restarted has not been picked up yet. `settled`: none of these.
 */
export const State = Schema.Literals(["busy", "settled", "recovering"]).annotate({ identifier: "SessionActivity.State" })
export type State = typeof State.Type

/** Published without a location, so plugins in every directory see Sessions of every directory. A deleted Session is settled. */
export const Changed = Event.ephemeral({
  type: "session.activity",
  identifier: "SessionActivityChanged",
  schema: {
    sessionID: SessionID,
    state: State,
  },
})

export const Definitions = Event.inventory(Changed)
