import * as vscode from 'vscode';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { attribute, isLocked, stats, timeAgo, FREE_DAYS } from './blame';
import { changeDocument, firstLine, LOCKED_NOTE, sessionDocument, summarizeFiles } from './format';
import { License } from './license';
import { BUY_URL } from './licenseVerify';
import { recordUse } from './nudge';
import type { Edit, Prompt } from './parse';
import { AGENT_NAME, defaultRoots, HistoryStore, Session } from './store';

const CHANGE_SCHEME = 'traceline-change';
const SESSION_SCHEME = 'traceline-session';

let store: HistoryStore;
let license: License;
let generation = 0;

/** Edits and sessions referenced from virtual documents and commands, by short id. */
const edits = new Map<string, Edit>();
const editIds = new WeakMap<Edit, string>();
const idFor = (e: Edit): string => {
  let id = editIds.get(e);
  if (!id) {
    id = String(edits.size + 1);
    editIds.set(e, id);
    edits.set(id, e);
  }
  return id;
};

const root = (): string | undefined => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
const rootFor = (file: string): string | undefined =>
  vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file))?.uri.fsPath ?? root();

/** Returned from activate() for the end-to-end tests. */
export interface TestApi {
  refresh(): Promise<void>;
  owners(doc: vscode.TextDocument): (Edit | undefined)[];
  sessions(): Session[];
  isPro(): boolean;
}

export async function activate(context: vscode.ExtensionContext): Promise<TestApi> {
  const cfg = () => vscode.workspace.getConfiguration('traceline');
  const roots = defaultRoots();
  if (cfg().get<string>('claudeProjectsDir')) roots.claude = cfg().get<string>('claudeProjectsDir')!;
  if (cfg().get<string>('codexSessionsDir')) roots.codex = cfg().get<string>('codexSessionsDir')!;
  const archiveDir = path.join(context.globalStorageUri.fsPath, 'archive');
  store = new HistoryStore(roots, archiveDir);

  license = new License(context, {
    product: 'Traceline',
    features: `your full agent history beyond ${FREE_DAYS} days — kept even after Claude Code deletes old sessions`,
    howTo: 'Open Traceline in the Activity Bar, or hover any line an agent wrote.',
  });
  context.subscriptions.push(license);

  const tree = new SessionTree();
  const blame = new BlameController(context);
  const changes = new (class implements vscode.TextDocumentContentProvider {
    readonly emitter = new vscode.EventEmitter<vscode.Uri>();
    readonly onDidChange = this.emitter.event;
    provideTextDocumentContent(uri: vscode.Uri): string {
      const e = edits.get(uri.query);
      return e ? changeDocument(store, e, rootFor(e.file), license.isPro) : 'This change is no longer available. Refresh Traceline.';
    }
  })();
  const sessionDocs = new (class implements vscode.TextDocumentContentProvider {
    readonly emitter = new vscode.EventEmitter<vscode.Uri>();
    readonly onDidChange = this.emitter.event;
    provideTextDocumentContent(uri: vscode.Uri): string {
      const [agent, id] = decodeURIComponent(uri.query).split(':');
      const s = store.session(agent as Session['agent'], id);
      return s ? sessionDocument(store, s, root(), license.isPro) : 'This session is no longer available.';
    }
  })();

  const onData = () => {
    generation++;
    tree.refresh();
    blame.update();
    void writeMcpState(context);
  };

  let running: Promise<void> | undefined;
  let again = false;
  const refresh = async (): Promise<void> => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        const dirs = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
        try {
          if (await store.refresh(dirs)) onData();
        } catch (err) {
          console.error('Traceline refresh failed', err);
        }
      } while (again);
    })();
    try {
      await running;
    } finally {
      running = undefined;
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const soon = (ms = 1500) => {
    clearTimeout(timer);
    timer = setTimeout(() => void refresh(), ms);
  };

  // Agents write files on disk while working: refresh shortly after workspace files change.
  const watcher = vscode.workspace.createFileSystemWatcher('**/*');
  const interval = setInterval(() => {
    if (vscode.window.state.focused) void refresh();
  }, 30_000);
  context.subscriptions.push(
    watcher,
    watcher.onDidChange(() => soon()),
    watcher.onDidCreate(() => soon()),
    vscode.window.onDidChangeWindowState(s => s.focused && soon(200)),
    vscode.workspace.onDidChangeWorkspaceFolders(() => soon(0)),
    { dispose: () => (clearInterval(interval), clearTimeout(timer), void store.writeArchive(true)) },
    license.onDidChange(() => {
      changes.emitter.fire(vscode.Uri.parse(`${CHANGE_SCHEME}:/`));
      onData();
    }),
    vscode.workspace.registerTextDocumentContentProvider(CHANGE_SCHEME, changes),
    vscode.workspace.registerTextDocumentContentProvider(SESSION_SCHEME, sessionDocs),
    vscode.window.registerTreeDataProvider('traceline.sessions', tree),
    blame,
    vscode.commands.registerCommand('traceline.refresh', () => refresh()),
    vscode.commands.registerCommand('traceline.showChange', (id: string | Edit) => showChange(typeof id === 'string' ? edits.get(id) : id)),
    vscode.commands.registerCommand('traceline.openSession', (arg: SessionItem | { agent: string; id: string } | string) => {
      const key = typeof arg === 'string' ? arg : arg instanceof SessionItem ? `${arg.session.agent}:${arg.session.id}` : `${arg.agent}:${arg.id}`;
      return openSession(key);
    }),
    vscode.commands.registerCommand('traceline.searchPrompts', async () => {
      await refresh();
      return searchPrompts();
    }),
    vscode.commands.registerCommand('traceline.fileHistory', async () => {
      await refresh();
      return fileHistory();
    }),
    vscode.commands.registerCommand('traceline.whyLine', async () => {
      await refresh();
      return whyLine(blame);
    }),
    vscode.commands.registerCommand('traceline.toggleHighlight', () => blame.toggleHighlight()),
    vscode.commands.registerCommand('traceline.setupMcp', () => setupMcp(context)),
    vscode.commands.registerCommand('traceline.enterLicense', () => license.enterKey()),
    vscode.commands.registerCommand('traceline.removeLicense', () => license.removeKey()),
    vscode.commands.registerCommand('traceline.buyPro', () => vscode.env.openExternal(vscode.Uri.parse(BUY_URL))),
  );

  await license.init();
  void installMcpServer(context);
  await refresh();
  return { refresh, owners: doc => blame.owners(doc), sessions: () => store.sessions(), isPro: () => license.isPro };
}

