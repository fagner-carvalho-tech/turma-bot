import type { DB } from './db.ts';
import { norm, parseMoney, fmtMoney } from './util.ts';

export type JobKind = 'convocar' | 'lembrar' | 'mensalidade' | 'devedores';
export interface Job {
  id: number; group_id: string; kind: JobKind; weekday: number | null; monthday: number | null;
  hhmm: number; args: string; active: number; last_run: string | null; created_at: number;
}

export const DEFAULT_TZ = 'America/Sao_Paulo';
/** Se o bot ficou fora do ar na hora marcada, ainda executa até 2h depois (no mesmo dia). */
const CATCHUP_MIN = 120;

const DAYS: Record<string, number> = { dom: 0, seg: 1, ter: 2, qua: 3, qui: 4, sex: 5, sab: 6 };
const DAY_NAMES = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
const KINDS: Record<string, JobKind> = {
  convocar: 'convocar', convocacao: 'convocar', lembrar: 'lembrar', lembrete: 'lembrar',
  mensalidade: 'mensalidade', devedores: 'devedores', cobrar: 'devedores',
};

// ───────── hora local ─────────
export interface LocalParts { dateKey: string; weekday: number; day: number; minutes: number }

export function localParts(date: Date, tz: string): LocalParts {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(date).map((p) => [p.type, p.value]),
  );
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday!);
  return {
    dateKey: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: wd,
    day: Number(parts.day),
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

// ───────── "!agendar seg 09:00 convocar Quinta 20h limite 14 valor 25" ─────────
export type Parsed =
  | { ok: true; kind: JobKind; weekday: number | null; monthday: number | null; hhmm: number; args: string }
  | { ok: false; error: string };

export const SCHEDULE_USAGE =
  'Uso: !agendar <seg|ter|qua|qui|sex|sab|dom|dia 5> <hh:mm> <convocar|lembrar|mensalidade|devedores> [args]\n' +
  'Ex.: !agendar seg 09:00 convocar Quinta 20h limite 14 valor 25\n' +
  'Ex.: !agendar qui 18:00 lembrar · !agendar dia 5 10:00 mensalidade valor 80 · !agendar sex 12:00 devedores';

export function parseSchedule(input: string): Parsed {
  const t = input.trim().split(/\s+/).filter(Boolean);
  if (t.length < 3) return { ok: false, error: SCHEDULE_USAGE };

  let weekday: number | null = null;
  let monthday: number | null = null;
  const when = norm(t.shift()!);
  const dm = when.match(/^dia(\d{1,2})$/);
  if (dm) monthday = Number(dm[1]);
  else if (when === 'dia') monthday = Number(t.shift());
  else if (when.length >= 3 && when.slice(0, 3) in DAYS) weekday = DAYS[when.slice(0, 3)]!;
  else return { ok: false, error: `Não entendi o dia "${when}". ${SCHEDULE_USAGE}` };
  if (monthday !== null && !(Number.isInteger(monthday) && monthday >= 1 && monthday <= 28))
    return { ok: false, error: 'Dia do mês deve ser de 1 a 28 (para valer em todos os meses).' };

  const tm = (t.shift() ?? '').match(/^(\d{1,2})(?::|h)?(\d{2})?$/);
  const hh = tm ? Number(tm[1]) : NaN;
  const mm = tm?.[2] ? Number(tm[2]) : 0;
  if (!tm || hh > 23 || mm > 59) return { ok: false, error: 'Horário inválido. Use 09:00, 9h ou 18h30.' };

  const kind = KINDS[norm(t.shift() ?? '')];
  if (!kind) return { ok: false, error: `Ação desconhecida. ${SCHEDULE_USAGE}` };
  const args = t.join(' ');

  if (kind === 'mensalidade') {
    const m = args.match(/(?:valor\s+)?(?:r\$\s*)?([\d.,]+)/i);
    const cents = m ? parseMoney(m[1]!) : null;
    if (!cents) return { ok: false, error: 'Mensalidade precisa de valor. Ex.: !agendar dia 5 10:00 mensalidade valor 80' };
    return { ok: true, kind, weekday, monthday, hhmm: hh * 60 + mm, args: `valor ${(cents / 100).toFixed(2).replace('.', ',')}` };
  }
  return { ok: true, kind, weekday, monthday, hhmm: hh * 60 + mm, args };
}

export function describeJob(j: Job): string {
  const when = j.weekday !== null ? DAY_NAMES[j.weekday] : `dia ${j.monthday}`;
  const hh = String(Math.floor(j.hhmm / 60)).padStart(2, '0');
  const mm = String(j.hhmm % 60).padStart(2, '0');
  return `#${j.id} ${when} ${hh}:${mm} → ${j.kind}${j.args ? ' ' + j.args : ''}`;
}

// ───────── persistência ─────────
export function addJob(db: DB, groupId: string, p: Extract<Parsed, { ok: true }>, tz: string, now = new Date()): Job {
  // Se a hora de hoje já passou, marca como "já rodou hoje" para não disparar na hora que foi criado.
  const lp = localParts(now, tz);
  const todayMatches = p.weekday !== null ? p.weekday === lp.weekday : p.monthday === lp.day;
  const lastRun = todayMatches && p.hhmm <= lp.minutes ? lp.dateKey : null;
  const r = db.prepare(
    'INSERT INTO jobs(group_id, kind, weekday, monthday, hhmm, args, last_run, created_at) VALUES (?,?,?,?,?,?,?,?)',
  ).run(groupId, p.kind, p.weekday, p.monthday, p.hhmm, p.args, lastRun, Date.now());
  return db.prepare('SELECT * FROM jobs WHERE id = ?').get(Number(r.lastInsertRowid)) as unknown as Job;
}

export const listJobs = (db: DB, groupId: string) =>
  db.prepare('SELECT * FROM jobs WHERE group_id = ? AND active = 1 ORDER BY id').all(groupId) as unknown as Job[];

export function removeJob(db: DB, groupId: string, id: number): boolean {
  return db.prepare('UPDATE jobs SET active = 0 WHERE id = ? AND group_id = ? AND active = 1').run(id, groupId).changes > 0;
}

/** Jobs que devem rodar agora. Marca last_run ANTES de devolver: no máximo uma execução por dia. */
export function takeDueJobs(db: DB, tz: string, now = new Date()): Job[] {
  const lp = localParts(now, tz);
  const all = db.prepare('SELECT * FROM jobs WHERE active = 1').all() as unknown as Job[];
  const due: Job[] = [];
  for (const j of all) {
    const matches = j.weekday !== null ? j.weekday === lp.weekday : j.monthday === lp.day;
    if (!matches || j.last_run === lp.dateKey) continue;
    const late = lp.minutes - j.hhmm;
    if (late < 0 || late > CATCHUP_MIN) continue;
    db.prepare('UPDATE jobs SET last_run = ? WHERE id = ?').run(lp.dateKey, j.id);
    due.push(j);
  }
  return due;
}

export { fmtMoney };
