/** Line attribution: which agent edit wrote each line of a file. Pure, no vscode API. */
import type { Edit } from './parse';

const norm = (s: string): string => s.trim();

/** Lines too generic to attribute on their own (braces, `else`, blank-ish). */
function eligible(t: string): boolean {
  return t.length >= 3 && /[A-Za-z0-9]/.test(t);
}

/** Short lines (e.g. `return x;`) are common: only trust them next to a line from the same edit. */
const STRONG_LENGTH = 12;

/**
 * For each line of `lines`, the latest agent edit (from `edits`, oldest first) that added a line with
 * the same content, or undefined. Matching by content survives lines moving around as the file changes;
 * a line the user retyped differently is no longer attributed.
 */
export function attribute(lines: string[], edits: Edit[]): (Edit | undefined)[] {
  const owner = new Map<string, Edit>();
  for (const e of edits) {
    if (e.kind === 'delete') continue;
    for (const l of e.added) {
      const t = norm(l);
      if (eligible(t)) owner.set(t, e);
    }
  }
  const raw = lines.map(l => {
    const t = norm(l);
    return eligible(t) ? owner.get(t) : undefined;
  });
  return raw.map((e, i) => {
    if (!e) return undefined;
    if (norm(lines[i]).length >= STRONG_LENGTH) return e;
    return raw[i - 1] === e || raw[i + 1] === e ? e : undefined;
  });
}

export interface FileStats {
  agentLines: number;
  codeLines: number;
  byAgent: Record<string, number>;
}

export function stats(lines: string[], owners: (Edit | undefined)[]): FileStats {
  const s: FileStats = { agentLines: 0, codeLines: 0, byAgent: {} };
  lines.forEach((l, i) => {
    if (!eligible(norm(l))) return;
    s.codeLines++;
    const e = owners[i];
    if (e) {
      s.agentLines++;
      s.byAgent[e.agent] = (s.byAgent[e.agent] ?? 0) + 1;
    }
  });
  return s;
}

export function timeAgo(t: number, now: number = Date.now()): string {
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hr ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d} day${d === 1 ? '' : 's'} ago`;
  const mo = Math.round(d / 30);
  if (mo < 12) return `${mo} month${mo === 1 ? '' : 's'} ago`;
  const y = Math.round(d / 365);
  return `${y} year${y === 1 ? '' : 's'} ago`;
}

/** Free tier: history from the last 7 days. Older entries need Pro. */
export const FREE_DAYS = 7;
export const isLocked = (t: number, pro: boolean, now: number = Date.now()): boolean =>
  !pro && now - t > FREE_DAYS * 24 * 60 * 60 * 1000;
