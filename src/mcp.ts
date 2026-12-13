/**
 * Traceline MCP server (stdio, newline-delimited JSON-RPC). Lets Claude Code / Codex ask which agent
 * session and prompt wrote a line, a file's agent history, and search past prompts.
 *
 * Installed by the extension to <globalStorage>/mcp/traceline-mcp.js next to a state.json it keeps
 * updated (license window, archive folder). Runs in the agent's project folder (process.cwd()).
 */
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { attribute, isLocked, timeAgo, FREE_DAYS } from './blame';
import { date, LOCKED_NOTE, promptSummary } from './format';
import type { Edit } from './parse';
import { AGENT_NAME, defaultRoots, HistoryStore, isInside, LogRoots } from './store';

interface State {
  proUntil?: number;
  archiveDir?: string;
  roots?: LogRoots;
}

function readState(): State {
  try {
    return JSON.parse(readFileSync(path.join(__dirname, 'state.json'), 'utf8')) as State;
  } catch {
    return {};
  }
}

const initial = readState();
const store = new HistoryStore(initial.roots ?? defaultRoots(), initial.archiveDir);
const cwd = process.cwd();
const isPro = (): boolean => Date.now() < (readState().proUntil ?? 0);

async function load(file?: string): Promise<void> {
  const dirs = [cwd];
  if (file && !isInside(file, cwd)) dirs.push(path.dirname(file));
  await store.refresh(dirs);
}

const abs = (f: string): string => path.resolve(cwd, f);
const rel = (f: string): string => (isInside(f, cwd) ? path.relative(cwd, f) : f);

function describeEdit(e: Edit, pro: boolean, maxPatchLines = 60): string {
  const head = `${AGENT_NAME[e.agent]} · ${date(e.timestamp)} (${timeAgo(e.timestamp)}) · ${e.kind} ${rel(e.file)} (+${e.added.length} −${e.removed})`;
  if (isLocked(e.timestamp, pro)) return `${head}\n${LOCKED_NOTE}`;
  const p = store.promptFor(e);
  const s = store.session(e.agent, e.sessionId);
  const patch = e.patch.split('\n');
  return [
    head,
    s?.title ? `Session: ${s.title} (${e.agent}:${e.sessionId})` : `Session: ${e.agent}:${e.sessionId}`,
    p ? `Prompt:\n${p.text}` : 'Prompt: (not recorded)',
    `Diff:\n${patch.slice(0, maxPatchLines).join('\n')}${patch.length > maxPatchLines ? `\n… (${patch.length - maxPatchLines} more lines)` : ''}`,
  ].join('\n');
}

const TOOLS = [
  {
    name: 'why_line',
    description:
      'Explain why code was written: for a line (or range) of a file, returns which coding-agent session (Claude Code or Codex) wrote it, the user prompt that asked for it, when, and the diff. Lines changed by hand after the agent wrote them are reported as not agent-written.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'File path, absolute or relative to the project folder.' },
        line: { type: 'integer', minimum: 1, description: 'First line (1-based).' },
        end_line: { type: 'integer', minimum: 1, description: 'Last line (1-based, inclusive). Defaults to `line`.' },
      },
      required: ['file', 'line'],
    },
  },
  {
    name: 'file_history',
    description: 'List the coding-agent edits (Claude Code and Codex) made to a file, newest first, each with the prompt that caused it.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'File path, absolute or relative to the project folder.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
      },
      required: ['file'],
    },
  },
  {
    name: 'search_prompts',
    description:
      "Search the user's past prompts to Claude Code and Codex in this project (all words must match, case-insensitive), newest first, with the files each prompt changed. Use it to find earlier decisions and requirements.",
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to search for. Empty lists the latest prompts.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
      },
      required: ['query'],
    },
  },
];

