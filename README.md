# Agent Relay

Drive coding agents on your home Mac from your phone or work laptop.
Agents run **on your Mac**, with your files, tools and logins. Your other devices
get a web UI where you can send instructions, watch progress, and **approve or
deny** commands and edits.

```
Phone / laptop ──HTTPS (Tailscale)──▶ Mac: Agent Relay server ──stdin/stdout──▶ claude -p (stream-json)
      ▲                                     │
      └──── live updates (SSE) ◀────────────┘
```

## Quick start (on the Mac)

Requires Node 20+, and the [Claude Code CLI](https://code.claude.com) logged in.

```bash
npm install
npm start            # builds the UI, starts the server on 127.0.0.1:8765
```

Open the link it prints (`http://127.0.0.1:8765/#token=…`). Choose **Mock agent**
to try the UI without using tokens; send a message containing "run" to see an
approval card.

### Reach it from anywhere (Tailscale)

1. Install Tailscale on the Mac and your phone, signed in with the same **personal** account (free plan).
2. On the Mac: `tailscale serve --bg 8765`
   This publishes the server privately at `https://<your-mac>.<tailnet>.ts.net`, with
   only your devices able to connect. Don't use `tailscale funnel` or router port-forwarding.
3. `npm run pair` prints a QR code. Scan it with your phone, then **Share → Add to Home Screen**.
   Open Relay from the home screen and tap **Scan QR code** to pair it too: on iPhone, home-screen
   apps keep their own storage, separate from Safari. (Pasting the pairing link also works.)
   If the terminal QR code won't scan, `npm run pair -- --open` shows a large one in your browser,
   and `npm run pair -- --copy` copies the link so you can paste it on your iPhone (Universal Clipboard).

The server only listens on `127.0.0.1`; Tailscale Serve is the only way in from outside.

### Keep it running

`npm start` only runs while its Terminal window is open. To run Agent Relay in the background,
starting at login and restarting if it crashes:

```bash
npm run service -- install     # builds the UI, then starts the background service
npm run service -- status
npm run service -- logs        # follow ~/.agent-relay/server.log
npm run service -- restart     # after changing code: npm run build first
npm run service -- uninstall
```

Also plug the Mac in and turn on **System Settings → Battery → Options → Prevent automatic sleeping
when the display is off**. `tailscale serve --bg` and `brew services` (Ollama) already survive restarts.

## Configuration

`~/.agent-relay/config.json` is created on first run (permissions `600`):

| Key | Default | Meaning |
| --- | --- | --- |
| `port` | `8765` | Server port (loopback only) |
| `token` | random | Bearer token. Rotate with `npm run pair -- --rotate` |
| `defaultWorkdir` | `~` | Folder new sessions start in |
| `allowedWorkdirs` | `[~]` | Sessions can only run inside these folders. **Narrow this**, e.g. `["~/Code"]` |
| `agents` | Claude + Local | Agent profiles (see below) |
| `delegation` | `claude-code` → `local` | Which profile may delegate, to which worker, and how long one tool call waits (`waitSeconds`) |

### Agent profiles

Each entry in `agents` is one way to run Claude Code, shown as a choice under **New session**:

```jsonc
{
  "id": "local",                       // stored with sessions; don't rename once used
  "label": "Local · gpt-oss:20b",
  "command": "claude",
  "model": "gpt-oss:20b",              // --model
  "permissionMode": "acceptEdits",     // default | acceptEdits | plan
  "disallowedTools": ["Bash", "WebFetch", "WebSearch"],
  "env": { "ANTHROPIC_BASE_URL": "http://localhost:11434", "ANTHROPIC_AUTH_TOKEN": "ollama", "ANTHROPIC_API_KEY": "" },
  "ollamaUrl": "http://localhost:11434" // availability check: Ollama up + model pulled
}
```

To switch local models, change `model` and `label` (and `ollama pull` it). The `env` only applies to that
profile's sessions, so `claude` in your Terminal keeps using Anthropic.

Sessions are saved in `~/.agent-relay/sessions/` and resume (`claude --resume`) after a restart.

## Delegating to a local model

Tick **Delegate routine work to Local** when starting a Claude session. Claude then gets three
tools from the relay (over MCP, pre-approved): `delegate_to_local`, `check_worker`, `cancel_worker`.

1. Claude decides a task is routine, writes a self-contained brief and calls `delegate_to_local`.
2. The relay starts a **worker session** on the local profile in the same folder. It can read and
   edit files but not run commands. You can open it from the card or the session list (indented).
3. Tool calls wait at most `waitSeconds`, then say "still running", so Claude polls with
   `check_worker`. No MCP timeout can cut a slow local model off.
4. Claude gets the worker's file changes and summary, reviews them, runs the tests itself, and
   fixes small issues or sends feedback to the same worker (`worker_id`).

The chat header shows tokens used by Claude vs. the local model for the session and its workers.
When the policy delegates too much or too little, edit `delegationPolicy()` in
`packages/server/src/delegation/policy.ts`.

Each orchestrator session gets its own MCP URL (`/mcp/<session id>`) and secret. The main pairing
token doesn't work there, and the MCP secret doesn't work on `/api`.

## Development

```bash
npm run dev          # server (tsx watch) + Vite on http://localhost:5173
npm test             # unit tests in every package
npm run typecheck
```

In dev, open `http://localhost:5173/#token=<token from config.json>`.

### Trying the v2 relay (work in progress)

The v2 relay runs on its own and doesn't touch v1. Start it, pair the Mac's
daemon with it, and give it a job: Claude plans it, you approve the plan, the
local model implements it task by task, Claude reviews it, and the work waits
on a branch for you to merge. (Or run the daemon with `--fake` to try the flow
in seconds without any agents.)

```bash
npm run relay:dev                     # http://127.0.0.1:8080, data in packages/relay/.relay-data/
T=$(cat packages/relay/.relay-data/dev-token)
curl -H "Authorization: Bearer $T" -H 'content-type: application/json' \
     -d '{"name":"demo","path":"~/Projects/demo"}' http://127.0.0.1:8080/api/projects
curl -H "Authorization: Bearer $T" -H 'content-type: application/json' \
     -d '{"projectId":"<id from above>","prompt":"Add a README"}' http://127.0.0.1:8080/api/jobs
curl -N -H "Authorization: Bearer $T" http://127.0.0.1:8080/api/events     # live event stream
```

**The phone app.** Build it once and the relay serves it at its own address
(the same PWA as v1: it sees it's talking to the v2 relay and shows the v2
screens). Open http://127.0.0.1:8080, paste the dev token (or sign in with
GitHub, below), and you can start jobs, review and edit plans, allow or deny
tool requests, copy the merge command, and pair or revoke Macs.

