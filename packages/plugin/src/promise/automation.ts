// Fork: Promise flavour of the plugin trigger and session activity hooks (see ../effect/automation.ts).
import { Effect, Stream } from "effect"
import type { Scope } from "effect"
import type {
  RegisterTrigger as EffectRegisterTrigger,
  SessionActivity,
  TriggerCheckInput,
  TriggerFollowInput,
  TriggerUpdate,
} from "../effect/automation.js"
import type { Session } from "@opencode/schema/session"

export type { SessionActivity, TriggerCheckInput, TriggerFollowInput, TriggerUpdate }

export interface TriggerProvider {
  readonly description: string
  /** Throw or reject to refuse creation; the message is the reason. */
  readonly check: (input: TriggerCheckInput) => Promise<void> | void
  readonly follow: (input: TriggerFollowInput, options: { readonly signal: AbortSignal }) => AsyncIterable<TriggerUpdate>
}

export type RegisterTrigger = (name: string, provider: TriggerProvider) => Promise<{ readonly dispose: () => Promise<void> }>
export type Activity = (input: { readonly sessionID: Session.ID }) => Promise<SessionActivity | undefined>

/** Adapts the Promise hooks onto the host's Effect ones; `register` ties a registration to the plugin's lifetime. */
export const adapt = (
  host: {
    readonly trigger: EffectRegisterTrigger
    readonly activity: (input: { readonly sessionID: Session.ID }) => Effect.Effect<SessionActivity | undefined>
  },
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>,
  register: (registration: Effect.Effect<{ readonly dispose: Effect.Effect<void> }, never, Scope.Scope>) => Promise<{
    readonly dispose: () => Promise<void>
  }>,
) => ({
  trigger: ((name, provider) =>
    register(
      host.trigger(name, {
        description: provider.description,
        check: (input) => Effect.tryPromise({ try: async () => provider.check(input), catch: (cause) => cause }),
        follow: (input) =>
          Stream.fromAsyncIterable(
            {
              [Symbol.asyncIterator]: () => {
                const abort = new AbortController()
                const iterator = provider.follow(input, { signal: abort.signal })[Symbol.asyncIterator]()
                return {
                  next: () => iterator.next(),
                  return: () => {
                    abort.abort()
                    return iterator.return?.() ?? Promise.resolve({ done: true as const, value: undefined })
                  },
                }
              },
            },
            (cause) => cause,
          ),
      }),
    )) satisfies RegisterTrigger,
  activity: ((input) => run(host.activity(input))) satisfies Activity,
})
