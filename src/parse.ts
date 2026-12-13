/**
 * Parsers for coding-agent session logs. Kept free of the vscode API so they can be unit tested
 * and reused by the MCP server.
 *
 * Claude Code: ~/.claude/projects/<encoded cwd>/<session>.jsonl (+ <session>/subagents/*.jsonl)
 * Codex:       ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
 *
 * Parsers are incremental: logs are append-only, so new lines can be fed to the same parser later.
 */
import * as path from 'node:path';

export type Agent = 'claude' | 'codex';

export interface Prompt {
  /** Unique within the agent (Claude promptId / Codex turn id). */
  id: string;
  agent: Agent;
  sessionId: string;
  text: string;
  timestamp: number;
  cwd?: string;
  branch?: string;
}

export interface Edit {
  agent: Agent;
  sessionId: string;
  promptId?: string;
  timestamp: number;
  /** Absolute path of the edited file. */
  file: string;
  kind: 'create' | 'update' | 'delete';
  /** Lines the edit added (without the leading '+'). */
  added: string[];
  removed: number;
  /** Unified-diff hunks (with @@ headers) for display. */
  patch: string;
  /** Recovered from an apply_patch call rather than a recorded file change (may duplicate one). */
  fromPatch?: boolean;
}

export interface ParseResult {
  prompts: Prompt[];
  edits: Edit[];
  /** sessionId → title (Claude ai-title/custom-title). */
  titles: Map<string, string>;
}

export function emptyResult(): ParseResult {
  return { prompts: [], edits: [], titles: new Map() };
}

export interface LogParser {
  /** Feeds complete JSONL lines; returns what they added. */
  feed(lines: string[]): ParseResult;
}

const ts = (v: unknown): number => {
  const n = typeof v === 'string' ? Date.parse(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : 0;
};

/** Human prompt text, or undefined for system/tool/command messages. */
export function cleanPrompt(text: string): string | undefined {
  const t = text.trim();
  if (!t || t.startsWith('<') || t.startsWith('Caveat:') || t.startsWith('[Request interrupted')) return undefined;
  return t;
}

function textOf(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const c of content) {
    if (!c || typeof c !== 'object') continue;
    const o = c as { type?: string; text?: string };
    if (o.type === 'tool_result') return undefined;
    if (o.type === 'text' && typeof o.text === 'string' && cleanPrompt(o.text)) parts.push(o.text);
  }
  return parts.length ? parts.join('\n') : undefined;
}

interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

function hunksToPatch(hunks: Hunk[]): string {
  return hunks.map(h => `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n${h.lines.join('\n')}`).join('\n');
}