export function deactivate(): Promise<void> | undefined {
  return store?.writeArchive(true);
}

// ───────────────────────────── Sessions tree ─────────────────────────────

class SessionItem extends vscode.TreeItem {
  constructor(readonly session: Session) {
    super(session.title, vscode.TreeItemCollapsibleState.Collapsed);
    const files = new Set(session.edits.map(e => e.file)).size;
    this.description = `${AGENT_NAME[session.agent]} · ${timeAgo(session.end)}${files ? ` · ${files} file${files === 1 ? '' : 's'}` : ''}`;
    this.iconPath = new vscode.ThemeIcon(session.agent === 'claude' ? 'sparkle' : 'hubot');
    this.contextValue = 'session';
    this.tooltip = `${session.title}\n${AGENT_NAME[session.agent]} · ${new Date(session.start).toLocaleString()} → ${new Date(session.end).toLocaleString()}\n${session.prompts.length} prompts · ${session.edits.length} edits`;
  }
}

class PromptItem extends vscode.TreeItem {
  constructor(
    readonly prompt: Prompt,
    readonly promptEdits: Edit[],
  ) {
    super(firstLine(prompt.text, 100), promptEdits.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    const files = new Set(promptEdits.map(e => e.file)).size;
    this.description = `${timeAgo(prompt.timestamp)}${files ? ` · ${files} file${files === 1 ? '' : 's'}` : ''}`;
    this.tooltip = new vscode.MarkdownString().appendText(prompt.text.slice(0, 2000));
    this.iconPath = new vscode.ThemeIcon(files ? 'comment-discussion' : 'comment');
    this.command = { command: 'traceline.openSession', title: 'Open', arguments: [`${prompt.agent}:${prompt.sessionId}`] };
  }
}

class FileItem extends vscode.TreeItem {
  constructor(file: string, fileEdits: Edit[]) {
    const r = rootFor(file);
    super(path.basename(file), vscode.TreeItemCollapsibleState.None);
    const a = fileEdits.reduce((n, e) => n + e.added.length, 0);
    const d = fileEdits.reduce((n, e) => n + e.removed, 0);
    this.description = `${r ? path.dirname(path.relative(r, file)).replace(/^\.$/, '') : ''}  +${a} −${d}`.trim();
    this.resourceUri = vscode.Uri.file(file);
    this.iconPath = vscode.ThemeIcon.File;
    const last = fileEdits[fileEdits.length - 1];
    this.command = { command: 'traceline.showChange', title: 'Show change', arguments: [idFor(last)] };
    this.tooltip = `${file}\n${fileEdits.length} edit${fileEdits.length === 1 ? '' : 's'} in this prompt — click to see the last one`;
  }
}

class LockedItem extends vscode.TreeItem {
  constructor(count: number) {
    super(`${count} older session${count === 1 ? '' : 's'}`, vscode.TreeItemCollapsibleState.None);
    this.description = 'Pro';
    this.iconPath = new vscode.ThemeIcon('lock');
    this.tooltip = `The free version shows the last ${FREE_DAYS} days. Traceline Pro shows your full history — and keeps it after Claude Code deletes old sessions.`;
    this.command = { command: 'traceline.buyPro', title: 'Get Pro' };
  }
}

type Node = SessionItem | PromptItem | FileItem | LockedItem;

class SessionTree implements vscode.TreeDataProvider<Node> {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  refresh(): void {
    this.emitter.fire();
  }
  getTreeItem(n: Node): vscode.TreeItem {
    return n;
  }
  getChildren(n?: Node): Node[] {
    if (!n) {
      const all = store.sessions().filter(s => s.prompts.length || s.edits.length);
      const open = all.filter(s => !isLocked(s.end, license.isPro));
      const locked = all.length - open.length;
      return [...open.map(s => new SessionItem(s)), ...(locked ? [new LockedItem(locked)] : [])];
    }
    if (n instanceof SessionItem) {
      const items: Node[] = n.session.prompts.map(p => new PromptItem(p, store.editsForPrompt(p))).reverse();
      const orphan = n.session.edits.filter(e => !store.promptFor(e));
      for (const [file, list] of group(orphan)) items.push(new FileItem(file, list));
      return items;
    }
    if (n instanceof PromptItem) return [...group(n.promptEdits)].map(([f, list]) => new FileItem(f, list));
    return [];
  }
}

function group(list: Edit[]): Map<string, Edit[]> {
  const m = new Map<string, Edit[]>();
  for (const e of list) m.set(e.file, [...(m.get(e.file) ?? []), e]);
  return m;
}

// ───────────────────────────── Blame ─────────────────────────────

class BlameController implements vscode.Disposable {
  private readonly current = vscode.window.createTextEditorDecorationType({
    after: { color: new vscode.ThemeColor('editorCodeLens.foreground'), margin: '0 0 0 3em', fontStyle: 'italic' },
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedOpen,
  });
  private readonly highlight = vscode.window.createTextEditorDecorationType({
    backgroundColor: 'rgba(168, 120, 255, 0.10)',
    overviewRulerColor: 'rgba(168, 120, 255, 0.6)',
    overviewRulerLane: vscode.OverviewRulerLane.Left,
    borderColor: 'rgba(168, 120, 255, 0.7)',
    borderStyle: 'solid',
    borderWidth: '0 0 0 2px',
    isWholeLine: true,
  });
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  private readonly disposables: vscode.Disposable[] = [];
  private highlightOn = false;
  private cache = new WeakMap<vscode.TextDocument, { version: number; gen: number; owners: (Edit | undefined)[] }>();
  private used = false;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.status.command = 'traceline.toggleHighlight';
    this.disposables.push(
      this.current,
      this.highlight,
      this.status,
      vscode.window.onDidChangeActiveTextEditor(() => this.update()),
      vscode.window.onDidChangeTextEditorSelection(e => e.textEditor === vscode.window.activeTextEditor && this.updateCurrentLine(e.textEditor)),
      vscode.workspace.onDidChangeTextDocument(e => e.document === vscode.window.activeTextEditor?.document && this.update()),
      vscode.workspace.onDidChangeConfiguration(e => e.affectsConfiguration('traceline') && this.update()),
      vscode.languages.registerHoverProvider({ scheme: 'file' }, { provideHover: (doc, pos) => this.hover(doc, pos) }),
    );
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }

