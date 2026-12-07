// Fork (B22'): a test graph for plugin triggers and session activity, with a mocked or a real SessionExecution driven by
// a scripted runner. Shared by core tests and the staged automation-idle plugin's end-to-end tests.
import { FileSystem } from "@opencode/core/filesystem"
import { Effect, Layer, Stream } from "effect"
import { Agent } from "@opencode/core/agent"
import { App } from "@opencode/core/app"
import { Automation } from "@opencode/core/automation"
import { AutomationPluginTrigger } from "@opencode/core/automation/plugin-trigger"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Flag } from "@opencode/core/flag"
import { Image } from "@opencode/core/image"
import { Instance } from "@opencode/core/instance/service"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { makeLocationServiceMap } from "../fixture/location-service-map"
import type { LocationServices } from "@opencode/core/location-services"
import { Permission } from "@opencode/core/permission"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionActivity } from "@opencode/core/session/activity"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionStore } from "@opencode/core/session/store"
import { Skill } from "@opencode/core/skill"
import { Tool } from "@opencode/core/tool"
import { McpTool } from "@opencode/core/tool/mcp"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Document, Info } from "@opencode/schema/config"
import { SessionActivityEvent } from "@opencode/schema/session-activity-event"
import { testEffect } from "./effect"
import { imagePassthrough } from "./image"

export const enabledDirectory = "/enabled"
export const otherDirectory = "/other"
export const missingDirectory = "/missing"

/** Set by a test: whether `missingDirectory` is gone. */
export const folders = { missingNow: false }
/** What a real execution's turn does, per Session; by default it only takes its pending input. */
export const turns = new Map<Session.ID, Effect.Effect<void>>()
/** The mocked execution's running turns, set by `busy` and `finish`. */
const running = new Set<Session.ID>()

const execution = Layer.succeed(
  SessionExecution.Service,
  SessionExecution.Service.of({
    active: Effect.sync(() => new Set(running)),
    isActive: (id) => Effect.sync(() => running.has(id)),
    resume: () => Effect.void,
    interrupt: () => Effect.succeed(false),
    wake: () => Effect.void,
    awaitIdle: () => Effect.void,
  }),
)
const config = Config.testLayer([new Document({ type: "document", info: new Info({ timezone: "UTC" }) })])

const locations = makeGlobalNode({
  service: LocationServiceMap.Service,
  layer: Layer.effect(
    LocationServiceMap.Service,
    Effect.gen(function* () {
      const app = yield* App.Service
      const bus = yield* Bus.Service
      const { db } = yield* Database.Service
      const store = yield* SessionStore.Service
      const inbox = yield* SessionInbox.Service
      const runner = Layer.succeed(
        SessionRunner.Service,
        SessionRunner.Service.of({
          drain: (input) =>
            SessionInbox.promote(db, bus, input.sessionID, input.promotable ?? "input").pipe(
              Effect.provideService(SessionInbox.Service, inbox),
              Effect.andThen(Effect.suspend(() => turns.get(input.sessionID) ?? Effect.void)),
              Effect.as(SessionRunner.DrainResult.Complete()),
            ),
        }),
      )
      const saved = yield* PermissionSaved.Service
      const projects = yield* Project.Service
      const places = new Map(
        yield* Effect.forEach([enabledDirectory, otherDirectory, missingDirectory], (dir) =>
          projects
            .resolve(AbsolutePath.make(dir), { persist: false })
            .pipe(Effect.map((project) => [dir, project] as const)),
        ),
      )
      return yield* makeLocationServiceMap(
        (ref: Location.Ref): Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError> => {
          const project = places.get(ref.directory)
          if (!project) throw new Error(`Unknown test location: ${ref.directory}`)
          if (ref.directory === missingDirectory && folders.missingNow)
            return Layer.effectDiscard(
              Effect.fail(new FileSystem.DirectoryNotFoundError({ directory: ref.directory, cause: new Error("missing") })),
            ) as unknown as Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>
          // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
          return Layer.mergeAll(
            LayerNode.compile(
              LayerNode.group([
                App.node,
                Config.node,
                Flag.node,
                Location.node,
                PluginHooks.node,
                Skill.node,
                Tool.node,
                Agent.node,
                Permission.node,
              ]),
              {
                replacements: [
                  App.node.replace(Layer.succeed(App.Service, app)),
                  Bus.node.replace(Layer.succeed(Bus.Service, bus)),
                  Config.node.replace(config),
                  SessionStore.node.replace(Layer.succeed(SessionStore.Service, store)),
                  PermissionSaved.node.replace(Layer.succeed(PermissionSaved.Service, saved)),
                  Location.node.replace(Layer.succeed(Location.Service, { ...ref, project })),
                  Image.node.replace(imagePassthrough),
                ],
              },
            ),
            runner,
            Layer.mock(McpTool.Service, { flush: Effect.void }),
            Layer.mock(Plugin.Service, { awaitActivation: Effect.void }),
          ).pipe(Layer.fresh) as unknown as Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>
        },
      )
    }),
  ),
  deps: [App.node, Bus.node, Database.node, SessionStore.node, SessionInbox.node, PermissionSaved.node, Project.node],
})