```bash
npm run build -w @relay/web           # once, and after changing the web app
npm run relay:dev                     # restart the relay so it picks up the build
# Working on the screens instead? Hot reload, proxied to the relay:
RELAY_PORT=8080 npm run dev -w @relay/web    # http://localhost:5173
```

In another terminal, connect the daemon once, then run it. `connect` makes the
machine's key pair, shows a code and opens the app; you check the code and tap
**Allow** (or enter the code in the **Macs** tab on your phone):

```bash
npm run daemon -- connect http://127.0.0.1:8080          # key pair + device id in ~/.agent-relay/daemon.json (0600)
npm run daemon -- run                                      # real agents (needs Claude Code signed in, Ollama with gpt-oss:20b)
npm run daemon -- run --fake                               # pretend steps; RELAY_FAKE_STEP_MS sets how long one takes
```

No browser on that machine (over SSH, say)? Use `--no-browser` and enter the
code on your phone, or pair with a one-time code from the Macs tab instead:
`npm run daemon -- pair <relay-url> <code>`. Connecting or pairing again keeps
your settings in `daemon.json`; only the identity changes.

A job's project must be a git repository with at least one commit, in
`~/Projects` (change with `allowedWorkdirs` in `~/.agent-relay/daemon.json`).
Each step runs in its own git worktree under `~/.agent-relay/worktrees`, so
your checkout is never touched; implement steps commit to the job's branch
(`relay/…`). What agents may do is decided on the Mac (`packages/daemon/src/policy.ts`):
planning reads only, implementing edits files only, reviewing reads and may run
test commands (`reviewCommands` in daemon.json).

