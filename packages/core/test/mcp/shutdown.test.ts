// Fork: Location shutdown closes MCP servers and attached stacks, and nothing restarts them afterwards.
import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { InMemoryTransport } from "@modelcontextprotocol/client"
import { Mcp } from "@opencode/core/mcp/index"
import { Effect, Exit, Layer } from "effect"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { make } from "./fixture/server"
import { stdio, until, world, type Place } from "./harness"

const it = testEffect(Layer.empty)

const attach = (place: Place, tools: string[]) =>
  Effect.gen(function* () {
    const [client, transport] = InMemoryTransport.createLinkedPair()
    const server = make({}, { added: tools }, () => void server.sendToolListChanged())
    yield* Effect.promise(() => server.connect(transport))
    yield* place.mcp.attach("client", client)
  })

describe("MCP shutdown", () => {
  it.live("closes attached stacks and refuses new attachments", () =>
    Effect.gen(function* () {
      const place = yield* (yield* world).open({})
      yield* attach(place, ["first"])
      yield* attach(place, ["second"])
      yield* place.mcp.shutdown
      expect(yield* place.mcp.tools()).toEqual([])
      expect(yield* place.mcp.callTool({ server: "client", name: "second" }).pipe(Effect.flip)).toBeInstanceOf(
        Mcp.NotFoundError,
      )
      expect(Exit.isFailure(yield* attach(place, ["late"]).pipe(Effect.exit))).toBe(true)
      expect(yield* place.mcp.tools()).toEqual([])
    }),
  )

  it.live("closes local servers and refuses to start them again", () =>
    Effect.gen(function* () {
      const pidFile = path.join((yield* tmpdirScoped()).path, "pids")
      const pids = Effect.promise(() => fs.readFile(pidFile, "utf8").catch(() => "")).pipe(
        Effect.map((text) => text.trim().split("\n").filter(Boolean).map(Number)),
      )
      const alive = (list: ReadonlyArray<number>) =>
        Effect.sync(() =>
          list.some((pid) => {
            try {
              return process.kill(pid, 0)
            } catch {
              return false
            }
          }),
        )
      const place = yield* (yield* world).open({ servers: { fixture: stdio({ era: "modern" }, { pids: pidFile }) } })
      expect(yield* place.settled("fixture")).toEqual({ status: "connected" })
      const started = yield* pids
      expect(started).toHaveLength(1)

      yield* place.mcp.shutdown
      expect(yield* place.status("fixture")).toEqual({ status: "disabled" })
      expect(yield* place.mcp.tools()).toEqual([])
      yield* until("the process to stop", alive(started), (running) => !running)

      // A later start (for example a reconnect) must not respawn it.
      yield* place.mcp.connect("fixture").pipe(Effect.exit)
      expect(yield* place.status("fixture")).toEqual({ status: "disabled" })
      expect(yield* pids).toEqual(started)
    }),
  )
})
