export * as SessionInterruptTool from "./session-interrupt.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Schema } from "effect"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import { SessionTaskControl } from "../../session/task-control.js"
import { toolFailure } from "../runtime.js"
import { TaskTool } from "./task.js"

export const Input = Schema.Struct({
  sessionID: Session.ID.annotate({ description: "The descendant subagent to interrupt." }),
})

export const Plugin = {
  id: "opencode.tool.session-interrupt",
  effect: Effect.fn("SessionInterruptTool.Plugin")(function* (ctx: Context) {
    const tasks = yield* SessionTaskControl.Service
    const permission = yield* Permission.Service

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: "interrupt",
          description: "Cancel your own descendant subagent, its shells and its descendants, as task_cancel does.",
          input: Input,
          output: Schema.String,
          options: { namespace: "opencode.session", codemode: true, permission: "task_cancel" },
          execute: (input, context) =>
            Effect.gen(function* () {
              const result = yield* TaskTool.cancel(tasks, permission, context, input.sessionID)
              if (!result.owned) return yield* new ToolFailure({ message: "Not an owned descendant subagent" })
              return { output: result.cancelled.length || result.stoppedShells.length
                ? `Interrupted session ${input.sessionID}.`
                : `Session ${input.sessionID} was not running.` }
            }).pipe(Effect.mapError(toolFailure(`Unable to interrupt session ${input.sessionID}`))),
        })
      })
      .pipe(Effect.orDie)
  }),
}