  owners(doc: vscode.TextDocument): (Edit | undefined)[] {
    const c = this.cache.get(doc);
    if (c && c.version === doc.version && c.gen === generation) return c.owners;
    const fileEdits = doc.uri.scheme === 'file' ? store.editsForFile(doc.uri.fsPath) : [];
    const lines = fileEdits.length ? Array.from({ length: doc.lineCount }, (_, i) => doc.lineAt(i).text) : [];
    const owners = fileEdits.length ? attribute(lines, fileEdits) : [];
    this.cache.set(doc, { version: doc.version, gen: generation, owners });
    return owners;
  }

  update(): void {
    const ed = vscode.window.activeTextEditor;
    if (!ed) {
      this.status.hide();
      return;
    }
    const owners = this.owners(ed.document);
    this.updateCurrentLine(ed);
    ed.setDecorations(
      this.highlight,
      this.highlightOn ? owners.flatMap((o, i) => (o ? [new vscode.Range(i, 0, i, 0)] : [])) : [],
    );
    const lines = Array.from({ length: ed.document.lineCount }, (_, i) => ed.document.lineAt(i).text);
    const s = owners.length ? stats(lines, owners) : undefined;
    if (!s || !s.agentLines || !vscode.workspace.getConfiguration('traceline').get('statusBar', true)) {
      this.status.hide();
      return;
    }
    const pct = Math.round((100 * s.agentLines) / Math.max(1, s.codeLines));
    this.status.text = `$(sparkle) ${pct}% AI`;
    const by = Object.entries(s.byAgent).map(([a, n]) => `${AGENT_NAME[a as Edit['agent']]}: ${n} lines`).join('\n');
    this.status.tooltip = `${s.agentLines} of ${s.codeLines} lines in this file were written by a coding agent and haven't been changed since.\n${by}\n\nClick to ${this.highlightOn ? 'hide' : 'highlight'} them.`;
    this.status.show();
  }

