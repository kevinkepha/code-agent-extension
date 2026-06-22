# Code Agent (OpenAI) — VS Code Extension

A VS Code extension with a chat panel backed by OpenAI: a **planner agent** breaks
your request into steps, a **coder agent** executes them one at a time with file
read/edit/run tools, streaming its reasoning live. Anything that touches disk or
runs a command pauses for your explicit **Approve / Skip** — nothing happens
silently.

## Architecture

```
src/
├── extension.ts            # activation, registers webview + commands
├── openaiClient.ts          # shared OpenAI client + settings
├── agents/
│   ├── types.ts              # shared types (EditProposal, CommandProposal, ...)
│   ├── plannerAgent.ts        # breaks a request into 1-4 steps (no tools, fast)
│   └── coderAgent.ts          # streaming, tool-using executor for one step
├── tools/
│   ├── fileTools.ts            # list_files / read_file (read-only)
│   ├── editTools.ts            # diff preview + apply via WorkspaceEdit
│   └── commandTools.ts         # runs an approved shell command, with a timeout
├── security/
│   └── guard.ts                 # path containment, hard command blocklist, sensitivity flags
└── webview/
    └── chatViewProvider.ts       # orchestrator: drives planner -> coder, awaits approvals, streams to UI
media/
├── main.js                   # webview front-end (streamed bubbles, plan/step display)
└── main.css
```

## How a request flows

1. **Planner agent** reads your message + workspace context and returns up to 4
   short steps (or zero, if it's just a question — then the coder agent answers
   directly).
2. For each step, the **coder agent** runs, streaming its reasoning token-by-token
   into the chat. It can freely call `list_files` / `read_file` to look around the
   workspace — those are read-only and need no approval.
3. When it wants to **change a file**, it calls `propose_edit`. You get a native
   VS Code diff view plus an Approve/Skip bar in the chat. Nothing is written
   until you click Approve.
4. When it wants to **run something** (e.g. re-run a script to check the edit
   worked), it calls `run_command`. Same gate: you see the exact command and a
   one-line reason before it runs.
5. After your decision, the result is fed back to the model so it can react —
   summarize test output, try a different fix, or move to the next step.

## What the agent can do now

- Use symbol-aware lookups and renames instead of guessing from whole-file text.
- Pull current Problems-panel diagnostics into the prompt and ask for focused verification.
- Rank workspace files by relevance instead of relying only on the active file and file tree.
- Persist conversation history and task checkpoints in VS Code workspace state.
- Retry planner/coder requests across fallback models when the primary model fails.
- Queue incoming jobs and cancel the active one from the chat UI.
- Use richer tool calls for diagnostics, semantic context, and symbol navigation.
- Stream structured activity updates so you can see background work while it happens.

## Enterprise Audit Data

The extension now emits structured audit events for governance, analytics, and compliance pipelines.

- Storage: `.code-agent/audit/YYYY-MM-DD.jsonl` in the workspace root.
- Format: one JSON object per line (NDJSON/JSONL).
- Core fields: `seq`, `ts`, `sessionId`, `jobId`, `eventType`, `actor`, `policy`, `data`.
- Replay ordering: deterministic by `seq` within each session.

Examples of captured events:
- request queueing/cancellation
- plan creation and context build metadata
- edit/command proposals and user approval outcomes
- policy matches for sensitive or blocked actions
- command execution results (exit code, timeout, output sizes)

Open logs from Command Palette:
- `Code Agent: Open Audit Logs Folder`

## The "sandbox" — what it actually is

There is **no OS-level sandbox** here (no container, no syscall filtering). What's
implemented in `security/guard.ts` instead:

- **Path containment.** Every file read, write, and command working directory is
  resolved through `resolveContainedUri()`, which refuses anything that resolves
  outside the single open workspace folder — no `../../` escapes, no absolute
  paths elsewhere on disk.
- **A hard command blocklist.** A short list of catastrophic patterns (`rm -rf /`,
  disk formatting, fork bombs, etc.) is refused even if you click Approve —
  checked once before showing the approval prompt and again right before exec,
  as defense in depth.
- **Sensitivity flags, not blocks.** Paths like `.ssh/`, `.env`, `.pem`/`.key`
  files, AWS/npm credentials, and commands like `sudo`, `git push --force`, or
  piping `curl` into `sh` get a `⚠` warning and red highlighting in the approval
  bar — you still decide, but you see the risk clearly before deciding.
- **Everything else still runs with your real user permissions.** An approved
  `npm install` or `python script.py` can do anything your own terminal could.
  Treat Approve the same way you'd treat typing the command yourself.

If you want actual process isolation later, the natural next step is running
`commandTools.ts`'s `exec` inside a container (e.g. Docker with no network and a
read-only mount except the workspace) instead of directly on the host — that's a
meaningfully bigger change than what's here now.

## Docker sandbox (Windows, macOS, Linux)

