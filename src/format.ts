/** Text rendering shared by the extension and the MCP server. Pure, no vscode API. */
import * as path from 'node:path';
import { isLocked, timeAgo, FREE_DAYS } from './blame';
import type { Edit, Prompt } from './parse';
import { AGENT_NAME, HistoryStore, Session } from './store';

export const LOCKED_NOTE = `Older than ${FREE_DAYS} days — full history needs Traceline Pro.`;

export const date = (t: number): string => new Date(t).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

export const firstLine = (s: string, max = 80): string => {
  const l = s.split('\n').find(x => x.trim()) ?? '';
  return l.length > max ? l.slice(0, max - 1) + '…' : l;
};

export function changeDocument(store: HistoryStore, e: Edit, root: string | undefined, pro: boolean): string {
  const rel = root ? path.relative(root, e.file) : e.file;
  const head = [`# ${AGENT_NAME[e.agent]} · ${date(e.timestamp)} (${timeAgo(e.timestamp)})`, `# ${e.kind === 'create' ? 'Created' : e.kind === 'delete' ? 'Deleted' : 'Edited'} ${rel}`];
  if (isLocked(e.timestamp, pro)) return [...head, `# ${LOCKED_NOTE}`, ''].join('\n');
  const p = store.promptFor(e);
  const s = store.session(e.agent, e.sessionId);
  if (s?.title) head.push(`# Session: ${s.title}`);
  if (p) head.push('#', '# Prompt:', ...p.text.split('\n').slice(0, 40).map(l => `#   ${l}`));
  return [...head, '', `--- a/${rel}`, `+++ b/${rel}`, e.patch, ''].join('\n');
}

export function sessionDocument(store: HistoryStore, s: Session, root: string | undefined, pro: boolean): string {
  const out = [`# ${s.title}`, '', `**${AGENT_NAME[s.agent]}** · ${date(s.start)} → ${date(s.end)}${s.cwd ? ` · \`${s.cwd}\`` : ''}`, ''];
  if (isLocked(s.end, pro)) return [...out, `> ${LOCKED_NOTE}`, ''].join('\n');
  const orphan = s.edits.filter(e => !store.promptFor(e));
  for (const p of s.prompts) {
    out.push(`## ${date(p.timestamp)}`, '', ...p.text.split('\n').map(l => `> ${l}`), '');
    const edits = store.editsForPrompt(p);
    if (edits.length) out.push(...summarizeFiles(edits, root).map(l => `- ${l}`), '');
  }
  if (orphan.length) out.push('## Other changes', '', ...summarizeFiles(orphan, root).map(l => `- ${l}`), '');
  return out.join('\n');
}

/** "path/to/file.ts (+12 −3)" per file, in first-touched order. */
export function summarizeFiles(edits: Edit[], root: string | undefined): string[] {
  const m = new Map<string, { a: number; r: number; created: boolean }>();
  for (const e of edits) {
    const k = root ? path.relative(root, e.file) : e.file;
    const v = m.get(k) ?? { a: 0, r: 0, created: false };
    v.a += e.added.length;
    v.r += e.removed;
    v.created ||= e.kind === 'create';
    m.set(k, v);
  }
  return [...m].map(([f, v]) => `${f} (${v.created ? 'new, ' : ''}+${v.a} −${v.r})`);
}

export function promptSummary(store: HistoryStore, p: Prompt, root: string | undefined): string {
  const files = summarizeFiles(store.editsForPrompt(p), root);
  return `${AGENT_NAME[p.agent]} · ${date(p.timestamp)}\n${p.text}${files.length ? `\nChanged: ${files.join(', ')}` : ''}`;
}
