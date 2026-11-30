export * as AutomationPluginTrigger from "./plugin-trigger.js"

import type { TriggerProvider } from "@opencode/plugin/effect/automation"
import type { Location } from "@opencode/schema/location"
import { Context, Deferred, Effect, Layer, Scope } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"

export type { TriggerProvider }

/** A registered provider; `closed` completes when its plugin unregisters it or unloads. */
export interface Entry {
  readonly provider: TriggerProvider
  readonly closed: Deferred.Deferred<void>
}

export interface Interface {
  /** Plugins run per Location, so a trigger is provided where its plugin is loaded. */
  readonly register: (
    location: Location.Ref,
    name: string,
    provider: TriggerProvider,
  ) => Effect.Effect<{ readonly dispose: Effect.Effect<void> }, never, Scope.Scope>
  readonly find: (location: Location.Ref, name: string) => Effect.Effect<Entry | undefined>
}

/** Fork (B22' hook A): the `{ type: "plugin" }` automation triggers plugins provide. */
export class Service extends Context.Service<Service, Interface>()("@opencode/AutomationPluginTrigger") {}

const key = (location: Location.Ref, name: string) => JSON.stringify([location.directory, location.workspaceID ?? null, name])

const layer = Layer.sync(Service, () => {
  const entries = new Map<string, Entry>()
  return Service.of({
    register: Effect.fnUntraced(function* (location, name, provider) {
      const scope = yield* Scope.Scope
      const id = key(location, name)
      const entry: Entry = { provider, closed: yield* Deferred.make<void>() }
      // A reload registers the new provider before the old one unloads; the newest wins.
      entries.set(id, entry)
      const dispose = Effect.gen(function* () {
        if (entries.get(id) === entry) entries.delete(id)
        yield* Deferred.succeed(entry.closed, undefined)
      })
      yield* Scope.addFinalizer(scope, dispose)
      return { dispose }
    }),
    find: (location, name) => Effect.sync(() => entries.get(key(location, name))),
  })
})

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
