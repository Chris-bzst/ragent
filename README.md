# Ragent

Your remote agent in the digital world. Ragent gives you a full web terminal connected to Claude Code CLI running inside a Docker container — accessible from any browser, on any device.

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/4Sz1He?referralCode=_dSteA&utm_medium=integration&utm_source=template&utm_campaign=generic)

## Quick Start

```bash
git clone https://github.com/Chris-bzst/ragent.git
cd ragent
cp .env.example .env
docker compose up --build
```

Open http://localhost:3001 in your browser and log in to Claude there.

## How It Works

```
Browser (xterm.js) <--> WebSocket <--> PTY <--> Claude Code CLI
```

The backend creates a pseudo terminal (PTY) connected to Claude Code, and streams the terminal data to your browser via WebSocket. You get the exact same experience as running Claude Code locally.

## Configuration

Set these in your `.env` file:

| Variable | Required | Description |
|----------|----------|-------------|
| `CLAUDE_API_KEY` | No | Your Anthropic API key. If not set, run `claude` in the terminal and log in via OAuth |
| `CLAUDE_BASE_URL` | No | Custom API endpoint (proxy, regional) |
| `AUTH_USERNAME` | No | HTTP Basic Auth username (also guards the terminal WebSocket) |
| `AUTH_PASSWORD` | No | HTTP Basic Auth password |
| `ALLOWED_ORIGINS` | No | Comma-separated origins allowed to open WebSockets. Default: same-origin only; `*` disables the check |
| `TMUX_SESSION_NAME` | No | Enable shared terminal across browser tabs |

## Your Colleague

