# Jidoka

Task management that polls your sources, triages each task with AI, and runs a
per-type rule you describe in plain language.

A task flows like this: a **source** polls a system and creates tasks → **AI triage**
assigns a task type, proposes a new one, or asks you when it is ambiguous → if the
type has no rule yet you are offered **onboarding** (and can skip it) → the type's
**rule** runs (AI steps, agent steps that call MCP tools in a loop, branches) →
the task lands on the **board**, assigned to AI or a human.

## Run it

No API key needed: with `JIDOKA_AI_PROVIDER=agent-sdk`, every model call goes
through the Claude Code CLI, so whatever that CLI is logged in as — a
subscription included — covers triage, rule building and every step.

```bash
bun install
claude                                     # once, to sign the CLI in
export JIDOKA_AI_PROVIDER=agent-sdk
export JIDOKA_AI_MODEL=sonnet              # optional
bun run dev                                # http://localhost:3000
```

With an API key instead:

```bash
export ANTHROPIC_API_KEY=sk-ant-...        # or JIDOKA_AI_PROVIDER=openai + OPENAI_API_KEY
bun run dev
```

## Named assignees

An `assign` step to a human can name a roster person as the type's default:
`{ "id": "s4", "type": "assign", "to": "human", "person": "<person id>" }` (only with `"to": "human"`).
A person the source reports as the item's `assignee` (a participant with that role who is on the
roster) wins over the default; with neither, the task goes to an unnamed human as before. On the
board, whoever is assigned can be changed by hand from the task drawer ("assign").

## Handoff: picking up a task

When a rule assigns a task to a human, it can also say what that person should
have in front of them. The `assign` step carries an `open` list:

```json
{ "id": "s4", "type": "assign", "to": "human",
  "open": [
    { "kind": "url",     "label": "The email",   "url": "{{task.url}}" },
    { "kind": "draft",   "label": "Draft reply", "content": "{{context.reply}}" },
    { "kind": "session", "label": "Review chat", "sessionId": "{{context.review_session}}" }
  ] }
```

A `draft` can also carry a prepared write: `"send": { "server", "tool", "input", "bodyField" }`.
The person edits the draft (its text fills the `bodyField` argument), clicks **Send**, sees the exact
call, and confirms; Jidoka runs it once and closes the task. Nothing is sent without that click.
Its tool counts as a write tool at rule activation, and the server refuses to send if the tool is
gone, a required argument is empty, or the rule was never activated.

**Pick up** on the task opens the URLs in tabs, shows drafts to copy, and offers
each command. A `session` target resolves to `claude --resume <id>` — the
conversation an `agent` step already had, so a reviewer lands in a chat that has
read the diff instead of starting cold. Agent steps publish their id at
`<output>_session`.

Set `JIDOKA_TERMINAL` to launch commands instead of just copying them, e.g.
`wt.exe -- bash -lc "{{command}}"` or `cmd.exe /c start "" cmd /k {{command}}`.

> Rules are written by a model from task content, so command text is untrusted.
> The server only launches a command already stored on that task's own handoff,
> matched by label, and only in a visible terminal; there is no endpoint that runs
> an arbitrary string, and nothing runs without a click.

## Waiting: the `wait` step

A rule normally runs start to finish in one pass. A `wait` step pauses it: the
task moves to the **Waiting** lane on the board (card: `waiting on <who> · due in 3d`,
or overdue once the due time has passed), and the rule continues from the next
step when the wait ends.

```json
{ "id": "w1", "type": "wait", "output": "reply_state",
  "who": "{{task.title}}", "until": { "after": "3d" },
  "endsOn": ["reply", "human"], "note": "waiting for payment" }
```