  private updateCurrentLine(ed: vscode.TextEditor): void {
    if (!vscode.workspace.getConfiguration('traceline').get('currentLineBlame', true)) {
      ed.setDecorations(this.current, []);
      return;
    }
    const line = ed.selection.active.line;
    const e = this.owners(ed.document)[line];
    if (!e || ed.selections.length > 1) {
      ed.setDecorations(this.current, []);
      return;
    }
    if (!this.used) {
      this.used = true;
      void recordUse(this.context, license);
    }
    const end = ed.document.lineAt(line).range.end;
    const locked = isLocked(e.timestamp, license.isPro);
    const p = locked ? undefined : store.promptFor(e);
    const text = `✦ ${AGENT_NAME[e.agent]}, ${timeAgo(e.timestamp)}${locked ? ' · prompt hidden (older than 7 days)' : p ? ` · “${firstLine(p.text, 60)}”` : ''}`;
    ed.setDecorations(this.current, [{ range: new vscode.Range(end, end), renderOptions: { after: { contentText: text } } }]);
  }

  private hover(doc: vscode.TextDocument, pos: vscode.Position): vscode.Hover | undefined {
    const e = this.owners(doc)[pos.line];
    if (!e) return undefined;
    const md = new vscode.MarkdownString(undefined, true);
    md.isTrusted = { enabledCommands: ['traceline.showChange', 'traceline.openSession', 'traceline.buyPro', 'traceline.fileHistory'] };
    md.appendMarkdown(`**✦ Written by ${AGENT_NAME[e.agent]}** · ${new Date(e.timestamp).toLocaleString()} (${timeAgo(e.timestamp)})\n\n`);
    if (isLocked(e.timestamp, license.isPro)) {
      md.appendMarkdown(`${LOCKED_NOTE}\n\n[Unlock full history](command:traceline.buyPro)`);
      return new vscode.Hover(md);
    }
    const p = store.promptFor(e);
    const s = store.session(e.agent, e.sessionId);
    if (s?.title) md.appendMarkdown(`Session: *${escapeMd(s.title)}*\n\n`);
    if (p) md.appendMarkdown(p.text.slice(0, 1200).split('\n').map(l => `> ${escapeMd(l)}`).join('\n') + (p.text.length > 1200 ? '\n> …' : '') + '\n\n');
    const args = (v: unknown) => encodeURIComponent(JSON.stringify([v]));
    md.appendMarkdown(
      `[Show change](command:traceline.showChange?${args(idFor(e))}) · [Open session](command:traceline.openSession?${args(`${e.agent}:${e.sessionId}`)}) · [File history](command:traceline.fileHistory)`,
    );
    return new vscode.Hover(md);
  }

