# automation-idle (staged, not live)

Effect plugin, ID `automation-idle`. It provides the `idle` automation trigger on B22' core:

```js
tools.automation.create({ name: "Workers done", trigger: { type: "plugin", name: "idle", args: { when: { all: ["ses_A", { any: ["ses_B", "ses_C"] }] } } }, expires: "in 1 day", action: { type: "prompt", to: { session: "ses_D" }, prompt: "Workers are idle: review their results.", delivery: "queue" } })
```

- `when`: a session ID, or `{ all: [...] }` / `{ any: [...] }`, at most three groups deep and 20 IDs. Every session must exist and be in the automation's project (checked at creation).
- Idle means core's `session.activity` is `settled` (no turn, no queued input, no running subagents or shells of the session or its descendants; a descendant's undelivered input counts only for 60 s after admission) or the session is deleted. `busy` is not idle; `recovering` keeps the stored state (see reopening below).
- A paused descendant: input admitted to a stopped child without waking it holds a watched ancestor `busy` for 60 s, then it reads `settled`, so the automation fires once about 90 s after the input arrives (the next 30 s reconcile pass). When the child later runs, its turn holds the ancestor again and the automation fires once more after it ends. A watched session's own undelivered input keeps that session `busy` for as long as it waits.
- It fires when the condition becomes true, and again only after it was false. The prompt target's turns (the creator's for code, shell and subagent actions) and those of their ancestors never re-arm it.
- A condition that is already true when the automation is created fires at once.
- Reopening (restart, reload, resume) fires only on a real change: a session stored busy that is now settled, or a watched session that finished a run after the last fire (`time.idle > firedAt`) while the condition was false without it. The restart itself is never an edge: `recovering` (work from before the restart, for up to 2 minutes) counts as the stored state, so the end of that grace fires only for a session that was busy when the server stopped, which is true: its work died with the restart.
- State lives in the automation row's position: `{ fired, firedAt?, last: { [sessionID]: "busy" | "settled" } }`.
- Core keeps the rest: `expires` is required, 10 fires in 10 minutes pauses it, pause/resume/expiry, at most one run per fire.
- On a core without plugin triggers it logs one warning and does nothing.

Tests, from this directory (the `node_modules` symlink to `../../../packages/core/node_modules` is a local, git-ignored test fixture; create it with `ln -s ../../../packages/core/node_modules node_modules`):

- `bun test idle.test.ts`: the logic against a mocked context.
- `bun test e2e.test.ts`: on real core (hooks A and B, real session execution), using `packages/core/test/lib/automation-harness.ts`.
- `bun check --no-script`: types.

Install (later, by the release controller): copy `index.ts`, `condition.ts`, `package.json` and this README to `config/opencode/plugins/automation-idle/`, without tests or `node_modules`.