**Choosing agents.** When the daemon connects it tells the relay which agents
it found (Claude Code; the local model if Ollama has it). Tap the machine in
the **Macs** tab to pick who plans, implements and reviews, and the model for
each, or turn the local model off to use commercial models only. The New job
sheet shows those choices and lets you change them for one job. Whichever agent
you pick, the role's rules above still apply. To switch an agent off on the
machine itself, so the relay can't use it, add to `~/.agent-relay/daemon.json`:

```json
"agents": { "local": { "enabled": false } }
```

**Chats.** The **Chats** tab talks to one agent on one machine with no project
and no tools: for quick questions, or to check that an agent works. Pick the
machine, the agent and the model, then type. The reply streams in as it's
written, and each message continues the agent's own conversation. The agent runs
in an empty folder of its own (`~/.agent-relay/chats/<chat>`) with every tool
removed and your MCP servers not loaded, so it can't read or change your files.
One reply runs at a time per machine. If the machine disconnects mid-reply, the
reply fails with what it had written so far and a **Send again** button.
`npm run daemon -- run --fake` answers chats with an echo, no agent needed.

**Your sign-ins.** The **Account** tab lists every browser signed in to the
relay. Sign out any of them, or everywhere at once. If another browser signs in
or starts a job, the app shows **"Not you?"** at the top until you confirm it
was you.

**The machine's key.** On a Mac, `connect` and `pair` keep the machine's private
key in the macOS Keychain rather than in `daemon.json`. An older install can move
its key across with `npm run daemon -- keychain` (and back with `--undo`); then
restart the daemon. `--no-keychain` keeps it in the file.

From the same screen you can **Disconnect** a machine for a while (it stays
paired and takes no work; **Reconnect** brings it back within about 30 seconds),
**Revoke** it for good, and **Delete** a revoked one. A project belongs to the
machine you add it on; only that machine runs its jobs.

#### Local model

Claude Code sends long built-in instructions with every request. If the local
model's context is smaller than that, your actual task is cut off and the model
answers something random (a story, "how can I help?"). Give the model a large
context that doesn't depend on environment variables, and tell Claude Code its size:

```bash
printf 'FROM gpt-oss:20b\nPARAMETER num_ctx 65536\n' > /tmp/Modelfile
ollama create gpt-oss:20b-64k -f /tmp/Modelfile
```

Then in `~/.agent-relay/config.json`, give the `local` profile
`"model": "gpt-oss:20b-64k"` and add `"CLAUDE_CODE_MAX_CONTEXT_TOKENS": "65536"`
to its `env`. `npm run daemon -- check` asks the model to say PONG through
Claude Code, exactly as steps do; the daemon also runs this check when it
starts. Every step's conversation (prompt, tool calls, permission decisions,
replies) is saved in `~/.agent-relay/logs/<job>/`, and an implement step that
changes no files counts as a failed attempt rather than going to review.

By default a job stops after planning so you can check the plan:

```bash
curl -H "Authorization: Bearer $T" http://127.0.0.1:8080/api/jobs/<id>            # state "plan_review", plan.tasks
curl -X POST -H "Authorization: Bearer $T" -H 'content-type: application/json' -d '{}' \
     http://127.0.0.1:8080/api/jobs/<id>/plan/approve                               # or send {"tasks":[…]} with your edits
curl -X POST -H "Authorization: Bearer $T" -H 'content-type: application/json' \
     -d '{"feedback":"Use SQLite, not files"}' http://127.0.0.1:8080/api/jobs/<id>/plan/changes
```

