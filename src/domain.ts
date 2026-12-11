import type { DB } from './db.ts';
import type { PixProvider } from './pix.ts';
import { norm } from './util.ts';

export interface Member { id: number; phone: string; name: string; kind: 'mensalista' | 'avulso'; active: number; is_admin: number }
export interface GameEvent { id: number; group_id: string; title: string; capacity: number; price_cents: number; status: 'open' | 'closed' | 'canceled'; created_at: number }
export interface Charge { id: number; member_id: number; kind: string; ref: string; description: string; amount_cents: number; status: 'pending' | 'paid' | 'canceled'; pix_code: string | null; provider_ref: string | null; canceled_at: number | null; pix_attempt: number; pix_issued_at: number | null; created_at: number; paid_at: number | null }

type Row<T> = T | undefined;
const as = <T>(v: unknown) => v as T;

// ───────── membros ─────────
export function getOrCreateMember(db: DB, phone: string, name: string, admin = false): Member {
  const cur = as<Row<Member>>(db.prepare('SELECT * FROM members WHERE phone = ?').get(phone));
  if (cur) {
    if (name && cur.name === cur.phone) db.prepare('UPDATE members SET name = ? WHERE id = ?').run(name, cur.id);
    if (admin && !cur.is_admin) db.prepare('UPDATE members SET is_admin = 1 WHERE id = ?').run(cur.id);
    return as<Member>(db.prepare('SELECT * FROM members WHERE id = ?').get(cur.id));
  }
  const r = db.prepare('INSERT INTO members(phone, name, is_admin) VALUES (?, ?, ?)').run(phone, name || phone, admin ? 1 : 0);
  return as<Member>(db.prepare('SELECT * FROM members WHERE id = ?').get(Number(r.lastInsertRowid)));
}

export function upsertMember(db: DB, phone: string, name: string, kind: Member['kind']): Member {
  const m = getOrCreateMember(db, phone, name);
  db.prepare('UPDATE members SET name = ?, kind = ?, active = 1 WHERE id = ?').run(name, kind, m.id);
  return as<Member>(db.prepare('SELECT * FROM members WHERE id = ?').get(m.id));
}

export function findMembers(db: DB, query: string): Member[] {
  const q = norm(query);
  if (!q) return [];
  return as<Member[]>(db.prepare('SELECT * FROM members WHERE active = 1').all()).filter((m) => norm(m.name).includes(q));
}

export function setKind(db: DB, memberId: number, kind: Member['kind']) {
  db.prepare('UPDATE members SET kind = ? WHERE id = ?').run(kind, memberId);
}

export const memberById = (db: DB, id: number) => as<Member>(db.prepare('SELECT * FROM members WHERE id = ?').get(id));

// ───────── jogos / confirmação ─────────
export function openEvent(db: DB, groupId: string): GameEvent | undefined {
  return as<Row<GameEvent>>(db.prepare("SELECT * FROM events WHERE group_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1").get(groupId));
}

export function createEvent(db: DB, p: { groupId: string; title: string; capacity: number; priceCents: number }): GameEvent {
  db.prepare("UPDATE events SET status = 'closed' WHERE group_id = ? AND status = 'open'").run(p.groupId);
  const r = db.prepare('INSERT INTO events(group_id, title, capacity, price_cents, created_at) VALUES (?,?,?,?,?)')
    .run(p.groupId, p.title, p.capacity, p.priceCents, Date.now());
  return as<GameEvent>(db.prepare('SELECT * FROM events WHERE id = ?').get(Number(r.lastInsertRowid)));
}

export function closeEvent(db: DB, id: number) {
  db.prepare("UPDATE events SET status = 'closed' WHERE id = ?").run(id);
}

export interface RsvpResult { status: 'in' | 'wait' | 'out'; changed: boolean; promoted?: Member; position?: number }

export function rsvp(db: DB, ev: GameEvent, memberId: number, want: 'in' | 'out'): RsvpResult {
  const cur = as<Row<{ status: string }>>(db.prepare('SELECT status FROM rsvps WHERE event_id = ? AND member_id = ?').get(ev.id, memberId));
  const upsert = db.prepare(
    'INSERT INTO rsvps(event_id, member_id, status, ts) VALUES (?,?,?,?) ON CONFLICT(event_id, member_id) DO UPDATE SET status = excluded.status, ts = excluded.ts',
  );
  const countIn = () => as<{ n: number }>(db.prepare("SELECT COUNT(*) n FROM rsvps WHERE event_id = ? AND status = 'in'").get(ev.id)).n;

  if (want === 'in') {
    if (cur && cur.status !== 'out') return { status: cur.status as 'in' | 'wait', changed: false, position: waitPosition(db, ev.id, memberId) };
    const status = countIn() < ev.capacity ? 'in' : 'wait';
    upsert.run(ev.id, memberId, status, Date.now());
    return { status, changed: true, position: status === 'wait' ? waitPosition(db, ev.id, memberId) : undefined };
  }

  if (cur?.status === 'out') return { status: 'out', changed: false };
  const wasIn = cur?.status === 'in';
  upsert.run(ev.id, memberId, 'out', Date.now());
  let promoted: Member | undefined;
  if (wasIn) {
    const next = as<Row<{ member_id: number }>>(
      db.prepare("SELECT member_id FROM rsvps WHERE event_id = ? AND status = 'wait' ORDER BY ts, id LIMIT 1").get(ev.id),
    );
    if (next) {
      db.prepare("UPDATE rsvps SET status = 'in' WHERE event_id = ? AND member_id = ?").run(ev.id, next.member_id);
      promoted = memberById(db, next.member_id);
    }
  }
  return { status: 'out', changed: true, promoted };
}

