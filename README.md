# Traceline — AI Blame & Claude Code / Codex History

**Know which lines your coding agent wrote — and why.** Traceline reads the session logs that **Claude Code** and **Codex** already keep on your machine and connects every line they wrote to the prompt that asked for it.

![Traceline: AI blame in the editor, agent sessions in the sidebar](https://raw.githubusercontent.com/kfirs97/traceline/main/media/screenshot.png)

> **Try it free:** every Pro feature is unlocked for your first 7 days. No signup.

## Features

- **✦ Inline AI blame** — put the cursor on a line and see who wrote it: `✦ Claude Code, 48 min ago · "coupons should be case-insensitive"`. Hover for the full prompt, the session, and the diff.
- **Why was this line written?** — right-click any line → see the exact change and prompt that produced it.
- **Claude Code & Codex history** — every session for this workspace in the sidebar: prompts, the files each prompt changed (+/− lines), and a readable transcript.
- **Search your prompts** — find "that thing I asked Claude last week" across Claude Code and Codex sessions, and jump to the files it changed.
- **File history** — every agent edit to the current file, newest first, each with its prompt.
- **% AI-written** — the status bar shows how much of the current file was written by an agent and not changed since. Click to highlight those lines.
- **Your agent can ask too (MCP)** — one command connects Claude Code or Codex to Traceline's MCP server with three tools: `why_line`, `file_history` and `search_prompts`. Your agent can check *why* code exists before changing it, and recall earlier requirements.
- **History that outlives Claude's cleanup** — Claude Code deletes session logs after 30 days by default. Traceline keeps its own compact record of prompts and edits, so blame still works months later.

### How the blame works

Traceline matches the content of each line in your file against the lines an agent added in its recorded edits. Lines keep their attribution when code moves around; a line you retyped or changed by hand is no longer attributed to the agent. Short generic lines (`}`, `return x;`) only count next to other lines from the same edit.

Traceline sees the edits agents make with their file-editing tools. Changes an agent makes by running shell commands (`sed`, scripts, code generators) aren't recorded in its logs, so they show as not agent-written.

## Free and Pro

| | Free | Pro |
|---|---|---|
| Inline blame, hover, "why was this line written" | last 7 days | full history |
| Sessions sidebar, prompt search, file history | last 7 days | full history |
| History kept after Claude Code deletes old logs | — | ✓ |
| MCP tools for your agent | last 7 days | full history |

**Pro is a one-time $9** — [get it here](https://dealership6.gumroad.com/l/branchline-pro). The same license also unlocks Pro in all Branchline extensions (Branchline Git Graph, TODO Lens, Snapline, Docline, Doxline).

## Connect your agent (MCP)

Run **Traceline: Let Claude Code / Codex Query This History (MCP)** from the Command Palette (or the plug icon in the Traceline view) and pick your agent. It runs one of:

```sh
claude mcp add --scope user traceline -- node <path>/traceline-mcp.js
codex mcp add traceline -- node <path>/traceline-mcp.js
```

Then ask your agent things like *"why does applyCoupon round to cents? check the history"*.

## Privacy

Everything stays on your machine. Traceline only **reads** local log files (`~/.claude/projects`, `~/.codex/sessions`) and never sends code, prompts or history anywhere. The only network request is verifying a Pro license key with Gumroad.

## Settings

| Setting | Default | |
|---|---|---|
| `traceline.currentLineBlame` | `true` | Show the agent and prompt at the end of the current line |
| `traceline.statusBar` | `true` | Show the % of AI-written lines in the status bar |
| `traceline.claudeProjectsDir` | | Custom Claude Code projects folder (default `$CLAUDE_CONFIG_DIR/projects` or `~/.claude/projects`) |
| `traceline.codexSessionsDir` | | Custom Codex sessions folder (default `$CODEX_HOME/sessions` or `~/.codex/sessions`) |

## Supported agents

- **Claude Code** — CLI, VS Code extension and desktop app (Edit / Write / MultiEdit)
- **Codex** — CLI, IDE extension and desktop app (file changes and `apply_patch`)

Want another agent (Cursor, Copilot agent mode, Gemini CLI, OpenCode…)? [Open an issue](https://github.com/kfirs97/traceline/issues).
