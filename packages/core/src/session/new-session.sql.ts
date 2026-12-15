import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import { sql } from "drizzle-orm"
import type { Agent } from "@opencode/schema/agent"
import type { Permission } from "@opencode/schema/permission"
import type { Model } from "../model.js"
import type { SessionSchema } from "./schema.js"
import type { SessionMessage } from "./message.js"

/** Core provenance is deliberately outside user-editable Session metadata and permissions. */
export const SessionDelegationTable = sqliteTable("session_delegation", {
  session_id: text().$type<SessionSchema.ID>().primaryKey(),
  origin_id: text().$type<SessionSchema.ID>().notNull(),
  creator_id: text().$type<SessionSchema.ID>().notNull(),
  source_agent: text().$type<Agent.ID>().notNull(),
  source_directory: text().notNull(),
  source_directory_identity: text().notNull(),
  agent_rules: text({ mode: "json" }).$type<Permission.Ruleset>().notNull(),
  session_rules: text({ mode: "json" }).$type<Permission.Ruleset>().notNull(),
  target_agent: text().$type<Agent.ID>().notNull(),
  target_model: text({ mode: "json" }).$type<Model.Ref>().notNull(),
  // Native client baseline is session-local; the original delegation target remains immutable.
  client_model: text({ mode: "json" }).$type<Model.Ref>(),
})

/** No foreign-key cascades: deleting a Session must never erase an unresolved reservation. */
export const NewSessionTable = sqliteTable(
  "new_session_launch",
  {
    id: text().primaryKey(),
    creator_id: text().$type<SessionSchema.ID>().notNull(),
    launch_key: text().notNull(),
    payload_hash: text().notNull(),
    payload: text().notNull(),
    project_id: text().notNull(),
    ownership_key: text().notNull(),
    canonical: text().notNull(),
    workdir: text().notNull(),
    directory_identity: text().notNull(),
    session_id: text().$type<SessionSchema.ID>().notNull(),
    prompt_id: text().$type<SessionMessage.ID>().notNull(),
    notification_id: text().$type<SessionMessage.ID>().notNull(),
    stage: text()
      .$type<
        "reserved" | "creating" | "created" | "admitted" | "starting" | "running" | "execution-ended" | "accepted"
      >()
      .notNull(),
    terminal: text().$type<"succeeded" | "failed" | "interrupted">(),
    notification_admitted: integer({ mode: "boolean" }).notNull().default(false),
    evidence: text(),
    time_created: integer().notNull(),
  },
  (table) => [
    uniqueIndex("new_session_creator_key").on(table.creator_id, table.launch_key),
    uniqueIndex("new_session_owner")
      .on(table.project_id, table.ownership_key)
      .where(sql`${table.stage} <> 'accepted'`),
    uniqueIndex("new_session_workdir")
      .on(table.workdir)
      .where(sql`${table.stage} <> 'accepted'`),
  ],
)