  toggleHighlight(): void {
    this.highlightOn = !this.highlightOn;
    this.update();
    const ed = vscode.window.activeTextEditor;
    if (this.highlightOn && ed && !this.owners(ed.document).some(Boolean)) {
      void vscode.window.showInformationMessage('Traceline: no lines in this file were written by Claude Code or Codex (or they were changed since).');
    }
  }
}

const escapeMd = (s: string): string => s.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');

// ───────────────────────────── Commands ─────────────────────────────

async function showChange(e: Edit | undefined): Promise<void> {
  if (!e) return;
  const uri = vscode.Uri.from({ scheme: CHANGE_SCHEME, path: `/${path.basename(e.file)}.diff`, query: idFor(e) });
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.languages.setTextDocumentLanguage(doc, 'diff');
  await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.Beside });
}

async function openSession(key: string): Promise<void> {
  const uri = vscode.Uri.from({ scheme: SESSION_SCHEME, path: '/session.md', query: encodeURIComponent(key) });
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.languages.setTextDocumentLanguage(doc, 'markdown');
  await vscode.commands.executeCommand('markdown.showPreview', uri).then(undefined, () => vscode.window.showTextDocument(doc, { preview: true }));
}

interface PromptPick extends vscode.QuickPickItem {
  prompt?: Prompt;
}

async function searchPrompts(): Promise<void> {
  const all = store.searchPrompts('');
  const open = all.filter(p => !isLocked(p.timestamp, license.isPro));
  if (!all.length) {
    void vscode.window.showInformationMessage('Traceline: no Claude Code or Codex prompts found for this workspace.');
    return;
  }
  const items: PromptPick[] = open.map(p => {
    const files = summarizeFiles(store.editsForPrompt(p), rootFor(p.cwd ?? '') ?? root());
    return {
      label: firstLine(p.text, 120),
      description: `${AGENT_NAME[p.agent]} · ${timeAgo(p.timestamp)}`,
      detail: files.length ? files.join('  ·  ') : p.text.length > 120 ? p.text.replace(/\s+/g, ' ').slice(0, 200) : undefined,
      prompt: p,
    };
  });
  if (open.length < all.length) {
    items.push({ label: `$(lock) ${all.length - open.length} older prompts`, description: `Pro · the free version searches the last ${FREE_DAYS} days` });
  }
  const pick = await vscode.window.showQuickPick(items, { title: 'Search agent prompts', placeHolder: 'Type to search what you asked Claude Code / Codex', matchOnDetail: true });
  if (!pick) return;
  if (!pick.prompt) return void vscode.env.openExternal(vscode.Uri.parse(BUY_URL));
  const list = store.editsForPrompt(pick.prompt);
  if (!list.length) return openSession(`${pick.prompt.agent}:${pick.prompt.sessionId}`);
  await pickEdit(list.slice().reverse(), `Changes from: ${firstLine(pick.prompt.text, 60)}`, e => path.relative(rootFor(e.file) ?? '', e.file));
}

async function fileHistory(): Promise<void> {
  const ed = vscode.window.activeTextEditor;
  if (!ed) return;
  const list = store.editsForFile(ed.document.uri.fsPath).slice().reverse();
  if (!list.length) {
    void vscode.window.showInformationMessage(`Traceline: no Claude Code or Codex edits recorded for ${path.basename(ed.document.uri.fsPath)}.`);
    return;
  }
  await pickEdit(list, `Agent history: ${path.basename(ed.document.uri.fsPath)}`, e => {
    if (isLocked(e.timestamp, license.isPro)) return '$(lock) older than 7 days';
    return firstLine(store.promptFor(e)?.text ?? '(no prompt recorded)', 100);
  });
}