When an agent wants to do something the Mac's rules don't settle (a command
that isn't on the review list, say), the job pauses in `needs_approval` and
the request shows up in `GET /api/jobs/:id` under `approvals`. Answer it with
`POST /api/jobs/:id/approvals/<approval id>` and `{"decision":"allow"}` or
`{"decision":"deny","message":"use npm run test:unit instead"}`. Nobody
answering for 30 minutes counts as a denial. Things the rules forbid outright
(reading or editing outside the project, edits while planning or reviewing)
are never asked about. If Claude's usage limit is reached, the step waits
until the limit resets (`notBefore` on the step) and tries again, without
using up one of its 3 attempts.

Create the job with `"autopilot": true` to skip that stop. When the job is
`done`, its `mergeCommand` (in `GET /api/jobs/:id`) is the one line that merges
the branch into what you have checked out and deletes it.

The daemon dials out (the Mac opens no ports), signs the relay's challenge with
its Ed25519 key, and keeps its leases alive with heartbeats. Kill it mid-step
and the step is handed out again once its lease runs out; reconnect within the
lease and it carries on. Without a daemon, the dev endpoints let you play its
part with curl.

| Endpoint | What it does |
| --- | --- |
| `GET /healthz` | Health check (no token) |
| `GET/POST /api/projects` | List / add projects (a folder on the Mac) |
| `GET /api/jobs?state=`, `POST /api/jobs` | List / create jobs; a new job is queued with its plan step |
| `GET /api/jobs/:id`, `POST /api/jobs/:id/cancel` | One job with its steps, usage and (when done) merge command / cancel it |
| `POST /api/jobs/:id/plan/approve`, `POST /api/jobs/:id/plan/changes` | Approve the plan (optionally edited) / send it back with feedback |
| `GET /api/events` | Server-Sent Events; resume with `?after=<seq>` or `Last-Event-ID`; `?after=now` skips the backlog |
| `POST /api/devices/pairing-codes`, `POST /api/devices/pair` | One-time code (10 minutes); the daemon trades it for a device id (no token needed) |
| `POST /api/devices/connect`, `POST /api/devices/connect/poll` | A machine asks to connect and shows a code; it collects its device id with signed polls (no token needed) |
| `POST /api/devices/connect/lookup`, `GET /api/devices/connect-requests`, `POST /api/devices/connect/:id/approve\|deny` | Find a waiting machine by its code, list waiting machines, allow or deny one |
| `GET /api/devices`, `POST /api/devices/:id/revoke` | Paired machines (online, their agents, role settings) / revoke one (disconnects it) |
| `PUT /api/devices/:id/settings` | Who plans, implements and reviews on that machine, and whether the local model is used |
| `POST /api/devices/:id/disconnect\|reconnect`, `DELETE /api/devices/:id` | Disconnect a machine for a while or bring it back / delete a revoked one |
| `POST /api/jobs/:id/approvals/:approvalId` | Allow or deny an agent's tool request |
| `GET /auth/github`, `POST /auth/logout`, `GET /api/me` | Sign in with GitHub (allowed accounts only) / sign out / who you are |
| `GET /auth/config` | Which ways to sign in are on (for the sign-in page) |
| `GET /api/sessions`, `DELETE /api/sessions/:id`, `POST /api/sessions/sign-out-everywhere` | Your sign-ins / end one / end all (`{"keepThis": true}` keeps this one) |
| `GET /api/security/notices` | Sign-ins and jobs from other browsers in the last 7 days |
| `GET /` and other pages | The phone app, when `packages/web/dist` is built (`RELAY_WEB_DIST` to point elsewhere) |
| `GET /daemon` (WebSocket) | Where daemons connect: challenge, signed hello, then steps, heartbeats and acks |
| `POST /api/dev/claim`, `/api/dev/steps/:id/start\|succeed\|fail`, `/api/dev/expire` | Act as a daemon (only with `RELAY_DEV_ENDPOINTS=1`, which `relay:dev` sets) |

**Signing in.** Scripts use the dev token (a bearer token). Browsers sign in
with GitHub: create an OAuth app (GitHub → Settings → Developer settings →
OAuth Apps; callback URL `<PUBLIC_URL>/auth/github/callback`) and start the
relay with these set:

| Variable | Meaning |
| --- | --- |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | From the OAuth app |
| `ALLOWED_GITHUB_IDS` | Comma-separated numeric GitHub user ids that may sign in (`gh api user --jq .id`) |
| `PUBLIC_URL` | Where the relay is reached, e.g. `https://agent-relay.fly.dev` (callback, secure cookies, CSRF check) |
| `RELAY_DEV_TOKEN` | The bearer token. Locally it's made for you; with `NODE_ENV=production` there is none unless you set it |
| `TRUST_PROXY=1` | Behind Fly's proxy, so rate limits see real client addresses |

Signed-in browsers get an httpOnly session cookie (30 days; the database
stores only its hash). Writes with that cookie must come from the relay's own
page. Pairing and sign-in are rate-limited.

Results must quote the `attempt` from the claim; once a lease expires and the
step is handed out again, the old attempt's results are rejected with 409.

## Hosting the v2 relay (Fly.io)

The relay runs as one always-on machine in San Jose (`sjc`, one of the regions
Fly keeps after its 2027 consolidation), with its SQLite database on a volume
that Fly snapshots daily (kept 14 days). Your phone and the Mac's daemon both
reach it over HTTPS, so v2 needs no Tailscale. A 256 MB machine plus a 1 GB
volume comes to about $2.50 a month at Fly's prices, which fits the Free plan's
$5 of monthly usage (it needs a card on file). Stay on the Free plan, not
Developer: Developer bills all usage. If a month goes over $5, Fly moves the
account to Developer and bills the whole month. Everything below runs on the Mac; `<app>` is the
name you pick, and the relay ends up at `https://<app>.fly.dev`.

**1. Create the app and its volume** (once):

```bash
brew install flyctl && fly auth login
fly apps create <app>                       # the name must be free on Fly
fly volumes create relay_data -a <app> -r sjc -s 1 --snapshot-retention 14 --yes
```

**2. GitHub sign-in.** Create an OAuth app (GitHub → Settings → Developer
settings → OAuth Apps → New): homepage `https://<app>.fly.dev`, callback
`https://<app>.fly.dev/auth/github/callback`. Generate a client secret and copy
it, then set the relay's settings (the secret goes from the clipboard straight
to Fly, never into your shell history):

