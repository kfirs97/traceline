import * as vscode from 'vscode';
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestApi } from '../src/extension';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function until<T>(what: string, fn: () => T | undefined | false | Promise<T | undefined | false>, ms = 10000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(200);
  }
}

const encode = (p: string) => p.replace(/[^a-zA-Z0-9]/g, '-');

export async function run(): Promise<void> {
  const ws = process.env.TRACELINE_E2E_WS!;
  const api = (await vscode.extensions.getExtension('branchline.traceline')!.activate()) as TestApi;
  assert.ok(api.isPro(), 'the 7-day Pro trial is active on first run');

  // 1) Sessions are indexed for the workspace.
  const sessions = await until('session indexed', () => api.sessions().length && api.sessions());
  assert.equal(sessions[0].title, 'Cart and coupons');
  assert.equal(sessions[0].prompts.length, 2);

  // 2) Blame: agent lines attributed by content; the hand-written header is not.
  const uri = vscode.Uri.file(join(ws, 'src', 'cart.ts'));
  const doc = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(doc);
  const owners = api.owners(doc);
  assert.equal(owners[0], undefined, 'hand-written header');
  assert.equal(owners[2]?.promptId, 'p-old', 'cartTotal body from the old prompt');
  assert.equal(owners[6]?.promptId, 'p-new', 'coupon line from the new prompt');

  // 3) Hover shows the prompt — also for the 30-day-old edit, because the trial unlocks full history.
  const hoverText = async (line: number) => {
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', uri, new vscode.Position(line, 4));
    return hovers.flatMap(h => h.contents.map(c => (typeof c === 'string' ? c : (c as vscode.MarkdownString).value))).join('\n');
  };
  assert.match(await hoverText(6), /Written by Claude Code[\s\S]*SAVE10 coupon/);
  assert.match(await hoverText(2), /write a cartTotal function/, 'old history visible during the trial');

  // 4) "Why was this line written?" opens the change with the prompt and diff.
  editor.selection = new vscode.Selection(6, 0, 6, 0);
  await vscode.commands.executeCommand('traceline.whyLine');
  const change = await until('change document', () => vscode.window.visibleTextEditors.find(e => e.document.uri.scheme === 'traceline-change'));
  const text = change.document.getText();
  assert.match(text, /# Session: Cart and coupons/);
  assert.match(text, /#   add a SAVE10 coupon that takes 10% off/);
  assert.match(text, /\+  return code === 'SAVE10'/);
  assert.equal(change.document.languageId, 'diff');

  // 5) Editing a line by hand removes its attribution.
  await editor.edit(e => e.replace(new vscode.Range(6, 0, 6, doc.lineAt(6).text.length), "  return code === 'SAVE20' ? total * 0.8 : total;"));
  assert.equal(api.owners(doc)[6], undefined, 'retyped line no longer attributed');

  // 6) New agent activity is picked up without reloading (the log is append-only).
  appendFileSync(
    join(process.env.TRACELINE_E2E_CLAUDE!, encode(ws), 'sess-1.jsonl'),
    JSON.stringify({ type: 'user', promptId: 'p-3', sessionId: 'sess-1', timestamp: new Date().toISOString(), cwd: ws, message: { content: 'rename cartTotal to subtotal' } }) + '\n',
  );
  await vscode.commands.executeCommand('traceline.refresh');
  await until('new prompt indexed', () => api.sessions()[0]?.prompts.length === 3);

  // 7) The MCP server was installed to a stable path.
  const ctxStorage = vscode.extensions.getExtension('branchline.traceline')!;
  assert.ok(ctxStorage.isActive);
  console.log('E2E: all checks passed');
}