function waitPosition(db: DB, eventId: number, memberId: number): number | undefined {
  const rows = as<{ member_id: number }[]>(
    db.prepare("SELECT member_id FROM rsvps WHERE event_id = ? AND status = 'wait' ORDER BY ts, id").all(eventId),
  );
  const i = rows.findIndex((r) => r.member_id === memberId);
  return i >= 0 ? i + 1 : undefined;
}

export function rsvpList(db: DB, eventId: number) {
  const rows = as<(Member & { rstatus: string })[]>(
    db.prepare(
      'SELECT m.*, r.status AS rstatus FROM rsvps r JOIN members m ON m.id = r.member_id WHERE r.event_id = ? ORDER BY r.ts, r.id',
    ).all(eventId),
  );
  return {
    confirmed: rows.filter((r) => r.rstatus === 'in'),
    waiting: rows.filter((r) => r.rstatus === 'wait'),
    out: rows.filter((r) => r.rstatus === 'out'),
  };
}

// ───────── cobranças ─────────
export async function createCharge(
  db: DB,
  pix: PixProvider,
  p: { memberId: number; kind: 'jogo' | 'mensal' | 'compra'; ref: string; description: string; amountCents: number },
): Promise<Charge | null> {
  const r = db.prepare(
    "INSERT OR IGNORE INTO charges(member_id, kind, ref, description, amount_cents, created_at) VALUES (?,?,?,?,?,?)",
  ).run(p.memberId, p.kind, p.ref, p.description, p.amountCents, Date.now());
  if (r.changes === 0) return null; // já existia
  const id = Number(r.lastInsertRowid);
  let code: string;
  let ref: string | undefined;
  try {
    ({ code, ref } = await pix.createCharge({ id, amountCents: p.amountCents, description: p.description }));
  } catch (e) {
    // Provedor falhou: desfaz a linha, senão o UNIQUE impediria de tentar de novo depois.
    db.prepare('DELETE FROM charges WHERE id = ?').run(id);
    throw e;
  }
  db.prepare('UPDATE charges SET pix_code = ?, provider_ref = ?, pix_issued_at = ? WHERE id = ?').run(code, ref ?? null, Date.now(), id);
  return as<Charge>(db.prepare('SELECT * FROM charges WHERE id = ?').get(id));
}

/** O código Pix atual já passou do prazo que assumimos? (TTL configurável; por padrão 24h) */
export const pixIsStale = (c: Charge, ttlMs: number, now = Date.now()): boolean =>
  now - (c.pix_issued_at ?? c.created_at) > ttlMs;

/** Emite um Pix novo para a mesma cobrança (attempt+1). Se o provedor falhar, o código antigo permanece. */
export async function refreshPix(db: DB, pix: PixProvider, c: Charge): Promise<Charge> {
  const attempt = c.pix_attempt + 1;
  const { code, ref } = await pix.createCharge({ id: c.id, amountCents: c.amount_cents, description: c.description, attempt });
  // O Pix velho é aposentado: cancela no provedor para não ficar um código "vivo" a mais.
  if (c.provider_ref && pix.cancel) await pix.cancel(c.provider_ref).catch((e) => console.error('[pix] não cancelou o código antigo', e));
  db.prepare('UPDATE charges SET pix_code = ?, provider_ref = ?, pix_attempt = ?, pix_issued_at = ? WHERE id = ?')
    .run(code, ref ?? null, attempt, Date.now(), c.id);
  return as<Charge>(db.prepare('SELECT * FROM charges WHERE id = ?').get(c.id));
}

export const pendingCharges = (db: DB, memberId: number) =>
  as<Charge[]>(db.prepare("SELECT * FROM charges WHERE member_id = ? AND status = 'pending' ORDER BY id").all(memberId));

/**
 * Idempotente: pagar duas vezes a mesma cobrança lança no caixa uma vez só.
 * Uma cobrança CANCELADA que acabe sendo paga (pagou antes de o cancelamento chegar ao banco)
 * é registrada mesmo assim: o dinheiro entrou e precisa aparecer no caixa.
 */