This repo includes:
- `Dockerfile.sandbox` for the image
- `setup.bat` for Windows + WSL workflows
- `setup.sh` for macOS/Linux native Docker workflows

The extension can execute approved commands in either mode:
- `wsl`: Windows host routing through WSL
- `native`: direct Docker CLI (macOS/Linux, or Windows if preferred)
- `auto`: picks `wsl` on Windows and `native` elsewhere

### Windows users (PowerShell + WSL)

From the repo root in PowerShell:

```bat
setup.bat
```

Or from Ubuntu WSL manually:

```bash
cd /mnt/c/Users/<you>/.../code-agent-extension
docker build -t code-agent-sandbox:latest -f Dockerfile.sandbox .
docker rm -f code-agent-sandbox 2>/dev/null || true
docker run -d --name code-agent-sandbox --hostname agent-sandbox -v "$PWD:/workspace" -w /workspace --network bridge --memory 4g --cpus 2 code-agent-sandbox:latest tail -f /dev/null
```

### macOS and Linux users

From the repo root:

```bash
chmod +x setup.sh
./setup.sh
```

Manual equivalent:

```bash
docker build -t code-agent-sandbox:latest -f Dockerfile.sandbox .
docker rm -f code-agent-sandbox 2>/dev/null || true
docker run -d --name code-agent-sandbox --hostname agent-sandbox -v "$PWD:/workspace" -w /workspace --network bridge --memory 4g --cpus 2 code-agent-sandbox:latest tail -f /dev/null
```

### Docker version compatibility (buildx vs legacy builder)

If `docker build` fails with missing buildx plugin metadata, use:

```bash
DOCKER_BUILDKIT=0 docker build -t code-agent-sandbox:latest -f Dockerfile.sandbox .
```

This uses the legacy builder for older installations.

### Extension settings for each OS

Windows + WSL:

```json
{
  "codeAgent.useDockerSandbox": true,
  "codeAgent.sandboxExecutionMode": "wsl",
  "codeAgent.sandboxContainerName": "code-agent-sandbox",
  "codeAgent.sandboxWorkspaceMount": "/workspace",
  "codeAgent.sandboxWslCommand": "wsl",
  "codeAgent.sandboxDockerCommand": "docker"
}
```

macOS/Linux native Docker:

```json
{
  "codeAgent.useDockerSandbox": true,
  "codeAgent.sandboxExecutionMode": "native",
  "codeAgent.sandboxContainerName": "code-agent-sandbox",
  "codeAgent.sandboxWorkspaceMount": "/workspace",
  "codeAgent.sandboxDockerCommand": "docker"
}
```

If you want one config that works across machines, set:

```json
{
  "codeAgent.useDockerSandbox": true,
  "codeAgent.sandboxExecutionMode": "auto"
}
```

## Setup

```bash
cd code-agent-extension
npm install
npm run compile
```

Set your API key as an environment variable before launching VS Code:

```bash
# macOS/Linux
export OPENAI_API_KEY=sk-...
# Windows cmd
set OPENAI_API_KEY=sk-...
# Windows PowerShell
$env:OPENAI_API_KEY="sk-..."
```

Or in VS Code settings.json (less preferred — avoid committing this file):

```json
{
  "codeAgent.openaiApiKey": "sk-...",
  "codeAgent.model": "gpt-4.1",
  "codeAgent.fallbackModels": "gpt-4.1-mini,gpt-4o-mini"
}
```

## Run it

1. Open this folder in VS Code (the one containing `package.json`).
2. Make sure `.vscode/launch.json` exists with an `extensionHost` config (see
   below if you don't have one yet).
3. Press `F5` to launch an Extension Development Host with the extension loaded.
4. In the new window, open a real project folder, then open the chat via
   `Ctrl+Shift+P` → **Code Agent: Open Chat**.

`.vscode/launch.json`:
```json
{
  "version": "0.2.0",
  "configurations": [
    {
      "name": "Run Extension",
      "type": "extensionHost",
      "request": "launch",
      "args": ["--extensionDevelopmentPath=${workspaceFolder}"],
      "outFiles": ["${workspaceFolder}/out/**/*.js"],
      "preLaunchTask": "npm: compile"
    }
  ]
}
```

## Known limitations (next steps if you keep going)

- **Single OpenAI account, single agent thread.** "Multi-agent" here means
  planner + coder as two distinct prompts/roles, not multiple independent agents
  running concurrently. True parallel agents on different files would need a
  task queue and per-file locking to avoid two agents racing on the same edit.
- **Whole-file replacement**, not true patches — fine for small/medium files,
  expensive in tokens for very large ones.
- **No conversation persistence** — history lives in memory for the life of the
  webview.
- **No OS sandbox**, as above — path containment and a blocklist, not isolation.
- **Sandbox only applies to commands.** File reads/edits still happen through VS Code APIs on the host workspace.
- **Default `gpt-4.1`** — change `codeAgent.model` to whatever you have access to.