| Field | Meaning |
|---|---|
| `who` | Label shown on the card; templated like other step text |
| `until` | Optional timer: `{ "after": "3d" }` (from now) or `{ "deadlineOffset": "+31d" }` (from the task's `deadline`; a task with no deadline fails the run). Durations are `<n>m`, `h` or `d`, plain elapsed time |
| `endsOn` | `reply` (a relevant change on the source item), `human` (a person clicks **Done waiting**), or both; may be empty when `until` is set |
| `note` | Shown on the card and in the task detail |
| `output` | Context key that receives the outcome |

Every wait needs `until` or `human`, so it always ends. The outcome is one of
`replied`, `done` (a human ended it) or `timed_out` (the timer ran out), whichever
comes first. Branch on it like any other value, then end every branch on `assign`:

```json
{ "id": "by-outcome", "type": "branch", "on": "reply_state",
  "cases": {
    "replied":   [{ "id": "a1", "type": "assign", "to": "human", "note": "Customer replied" }],
    "timed_out": [{ "id": "a2", "type": "assign", "to": "human", "note": "ESCALATION: no reply" }]
  } }
```

**Dunning ladder** (task `deadline` = the invoice due date): `wait` with
`{ "deadlineOffset": "+31d" }` → `mcp_tool` that sends the reminder → `wait` with
`{ "deadlineOffset": "+61d" }` and `endsOn: ["reply"]` → `branch` on the second
outcome → `assign` to a human, with an escalation note on `timed_out`. The reminder
is sent exactly once; a reply before day 61 skips straight to the human. The runnable
version is `tests/rule/dunning.fixture.ts`.

A tick runs every 60 seconds and at startup and resumes every wait whose time has
come. Waits are stored in the database, so they survive a restart, and waits that
came due while Jidoka was down wake at the next start. A waiting task runs the rule
version it started on, not one activated since.

## Task chains: the `spawn` step

A `spawn` step creates a child task of an existing type, runs that type's own rule on it,
and parks the parent (in the same Waiting lane) until the child finishes. Spawns run one
after another, and later steps can use what an earlier child left, for example
`{{chain.quote.note}}`. A chain can be saved as a type's rule or run once on a task.
The runnable example is `tests/rule/chain.fixture.ts` (quote, contract, invoice).


## Credentials and signing in

Four ways to authenticate, checked in this order:

1. **API key** — `ANTHROPIC_API_KEY` (or `OPENAI_API_KEY` with `JIDOKA_AI_PROVIDER=openai`).
2. **OAuth bearer token** — `ANTHROPIC_AUTH_TOKEN`.
3. **Browser sign-in** — click *sign in* on the board (details below).
4. **Nothing set** — the Anthropic SDK resolves credentials itself, including a
   profile stored on disk by `ant auth login`.

The startup log says which one is in use. `JIDOKA_AI_BASE_URL` points the client at
a gateway or proxy instead of the provider's endpoint.

### Agent steps: API key or subscription

An `agent` rule step runs a tool loop. Two backends run it, chosen with
`JIDOKA_AGENT_RUNNER`:

| | `in-process` (default) | `agent-sdk` |
|---|---|---|
| Loop runs in | Jidoka | the Claude Code CLI, via `@anthropic-ai/claude-agent-sdk` |
| MCP calls by | Jidoka's MCP client | the CLI, using the servers the step is allowed |
| Auth | API key | whatever the CLI is logged in as, including a subscription |
| Needs | a key | `claude` installed and logged in on the host |

Both enforce the step's tool allowlist in Jidoka's own code — the SDK backend
passes `allowedTools` *and* a `canUseTool` callback, and runs in `dontAsk` mode so
anything unlisted is denied rather than prompted. It never uses
`bypassPermissions`, and it clears `ANTHROPIC_API_KEY` from the CLI's environment
so a stray key cannot silently bill the API instead.

Subscription runs share one personal account's limits, so keep them few:
`JIDOKA_AGENT_CONCURRENCY` defaults to 1 for `agent-sdk` and 4 for `in-process`.
`JIDOKA_AGENT_MODEL` and `JIDOKA_AGENT_MAX_BUDGET_USD` bound a run.

Setting `JIDOKA_AI_PROVIDER=agent-sdk` turns agent steps on the CLI too, and
routes triage, the builder and `ai` steps through it as single-shot CLI calls —
that is the no-API-key setup. Each such call costs a process spawn (~1s) plus a
cache read of Claude Code's own system prompt, so it trades throughput for not
needing a key.

### Browser sign-in

`GET /api/auth/<provider>/start` redirects to the provider's login page; the
provider redirects back to `/api/auth/<provider>/callback`, where the code is
exchanged for tokens (authorization code + PKCE, S256). Tokens are stored in the
`oauth_tokens` table and refreshed automatically before they expire. The header
shows each provider's state, with *sign in* / *sign out*.

Configure a provider explicitly:

```bash
export JIDOKA_OAUTH_PROVIDERS='[{
  "id": "anthropic",
  "clientId": "<your client id>",
  "authorizeUrl": "<provider authorize endpoint>",
  "tokenUrl": "<provider token endpoint>",
  "scopes": ["..."]
}]'
```

An `anthropic` entry here is used for model calls whenever no API key or token is
set in the environment.

> **About signing in with a Claude subscription:** this is the same shape of flow
> as `/login` in Claude Code, but it needs a client id issued for *your* app.
> Jidoka ships no client id, and reusing another product's would be credential
> misuse. A claude.ai Pro/Max subscription is also billed for Anthropic's own
> apps rather than arbitrary third-party API traffic, so check Anthropic's current
> terms before relying on it. Everything else — redirect, PKCE, callback, storage,
> refresh — is built and waiting for a client id you are entitled to use.

## Feeding it tasks

- **By hand** — the board's **New task** button, or `POST /api/tasks` with `{ "title": ..., "body": ... }`.
- **Extensions** — install a task-source extension (see the Extensions panel in the UI) for anything else, e.g. Outlook, GitHub.

To drive the whole flow by hand — inject, triage, onboard, activate — see
[`docs/try-it.md`](docs/try-it.md) for curls, or import
[`docs/postman/jidoka.postman_collection.json`](docs/postman/jidoka.postman_collection.json)
into Postman (it passes ids between requests for you).

## Themes

A theme is a JSON file, `{ "id"?: string, "name": string, "version": 1, "tokens": { ... } }`, where `tokens` maps CSS-variable names (e.g. `--color-accent`) to values. A partial theme is fine: tokens a theme leaves out fall back to the Modernist defaults, and unknown token names are ignored.

Seven themes are bundled: **Modernist** (the default), **Rounded Soft**, **Dark Dense**, **Midnight** (dark blue, rounded), **Paper** (warm light, nearly square), **Terminal** (black and green, monospace) and **High Contrast** (white and black, thick borders). Switch themes in Settings → Appearance. There you can also import a theme from a JSON file, export one, duplicate a theme to customise it, and edit a custom theme's tokens in the token editor. Bundled themes are read-only; duplicate one to change it.

Token values are validated per token kind. Every value is rejected if it contains `url(`, `;`, `{` or `}`, `@import`, `<`, `/*`, a backslash, or unbalanced parentheses or quotes. `var()`, `calc()` and `color-mix()` are allowed where the token kind accepts them. Invalid tokens are dropped and reported as ignored.

Fonts: the stylesheet loads Archivo, Inter, Nunito, IBM Plex Sans, IBM Plex Mono, Source Serif 4 and Atkinson Hyperlegible from Google Fonts (a family downloads only when the active theme uses it). A theme can name any of these, or a font installed on the machine, in `--font-heading`, `--font-body` and `--font-mono`; a font that is neither loaded nor installed falls back to the system font. Weights must match what the font ships (Archivo, Inter, Nunito and Source Serif: 400/600/800; IBM Plex: 400/600; Atkinson Hyperlegible: 400/700). To use another web font, add it to the `@import` at the top of `src/client/modernist.css`.

The token registry (names, kinds, validation) lives in `src/domain/theme.ts`; the default values are the `:root` block in `src/client/modernist.css`.

API:

- `GET /api/themes` lists bundled and saved themes plus the active id.
- `GET /api/theme.css` returns the active theme as CSS.
- `PUT /api/themes/active` with `{ "id" }` switches the active theme.
- `POST /api/themes` creates a theme (import or duplicate).
- `PUT /api/themes/:id` edits a saved theme; `DELETE /api/themes/:id` removes one. Bundled themes (403) and the active theme (409, on delete) are refused.

To add a bundled theme, put a JSON file in `src/themes/` and register it in `src/themes/index.ts`.

## Configuration

Settings saved through the Settings panel in the UI override the matching
environment variable on a per-field basis once saved. Once a field has a
saved setting, changing its environment variable afterward has no effect
until that setting is cleared or changed again through the UI. Either way,
changes only take effect on the next server restart — nothing here is
applied live.

| Variable | Default | Meaning |
|---|---|---|
| `JIDOKA_DB` | `./jidoka.db` | SQLite file |
| `JIDOKA_PORT` | `3000` | HTTP port |
| `JIDOKA_POLL_INTERVAL_MS` | `60000` | How often sources are polled |
| `JIDOKA_AI_PROVIDER` | `anthropic` | `anthropic`, `openai`, or `agent-sdk` (Claude Code CLI, no key) |
| `JIDOKA_AI_MODEL` | `claude-opus-5` | Model id for the chosen provider |
| `ANTHROPIC_AUTH_TOKEN` | — | OAuth bearer token, used when no API key is set |
| `JIDOKA_AI_BASE_URL` | — | Gateway or proxy instead of the provider's own endpoint |
| `JIDOKA_EXTENSIONS_DIR` | `./extensions` | Folder scanned for extension manifests; always on, a missing/empty directory is a no-op |
| `JIDOKA_TERMINAL` | — | Launcher for handoff commands, `{{command}}` substituted; unset means copy-only |
| `JIDOKA_AGENT_RUNNER` | `in-process` | `in-process` (API key) or `agent-sdk` (Claude Code CLI, subscription) |
| `JIDOKA_AGENT_CONCURRENCY` | `1` sdk / `4` in-process | Parallel agent runs |
| `JIDOKA_AGENT_MODEL` | — | Model for agent runs |
| `JIDOKA_AGENT_MAX_BUDGET_USD` | — | Per-run budget ceiling (agent-sdk) |
| `JIDOKA_OAUTH_PROVIDERS` | `[]` | JSON array of sign-in providers (id, clientId, authorizeUrl, tokenUrl, scopes) |
| `JIDOKA_MCP_SERVERS` | `[]` | JSON array of `{ name, command, args, env? }` |

An MCP server's subprocess does **not** inherit Jidoka's environment by
default — only a small OS-specific safe list (`PATH` and the like). A server
that needs its own credential (e.g. `GITHUB_PERSONAL_ACCESS_TOKEN`) must have
it listed in that entry's `env`, or the server silently finds no credential —
some servers error in that case, but others silently fall back to their own
default behavior (e.g. an interactive OAuth flow) instead, which is worse and
easy to miss. Put the actual secret value in Jidoka's own `.env` (or the real
environment), then reference it explicitly:

```json
{ "name": "github", "command": "/path/to/github-mcp-server", "args": ["stdio"],
  "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "..." } }
```

`JIDOKA_DB` and `JIDOKA_EXTENSIONS_DIR` are resolved relative to the process's
current working directory at launch, not to wherever the `jidoka`/`jidoka.exe`
binary lives. This is easy to miss with the built executable: running it from
the wrong directory silently creates a brand-new empty `jidoka.db` there and
finds zero extensions, instead of erroring. Always launch the binary from the
directory where `jidoka.db` and `extensions/` should live, or point both
variables at absolute paths. Startup logs the resolved absolute path of both
so a wrong-cwd launch is visible immediately.

MCP servers supply everything beyond ingestion: reading related mail, looking up
records, writing back. Their tools are offered to `agent` rule steps as
`<server>__<tool>`.

## Build a single executable

```bash
bun run build      # -> ./jidoka (or jidoka.exe on Windows)
```

## Tests

```bash
bun test                                   # everything
bun test tests/triage/triage.test.ts       # one file
bun test tests/triage/triage.test.ts -t "ambiguous"   # one case
bun run typecheck
```
