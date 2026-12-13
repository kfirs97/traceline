import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeParser, CodexParser, parseApplyPatch, Edit } from '../src/parse';
import { attribute, stats, isLocked, timeAgo } from '../src/blame';
import { HistoryStore, encodeProjectDir } from '../src/store';

const T0 = '2026-12-10T10:00:00.000Z';
const T1 = '2026-12-10T10:05:00.000Z';

function claudePrompt(promptId: string, text: string, cwd: string, ts = T0, session = 's1'): string {
  return JSON.stringify({ type: 'user', promptId, sessionId: session, timestamp: ts, cwd, gitBranch: 'main', isSidechain: false, message: { role: 'user', content: text } });
}

function claudeEdit(promptId: string, file: string, hunkLines: string[], ts = T1, session = 's1'): string {
  return JSON.stringify({
    type: 'user',
    promptId,
    sessionId: session,
    timestamp: ts,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] },
    toolUseResult: { filePath: file, oldString: 'a', newString: 'b', originalFile: 'big', structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: hunkLines }], userModified: false, replaceAll: false },
  });
}

function claudeCreate(promptId: string, file: string, content: string, ts = T1, session = 's1'): string {
  return JSON.stringify({ type: 'user', promptId, sessionId: session, timestamp: ts, message: { role: 'user', content: [{ type: 'tool_result' }] }, toolUseResult: { type: 'create', filePath: file, content, structuredPatch: [], originalFile: null } });
}

test('Claude: prompts, edits, creates and titles; skips meta, commands and tool results', () => {
  const lines = [
    JSON.stringify({ type: 'user', isMeta: true, promptId: null, sessionId: 's1', message: { content: '<local-command-caveat>x' } }),
    JSON.stringify({ type: 'user', promptId: 'p0', sessionId: 's1', timestamp: T0, message: { content: '<command-name>/clear</command-name>' } }),
    claudePrompt('p1', 'add retry to fetchUser', '/w'),
    JSON.stringify({ type: 'user', promptId: 'p2', sessionId: 's1', timestamp: T0, cwd: '/w', message: { content: [{ type: 'text', text: 'array form prompt' }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Sure' }] } }),
    claudeEdit('p1', '/w/src/api.ts', [' const a = 1;', '-  return fetch(u);', '+  return retry(() => fetch(u), 3);', '+  // retried']),
    claudeCreate('p2', '/w/src/new.ts', 'export const x = 1;\nexport const y = 2;\n'),
    JSON.stringify({ type: 'ai-title', aiTitle: 'Retry logic', sessionId: 's1' }),
    'not json {',
  ];
  const r = new ClaudeParser().feed(lines);
  assert.deepEqual(r.prompts.map(p => [p.id, p.text, p.cwd, p.branch]), [
    ['p1', 'add retry to fetchUser', '/w', 'main'],
    ['p2', 'array form prompt', '/w', undefined],
  ]);
  assert.equal(r.edits.length, 2);
  assert.deepEqual(r.edits[0].added, ['  return retry(() => fetch(u), 3);', '  // retried']);
  assert.equal(r.edits[0].removed, 1);
  assert.match(r.edits[0].patch, /^@@ -1,1 \+1,2 @@\n const a = 1;/);
  assert.equal(r.edits[1].kind, 'create');
  assert.deepEqual(r.edits[1].added, ['export const x = 1;', 'export const y = 2;']);
  assert.equal(r.titles.get('s1'), 'Retry logic');
});

test('Codex: FileChange add/update/move, UserMessage turns, cwd from session_meta', () => {
  const lines = [
    JSON.stringify({ type: 'session_meta', timestamp: T0, payload: { id: 'cx1', cwd: '/proj' } }),
    JSON.stringify({ type: 'event_msg', timestamp: T0, payload: { type: 'item_completed', turn_id: 't1', item: { type: 'UserMessage', content: [{ type: 'text', text: '<system-reminder>x</system-reminder>' }, { type: 'text', text: 'make a parser' }] } } }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: T1,
      payload: {
        type: 'item_completed',
        turn_id: 't1',
        item: {
          type: 'FileChange',
          changes: {
            '/proj/a.py': { type: 'add', content: 'import os\nprint(os.getcwd())\n' },
            'b.py': { type: 'update', unified_diff: '@@ -1,2 +1,3 @@\n import math\n+import argparse\n-x = 1\n', move_path: null },
            '/proj/c.py': { type: 'update', unified_diff: '@@ -1 +1 @@\n+moved = True\n', move_path: '/proj/d.py' },
          },
        },
      },
    }),
  ];
  const r = new CodexParser().feed(lines);
  assert.deepEqual(r.prompts.map(p => [p.id, p.text, p.cwd, p.sessionId]), [['t1', 'make a parser', '/proj', 'cx1']]);
  assert.deepEqual(r.edits.map(e => [e.file, e.kind, e.added, e.removed, e.promptId]), [
    ['/proj/a.py', 'create', ['import os', 'print(os.getcwd())'], 0, 't1'],
    ['/proj/b.py', 'update', ['import argparse'], 1, 't1'],
    ['/proj/d.py', 'update', ['moved = True'], 0, 't1'],
  ]);
});

test('Codex: older sessions recorded only as apply_patch calls', () => {
  const patch = '*** Begin Patch\n*** Update File: src/m.rs\n@@\n-fn a() {}\n+fn a() -> u8 { 1 }\n*** Add File: src/n.rs\n+pub fn n() {}\n*** End Patch';
  const lines = [
    JSON.stringify({ type: 'session_meta', timestamp: T0, payload: { id: 'old', cwd: '/r' } }),
    JSON.stringify({ type: 'event_msg', timestamp: T0, payload: { type: 'user_message', message: 'fix types' } }),
    JSON.stringify({ type: 'response_item', timestamp: T1, payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['apply_patch', patch] }) } }),
  ];
  const r = new CodexParser().feed(lines);
  assert.equal(r.prompts[0].text, 'fix types');
  assert.deepEqual(r.edits.map(e => [e.file, e.kind, e.added, e.fromPatch, e.promptId === r.prompts[0].id]), [
    ['/r/src/m.rs', 'update', ['fn a() -> u8 { 1 }'], true, true],
    ['/r/src/n.rs', 'create', ['pub fn n() {}'], true, true],
  ]);
  assert.equal(parseApplyPatch('*** Begin Patch\n*** Delete File: x\n*** End Patch', '/r')[0].kind, 'delete');
});