One colleague maintains all your repositories. Its name and persona (`/workspace/.ragent/colleague.json`, editable in the web view's **Memory** page) go into every turn; replies are signed `🤖 Ragent[name]` (or `🤖 Ragent`).

- **Memory of you** — `/workspace/.ragent/memory.md`: your preferences, how you work, your environment across projects. Given to the colleague in every conversation. It only *proposes* facts (a ` ```ragent-remember ` block; the reply says what it asked); you accept (reworded if you like) or drop them in the web view's Memory page or with `ragent memory`, and edit the memory there too. The colleague only ever gets the version you confirmed: if the file is changed outside Ragent (by hand — or by an agent, which runs as the same OS user), the change is flagged and ignored until you adopt it (`ragent memory adopt`, or the Memory page) or undo it, and nothing is written over it meanwhile. (The confirmed version is kept beside the files so this holds across restarts; it is not a hard boundary — a process running as the same OS user could rewrite both — running agents as a separate OS user would be.) Facts it asks to remember are quoted only in the web view, never on GitHub.
- **Project notes** — one file per repository (`/workspace/agents/<owner>/<repo>/notes.md`): build quirks, conventions, pitfalls. Given to the colleague whenever it works on that project; it updates them with a ` ```ragent-notes ` block, and only the server writes the file.

Register projects in `/workspace/agents/agents.json` — registration enables cross-repo requests (below), the boot reconciliation sweep, and starting web conversations there; `persona` holds instructions for that project:

```json
{
  "you/frontend": { "persona": "Keep the public API stable." },
  "you/backend":  {}
}
```

Each registered project also gets:

- **Own-repo autonomy** — each agent owns the full git workflow for its repository: it commits, pushes, and resolves conflicts itself (its worktree's remote is authenticated). Cross-repo discipline is structural — a job's worktree contains only its own repo — plus an explicit prompt contract; server secrets (webhook secret, basic-auth) never enter the agent's env. This model assumes the instance manages **your own private repos with trusted issue authors**; if a repo goes public, move that repo to its own fine-grained per-repo token.
- **Cross-repo requests** — an agent never touches a peer repo. It emits a ` ```ragent-request {"repo", "title", "body"} ` block; the server opens a labeled issue in the target repo, waking that repo's agent, and reports the outcome back on the origin issue. Delegation chains carry `ragent-meta` origin/depth metadata and stop at `RAGENT_MAX_DEPTH` (default 3).

**Team — colleagues who stay online** (new; will replace the parts below once it has proven itself): the start page. The lead is there from the start: a Claude Code process that stays up, in a home directory of its own (`/workspace/team/<id>/`), with `git` and `gh` logged in. They look at what you have and come to you first; tell them what you are after, with a screenshot or a file if that says it better. They do it, follow the PR through CI and reviews, merge it and tell you the result; approvals are the lead's, not yours. You can write while they work, and stop them. Sub-agents, reminders, memory and talking to each other are Claude Code's own. A colleague is a directory: `CLAUDE.md` says who they are and what they are responsible for, `member.json` has their `name`, the `repos` whose GitHub events they get, and `paused`; creating one brings a colleague online, removing it lets them go. The lead does that for you: "bring in someone to review code". Once Claude is logged in, their first act is to bring in a caretaker, who looks after the instance itself (one round a day). Give the lead a name by telling them. The page is just the two of you: when the lead has nothing to say, only they are there; when they do, it comes in beside them, and goes when you answer. "Let me reach you" turns on notifications in that browser, so their words find you with the page closed (needs HTTPS; on an iPhone, add the page to the Home Screen first). The other colleagues reach you through the lead. (`RAGENT_TEAM=0` switches the team off; the terminal is at `/terminal`.)

**Logging in to Claude** is needed once, by you, and always comes first: press *Log in to Claude* on the page (kept on the volume, over redeploys), or give `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) when deploying. A login on the page takes the place of that token. An API key (`CLAUDE_API_KEY`) is only a stopgap: while nobody is logged in, the lead answers on it, asks you to log in and starts nothing; the others wait. After the login the key is not used any more. Without a subscription, `RAGENT_USE_API_KEY=1` makes the key the account for everything (as does `CLAUDE_BASE_URL`, an endpoint of your own).

Ragent only provides the place: it keeps them online (same conversation after a crash or redeploy; messages not dealt with are handed in again), passes on your messages and GitHub events, shows what they say and do, and stops the team for the day at `RAGENT_DAILY_BUDGET_USD` (default 50, `0` for no limit; as the CLI reports costs). GitHub events need the repository's webhook to send `issues`, `issue_comment`, `pull_request`, `pull_request_review`, `pull_request_review_comment` and `check_suite`. A repository listed in someone's `repos` is theirs alone; the older parts below keep the ones they already work on until then. That the lead looks before anything is merged is an instruction, not a lock: protect your main branch on GitHub if you need one, best with a separate GitHub account for the team (`RAGENT_GITHUB_LOGIN`). Design: `docs/design/team.md`.

**Chat — tell it what you need**: `/conversations.html` (**Chat** in the terminal header, behind the same basic auth) is a chat with your colleague. Say anything — "add rate limiting to you/api", "why is CI red on you/web#12?", "what are you working on?" — and it decides what to do: it answers questions itself and puts **workers** on real work. You never manage sessions. (It answers from the repositories' cache clones when it can.) Under the hood the colleague you chat with is the **orchestrator**, one resumable Claude Code session (`/workspace/.ragent/orchestrator/`) that every signal reaches first; it directs workers with `ragent worker start [owner/repo] "task" | send | ls | log | stop`, which only it can use (a random per-boot token in its environment), and only on repositories Ragent already works on — new ones you onboard from the terminal (a soft limit, like the rest of the same-OS-user model: the token sits in the cache clones' remotes). It asks you before directing workers more than `RAGENT_ORCH_MAX_ACTIONS` (default 30) times since you last wrote. Each worker is a conversation (below), on a repository — commits go to `ragent/w-<id>` and a PR — or, for work that is not about one, in a scratch directory of its own. Every worker result or failure comes back to the orchestrator, which tells you what matters and keeps the rest to itself; workers started from GitHub keep replying there and report to it as well. Its own turns are short and never wait for a worker slot, so you can always reach it. If Claude Code is not logged in, the chat says so (log in by running `claude` in the terminal); nothing it was told meanwhile is lost. See `docs/design/orchestrator.md`.

**Conversations** (workers): every piece of work is a persistent conversation (`/workspace/.ragent/conversations/`), not a one-shot job. A labeled issue opens one; each `/ragent <message>` on the issue — or on the PR it produced — and each Probe report continues the same conversation, resuming the same Claude Code session, so the agent never starts from scratch. In every turn the agent decides whether to answer, ask a clarifying question, or change code; commits land on the conversation's branch (`ragent/issue-<N>`), which the server pushes and opens a PR for. The agent reacts 👀 as soon as a message arrives. Conversations survive restarts: a turn cut off by a redeploy runs again on boot, and uncommitted work is kept between turns.

**Desks**: turns run on reusable working copies, a pool per repo (`/workspace/.ragent/desks/`). Between conversations a desk is reset to a clean checkout but keeps files git ignores, so installed dependencies and build caches are reused. A conversation's commits and uncommitted edits are saved when its turn ends — even a failed one — and restored the next time it gets a desk.

**Dependencies**: desks keep what an agent installs (files git ignores) for later work, so dependencies are installed once and reinstalled only when the lockfile changes. How a project installs and tests is something the colleague learns and keeps in that project's notes — nothing is added to your repository for it.

**Work notes, status, wake-ups**: each conversation has the agent's own work notes (plan, progress, decisions), given to it every turn, so long work survives context limits and new sessions. The agent says where the work stands — working, waiting (for whom and what), done, abandoned — and can ask to be woken later (`wake: 1d`); when the time comes, a timer message starts a turn (kept across restarts; at most 10 wake-ups in a row without anyone else speaking). The web view and `ragent ls` show all of it.

**Workers in the web view**: beside the chat, the web view lists every worker with its status, its messages and — live, while a turn runs — what it is doing (files read, commands run); the chat shows the orchestrator's live activity the same way. You can also write to a worker directly; replies to messages written in the web view stay in the web view (commits still go to a branch and a PR).

**Taking over**: from the instance's terminal, step into a conversation's working copy and hand it back:

```bash
ragent ls                                   # conversations, their status
ragent take you/repo#12                     # check it out for you; prints the path; the agent waits
ragent release you/repo#12 "now add tests"  # pushes your commits, keeps your edits, wakes the agent
```

Turns for the same repo run one at a time; different repos (and scratch workers) run in parallel up to `RAGENT_CONCURRENCY`. The orchestrator's turns do not count against it.

Everything Ragent manages lives under `/workspace/.ragent/`: `config.json`, `conversations/`, `orchestrator/`, `scratch/`, `desks/`, and `repos/` (a cache clone per repo, which also holds each conversation's saved commits and edits). Instances that predate this layout are migrated on boot.

**Configuration**: the GitHub token and webhook secret come from env vars (`RAGENT_GITHUB_TOKEN`, `GITHUB_WEBHOOK_SECRET`) or, as a fallback, from `/workspace/.ragent/config.json` (`{ "github_token", "webhook_secret" }`) — the file is read lazily, so it can be edited from the instance's own terminal without a restart, and the webhook secret is auto-generated there on first boot. Everything else (labels, webhooks, the registry) can be set up conversationally from the web terminal's Claude session (see `ORCHESTRATOR.md`, seeded into `/workspace`) — tell it to "onboard owner/repo" and it creates the label, the webhook, and the registry entry.

Tuning env: `RAGENT_ISSUE_LABEL` (default `agent`), `RAGENT_MAX_DEPTH` (default 3), `RAGENT_CONCURRENCY` (default 1), `RAGENT_GIT_AUTHOR_NAME` / `RAGENT_GIT_AUTHOR_EMAIL`. Probe (the acceptance agent) posts its findings to `/api/probe` (also served at its historical path `/api/dispatch`), signed with `RAGENT_PROBE_SECRET`. The older `DISPATCH_*` / `PROBE_DISPATCH_SECRET` names are still read.

## Features

- **Web Terminal** - Full terminal in your browser via xterm.js
- **Mobile Support** - Virtual keyboard toolbar, touch scrolling
- **Shared Sessions** - tmux-backed sessions persist across disconnections
- **Multi-Window** - Create, rename, switch tmux windows from the UI
- **Split Panes** - Horizontal and vertical splits
- **Dev Server Preview** - Auto-detects running dev servers and shows preview in split view
- **Authentication** - Optional HTTP Basic Auth for cloud deployment
- **Persistent Storage** - `/workspace` volume keeps your files across restarts

## Cloud Deployment

### One-Click Deploy to Railway

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/4Sz1He?referralCode=_dSteA&utm_medium=integration&utm_source=template&utm_campaign=generic)

### Docker

Works on any platform that supports Docker:

```bash
docker run -p 3001:3001 \
  -e CLAUDE_API_KEY=your_key \
  -e AUTH_USERNAME=admin \
  -e AUTH_PASSWORD=your_password \
  -v ragent_workspace:/workspace \
  ragent
```

For persistent storage, mount a volume to `/workspace`.

## Tech Stack

- **Backend**: Node.js, Express, node-pty, WebSocket
- **Frontend**: xterm.js, vanilla JavaScript
- **Container**: Docker

## License

MIT
