import type { DB } from './db.ts';
import { norm, plain, fmtMonth } from './util.ts';

export type Kind = 'mensalista' | 'convidado';
export type Method = 'pix' | 'dinheiro';
export interface Member { id: number; phone: string | null; name: string; kind: Kind; active: number; is_admin: number; created_at: number }
export interface GameEvent { id: number; group_id: string; title: string; capacity: number; game_date: string | null; status: 'open' | 'closed' | 'canceled'; created_at: number }
export interface Charge { id: number; member_id: number; kind: string; ref: string; due: string; description: string; amount_cents: number; status: 'pending' | 'paid' | 'canceled'; created_at: number; paid_at: number | null; canceled_at: number | null }
/** Pendência com quanto já foi pago e quanto falta. */
export interface OpenCharge extends Charge { paid_cents: number; remaining: number }
export interface Category { id: number; key: string; label: string; kind: 'in' | 'out' | 'both' }
export interface LedgerEntry {
  id: number; kind: 'in' | 'out'; amount_cents: number; category: string; description: string; method: Method;
  occurred_on: string; member_id: number | null; payment_id: number | null; created_by: number | null; created_at: number; deleted_at: number | null;
}

type Row<T> = T | undefined;
const as = <T>(v: unknown) => v as T;

/** Executa fn numa transação (tudo ou nada). */
export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// ───────── membros ─────────
export const memberById = (db: DB, id: number) => as<Member>(db.prepare('SELECT * FROM members WHERE id = ?').get(id));

/** Quem fala no grupo é cadastrado como mensalista. */
export function getOrCreateMember(db: DB, phone: string, name: string, admin = false): Member {
  const cur = as<Row<Member>>(db.prepare('SELECT * FROM members WHERE phone = ?').get(phone));
  if (cur) {
    if (name && cur.name === cur.phone) db.prepare('UPDATE members SET name = ? WHERE id = ?').run(name, cur.id);
    if (admin && !cur.is_admin) db.prepare('UPDATE members SET is_admin = 1 WHERE id = ?').run(cur.id);
    return memberById(db, cur.id);
  }
  const r = db.prepare('INSERT INTO members(phone, name, is_admin, created_at) VALUES (?, ?, ?, ?)').run(phone, name || phone, admin ? 1 : 0, Date.now());
  return memberById(db, Number(r.lastInsertRowid));
}

export function upsertMember(db: DB, phone: string, name: string, kind: Kind): Member {
  const m = getOrCreateMember(db, phone, name);
  db.prepare('UPDATE members SET name = ?, kind = ?, active = 1 WHERE id = ?').run(name, kind, m.id);
  return memberById(db, m.id);
}

/** Busca por pedaço do nome (sem acento). Nome idêntico ganha de quem só contém o trecho. */
export function findMembers(db: DB, query: string, opts: { kind?: Kind; includeInactive?: boolean } = {}): Member[] {
  const q = norm(query);
  if (!q) return [];
  const all = as<Member[]>(db.prepare(`SELECT * FROM members ${opts.includeInactive ? '' : 'WHERE active = 1'} ORDER BY id`).all())
    .filter((m) => !opts.kind || m.kind === opts.kind);
  const exact = all.filter((m) => norm(m.name) === q);
  return exact.length ? exact : all.filter((m) => norm(m.name).includes(q));
}

export const memberByExactName = (db: DB, name: string) =>
  as<Member[]>(db.prepare('SELECT * FROM members ORDER BY id').all()).find((m) => norm(m.name) === norm(name));

export function setKind(db: DB, memberId: number, kind: Kind) {
  db.prepare('UPDATE members SET kind = ? WHERE id = ?').run(kind, memberId);
}

export function setActive(db: DB, memberId: number, active: boolean) {
  db.prepare('UPDATE members SET active = ? WHERE id = ?').run(active ? 1 : 0, memberId);
}

export const activeMensalistas = (db: DB) =>
  as<Member[]>(db.prepare("SELECT * FROM members WHERE kind = 'mensalista' AND active = 1 ORDER BY name").all());

export type GuestResult =
  | { ok: true; guest: Member; reused: boolean }
  | { ok: false; error: 'nome' | 'mensalista' };

/**
 * Convidado precisa de nome + sobrenome (ou apelido) para não confundir com outra pessoa.
 * Se já existe um convidado com exatamente esse nome, é a mesma pessoa voltando: reaproveita.
 */