function splitContent(content: string): string[] {
  const lines = content.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function fromDiffLines(lines: string[]): { added: string[]; removed: number } {
  const added: string[] = [];
  let removed = 0;
  for (const l of lines) {
    if (l.startsWith('+') && !l.startsWith('+++')) added.push(l.slice(1));
    else if (l.startsWith('-') && !l.startsWith('---')) removed++;
  }
  return { added, removed };
}

export class ClaudeParser implements LogParser {
  feed(lines: string[]): ParseResult {
    const out = emptyResult();
    for (const line of lines) {
      // Cheap pre-filter: most lines are assistant messages, attachments and snapshots we don't need.
      const isEdit = line.includes('"structuredPatch"');
      const isUser = !isEdit && line.includes('"type":"user"') && !line.includes('"toolUseResult"');
      const isTitle = line.includes('"type":"ai-title"') || line.includes('"type":"custom-title"');
      if (!isEdit && !isUser && !isTitle) continue;
      let d: Record<string, any>;
      try {
        d = JSON.parse(line);
      } catch {
        continue;
      }
      const sessionId = String(d.sessionId ?? '');
      if (isTitle) {
        const title = d.customTitle ?? d.aiTitle;
        if (sessionId && typeof title === 'string') out.titles.set(sessionId, title);
        continue;
      }
      if (isUser) {
        if (d.type !== 'user' || d.isMeta || d.isSidechain || !d.promptId) continue;
        const text = textOf(d.message?.content);
        const clean = text && cleanPrompt(text);
        if (!clean) continue;
        out.prompts.push({ id: d.promptId, agent: 'claude', sessionId, text: clean, timestamp: ts(d.timestamp), cwd: d.cwd, branch: d.gitBranch });
        continue;
      }
      const r = d.toolUseResult;
      if (!r || typeof r !== 'object' || typeof r.filePath !== 'string') continue;
      const hunks: Hunk[] = Array.isArray(r.structuredPatch) ? r.structuredPatch : [];
      const base = { agent: 'claude' as const, sessionId, promptId: d.promptId ?? undefined, timestamp: ts(d.timestamp), file: path.resolve(r.filePath) };
      if (r.type === 'create' && typeof r.content === 'string' && hunks.length === 0) {
        const added = splitContent(r.content);
        out.edits.push({ ...base, kind: 'create', added, removed: 0, patch: `@@ -0,0 +1,${added.length} @@\n${added.map(l => '+' + l).join('\n')}` });
        continue;
      }
      if (!hunks.length) continue;
      const { added, removed } = fromDiffLines(hunks.flatMap(h => h.lines ?? []));
      out.edits.push({ ...base, kind: r.type === 'create' ? 'create' : 'update', added, removed, patch: hunksToPatch(hunks) });
    }
    return out;
  }
}

/** Parses Codex `apply_patch` envelopes (older Codex versions record edits only this way). */
export function parseApplyPatch(input: string, cwd: string): { file: string; kind: Edit['kind']; added: string[]; removed: number; patch: string }[] {
  const files: { file: string; kind: Edit['kind']; lines: string[] }[] = [];
  let cur: { file: string; kind: Edit['kind']; lines: string[] } | undefined;
  for (const line of input.split(/\r?\n/)) {
    const m = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (m) {
      cur = { file: path.resolve(cwd, m[2].trim()), kind: m[1] === 'Add' ? 'create' : m[1] === 'Delete' ? 'delete' : 'update', lines: [] };
      files.push(cur);
      continue;
    }
    const mv = /^\*\*\* Move to: (.+)$/.exec(line);
    if (mv && cur) {
      cur.file = path.resolve(cwd, mv[1].trim());
      continue;
    }
    if (line.startsWith('*** ')) continue;
    if (cur) cur.lines.push(line);
  }
  return files.map(f => ({ file: f.file, kind: f.kind, ...fromDiffLines(f.lines), patch: f.lines.join('\n') }));
}

export class CodexParser implements LogParser {
  private sessionId = '';
  private cwd = '';
  private promptId: string | undefined;
  private sawFileChange = false;

  feed(lines: string[]): ParseResult {
    const out = emptyResult();
    for (const line of lines) {
      if (
        !line.includes('"session_meta"') &&
        !line.includes('"turn_context"') &&
        !line.includes('"UserMessage"') &&
        !line.includes('"user_message"') &&
        !line.includes('"FileChange"') &&
        !line.includes('apply_patch') &&
        !line.includes('*** Begin Patch')
      ) {
        continue;
      }
      let d: Record<string, any>;
      try {
        d = JSON.parse(line);
      } catch {
        continue;
      }
      const p = d.payload ?? {};
      const time = ts(d.timestamp);
      if (d.type === 'session_meta') {
        this.sessionId = String(p.id ?? p.session_id ?? '');
        if (typeof p.cwd === 'string') this.cwd = p.cwd;
        continue;
      }
      if (d.type === 'turn_context') {
        if (typeof p.cwd === 'string') this.cwd = p.cwd;
        continue;
      }
      if (d.type === 'event_msg' && p.type === 'item_completed' && p.item?.type === 'UserMessage') {
        const text = textOf(p.item.content);
        const clean = text && cleanPrompt(text);
        const id = String(p.turn_id ?? p.item.id ?? '');
        if (clean && id) {
          this.promptId = id;
          out.prompts.push({ id, agent: 'codex', sessionId: this.sessionId || String(p.thread_id ?? ''), text: clean, timestamp: time, cwd: this.cwd || undefined });
        }
        continue;
      }
      if (d.type === 'event_msg' && p.type === 'user_message' && typeof p.message === 'string') {
        // Older Codex: no turn ids; the prompt is identified by its timestamp.
        const clean = cleanPrompt(p.message);
        if (clean) {
          this.promptId = `${this.sessionId}@${time}`;
          out.prompts.push({ id: this.promptId, agent: 'codex', sessionId: this.sessionId, text: clean, timestamp: time, cwd: this.cwd || undefined });
        }
        continue;
      }
      if (d.type === 'event_msg' && p.type === 'item_completed' && p.item?.type === 'FileChange') {
        this.sawFileChange = true;
        const promptId = p.turn_id ? String(p.turn_id) : this.promptId;
        const sessionId = this.sessionId || String(p.thread_id ?? '');
        for (const [file, ch] of Object.entries<any>(p.item.changes ?? {})) {
          const abs = path.resolve(this.cwd || '/', file);
          if (ch?.type === 'add' && typeof ch.content === 'string') {
            const added = splitContent(ch.content);
            out.edits.push({ agent: 'codex', sessionId, promptId, timestamp: time, file: abs, kind: 'create', added, removed: 0, patch: `@@ -0,0 +1,${added.length} @@\n${added.map(l => '+' + l).join('\n')}` });
          } else if (ch?.type === 'update' && typeof ch.unified_diff === 'string') {
            const lines = ch.unified_diff.split(/\r?\n/);
            const target = typeof ch.move_path === 'string' && ch.move_path ? path.resolve(this.cwd || '/', ch.move_path) : abs;
            out.edits.push({ agent: 'codex', sessionId, promptId, timestamp: time, file: target, kind: 'update', ...fromDiffLines(lines), patch: ch.unified_diff });
          } else if (ch?.type === 'delete') {
            out.edits.push({ agent: 'codex', sessionId, promptId, timestamp: time, file: abs, kind: 'delete', added: [], removed: 0, patch: '' });
          }
        }
        continue;
      }
      if (!this.sawFileChange && d.type === 'response_item') {
        const input = typeof p.input === 'string' ? p.input : typeof p.arguments === 'string' ? p.arguments : '';
        let patchText = input;
        if (input.startsWith('{')) {
          try {
            const a = JSON.parse(input);
            patchText = typeof a.input === 'string' ? a.input : Array.isArray(a.command) ? a.command.join('\n') : '';
          } catch {
            patchText = '';
          }
        }
        if (patchText.includes('*** Begin Patch')) {
          for (const f of parseApplyPatch(patchText, this.cwd || '/')) {
            out.edits.push({ agent: 'codex', sessionId: this.sessionId, promptId: this.promptId, timestamp: time, ...f, fromPatch: true });
          }
        }
      }
    }
    return out;
  }
}

export function mergeInto(target: ParseResult, add: ParseResult): void {
  target.prompts.push(...add.prompts);
  target.edits.push(...add.edits);
  for (const [k, v] of add.titles) target.titles.set(k, v);
}