export async function callTool(name: string, args: Record<string, unknown>): Promise<string> {
  const pro = isPro();
  const lockedNote = (n: number) => (n ? `\n\n${n} older result${n === 1 ? '' : 's'} hidden: the free version covers the last ${FREE_DAYS} days (Traceline Pro unlocks full history).` : '');
  if (name === 'why_line') {
    const file = abs(String(args.file ?? ''));
    await load(file);
    let lines: string[];
    try {
      lines = readFileSync(file, 'utf8').split(/\r?\n/);
    } catch {
      return `Cannot read ${file}.`;
    }
    const from = Math.max(1, Number(args.line) || 1);
    const to = Math.min(lines.length, Math.max(from, Number(args.end_line) || from));
    const owners = attribute(lines, store.editsForFile(file));
    const groups = new Map<Edit, number[]>();
    const human: number[] = [];
    for (let i = from; i <= to; i++) {
      const e = owners[i - 1];
      if (e) groups.set(e, [...(groups.get(e) ?? []), i]);
      else if (lines[i - 1].trim()) human.push(i);
    }
    if (!groups.size) return `No agent wrote ${rel(file)}:${from}${to > from ? `-${to}` : ''} — written by hand, changed after the agent wrote it, or from a session Traceline has no record of.`;
    const parts = [...groups].map(([e, ls]) => `Lines ${ranges(ls)}:\n${describeEdit(e, pro)}`);
    if (human.length) parts.push(`Lines ${ranges(human)}: not agent-written (or changed since).`);
    return parts.join('\n\n---\n\n');
  }
  if (name === 'file_history') {
    const file = abs(String(args.file ?? ''));
    await load(file);
    const all = store.editsForFile(file).slice().reverse();
    if (!all.length) return `No Claude Code or Codex edits recorded for ${rel(file)}.`;
    const limit = Math.min(50, Number(args.limit) || 10);
    const open = all.filter(e => !isLocked(e.timestamp, pro));
    return open.slice(0, limit).map(e => describeEdit(e, pro, 25)).join('\n\n---\n\n') + lockedNote(all.length - open.length);
  }
  if (name === 'search_prompts') {
    await load();
    const all = store.searchPrompts(String(args.query ?? ''));
    if (!all.length) return 'No matching prompts.';
    const limit = Math.min(50, Number(args.limit) || 10);
    const open = all.filter(p => !isLocked(p.timestamp, pro));
    return open.slice(0, limit).map(p => promptSummary(store, p, cwd)).join('\n\n---\n\n') + lockedNote(all.length - open.length);
  }
  throw new Error(`Unknown tool: ${name}`);
}

function ranges(ns: number[]): string {
  const out: string[] = [];
  for (let i = 0; i < ns.length; i++) {
    let j = i;
    while (j + 1 < ns.length && ns[j + 1] === ns[j] + 1) j++;
    out.push(i === j ? `${ns[i]}` : `${ns[i]}-${ns[j]}`);
    i = j;
  }
  return out.join(', ');
}

interface RpcRequest {
  jsonrpc: '2.0';
  id?: number | string;
  method: string;
  params?: Record<string, any>;
}

async function handle(req: RpcRequest): Promise<unknown> {
  switch (req.method) {
    case 'initialize':
      return {
        protocolVersion: req.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'traceline', version: '0.1.0' },
        instructions:
          'Traceline knows which Claude Code / Codex session and user prompt wrote each line of this project. Use why_line before changing code whose purpose is unclear, and search_prompts to recall earlier requirements.',
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS };
    case 'tools/call':
      try {
        const text = await callTool(String(req.params?.name), req.params?.arguments ?? {});
        return { content: [{ type: 'text', text }] };
      } catch (err) {
        return { content: [{ type: 'text', text: String((err as Error).message ?? err) }], isError: true };
      }
    default:
      throw Object.assign(new Error(`Method not found: ${req.method}`), { code: -32601 });
  }
}

function send(msg: unknown): void {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

if (require.main === module) {
  const rl = createInterface({ input: process.stdin });
  rl.on('line', line => {
    if (!line.trim()) return;
    let req: RpcRequest;
    try {
      req = JSON.parse(line);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    if (req.id === undefined) return; // notification
    handle(req).then(
      result => send({ jsonrpc: '2.0', id: req.id, result }),
      (err: Error & { code?: number }) => send({ jsonrpc: '2.0', id: req.id, error: { code: err.code ?? -32603, message: err.message } }),
    );
  });
}