export function markPaid(db: DB, chargeId: number): boolean {
  const c = as<Row<Charge>>(db.prepare('SELECT * FROM charges WHERE id = ?').get(chargeId));
  if (!c || c.status === 'paid') return false;
  db.prepare("UPDATE charges SET status = 'paid', paid_at = ? WHERE id = ?").run(Date.now(), chargeId);
  db.prepare("INSERT INTO ledger(kind, amount_cents, description, member_id, charge_id, created_at) VALUES ('in', ?, ?, ?, ?, ?)")
    .run(c.amount_cents, c.description, c.member_id, c.id, Date.now());
  return true;
}

// ───────── cancelamentos ─────────
export const chargeById = (db: DB, id: number) => as<Row<Charge>>(db.prepare('SELECT * FROM charges WHERE id = ?').get(id));

/** Cancela uma cobrança pendente (e o Pix no provedor). Paga ou já cancelada: não mexe. */
export async function cancelCharge(db: DB, pix: PixProvider, c: Charge): Promise<boolean> {
  if (c.status !== 'pending') return false;
  if (c.provider_ref && pix.cancel) {
    // Falha no provedor não impede o cancelamento local; se o código antigo for pago mesmo assim, markPaid registra.
    await pix.cancel(c.provider_ref).catch((e) => console.error('[pix] falha ao cancelar no provedor', e));
  }
  return db.prepare("UPDATE charges SET status = 'canceled', canceled_at = ? WHERE id = ? AND status = 'pending'")
    .run(Date.now(), c.id).changes > 0;
}

/** Cancela o jogo e as cobranças pendentes dele. Devolve quem teve cobrança cancelada e quem já tinha pago. */
export async function cancelEvent(db: DB, pix: PixProvider, ev: GameEvent) {
  db.prepare("UPDATE events SET status = 'canceled' WHERE id = ?").run(ev.id);
  const of = (status: string) => as<Charge[]>(
    db.prepare("SELECT * FROM charges WHERE kind = 'jogo' AND ref = ? AND status = ?").all(String(ev.id), status),
  );
  const canceled: Charge[] = [];
  for (const c of of('pending')) if (await cancelCharge(db, pix, c)) canceled.push(c);
  return { canceled, paid: of('paid') };
}

export function debtors(db: DB) {
  return as<{ member_id: number; name: string; total: number; n: number }[]>(
    db.prepare(
      `SELECT m.id AS member_id, m.name, SUM(c.amount_cents) AS total, COUNT(*) AS n
       FROM charges c JOIN members m ON m.id = c.member_id
       WHERE c.status = 'pending' GROUP BY m.id ORDER BY total DESC`,
    ).all(),
  );
}

// ───────── caixa e compras ─────────
export function balance(db: DB): number {
  const r = as<{ b: number | null }>(
    db.prepare("SELECT SUM(CASE kind WHEN 'in' THEN amount_cents ELSE -amount_cents END) AS b FROM ledger").get(),
  );
  return r.b ?? 0;
}

export const recentLedger = (db: DB, n = 5) =>
  as<{ kind: 'in' | 'out'; amount_cents: number; description: string }[]>(
    db.prepare('SELECT kind, amount_cents, description FROM ledger ORDER BY id DESC LIMIT ?').all(n),
  );

export function addLedger(db: DB, kind: 'in' | 'out', amountCents: number, description: string, memberId?: number) {
  db.prepare('INSERT INTO ledger(kind, amount_cents, description, member_id, created_at) VALUES (?,?,?,?,?)')
    .run(kind, amountCents, description, memberId ?? null, Date.now());
}

export async function createPurchase(
  db: DB,
  pix: PixProvider,
  p: { description: string; totalCents: number; createdBy: number; split: Member[] },
) {
  const r = db.prepare('INSERT INTO purchases(description, total_cents, created_by, created_at) VALUES (?,?,?,?)')
    .run(p.description, p.totalCents, p.createdBy, Date.now());
  const purchaseId = Number(r.lastInsertRowid);
  addLedger(db, 'out', p.totalCents, `Compra: ${p.description}`);
  const share = Math.ceil(p.totalCents / Math.max(1, p.split.length));
  const charges: Charge[] = [];
  for (const m of p.split) {
    const c = await createCharge(db, pix, {
      memberId: m.id, kind: 'compra', ref: String(purchaseId), description: `Rateio: ${p.description}`, amountCents: share,
    });
    if (c) charges.push(c);
  }
  return { purchaseId, share, charges };
}

// ───────── visão geral (painel / simulador) ─────────
export function snapshot(db: DB, groupId: string) {
  const ev = openEvent(db, groupId);
  return {
    event: ev ?? null,
    rsvps: ev ? rsvpList(db, ev.id) : null,
    debtors: debtors(db),
    balance: balance(db),
    ledger: recentLedger(db, 8),
    members: as<Member[]>(db.prepare('SELECT * FROM members ORDER BY name').all()),
  };
}