```bash
fly secrets set -a <app> \
  GITHUB_CLIENT_ID=<client id> \
  GITHUB_CLIENT_SECRET="$(pbpaste)" \
  ALLOWED_GITHUB_IDS="$(gh api user --jq .id)" \
  PUBLIC_URL=https://<app>.fly.dev
```

There's no dev token in production (set `RELAY_DEV_TOKEN` too if you want one
for curl).

**3. First deploy**, by hand. Fly builds the image on its own builders, so you
don't need Docker:

```bash
fly deploy -a <app> --remote-only
curl https://<app>.fly.dev/healthz          # {"ok":true,"daemonProtocol":1}
```

**4. Connect the Mac.** Open `https://<app>.fly.dev` on your phone, sign in
with GitHub and add it to the Home Screen. Then on the Mac:

```bash
npm run daemon -- connect https://<app>.fly.dev
```

It shows a code and opens the relay in the Mac's browser (sign in there too, or
enter the code in the **Macs** tab on your phone). Check the code matches, tap
**Allow**, and the Mac offers to start the background service. Without the
service, start it by hand with `npm run daemon -- run`.

To keep the daemon running without a Terminal window (it starts at login,
reconnects after sleep and restarts if it crashes), install it as a background
service instead of `-- run`:

```bash
npm run daemon:service -- install                # or: install --keep-awake
npm run daemon:service -- status
npm run daemon:service -- logs                   # follow ~/.agent-relay/daemon.log
npm run daemon:service -- restart                # after pulling changes
npm run daemon:service -- uninstall
```

`--keep-awake` stops the Mac from idle-sleeping while the daemon runs (closing
the lid still sleeps it). The service never gets `ANTHROPIC_API_KEY`, so Claude
steps always use your plan. If you revoke the Mac on the relay, the service
stops instead of retrying; run `connect` again (it offers to restart the service).

### Releasing