async function pickEdit(list: Edit[], title: string, label: (e: Edit) => string): Promise<void> {
  const items = list.map(e => ({
    label: label(e),
    description: `${AGENT_NAME[e.agent]} · ${timeAgo(e.timestamp)} · +${e.added.length} −${e.removed}`,
    edit: e,
  }));
  const pick = await vscode.window.showQuickPick(items, { title, matchOnDescription: true });
  if (!pick) return;
  if (isLocked(pick.edit.timestamp, license.isPro) && !(await license.require('Agent history older than 7 days'))) return;
  await showChange(pick.edit);
}

async function whyLine(blame: BlameController): Promise<void> {
  const ed = vscode.window.activeTextEditor;
  if (!ed) return;
  const e = blame.owners(ed.document)[ed.selection.active.line];
  if (!e) {
    void vscode.window.showInformationMessage('Traceline: this line was not written by Claude Code or Codex (or it was changed after the agent wrote it).');
    return;
  }
  if (isLocked(e.timestamp, license.isPro) && !(await license.require('Agent history older than 7 days'))) return;
  await showChange(e);
}

// ───────────────────────────── MCP ─────────────────────────────

const mcpDir = (c: vscode.ExtensionContext) => path.join(c.globalStorageUri.fsPath, 'mcp');
const mcpScript = (c: vscode.ExtensionContext) => path.join(mcpDir(c), 'traceline-mcp.js');

/** Copies the MCP server to a stable path, so the agent's config survives extension updates. */
async function installMcpServer(context: vscode.ExtensionContext): Promise<void> {
  try {
    await fs.mkdir(mcpDir(context), { recursive: true });
    await fs.copyFile(path.join(context.extensionPath, 'dist', 'mcp.js'), mcpScript(context));
    await writeMcpState(context);
  } catch (err) {
    console.error('Traceline: could not install the MCP server', err);
  }
}

async function writeMcpState(context: vscode.ExtensionContext): Promise<void> {
  try {
    const state = { proUntil: license.proUntil, archiveDir: path.join(context.globalStorageUri.fsPath, 'archive'), roots: defaultRoots() };
    await fs.mkdir(mcpDir(context), { recursive: true });
    await fs.writeFile(path.join(mcpDir(context), 'state.json'), JSON.stringify(state));
  } catch {
    // best effort
  }
}

const hasNode = (): Promise<boolean> => new Promise(res => execFile('node', ['--version'], { timeout: 3000 }, err => res(!err)));

async function setupMcp(context: vscode.ExtensionContext): Promise<void> {
  await installMcpServer(context);
  const script = mcpScript(context);
  const q = (s: string) => (process.platform === 'win32' ? `"${s}"` : `'${s.replace(/'/g, `'\\''`)}'`);
  const node = await hasNode();
  // Without Node on PATH, run the server with this editor's own runtime.
  const runner = node ? `node ${q(script)}` : `${q(process.execPath)} ${q(script)}`;
  const env = node ? '' : '-e ELECTRON_RUN_AS_NODE=1 ';
  const claude = `claude mcp add --scope user traceline ${env}-- ${runner}`;
  const codex = `codex mcp add traceline ${node ? '' : '--env ELECTRON_RUN_AS_NODE=1 '}-- ${runner}`;
  const pick = await vscode.window.showQuickPick(
    [
      { label: 'Claude Code', detail: claude, cmd: claude },
      { label: 'Codex', detail: codex, cmd: codex },
    ],
    {
      title: 'Let your agent ask Traceline why code was written',
      placeHolder: 'Adds the Traceline MCP server (tools: why_line, file_history, search_prompts). Pick your agent.',
    },
  );
  if (!pick) return;
  const run = await vscode.window.showInformationMessage(
    `Run this to connect ${pick.label}:\n${pick.cmd}`,
    { modal: true, detail: `Then ask ${pick.label} things like "why does this function retry 3 times?" — it can look up the prompt and session that wrote any line.` },
    'Run in Terminal',
    'Copy Command',
  );
  if (run === 'Copy Command') {
    await vscode.env.clipboard.writeText(pick.cmd);
    void vscode.window.showInformationMessage('Copied. Paste it in a terminal.');
  } else if (run === 'Run in Terminal') {
    const t = vscode.window.createTerminal('Traceline MCP setup');
    t.show();
    t.sendText(pick.cmd);
  }
}