export function upsertGuest(db: DB, name: string, phone: string | null): GuestResult {
  const clean = name.trim().replace(/\s+/g, ' ');
  if (plain(clean).split(' ').filter((w) => /\p{L}/u.test(w)).length < 2) return { ok: false, error: 'nome' };
  const same = memberByExactName(db, clean);
  if (same && same.kind !== 'convidado') return { ok: false, error: 'mensalista' };
  if (same) {
    if (phone && !same.phone && !db.prepare('SELECT 1 FROM members WHERE phone = ?').get(phone)) {
      db.prepare('UPDATE members SET phone = ? WHERE id = ?').run(phone, same.id);
    }
    db.prepare('UPDATE members SET active = 1 WHERE id = ?').run(same.id);
    return { ok: true, guest: memberById(db, same.id), reused: true };
  }
  const usablePhone = phone && !db.prepare('SELECT 1 FROM members WHERE phone = ?').get(phone) ? phone : null;
  const r = db.prepare("INSERT INTO members(phone, name, kind, created_at) VALUES (?, ?, 'convidado', ?)").run(usablePhone, clean, Date.now());
  return { ok: true, guest: memberById(db, Number(r.lastInsertRowid)), reused: false };
}

// ───────── jogos / confirmação ─────────
export function openEvent(db: DB, groupId: string): GameEvent | undefined {
  return as<Row<GameEvent>>(db.prepare("SELECT * FROM events WHERE group_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1").get(groupId));
}

export function createEvent(db: DB, p: { groupId: string; title: string; capacity: number; gameDate: string }): GameEvent {
  db.prepare("UPDATE events SET status = 'closed' WHERE group_id = ? AND status = 'open'").run(p.groupId);
  const r = db.prepare('INSERT INTO events(group_id, title, capacity, game_date, created_at) VALUES (?,?,?,?,?)')
    .run(p.groupId, p.title, p.capacity, p.gameDate, Date.now());
  return as<GameEvent>(db.prepare('SELECT * FROM events WHERE id = ?').get(Number(r.lastInsertRowid)));
}

export function closeEvent(db: DB, id: number) {
  db.prepare("UPDATE events SET status = 'closed' WHERE id = ?").run(id);
}

export function cancelEvent(db: DB, id: number) {
  db.prepare("UPDATE events SET status = 'canceled' WHERE id = ?").run(id);
}

export interface RsvpResult { status: 'in' | 'wait' | 'out'; changed: boolean; promoted?: Member; position?: number }