const edit = (added: string[], t: number, agent: Edit['agent'] = 'claude'): Edit => ({ agent, sessionId: 's', timestamp: t, file: '/f', kind: 'update', added, removed: 0, patch: '' });

test('blame: content match survives moved lines; edited lines lose attribution; later edits win', () => {
  const e1 = edit(['function fetchUser(id: string) {', '  return retry(() => get(id), 3);', '}'], 1);
  const e2 = edit(['  return retry(() => get(id), 5);'], 2);
  const file = ['// header added by a human', '', 'function fetchUser(id: string) {', '  return retry(() => get(id), 5);', '}', 'const handTyped = 42;'];
  const owners = attribute(file, [e1, e2]);
  assert.deepEqual(owners.map(o => (o === e1 ? 1 : o === e2 ? 2 : 0)), [0, 0, 1, 2, 0, 0]);
  const s = stats(file, owners);
  assert.equal(s.agentLines, 2);
  assert.equal(s.codeLines, 4);
});

test('blame: short generic lines only count next to a line from the same edit', () => {
  const e = edit(['return x;', 'const total = items.reduce(sum, 0);', 'return total;'], 1);
  const owners = attribute(['return x;', 'foo();', 'const total = items.reduce(sum, 0);', 'return total;'], [e]);
  assert.deepEqual(owners.map(Boolean), [false, false, true, true]);
});

test('free window and time formatting', () => {
  const now = Date.parse('2026-12-14T00:00:00Z');
  assert.equal(isLocked(now - 6 * 86400e3, false, now), false);
  assert.equal(isLocked(now - 8 * 86400e3, false, now), true);
  assert.equal(isLocked(now - 800 * 86400e3, true, now), false);
  assert.equal(timeAgo(now - 3 * 86400e3, now), '3 days ago');
  assert.equal(timeAgo(now - 90e3, now), '2 min ago');
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'traceline-test-')));
  const ws = join(base, 'my-app');
  const other = join(base, 'other-app');
  mkdirSync(join(ws, 'src'), { recursive: true });
  const claude = join(base, 'claude-projects');
  const codex = join(base, 'codex-sessions');
  mkdirSync(join(claude, encodeProjectDir(ws)), { recursive: true });
  mkdirSync(join(claude, encodeProjectDir(other)), { recursive: true });
  mkdirSync(join(codex, '2026', '12', '10'), { recursive: true });
  return { base, ws, other, claude, codex, archive: join(base, 'archive') };
}

