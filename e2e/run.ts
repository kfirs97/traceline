import { runTests } from '@vscode/test-electron';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const encode = (p: string) => p.replace(/[^a-zA-Z0-9]/g, '-');
const DAY = 86400e3;

(async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'traceline-e2e-')));
  const ws = join(base, 'shop');
  const claude = join(base, 'claude-projects');
  const codex = join(base, 'codex-sessions');
  mkdirSync(join(ws, 'src'), { recursive: true });
  mkdirSync(join(ws, '.vscode'));
  mkdirSync(join(claude, encode(ws)), { recursive: true });
  mkdirSync(join(codex, '2026'), { recursive: true });
  writeFileSync(join(ws, '.vscode', 'settings.json'), JSON.stringify({ 'traceline.claudeProjectsDir': claude, 'traceline.codexSessionsDir': codex }));

  // A file partly written by Claude Code (recently and 30 days ago) and partly by hand.
  writeFileSync(
    join(ws, 'src', 'cart.ts'),
    [
      '// Cart helpers (hand-written header)',
      'export function cartTotal(items: Item[]): number {',
      '  return items.reduce((sum, i) => sum + i.price * i.qty, 0);',
      '}',
      '',
      'export function applyCoupon(total: number, code: string): number {',
      "  return code === 'SAVE10' ? total * 0.9 : total;",
      '}',
      '',
    ].join('\n'),
  );
  const now = Date.now();
  const iso = (t: number) => new Date(t).toISOString();
  const line = (o: object) => JSON.stringify(o);
  const old = now - 30 * DAY;
  writeFileSync(
    join(claude, encode(ws), 'sess-1.jsonl'),
    [
      line({ type: 'user', promptId: 'p-old', sessionId: 'sess-1', timestamp: iso(old), cwd: ws, message: { content: 'write a cartTotal function' } }),
      line({ type: 'user', promptId: 'p-old', sessionId: 'sess-1', timestamp: iso(old + 1000), message: { content: [{ type: 'tool_result' }] }, toolUseResult: { type: 'create', filePath: join(ws, 'src', 'cart.ts'), content: 'export function cartTotal(items: Item[]): number {\n  return items.reduce((sum, i) => sum + i.price * i.qty, 0);\n}\n', structuredPatch: [] } }),
      line({ type: 'user', promptId: 'p-new', sessionId: 'sess-1', timestamp: iso(now - 3600e3), cwd: ws, message: { content: 'add a SAVE10 coupon that takes 10% off' } }),
      line({ type: 'user', promptId: 'p-new', sessionId: 'sess-1', timestamp: iso(now - 3500e3), message: { content: [{ type: 'tool_result' }] }, toolUseResult: { filePath: join(ws, 'src', 'cart.ts'), oldString: '}', newString: '...', structuredPatch: [{ oldStart: 3, oldLines: 1, newStart: 3, newLines: 5, lines: [' }', '+', '+export function applyCoupon(total: number, code: string): number {', "+  return code === 'SAVE10' ? total * 0.9 : total;", '+}'] }] } }),
      line({ type: 'ai-title', aiTitle: 'Cart and coupons', sessionId: 'sess-1' }),
    ].join('\n') + '\n',
  );

  const cached = resolve(__dirname, '../../../docline/.vscode-test/vscode-darwin-arm64-1.141.0/Visual Studio Code.app/Contents/MacOS/Code');
  await runTests({
    ...(process.env.E2E_DOWNLOAD || !existsSync(cached) ? {} : { vscodeExecutablePath: cached }),
    extensionDevelopmentPath: resolve(__dirname, '../..'),
    extensionTestsPath: resolve(__dirname, 'suite.js'),
    extensionTestsEnv: { TRACELINE_E2E_WS: ws, TRACELINE_E2E_CLAUDE: claude },
    launchArgs: [ws, '--disable-extensions', '--skip-welcome', '--skip-release-notes', '--user-data-dir', join(base, 'user-data')],
  });
})().catch(err => {
  console.error(err);
  process.exit(1);
});