export function rsvp(db: DB, ev: GameEvent, memberId: number, want: 'in' | 'out', invitedBy?: number): RsvpResult {
  const cur = as<Row<{ status: string }>>(db.prepare('SELECT status FROM rsvps WHERE event_id = ? AND member_id = ?').get(ev.id, memberId));
  const upsert = db.prepare(
    `INSERT INTO rsvps(event_id, member_id, status, invited_by, ts) VALUES (?,?,?,?,?)
     ON CONFLICT(event_id, member_id) DO UPDATE SET status = excluded.status, ts = excluded.ts,
       invited_by = COALESCE(excluded.invited_by, rsvps.invited_by)`,
  );
  const countIn = () => as<{ n: number }>(db.prepare("SELECT COUNT(*) n FROM rsvps WHERE event_id = ? AND status = 'in'").get(ev.id)).n;

  if (want === 'in') {
    if (cur && cur.status !== 'out') return { status: cur.status as 'in' | 'wait', changed: false, position: waitPosition(db, ev.id, memberId) };
    const status = countIn() < ev.capacity ? 'in' : 'wait';
    upsert.run(ev.id, memberId, status, invitedBy ?? null, Date.now());
    return { status, changed: true, position: status === 'wait' ? waitPosition(db, ev.id, memberId) : undefined };
  }

  if (!cur || cur.status === 'out') {
    if (!cur) upsert.run(ev.id, memberId, 'out', null, Date.now());
    return { status: 'out', changed: !cur };
  }
  const wasIn = cur.status === 'in';
  upsert.run(ev.id, memberId, 'out', null, Date.now());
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

export type ListedMember = Member & { rstatus: string; invited_by: number | null; inviter_name: string | null };

export function rsvpList(db: DB, eventId: number) {
  const rows = as<ListedMember[]>(
    db.prepare(
      `SELECT m.*, r.status AS rstatus, r.invited_by, i.name AS inviter_name
       FROM rsvps r JOIN members m ON m.id = r.member_id LEFT JOIN members i ON i.id = r.invited_by
       WHERE r.event_id = ? ORDER BY r.ts, r.id`,
    ).all(eventId),
  );
  return {
    confirmed: rows.filter((r) => r.rstatus === 'in'),
    waiting: rows.filter((r) => r.rstatus === 'wait'),
    out: rows.filter((r) => r.rstatus === 'out'),
  };
}

// ───────── mensalidades (pendências) ─────────
export const chargeById = (db: DB, id: number) => as<Row<Charge>>(db.prepare('SELECT * FROM charges WHERE id = ?').get(id));

const allocatedTo = (db: DB, chargeId: number) =>
  as<{ s: number | null }>(db.prepare('SELECT SUM(amount_cents) s FROM allocations WHERE charge_id = ?').get(chargeId)).s ?? 0;

const withPaid = (db: DB, c: Charge): OpenCharge => {
  const paid = allocatedTo(db, c.id);
  return { ...c, paid_cents: paid, remaining: Math.max(0, c.amount_cents - paid) };
};

/** Pendências do membro, das mais antigas para as mais novas. */
export const pendingCharges = (db: DB, memberId: number): OpenCharge[] =>
  as<Charge[]>(db.prepare("SELECT * FROM charges WHERE member_id = ? AND status = 'pending' ORDER BY due, id").all(memberId))
    .map((c) => withPaid(db, c));

/** Lança a mensalidade do mês (uma vez por pessoa por mês) e já usa o crédito que a pessoa tiver. */
export function createMonthly(db: DB, memberId: number, month: string, amountCents: number): { charge: Charge; coveredByCredit: boolean } | null {
  return tx(db, () => {
    const r = db.prepare(
      "INSERT OR IGNORE INTO charges(member_id, kind, ref, due, description, amount_cents, created_at) VALUES (?, 'mensal', ?, ?, ?, ?, ?)",
    ).run(memberId, month, `${month}-01`, `Mensalidade ${fmtMonth(month)}`, amountCents, Date.now());
    if (r.changes === 0) return null;
    applyCredit(db, memberId);
    const charge = chargeById(db, Number(r.lastInsertRowid))!;
    return { charge, coveredByCredit: charge.status === 'paid' };
  });
}

const unallocated = (db: DB, paymentId: number) =>
  as<{ r: number }>(db.prepare(
    'SELECT p.amount_cents - COALESCE((SELECT SUM(amount_cents) FROM allocations WHERE payment_id = p.id), 0) AS r FROM payments p WHERE p.id = ?',
  ).get(paymentId)).r;

/** Distribui o que sobrou de um pagamento nas pendências (mais antigas primeiro, ou só nas indicadas). */
function allocate(db: DB, paymentId: number, memberId: number, only?: number[]): { charge: Charge; amount: number; full: boolean }[] {
  let left = unallocated(db, paymentId);
  const out: { charge: Charge; amount: number; full: boolean }[] = [];
  for (const c of pendingCharges(db, memberId)) {
    if (left <= 0) break;
    if (only && !only.includes(c.id)) continue;
    const amount = Math.min(left, c.remaining);
    if (amount <= 0) continue;
    db.prepare('INSERT INTO allocations(payment_id, charge_id, amount_cents) VALUES (?,?,?)').run(paymentId, c.id, amount);
    left -= amount;
    const full = amount === c.remaining;
    if (full) db.prepare("UPDATE charges SET status = 'paid', paid_at = ? WHERE id = ?").run(Date.now(), c.id);
    out.push({ charge: c, amount, full });
  }
  return out;
}

/** Usa o crédito (pagamentos com sobra) do membro nas pendências abertas. */
export function applyCredit(db: DB, memberId: number) {
  const pays = as<{ id: number }[]>(db.prepare('SELECT id FROM payments WHERE member_id = ? ORDER BY id').all(memberId));
  for (const p of pays) if (unallocated(db, p.id) > 0) allocate(db, p.id, memberId);
}

/** Crédito = tudo que a pessoa pagou e ainda não foi usado em nenhuma pendência. */
export function creditOf(db: DB, memberId: number): number {
  return as<{ c: number | null }>(db.prepare(
    `SELECT SUM(p.amount_cents - COALESCE((SELECT SUM(amount_cents) FROM allocations a WHERE a.payment_id = p.id), 0)) c
     FROM payments p WHERE p.member_id = ?`,
  ).get(memberId)).c ?? 0;
}

export interface PaymentResult {
  paymentId: number; ledgerId: number; amountCents: number;
  covered: { charge: Charge; amount: number; full: boolean }[]; credit: number; stillPending: OpenCharge[];
}

/**
 * Registra dinheiro recebido de um membro: entra no caixa (categoria mensalidade, na data do pagamento)
 * e quita as pendências mais antigas primeiro. O que sobrar vira crédito.
 * `only`: quita só estas pendências (o resto do valor, se houver, também vira crédito).
 */
export function registerPayment(
  db: DB,
  p: { memberId: number; amountCents: number; method: Method; source: 'comprovante' | 'manual'; paidOn: string; createdBy?: number; only?: number[] },
): PaymentResult {
  return tx(db, () => {
    const m = memberById(db, p.memberId);
    const r = db.prepare('INSERT INTO payments(member_id, amount_cents, method, source, paid_on, created_at) VALUES (?,?,?,?,?,?)')
      .run(p.memberId, p.amountCents, p.method, p.source, p.paidOn, Date.now());
    const paymentId = Number(r.lastInsertRowid);
    const covered = allocate(db, paymentId, p.memberId, p.only);
    const refs = covered.map((c) => (c.charge.kind === 'mensal' ? fmtMonth(c.charge.ref) : c.charge.description) + (c.full ? '' : ' (parcial)'));
    const desc = `${m.name}${refs.length ? ` — ${refs.join(', ')}` : ' — crédito'}`;
    const ledgerId = addEntry(db, {
      kind: 'in', amountCents: p.amountCents, category: 'mensalidade', description: desc, method: p.method,
      occurredOn: p.paidOn, memberId: p.memberId, paymentId, createdBy: p.createdBy,
    });
    return { paymentId, ledgerId, amountCents: p.amountCents, covered, credit: creditOf(db, p.memberId), stillPending: pendingCharges(db, p.memberId) };
  });
}

/**
 * Cancela (perdoa) uma pendência. O que já tinha sido pago nela volta a ser crédito da pessoa
 * e é usado nas outras pendências.
 */
export function cancelCharge(db: DB, chargeId: number): boolean {
  return tx(db, () => {
    const c = chargeById(db, chargeId);
    if (!c || c.status !== 'pending') return false;
    db.prepare('DELETE FROM allocations WHERE charge_id = ?').run(c.id);
    db.prepare("UPDATE charges SET status = 'canceled', canceled_at = ? WHERE id = ?").run(Date.now(), c.id);
    applyCredit(db, c.member_id);
    return true;
  });
}

export function debtors(db: DB) {
  const rows = as<{ member_id: number; name: string }[]>(
    db.prepare("SELECT DISTINCT m.id AS member_id, m.name FROM charges c JOIN members m ON m.id = c.member_id WHERE c.status = 'pending'").all(),
  );
  return rows
    .map((r) => {
      const pend = pendingCharges(db, r.member_id);
      return { ...r, total: pend.reduce((s, c) => s + c.remaining, 0), n: pend.length, charges: pend };
    })
    .filter((r) => r.total > 0)
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
}

// ───────── categorias ─────────
export const listCategories = (db: DB) => as<Category[]>(db.prepare('SELECT * FROM categories ORDER BY label').all());

/** Acha a categoria pelo nome (sem acento/maiúscula) que sirva para entrada ('in') ou saída ('out'). */
export function findCategory(db: DB, name: string, kind: 'in' | 'out'): Category | undefined {
  const key = plain(name).replace(/\s+/g, '');
  if (!key) return undefined;
  return listCategories(db).find((c) => c.key === key && (c.kind === kind || c.kind === 'both'));
}

export const categoriesFor = (db: DB, kind: 'in' | 'out') => listCategories(db).filter((c) => c.kind === kind || c.kind === 'both');

export function addCategory(db: DB, label: string, kind: 'in' | 'out' | 'both'): Category | null {
  const key = plain(label).replace(/\s+/g, '');
  if (!key) return null;
  const r = db.prepare('INSERT OR IGNORE INTO categories(key, label, kind) VALUES (?,?,?)').run(key, label.trim(), kind);
  return r.changes ? as<Category>(db.prepare('SELECT * FROM categories WHERE key = ?').get(key)) : null;
}

export const categoryLabel = (db: DB, key: string) =>
  as<Row<{ label: string }>>(db.prepare('SELECT label FROM categories WHERE key = ?').get(key))?.label ?? key;

// ───────── caixa ─────────
export function addEntry(
  db: DB,
  e: { kind: 'in' | 'out'; amountCents: number; category: string; description: string; method: Method; occurredOn: string; memberId?: number; paymentId?: number; createdBy?: number },
): number {
  const r = db.prepare(
    `INSERT INTO ledger(kind, amount_cents, category, description, method, occurred_on, member_id, payment_id, created_by, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(e.kind, e.amountCents, e.category, e.description, e.method, e.occurredOn, e.memberId ?? null, e.paymentId ?? null, e.createdBy ?? null, Date.now());
  return Number(r.lastInsertRowid);
}

export const entryById = (db: DB, id: number) =>
  as<Row<LedgerEntry>>(db.prepare('SELECT * FROM ledger WHERE id = ? AND deleted_at IS NULL').get(id));

export const recentEntries = (db: DB, n = 10) =>
  as<LedgerEntry[]>(db.prepare('SELECT * FROM ledger WHERE deleted_at IS NULL ORDER BY occurred_on DESC, id DESC LIMIT ?').all(n));

/**
 * Apaga um lançamento errado. Se era o pagamento de alguém, o pagamento é desfeito:
 * as mensalidades que ele quitou voltam a ficar pendentes, e o comprovante pode ser mandado de novo.
 */
export function deleteEntry(db: DB, id: number): { entry: LedgerEntry; reopened: Charge[] } | null {
  return tx(db, () => {
    const e = entryById(db, id);
    if (!e) return null;
    const reopened: Charge[] = [];
    if (e.payment_id) {
      const ids = as<{ charge_id: number }[]>(db.prepare('SELECT DISTINCT charge_id FROM allocations WHERE payment_id = ?').all(e.payment_id));
      db.prepare('DELETE FROM allocations WHERE payment_id = ?').run(e.payment_id);
      for (const { charge_id } of ids) {
        const c = chargeById(db, charge_id)!;
        if (c.status === 'paid' && allocatedTo(db, c.id) < c.amount_cents) {
          db.prepare("UPDATE charges SET status = 'pending', paid_at = NULL WHERE id = ?").run(c.id);
          reopened.push(c);
        }
      }
      db.prepare('UPDATE ledger SET payment_id = NULL WHERE id = ?').run(id);
      db.prepare('DELETE FROM payments WHERE id = ?').run(e.payment_id);
      if (e.member_id) applyCredit(db, e.member_id);
    }
    db.prepare('DELETE FROM receipts WHERE ledger_id = ?').run(id);
    db.prepare('UPDATE ledger SET deleted_at = ? WHERE id = ?').run(Date.now(), id);
    return { entry: e, reopened };
  });
}

export function balance(db: DB, method?: Method): number {
  const r = as<{ b: number | null }>(
    db.prepare(
      `SELECT SUM(CASE kind WHEN 'in' THEN amount_cents ELSE -amount_cents END) AS b FROM ledger
       WHERE deleted_at IS NULL ${method ? 'AND method = ?' : ''}`,
    ).get(...(method ? [method] : [])),
  );
  return r.b ?? 0;
}

/** Entradas e saídas por categoria entre duas datas (inclusive), pela data do fato. */
export function statement(db: DB, from: string, to: string) {
  const rows = as<{ kind: 'in' | 'out'; category: string; total: number; n: number }[]>(
    db.prepare(
      `SELECT kind, category, SUM(amount_cents) total, COUNT(*) n FROM ledger
       WHERE deleted_at IS NULL AND occurred_on BETWEEN ? AND ? GROUP BY kind, category ORDER BY total DESC`,
    ).all(from, to),
  );
  const sum = (k: 'in' | 'out') => rows.filter((r) => r.kind === k).reduce((s, r) => s + r.total, 0);
  return { rows, totalIn: sum('in'), totalOut: sum('out') };
}

// ───────── comprovantes ─────────
export function receiptSeen(db: DB, fileHash: string, e2e: string | null): { ledger_id: number | null } | undefined {
  return as<Row<{ ledger_id: number | null }>>(
    db.prepare('SELECT ledger_id FROM receipts WHERE file_hash = ? OR (e2e IS NOT NULL AND e2e = ?)').get(fileHash, e2e),
  );
}

export function saveReceipt(db: DB, r: { memberId: number; fileHash: string; e2e: string | null; ledgerId: number }) {
  db.prepare('INSERT INTO receipts(member_id, e2e, file_hash, ledger_id, created_at) VALUES (?,?,?,?,?)')
    .run(r.memberId, r.e2e, r.fileHash, r.ledgerId, Date.now());
}

// ───────── visão geral (simulador) ─────────
export function snapshot(db: DB, groupId: string) {
  const ev = openEvent(db, groupId);
  return {
    event: ev ?? null,
    rsvps: ev ? rsvpList(db, ev.id) : null,
    debtors: debtors(db).map(({ charges: _c, ...d }) => d),
    balance: balance(db),
    balancePix: balance(db, 'pix'),
    balanceCash: balance(db, 'dinheiro'),
    ledger: recentEntries(db, 8),
    members: as<Member[]>(db.prepare('SELECT * FROM members ORDER BY name').all()),
  };
}