CI (`.github/workflows/ci.yml`) runs on every push and pull request:
typecheck, tests, build, and a gitleaks scan of the whole history. Releases
come from tags (`.github/workflows/release.yml`): the same checks, then a pause
for your approval, then `fly deploy`, a `/healthz` check, and a GitHub Release
with generated notes. Set it up once:

```bash
# A deploy token that can touch only this app, piped straight into GitHub (never printed)
fly tokens create deploy -a <app> -x 8760h | gh secret set FLY_API_TOKEN
gh variable set FLY_APP --body <app>

# "production" environment: deploys wait for your approval; only v* tags (and main, for rollbacks) may deploy
gh api -X PUT 'repos/{owner}/{repo}/environments/production' --input - <<EOF
{"reviewers":[{"type":"User","id":$(gh api user --jq .id)}],
 "deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}
EOF
gh api -X POST 'repos/{owner}/{repo}/environments/production/deployment-branch-policies' -f name='v*' -f type=tag
gh api -X POST 'repos/{owner}/{repo}/environments/production/deployment-branch-policies' -f name=main -f type=branch

# Protect main from force-pushes and deletion
gh api -X POST 'repos/{owner}/{repo}/rulesets' --input - <<'EOF'
{"name":"main","target":"branch","enforcement":"active",
 "conditions":{"ref_name":{"include":["~DEFAULT_BRANCH"],"exclude":[]}},
 "rules":[{"type":"non_fast_forward"},{"type":"deletion"}]}
EOF
```

Then each release is:

```bash
git tag v0.1.0 && git push origin v0.1.0
# Actions -> Release -> Review deployments -> Approve
```

**Rolling back:** Actions → Release → Run workflow, with the previous tag. It
redeploys that tag (checks still run first). The token expires after a year;
make a new one with the same command.

**Backups:** Fly's daily snapshots (`fly volumes snapshots list <volume id>`)
can be restored into a new volume. The relay keeps only job history; your
code and branches stay on the Mac.

## Architecture

```
packages/
  protocol/   Shared TypeScript types: sessions, transcript items, events, API bodies
              (v1), plus zod schemas for the v2 relay ⇄ daemon protocol (`@relay/protocol/v2`)
  agents/     Agent backends: runs Claude Code on Claude or a local Ollama model and
              turns its output into events. Shared by the server and the v2 daemon
  server/     v1 Fastify server on the Mac: auth, sessions, delegation, SSE
  web/        React + Vite PWA
  relay/      v2 cloud relay (work in progress): SQLite store and migrations, the job
              state machine (src/orchestrator/machine.ts), REST API, event stream, and
              the daemon hub (src/hub/DaemonHub.ts: pairing, leases, heartbeats)
  daemon/     v2 Mac daemon (work in progress): dials out to the relay, runs job steps
              with real agents in git worktrees (src/runners/agent.ts), enforces what
              they may do (src/policy.ts), resends unacknowledged results
```

v2 moves orchestration to a small cloud server while all agent work stays on the
Mac. It is being built in milestones; v1 keeps working unchanged until v2 is
deployed.

**Principle: the server owns all state.** Clients render `SessionSummary` and
`TranscriptItem`s, ask for changes through REST, and receive every change as an
idempotent upsert on one SSE stream. Any number of devices stay in sync, and a
reconnecting client just refetches.

### Server (`packages/server/src`)

