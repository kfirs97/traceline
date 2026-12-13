/** Finds and incrementally indexes agent logs. Node-only (no vscode API): shared by the extension and the MCP server. */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Agent, ClaudeParser, CodexParser, Edit, emptyResult, LogParser, mergeInto, ParseResult, Prompt } from './parse';

export interface LogRoots {
  claude: string;
  codex: string;
}

export function defaultRoots(env: NodeJS.ProcessEnv = process.env): LogRoots {
  const home = os.homedir();
  return {
    claude: path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'projects'),
    codex: path.join(env.CODEX_HOME || path.join(home, '.codex'), 'sessions'),
  };
}

const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
export const normPath = (p: string): string => {
  const r = path.resolve(p);
  return caseInsensitive ? r.toLowerCase() : r;
};

/** Claude Code's project folder name for a cwd: every non-alphanumeric character becomes '-'. */
export const encodeProjectDir = (p: string): string => path.resolve(p).replace(/[^a-zA-Z0-9]/g, '-');

/** True when one path contains the other (a session started in a parent or child folder of the workspace). */
function related(a: string, b: string): boolean {
  const x = caseInsensitive ? a.toLowerCase() : a;
  const y = caseInsensitive ? b.toLowerCase() : b;
  return x === y || x.startsWith(y) || y.startsWith(x);
}