test('store: workspace scoping, incremental appends, resumed-session de-dup, archive after log deletion', async () => {
  const d = setup();
  try {
    const log = join(d.claude, encodeProjectDir(d.ws), 's1.jsonl');
    writeFileSync(log, [claudePrompt('p1', 'add retry', d.ws), claudeEdit('p1', join(d.ws, 'src/api.ts'), ['+  return retry(fetch, 3);'])].join('\n') + '\n');
    // A partial line still being written must not be lost.
    appendFileSync(log, claudePrompt('p2', 'now add logging', d.ws, T1).slice(0, 40));
    writeFileSync(join(d.claude, encodeProjectDir(d.other), 'o.jsonl'), claudePrompt('q', 'unrelated', d.other) + '\n' + claudeEdit('q', join(d.other, 'x.ts'), ['+other();'], T1, 'o') + '\n');
    writeFileSync(
      join(d.codex, '2026', '12', '10', 'rollout-a.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: T0, payload: { id: 'cx', cwd: d.ws } }),
        JSON.stringify({ type: 'event_msg', timestamp: T0, payload: { type: 'item_completed', turn_id: 't', item: { type: 'UserMessage', content: [{ type: 'text', text: 'codex prompt' }] } } }),
        JSON.stringify({ type: 'event_msg', timestamp: T1, payload: { type: 'item_completed', turn_id: 't', item: { type: 'FileChange', changes: { 'src/api.ts': { type: 'update', unified_diff: '@@ -1 +1 @@\n+// codex was here' } } } } }),
      ].join('\n') + '\n',
    );
    writeFileSync(join(d.codex, '2026', '12', '10', 'rollout-b.jsonl'), JSON.stringify({ type: 'session_meta', timestamp: T0, payload: { id: 'cy', cwd: d.other } }) + '\n');

    const store = new HistoryStore({ claude: d.claude, codex: d.codex }, d.archive);
    assert.equal(await store.refresh([d.ws]), true);
    const api = join(d.ws, 'src/api.ts');
    assert.deepEqual(store.editsForFile(api).map(e => e.agent), ['claude', 'codex']);
    assert.equal(store.editsForFile(join(d.other, 'x.ts')).length, 0, 'other project excluded');
    assert.deepEqual(store.sessions().map(s => s.agent).sort(), ['claude', 'codex']);
    assert.equal(store.promptFor(store.editsForFile(api)[0])?.text, 'add retry');
    assert.equal(store.searchPrompts('RETRY').length, 1);
    assert.equal(await store.refresh([d.ws]), false, 'nothing new');

    // Finish the partial line and append an edit.
    appendFileSync(log, claudePrompt('p2', 'now add logging', d.ws, T1).slice(40) + '\n' + claudeEdit('p2', api, ['+  log("retrying");'], '2026-12-10T10:06:00.000Z') + '\n');
    assert.equal(await store.refresh([d.ws]), true);
    assert.equal(store.searchPrompts('logging').length, 1);
    assert.equal(store.editsForFile(api).length, 3);

    // A resumed session copies earlier history into a new log: no duplicates.
    writeFileSync(join(d.claude, encodeProjectDir(d.ws), 's1-resumed.jsonl'), [claudePrompt('p1', 'add retry', d.ws), claudeEdit('p1', api, ['+  return retry(fetch, 3);'])].join('\n') + '\n');
    await store.refresh([d.ws]);
    assert.equal(store.editsForFile(api).length, 3);

    // Claude Code deletes old transcripts: the archive keeps them.
    await store.writeArchive(true);
    rmSync(join(d.claude, encodeProjectDir(d.ws)), { recursive: true });
    const fresh = new HistoryStore({ claude: d.claude, codex: d.codex }, d.archive);
    await fresh.refresh([d.ws]);
    assert.equal(fresh.editsForFile(api).length, 3);
    assert.equal(fresh.editsForFile(api).filter(e => e.agent === 'claude').length, 2, 'archived Claude edits survive');
    assert.equal(fresh.searchPrompts('add retry').length, 1);
  } finally {
    rmSync(d.base, { recursive: true, force: true });
  }
});