| Path | Role |
| --- | --- |
| `backends/registry.ts` | Builds one backend per configured agent profile (backends live in `packages/agents`) |
| `delegation/` | `DelegationService` (worker sessions, results, cards) and `policy.ts` (tool names + the instructions appended to Claude's system prompt) |
| `http/routes/mcp.ts` | Minimal MCP server (Streamable HTTP, JSON responses) exposing the delegation tools |
| `sessions/Session.ts` | One conversation: turns backend events into transcript items + status; restarts the agent with `--resume` when needed |
| `sessions/SessionManager.ts` | Create/list/delete, workdir allow-list, debounced persistence, broadcasting |
| `sessions/SessionStore.ts` | Persistence interface (JSON files by default) |
| `http/` | Routes, bearer-token auth (constant-time), SSE |

**REST API** (all need `Authorization: Bearer <token>`):

```
GET    /api/info | /api/backends | /api/sessions | /api/sessions/:id
POST   /api/sessions                      { backend, workdir?, title?, prompt? }
POST   /api/sessions/:id/messages         { text }
POST   /api/sessions/:id/approvals/:item  { decision: "allow" | "deny", message? }   409 if no longer pending
POST   /api/sessions/:id/interrupt | /stop
DELETE /api/sessions/:id
GET    /api/events                         SSE: session.upsert | session.removed | item.upsert
```

### Agents (`packages/agents/src`)

| Path | Role |
| --- | --- |
| `types.ts` | The `AgentBackend` contract: instructions in, `BackendEvent`s out |
| `profile.ts` | `AgentProfile` and the default Claude and local profiles |
| `claude/` | Runs `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio` for each profile. `translator.ts` is the pure protocol mapping (unit tested); `ollama.ts` checks local models; `usageProbe.ts` reads plan limits |
| `mock/` | Fake agent for UI work and tests |

### Web (`packages/web/src`)

| Path | Role |
| --- | --- |
| `api/client.ts`, `api/eventStream.ts` | Typed REST client; fetch-based SSE with reconnect (also on tab wake) |
| `state/reducer.ts` | Pure reducer mirroring server state (unit tested) |
| `state/RelayProvider.tsx`, `state/hooks.ts` | Context + `useSessions`, `useSession`, `useSelectedSession` |
| `components/chat/items/` | **One renderer per transcript item kind**, registered in `items/index.ts` |
| `components/chat/ApprovalCard.tsx` | Pending approvals, pinned above the composer |
| `components/chat/ToolInputPreview.tsx` | Readable previews for Bash, Edit (diff), Write, else JSON |
| `styles/global.css` | Design tokens (light + dark); components use CSS modules |
| `main.tsx` | Asks `/healthz` which server it's on: the v2 relay gets `v2/`, v1 the screens above |
| `v2/state.ts` | v2 jobs, steps and approvals as idempotent upserts (unit tested) |
| `v2/api.ts`, `v2/events.ts`, `v2/store.tsx` | Relay client (cookie or dev token), live events with resume, routing by `?job=` / `?view=` |
| `v2/screens/` | Sign-in, job list, new job, job detail (plan review, approvals, steps, merge), Macs |

## Extending it

**Add an agent (Codex, Copilot CLI, a local model).** Create `backends/<name>/` with
a class implementing `AgentBackend`, emit `BackendEvent`s, register it in
`backends/registry.ts`. The UI picks it up from `/api/backends` automatically.

**Add a new kind of transcript item** (e.g. a plan, an image, a question with choices):
1. Add the type to the `TranscriptItem` union in `packages/protocol`.
2. Emit it from `Session.ts`.
3. Add a renderer in `web/src/components/chat/items/` and register it in `items/index.ts`.
   TypeScript errors until all three are done.

**Ideas for next steps**
- Show a real `git diff` per delegation round, with one-tap revert
- Push notifications for approvals (Web Push; works for home-screen web apps on iOS 16.4+)
- "Always allow this command in this session" scopes
- Answering Claude's `AskUserQuestion` prompts (currently refused)
- Image/file attachments, a real diff viewer, session search
- A native iOS client: it can reuse the exact same API

## Security notes

- Anyone with the token can run commands on your Mac. Treat the pairing link like a password; rotate it if a device is lost.
- The token travels in the URL **fragment** (`#token=`), which browsers never send to servers or log.
- Approvals are never retried automatically; an answer to a stale request gets a 409.
- Agent output is rendered as Markdown with remote images disabled and links opened with `noopener`.
- Don't route work you're not allowed to put on a personal machine through this.
- The hosted v2 relay never reaches into your Mac: the daemon dials out, signs in with its own key, and decides on the Mac what agents may do. Only the GitHub accounts in `ALLOWED_GITHUB_IDS` can sign in; a revoked Mac is disconnected at once.
- The container runs the relay as an unprivileged user; the deploy token in GitHub can manage only the relay's Fly app.
