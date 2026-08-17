# Automation Superhero — AI Coding Agent Platform

Personal, local-first automation tool: point it at any repo on disk, chat with a
Claude-powered agent that can read the repo, draft a spec, propose/apply code
changes in any language, and remembers context per-project across sessions —
with a RAG layer over the codebase and guardrails so secrets never leave the
machine unredacted.

## Locked-in decisions

| Area | Decision | Why |
|---|---|---|
| Claude auth | **Subscription auth via Claude Agent SDK** (reuse existing Claude Pro/Max login, same mechanism as Claude Code CLI) | Single-user personal tool — no need for separate API-key billing. Revisit if this ever becomes multi-user/hosted (subscription auth isn't meant for multi-tenant backends). |
| Backend | **Node.js** (Express or Fastify) wrapping the Claude Agent SDK | Agent SDK already provides file read/write/edit tools, permission hooks, bash tool, and session resumption — avoids hand-rolling the agent loop. |
| Frontend | **Reflex** (Python, compiles to a real React frontend with proper component/state architecture) | Chosen over Streamlit (rerun-per-interaction model, weak for multi-pane live state) and NiceGUI (solid middle ground, but Reflex has the higher scalability ceiling) for a chat + file-tree + diff-viewer layout that needs real per-client state. |
| Data store | **Postgres + pgvector** for everything (relational: workspaces/chat/specs/changes, and vector: RAG embeddings) | One system instead of two (vs. SQLite + LanceDB/Chroma) — transactional consistency between chat history and retrieved chunks, simpler backups, and the natural substrate if this ever scales to multiple users. |
| Deployment model | **Single-user, local-first MVP** | Matches the actual use case (personal automation, local repo paths). Auth layer kept as a thin swappable interface (subscription auth today, API-key-per-tenant later) and Postgres chosen now specifically so a future multi-user pivot is an extension, not a rewrite. |
| Comms | REST (CRUD: workspaces/specs/history) + WebSocket/SSE (streaming tokens, live automation logs) | |

## Requirements this satisfies

1. Uses the Claude account (subscription auth via Agent SDK) as the agent's LLM.
2. Spec-generation mode: agent reads repo + prompt → produces a versioned `SPEC.md`/`spec.yaml` per workspace, editable before "approve → implement."
3. Takes a local folder path per workspace, indexes the repo, and applies changes only as reviewable git diffs/commits — never silent overwrites — driven by repo analysis, chat prompts, or the UI.
4. Language-agnostic (plain file I/O + LLM text). Sensitive-data protection via a secret-scan gate (regex + entropy checks) on anything indexed *and* anything included in a live prompt, plus hard-excluded paths (`.env*`, keys, `.gitignore` rules, configurable `.agentignore`).
5. RAG: AST-aware chunking where possible, pgvector storage, incremental re-index on file-watch changes, top-k retrieval assembled into agent context (not whole-repo dumps).
6. Reusable prompt templates per workspace (and global) to drive common change types.
7. Multiple workspaces, switchable by local path, each with fully separate persistent chat history, specs, embeddings, and templates.
8. QA/automation-engineer additions: diff-first workflow with git-backed rollback, sandboxed script/test execution, test-run gate before merge, lint gate, per-workspace audit log, per-workspace cost/usage tracking.

## Architecture at a glance

```
Reflex frontend  <-- REST + WebSocket/SSE -->  Node.js backend
                                                  |-- Claude Agent SDK (subscription auth)
                                                  |-- Workspace manager (local path -> repo index)
                                                  |-- Secret-scan gate (index-time + request-time)
                                                  |-- RAG pipeline (chunk -> embed -> pgvector)
                                                  |-- Git-backed diff/apply/rollback
                                                  |-- Sandboxed exec (tests/lint/scripts)
                                                  '-- Postgres (workspaces, chat, specs, changes, embeddings)
```

## Data model (Postgres)

- `workspaces` — id, name, local_path, created_at, ignore_rules
- `chat_messages` — id, workspace_id, role, content, created_at
- `specs` — id, workspace_id, version, content, status (draft/approved)
- `changes` — id, workspace_id, diff, status (proposed/applied/reverted), commit_sha
- `prompt_templates` — id, workspace_id (nullable = global), name, template
- `embeddings` (pgvector) — id, workspace_id, file_path, chunk_id, content, vector

## API surface (sketch)

```
POST   /workspaces                 create workspace {name, localPath}
GET    /workspaces                 list
GET    /workspaces/:id/index       trigger repo scan + embed
POST   /workspaces/:id/spec        generate/update spec from prompt
POST   /workspaces/:id/chat        send prompt (SSE/WS stream back)
GET    /workspaces/:id/history     chat + change history
POST   /workspaces/:id/changes/:changeId/approve   apply diff as commit
POST   /workspaces/:id/changes/:changeId/revert
GET    /workspaces/:id/templates
```

## Running it

Prerequisites installed already: Node 22, Python 3.12, Postgres 17 + pgvector
(via Homebrew, started as a service), and the `automation_superhero` database.

```bash
cd backend && npm install && npm run migrate && npm start   # http://127.0.0.1:8787
```

```bash
cd frontend && ../.venv/bin/reflex run                      # http://localhost:3000
```

### ⚠️ One-time login required before the agent can run

The Agent SDK authenticates by spawning the Claude Code CLI, which needs its own
login — the desktop app's session is not visible to it. Without this, every agent
turn fails with `Not logged in · Please run /login`.

```bash
npm install -g @anthropic-ai/claude-code
```

Then run `claude` once, use `/login`, and complete the browser sign-in. That
stores a credential the backend picks up automatically on the next turn. This is
an interactive sign-in — it has to be done by you, not by an agent.

(Alternative: set `ANTHROPIC_API_KEY` in `backend/.env` to switch to
pay-per-token API billing instead of the subscription.)

## Roadmap

**MVP — built**
- [x] Multi-workspace, local path input, Agent SDK chat with repo access
- [x] Diff-preview -> approve -> git commit flow (no auto-apply), plus reject and revert
- [x] Secret gate: path denylist + `.gitignore`/`.agentignore` blocking on the
      agent's own file tools, plus regex/entropy redaction of captured diffs
- [x] Postgres chat history + audit log + per-workspace agent session memory
- [x] Three-pane Reflex UI (workspaces / chat / diff review) over SSE

**V2**
- Multi-workspace switching + persistent memory per workspace
- Spec-generation mode
- RAG (chunk/embed/retrieve via pgvector)
- Prompt template library

**V3**
- Test-run gate, lint gate, audit log, cost tracking
- Rollback UI
- Prompt macros / saved automations you can re-trigger

## Layout

```
backend/            Node.js + Fastify + Claude Agent SDK
  src/services/     agent.js (SDK wrapper + permission gate), secrets.js, git.js
  src/routes/       workspaces.js, chat.js (SSE), changes.js
  src/db/           schema.sql, migrate.js, pool.js
frontend/           Reflex app
  superhero/        api.py (backend client), state.py, superhero.py (UI)
```

## Next session TODO

- [ ] Install the Claude Code CLI and `/login` (see above) — blocks all agent turns
- [ ] Verify an end-to-end agent turn: prompt -> edit -> diff -> approve -> commit
- [ ] Spec-generation mode (`POST /workspaces/:id/spec`)
- [ ] RAG indexing pipeline into the existing `embeddings` table
- [ ] Prompt template library (`prompt_templates` table exists, no routes yet)
- [ ] Test-run and lint gates before a diff is shown for review

## Testing

```bash
cd backend && npm test
```

The permission gate has its own suite ([backend/test/permission-gate.test.js](backend/test/permission-gate.test.js))
and it is deliberately tested **directly rather than by prompting**. During
bring-up the model repeatedly declined to read `.env` on its own judgment, which
looked exactly like the gate working — while the gate was in fact wide open to
`Bash`. Prompt-based verification of a security control produces false passes;
assert on the control itself.

## Known gaps

- **The Bash screen is a guardrail, not a sandbox.** It denies plainly-written
  attempts to reach a blocked path (`cat .env`, `python -c "open('.env')"`), but a
  determined command can obfuscate its way around it — shell variables, globs,
  base64, `find -exec`. Real containment needs the Bash tool running in a sandbox
  where the denied paths are genuinely unreadable.
- **Content-level redaction does not cover the agent's own reads.** A secret in an
  *allowed* file is still visible to the model when it reads that file. Closing
  that needs a PostToolUse hook that rewrites tool output.
- **A secret that enters a session stays in that session's memory.** Session
  resumption is what gives each workspace continuity, but it also means anything
  read before a policy fix persists in the transcript. After tightening a policy,
  clear `workspaces.agent_session_id` to start that workspace's memory fresh.
- **No execution sandbox.** The Bash tool runs against the host with the workspace
  as cwd. Move test/lint runs into a resource-capped subprocess before pointing
  this at anything untrusted, or running it unattended.
- Agent turns require a clean git working tree, so every edit in the diff is
  unambiguously the agent's. Build artifacts (`__pycache__`, `node_modules`, …)
  are excluded from that check, from proposed diffs, and from approval commits —
  an agent verifying its own work shouldn't dirty the tree or pollute a commit.
