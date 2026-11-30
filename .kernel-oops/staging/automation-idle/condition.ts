/** A Session ID, or `{ all: [...] }` / `{ any: [...] }` of conditions, at most three groups deep. */
export type Condition = string | { readonly all: readonly Condition[] } | { readonly any: readonly Condition[] }

/** Most Session IDs a condition may name, repeats included. */
export const MAX_SESSIONS = 20
const MAX_GROUPS = 3

/** The condition in `when`, or an Error whose message is the reason it is refused. */
export const parse = (when: unknown, depth = 0): Condition => {
  if (typeof when === "string") {
    if (!when.startsWith("ses_")) throw new Error(`Not a session ID: ${when}`)
    return when
  }
  if (typeof when !== "object" || when === null || Array.isArray(when))
    throw new Error('when must be a session ID, { all: [...] } or { any: [...] }')
  const keys = Object.keys(when)
  const key = keys[0]
  if (keys.length !== 1 || (key !== "all" && key !== "any"))
    throw new Error("A condition group has exactly one of all or any")
  if (depth >= MAX_GROUPS) throw new Error(`A condition nests at most ${MAX_GROUPS} groups deep`)
  const items: unknown = (when as Record<string, unknown>)[key]
  if (!Array.isArray(items) || items.length === 0) throw new Error(`${key} needs at least one condition`)
  const parsed = items.map((item) => parse(item, depth + 1))
  const condition = key === "all" ? { all: parsed } : { any: parsed }
  if (depth === 0 && sessions(condition).length > MAX_SESSIONS)
    throw new Error(`An idle trigger watches at most ${MAX_SESSIONS} sessions`)
  return condition
}

/** Every Session ID the condition names, in order, with repeats. */
export const sessions = (condition: Condition): string[] =>
  typeof condition === "string" ? [condition] : ("all" in condition ? condition.all : condition.any).flatMap(sessions)

/** Whether the condition holds when `idle` says which Sessions are idle. */
export const holds = (condition: Condition, idle: (sessionID: string) => boolean): boolean =>
  typeof condition === "string"
    ? idle(condition)
    : "all" in condition
      ? condition.all.every((item) => holds(item, idle))
      : condition.any.some((item) => holds(item, idle))