export function isInside(file: string, dir: string): boolean {
  const rel = path.relative(normPath(dir), normPath(file));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

interface Cached {
  size: number;
  mtimeMs: number;
  parser: LogParser;
  result: ParseResult;
  /** Byte offset just past the last complete line parsed. */
  offset: number;
  skip?: boolean;
  /** Loaded from the archive because the agent deleted the log. */
  archived?: boolean;
  /** Parsed since the last archive write. */
  dirty?: boolean;
  archivedAt?: number;
  agent: Agent;
}

interface ArchiveFile {
  v: 1;
  file: string;
  agent: Agent;
  prompts: Prompt[];
  edits: Edit[];
  titles: [string, string][];
}

/** How often an actively growing log is re-archived. */
const ARCHIVE_EVERY_MS = 5 * 60 * 1000;

export interface Session {
  id: string;
  agent: Agent;
  title: string;
  cwd?: string;
  start: number;
  end: number;
  prompts: Prompt[];
  edits: Edit[];
}

export const AGENT_NAME: Record<Agent, string> = { claude: 'Claude Code', codex: 'Codex' };

export class HistoryStore {
  private cache = new Map<string, Cached>();
  private byFile = new Map<string, Edit[]>();
  private prompts = new Map<string, Prompt>();
  private sessionMap = new Map<string, Session>();
  private dirs: string[] = [];

  private archiveLoaded = false;

  /**
   * @param archiveDir where parsed history is kept so it survives agents deleting old logs
   *   (Claude Code removes transcripts after 30 days by default). Omit to disable.
   */
  constructor(
    private readonly roots: LogRoots = defaultRoots(),
    private readonly archiveDir?: string,
  ) {}

  /** Re-reads new log data for sessions related to `workspaceDirs`. Returns true when anything changed. */
  async refresh(workspaceDirs: string[]): Promise<boolean> {
    const dirsChanged = workspaceDirs.join('\n') !== this.dirs.join('\n');
    this.dirs = workspaceDirs;
    if (dirsChanged) for (const [k, c] of [...this.cache]) if (c.skip) this.cache.delete(k);
    const files = [...(await this.claudeFiles()), ...(await this.codexFiles())];
    let changed = dirsChanged;
    const seen = new Set<string>();
    for (const f of files) {
      seen.add(f.file);
      if (await this.update(f.file, f.agent)) changed = true;
    }
    for (const [k, c] of [...this.cache]) {
      if (!seen.has(k) && !c.archived) {
        this.cache.delete(k);
        changed = true;
      }
    }
    if (!this.archiveLoaded) {
      this.archiveLoaded = true;
      if (await this.loadArchive(seen)) changed = true;
    }
    if (changed) this.rebuild();
    await this.writeArchive(false);
    return changed;
  }

  private archivePath(file: string): string {
    return path.join(this.archiveDir!, createHash('sha1').update(file).digest('hex').slice(0, 20) + '.json');
  }

  /** Loads archived history for logs that no longer exist. */
  private async loadArchive(live: Set<string>): Promise<boolean> {
    if (!this.archiveDir) return false;
    let names: string[];
    try {
      names = await fs.readdir(this.archiveDir);
    } catch {
      return false;
    }
    let added = false;
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      try {
        const a = JSON.parse(await fs.readFile(path.join(this.archiveDir, n), 'utf8')) as ArchiveFile;
        if (a.v !== 1 || live.has(a.file)) continue;
        const result: ParseResult = { prompts: a.prompts, edits: a.edits, titles: new Map(a.titles) };
        this.cache.set(a.file, { size: -1, mtimeMs: -1, offset: 0, parser: { feed: emptyResult }, result, archived: true, agent: a.agent });
        added = true;
      } catch {
        // A corrupt or foreign file: ignore.
      }
    }
    return added;
  }

  /** Writes changed history to the archive (an actively growing log at most every few minutes unless `force`). */
  async writeArchive(force: boolean): Promise<void> {
    if (!this.archiveDir) return;
    const now = Date.now();
    for (const [file, c] of this.cache) {
      if (!c.dirty || c.skip || c.archived) continue;
      if (!force && c.archivedAt && now - c.archivedAt < ARCHIVE_EVERY_MS) continue;
      if (!c.result.prompts.length && !c.result.edits.length) continue;
      const a: ArchiveFile = { v: 1, file, agent: c.agent, prompts: c.result.prompts, edits: c.result.edits, titles: [...c.result.titles] };
      try {
        await fs.mkdir(this.archiveDir, { recursive: true });
        const target = this.archivePath(file);
        await fs.writeFile(target + '.tmp', JSON.stringify(a));
        await fs.rename(target + '.tmp', target);
        c.dirty = false;
        c.archivedAt = now;
      } catch {
        // Disk full or read-only: history still works from the live logs.
      }
    }
  }

  private async claudeFiles(): Promise<{ file: string; agent: Agent }[]> {
    const enc = this.dirs.map(encodeProjectDir);
    let entries: string[];
    try {
      entries = await fs.readdir(this.roots.claude);
    } catch {
      return [];
    }
    const out: { file: string; agent: Agent }[] = [];
    for (const name of entries) {
      if (!enc.some(e => related(e, name))) continue;
      for (const f of await walk(path.join(this.roots.claude, name), 3)) out.push({ file: f, agent: 'claude' });
    }
    return out;
  }

  private async codexFiles(): Promise<{ file: string; agent: Agent }[]> {
    return (await walk(this.roots.codex, 4)).map(file => ({ file, agent: 'codex' as Agent }));
  }

  private async update(file: string, agent: Agent): Promise<boolean> {
    let st;
    try {
      st = await fs.stat(file);
    } catch {
      return false;
    }
    const old = this.cache.get(file);
    if (old && old.size === st.size && old.mtimeMs === st.mtimeMs) return false;
    if (old?.archived) this.cache.delete(file);
    if (old?.skip && st.size >= old.size) {
      old.size = st.size;
      old.mtimeMs = st.mtimeMs;
      return false;
    }
    const append = old && !old.skip && !old.archived && st.size >= old.offset;
    const entry: Cached = append
      ? old!
      : { size: 0, mtimeMs: 0, parser: agent === 'claude' ? new ClaudeParser() : new CodexParser(), result: emptyResult(), offset: 0, agent };
    if (!append && agent === 'codex' && !(await this.codexRelevant(file))) {
      this.cache.set(file, { ...entry, size: st.size, mtimeMs: st.mtimeMs, skip: true });
      return !!old;
    }
    const buf = await readBytes(file, entry.offset, st.size);
    const lastNl = buf.lastIndexOf(0x0a);
    if (lastNl >= 0) {
      mergeInto(entry.result, entry.parser.feed(buf.subarray(0, lastNl).toString('utf8').split('\n')));
      entry.offset += lastNl + 1;
    }
    entry.size = st.size;
    entry.mtimeMs = st.mtimeMs;
    entry.dirty = true;
    this.cache.set(file, entry);
    return true;
  }

  /** Codex keeps every project's sessions together: only parse those started in or around the workspace. */
  private async codexRelevant(file: string): Promise<boolean> {
    const head = (await readBytes(file, 0, 256 * 1024)).toString('utf8');
    const m = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(head);
    if (!m) return true;
    let cwd: string;
    try {
      cwd = JSON.parse(`"${m[1]}"`);
    } catch {
      return true;
    }
    return this.dirs.some(d => related(normPath(d), normPath(cwd)));
  }

  private rebuild(): void {
    const all = emptyResult();
    for (const c of this.cache.values()) if (!c.skip) mergeInto(all, c.result);

    // Resumed Claude sessions copy earlier history into a new file: de-duplicate.
    this.prompts.clear();
    for (const p of all.prompts) this.prompts.set(`${p.agent}:${p.id}`, p);
    const seenEdits = new Set<string>();
    const exact = new Set(all.edits.filter(e => !e.fromPatch).map(e => `${e.sessionId}|${e.file}`));
    const edits: Edit[] = [];
    for (const e of all.edits) {
      if (e.fromPatch && exact.has(`${e.sessionId}|${e.file}`)) continue;
      if (!this.dirs.some(d => isInside(e.file, d))) continue;
      const key = `${e.agent}|${e.timestamp}|${e.file}|${e.patch.length}`;
      if (seenEdits.has(key)) continue;
      seenEdits.add(key);
      edits.push(e);
    }
    edits.sort((a, b) => a.timestamp - b.timestamp);

    this.byFile.clear();
    for (const e of edits) {
      const k = normPath(e.file);
      const list = this.byFile.get(k);
      if (list) list.push(e);
      else this.byFile.set(k, [e]);
    }

    this.sessionMap.clear();
    const session = (agent: Agent, id: string, t: number): Session => {
      const key = `${agent}:${id}`;
      let s = this.sessionMap.get(key);
      if (!s) {
        s = { id, agent, title: all.titles.get(id) ?? '', start: t, end: t, prompts: [], edits: [] };
        this.sessionMap.set(key, s);
      }
      s.start = Math.min(s.start, t);
      s.end = Math.max(s.end, t);
      return s;
    };
    for (const p of [...this.prompts.values()].sort((a, b) => a.timestamp - b.timestamp)) {
      if (!p.cwd || !this.dirs.some(d => related(normPath(d), normPath(p.cwd!)))) continue;
      const s = session(p.agent, p.sessionId, p.timestamp);
      s.cwd ??= p.cwd;
      s.prompts.push(p);
    }
    for (const e of edits) session(e.agent, e.sessionId, e.timestamp).edits.push(e);
    for (const s of this.sessionMap.values()) {
      if (!s.title) s.title = s.prompts[0]?.text.split('\n')[0].slice(0, 80) || '(untitled session)';
    }
  }

  /** Agent edits to `file`, oldest first. */
  editsForFile(file: string): Edit[] {
    return this.byFile.get(normPath(file)) ?? [];
  }

  prompt(agent: Agent, id: string | undefined): Prompt | undefined {
    return id ? this.prompts.get(`${agent}:${id}`) : undefined;
  }

  /** The prompt that caused an edit: its recorded prompt, else the latest earlier prompt in the session. */
  promptFor(e: Edit): Prompt | undefined {
    const direct = this.prompt(e.agent, e.promptId);
    if (direct) return direct;
    const s = this.sessionMap.get(`${e.agent}:${e.sessionId}`);
    return s?.prompts.filter(p => p.timestamp <= e.timestamp).pop();
  }

  session(agent: Agent, id: string): Session | undefined {
    return this.sessionMap.get(`${agent}:${id}`);
  }

  /** Sessions for the workspace, newest first. */
  sessions(): Session[] {
    return [...this.sessionMap.values()].sort((a, b) => b.end - a.end);
  }

  /** Workspace prompts matching every word of `query` (case-insensitive), newest first. */
  searchPrompts(query: string): Prompt[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const out: Prompt[] = [];
    for (const s of this.sessionMap.values()) {
      for (const p of s.prompts) {
        const t = p.text.toLowerCase();
        if (words.every(w => t.includes(w))) out.push(p);
      }
    }
    return out.sort((a, b) => b.timestamp - a.timestamp);
  }

  editsForPrompt(p: Prompt): Edit[] {
    const s = this.sessionMap.get(`${p.agent}:${p.sessionId}`);
    if (!s) return [];
    return s.edits.filter(e => this.promptFor(e)?.id === p.id);
  }

  get fileCount(): number {
    return this.byFile.size;
  }
}

async function walk(dir: string, depth: number): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
    else if (e.isDirectory() && depth > 0) out.push(...(await walk(p, depth - 1)));
  }
  return out;
}

async function readBytes(file: string, start: number, end: number): Promise<Buffer> {
  if (end <= start) return Buffer.alloc(0);
  const fh = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(end - start);
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}