/** A mocked SessionExecution: only turns started with `busy` are active. */
export const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      SessionInbox.node,
      Session.node,
      Automation.node,
      AutomationPluginTrigger.node,
      SessionActivity.node,
      Instance.node,
      Job.node,
      LocationServiceMap.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      LocationServiceMap.node.replace(locations),
      SessionExecution.node.replace(execution),
    ],
  ),
)
/** Real SessionExecution, driven by the scripted runner (`turns`). */
export const itReal = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      Session.node,
      SessionExecution.node,
      Automation.node,
      AutomationPluginTrigger.node,
      SessionActivity.node,
      Instance.node,
      Job.node,
      LocationServiceMap.node,
    ]),
    [Bus.node.replace(Bus.configured({ persist: true })), LocationServiceMap.node.replace(locations)],
  ),
)

export const sessionID = Session.ID.make("ses_hooks_creator")

export const insertSession = (id: Session.ID, directory = enabledDirectory, parentID?: Session.ID) =>
  Session.Service.use((sessions) =>
    sessions.create({ id, ...(parentID ? { parentID } : { location: { directory: AbsolutePath.make(directory) } }) }),
  )

export const reset = Effect.sync(() => {
  folders.missingNow = false
  turns.clear()
  running.clear()
})

/** Yields, a bounded number of times, until `done` holds. */
export const settle = (done: Effect.Effect<boolean, never, any>) =>
  Effect.yieldNow.pipe(Effect.andThen(done), Effect.repeat({ until: (value) => value, times: 1000 }))
export const drain = Effect.repeat(Effect.yieldNow, { times: 1000 })

/** Starts a turn as the mocked execution sees it: the durable claim, then the started event. */
export const busy = (id: Session.ID) =>
  Effect.gen(function* () {
    running.add(id)
    yield* SessionStore.Service.use((store) => store.claim(id))
    yield* Bus.Service.use((bus) => bus.publish(SessionEvent.Execution.Started, { sessionID: id }))
  })
/** Ends a turn as the mocked execution sees it. */
export const finish = (id: Session.ID) =>
  Effect.gen(function* () {
    yield* SessionStore.Service.use((store) => store.release(id))
    running.delete(id)
    yield* Bus.Service.use((bus) => bus.publish(SessionEvent.Execution.Succeeded, { sessionID: id }))
  })
/** Shutdown cuts a turn as the mocked execution sees it: it leaves `active` and keeps its claim. */
export const shutdown = (id: Session.ID) =>
  Effect.gen(function* () {
    running.delete(id)
    yield* Bus.Service.use((bus) => bus.publish(SessionEvent.Execution.Interrupted, { sessionID: id, reason: "shutdown" }))
  })
/** A turn too short to be seen running: only its events arrive. */
export const blink = (id: Session.ID) =>
  Bus.Service.use((bus) =>
    bus
      .publish(SessionEvent.Execution.Started, { sessionID: id })
      .pipe(Effect.andThen(bus.publish(SessionEvent.Execution.Succeeded, { sessionID: id }))),
  )
/** Consumes a Session's pending prompts, as its run would. */
export const consume = (id: Session.ID, promotable: SessionInbox.Promotable = "steer") =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* SessionInbox.promote(db, yield* Bus.Service, id, promotable)
  })

/** Every `session.activity` event, in order, as `id:state`. */
export const recordActivity = Effect.gen(function* () {
  const seen: string[] = []
  const bus = yield* Bus.Service
  yield* bus
    .subscribe(SessionActivityEvent.Changed)
    .pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => seen.push(`${event.data.sessionID}:${event.data.state}`)),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
  return seen
})
