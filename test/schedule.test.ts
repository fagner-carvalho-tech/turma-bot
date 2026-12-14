import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type DB } from '../src/db.ts';
import { runDueJobs, remind, dunning } from '../src/scheduler.ts';
import { parseSchedule, addJob, localParts, listJobs } from '../src/schedule.ts';
import * as d from '../src/domain.ts';
import { setup as baseSetup, gtext, ADMIN, G, TZ } from './helpers.ts';

const setup = () => baseSetup({ pixKey: 'turmadabola@gmail.com' });
const at = (iso: string) => new Date(iso);

// ───────── parser de agenda ─────────
test('parseSchedule: formatos válidos e erros', () => {
  const ok = (s: string) => parseSchedule(s) as Extract<ReturnType<typeof parseSchedule>, { ok: true }>;
  assert.deepEqual(
    (({ kind, weekday, monthday, hhmm, args }) => ({ kind, weekday, monthday, hhmm, args }))(ok('seg 09:00 convocar Quinta 20h limite 14 valor 25')),
    { kind: 'convocar', weekday: 1, monthday: null, hhmm: 540, args: 'Quinta 20h limite 14 valor 25' },
  );
  assert.equal(ok('Quinta 18h lembrar').hhmm, 1080);
  assert.equal(ok('sábado 9h30 devedores').hhmm, 570);
  const m = ok('dia 5 10:00 mensalidade valor 80');
  assert.equal(m.monthday, 5);
  assert.equal(m.args, 'valor 80,00');
  assert.equal(ok('dia5 10:00 mensalidade 80').monthday, 5);
  for (const bad of ['', 'seg 09:00', 'xyz 09:00 lembrar', 'seg 25:00 lembrar', 'seg 09:00 dançar', 'dia 31 10:00 devedores', 'dia 5 10:00 mensalidade'])
    assert.equal(parseSchedule(bad).ok, false, bad);
});

test('localParts respeita o fuso (segunda 02:00Z ainda é domingo à noite em SP)', () => {
  const p = localParts(at('2026-12-14T02:00:00Z'), TZ);
  assert.equal(p.weekday, 0);
  assert.equal(p.dateKey, '2026-12-13');
  assert.equal(p.minutes, 23 * 60);
  assert.equal(localParts(at('2026-12-14T12:00:00Z'), TZ).weekday, 1); // seg 09:00
});

// ───────── execução ─────────
test('convocar semanal: roda na hora certa, uma vez por dia, e de novo na semana seguinte', async () => {
  const { db, cfg, say } = setup();
  assert.match(gtext(await say(ADMIN, 'Admin', '!agendar seg 09:00 convocar Quinta 20h limite 3 valor 25')), /Agendado #1 seg 09:00/);

  assert.equal((await runDueJobs(db, cfg, at('2026-12-14T11:59:00Z'))).length, 0); // 08:59
  const run = await runDueJobs(db, cfg, at('2026-12-14T12:00:00Z')); // 09:00 segunda
  assert.equal(run.length, 1);
  assert.match(gtext(run[0]!.replies), /Quinta 20h.*aberto/);
  assert.equal(d.openEvent(db, G)?.capacity, 3);
  assert.equal((await runDueJobs(db, cfg, at('2026-12-14T12:01:00Z'))).length, 0); // não repete no dia
  assert.equal((await runDueJobs(db, cfg, at('2026-12-15T12:00:00Z'))).length, 0); // terça: não é o dia
  assert.equal((await runDueJobs(db, cfg, at('2026-12-21T12:00:00Z'))).length, 1); // próxima segunda
});

test('catch-up: bot fora do ar roda até 2h depois, mas não depois disso', async () => {
  const a = setup();
  await a.say(ADMIN, 'Admin', '!agendar qui 18:00 devedores');
  assert.equal((await runDueJobs(a.db, a.cfg, at('2026-12-17T21:30:00Z'))).length, 0); // 18:30, mas sem devedores → silencioso
  assert.equal(listJobs(a.db, G)[0]!.last_run, '2026-12-17'); // mesmo silencioso, conta como executado

  const b = setup();
  await b.say(ADMIN, 'Admin', '!jogo Quinta valor 25');
  await b.say(ADMIN, 'Admin', '!agendar qui 18:00 lembrar');
  assert.equal((await runDueJobs(b.db, b.cfg, at('2026-12-18T00:30:00Z'))).length, 0); // 21:30 local: passou da janela
  const c = setup();
  await c.say(ADMIN, 'Admin', '!jogo Quinta valor 25');
  await c.say(ADMIN, 'Admin', '!agendar qui 18:00 lembrar');
  assert.equal((await runDueJobs(c.db, c.cfg, at('2026-12-17T20:59:00Z'))).length, 0); // 17:59: ainda não é a hora
  assert.equal((await runDueJobs(c.db, c.cfg, at('2026-12-17T23:00:00Z'))).length, 1); // 20:00: exatamente 2h depois, ainda vale
});

test('agendar depois do horário de hoje não dispara na hora', () => {
  const { db } = setup();
  const p = parseSchedule('seg 09:00 lembrar');
  assert.ok(p.ok);
  addJob(db, G, p as any, TZ, at('2026-12-14T15:00:00Z')); // segunda 12:00 local, depois das 09:00
  assert.equal(listJobs(db, G)[0]!.last_run, '2026-12-14');
});

test('mensalidade no dia 5: lança o mês da execução e resume no grupo (sem privado)', async () => {
  const { db, cfg, say } = setup();
  await say(ADMIN, 'Admin', '!membro Maria 5511900000012');
  await say(ADMIN, 'Admin', '!agendar dia 5 10:00 mensalidade valor 20');
  const out = await runDueJobs(db, cfg, at('2026-12-05T13:00:00Z'));
  assert.equal(out.length, 1);
  assert.match(gtext(out[0]!.replies), /Mensalidade 12\/2026 \(R\$ 20,00\) lançada para 2 mensalista/);
  assert.match(gtext(out[0]!.replies), /turmadabola@gmail.com/);
  assert.ok(out[0]!.replies.every((r) => r.to === 'group'));
  const maria = d.findMembers(db, 'Maria')[0]!;
  assert.deepEqual(d.pendingCharges(db, maria.id).map((c) => c.ref), ['2026-12']);
});

test('lembrar: mostra vagas e mensalistas que ainda não responderam; quieto sem jogo', async () => {
  const { db, say } = setup();
  assert.deepEqual(remind(db, G), []);
  await say(ADMIN, 'Admin', '!membro Pedro 5511900000013');
  await say(ADMIN, 'Admin', '!membro Ana 5511900000014');
  await say(ADMIN, 'Admin', '!jogo Quinta limite 4');
  await say('5511900000011', 'João', 'vou');
  await say('5511900000011', 'João', '!convidado Beto Lima');
  await say(ADMIN, 'Admin', '!inativo Ana');
  const t = gtext(remind(db, G));
  assert.match(t, /2\/4 confirmados · faltam 2 vaga/);
  assert.match(t, /Ainda sem resposta: .*Pedro/);
  assert.doesNotMatch(t, /sem resposta:.*(João|Ana|Beto)/);
});

test('devedores: lembrete no grupo com cada pendente, os meses e a chave; quieto sem devedor', async () => {
  const { db, cfg, say } = setup();
  assert.deepEqual(dunning(db, cfg), []);
  await say('5511900000011', 'João', 'oi');
  await say('5511900000012', 'Maria', 'oi');
  await say(ADMIN, 'Admin', '!mensalidade valor 20 mes 02/2026');
  await say(ADMIN, 'Admin', '!mensalidade valor 20 mes 03/2026');
  await say(ADMIN, 'Admin', '!pagou Maria 40');
  await say(ADMIN, 'Admin', '!pagou Admin 40');
  const r = dunning(db, cfg);
  assert.equal(r.length, 1);
  assert.equal(r[0]!.to, 'group');
  assert.match(r[0]!.text, /João: R\$ 40,00 \(02\/2026, 03\/2026\)/);
  assert.doesNotMatch(r[0]!.text, /Maria/);
  assert.match(r[0]!.text, /Pix: \*turmadabola@gmail.com\*/);
});

test('permissões e gerenciamento da agenda', async () => {
  const { db, say } = setup();
  assert.match(gtext(await say('5511900000011', 'João', '!agendar seg 09:00 lembrar')), /só para admin/);
  await say(ADMIN, 'Admin', '!agendar seg 09:00 lembrar');
  await say(ADMIN, 'Admin', '!agendar sex 12:00 devedores');
  assert.match(gtext(await say('5511900000011', 'João', '!agenda')), /#1 seg 09:00 → lembrar[\s\S]*#2 sex 12:00 → devedores/);
  assert.match(gtext(await say(ADMIN, 'Admin', '!desagendar 1')), /removido/);
  assert.doesNotMatch(gtext(await say(ADMIN, 'Admin', '!agenda')), /#1 /);
  assert.match(gtext(await say(ADMIN, 'Admin', '!desagendar 99')), /Não achei/);
  assert.equal(listJobs(db, G).length, 1);
});

test('migração: banco da versão com Mercado Pago é atualizado sem perder dados', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const path = join(mkdtempSync(join(tmpdir(), 'turma-')), 'old.db');
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE members (id INTEGER PRIMARY KEY, phone TEXT NOT NULL UNIQUE, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'avulso' CHECK (kind IN ('mensalista','avulso')), active INTEGER NOT NULL DEFAULT 1, is_admin INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE events (id INTEGER PRIMARY KEY, group_id TEXT NOT NULL, title TEXT NOT NULL, capacity INTEGER NOT NULL, price_cents INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','canceled')), created_at INTEGER NOT NULL);
    CREATE TABLE rsvps (id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES events(id), member_id INTEGER NOT NULL REFERENCES members(id), status TEXT NOT NULL CHECK (status IN ('in','wait','out')), ts INTEGER NOT NULL, UNIQUE (event_id, member_id));
    CREATE TABLE charges (id INTEGER PRIMARY KEY, member_id INTEGER NOT NULL REFERENCES members(id), kind TEXT NOT NULL, ref TEXT NOT NULL, description TEXT NOT NULL, amount_cents INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','canceled')), pix_code TEXT, provider_ref TEXT, canceled_at INTEGER, pix_attempt INTEGER NOT NULL DEFAULT 1, pix_issued_at INTEGER, created_at INTEGER NOT NULL, paid_at INTEGER, UNIQUE (member_id, kind, ref));
    CREATE TABLE ledger (id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('in','out')), amount_cents INTEGER NOT NULL, description TEXT NOT NULL, member_id INTEGER REFERENCES members(id), charge_id INTEGER REFERENCES charges(id), created_at INTEGER NOT NULL);
    INSERT INTO members VALUES (1, '5511900000011', 'João', 'avulso', 1, 0), (2, '5511900000012', 'Maria', 'mensalista', 1, 0);
    INSERT INTO events VALUES (1, 'g1', 'Quinta', 14, 2500, 'open', 1773000000000);
    INSERT INTO rsvps VALUES (1, 1, 1, 'in', 1773000000000);
    INSERT INTO charges VALUES (1, 2, 'mensal', '2026-02', 'Mensalidade 2026-02', 8000, 'paid', 'X', NULL, NULL, 1, NULL, 1773000000000, 1773000000000),
                               (2, 2, 'mensal', '2026-03', 'Mensalidade 2026-03', 8000, 'pending', 'X', NULL, NULL, 1, NULL, 1773000000000, NULL);
    INSERT INTO ledger VALUES (1, 'in', 8000, 'Mensalidade 2026-02', 2, 1, 1773000000000), (2, 'out', 12000, 'Compra: bola', NULL, NULL, 1773000000000);
  `);
  old.close();
  const db: DB = openDb(path);
  assert.equal(d.memberById(db, 1).kind, 'mensalista'); // avulso -> mensalista
  assert.ok(d.openEvent(db, 'g1')?.game_date?.startsWith('2026-03'));
  assert.equal(d.rsvpList(db, 1).confirmed.length, 1);
  assert.deepEqual(d.pendingCharges(db, 2).map((c) => [c.ref, c.due, c.remaining]), [['2026-03', '2026-03-01', 8000]]);
  assert.equal(d.chargeById(db, 1)!.status, 'paid');
  assert.equal(d.balance(db), -4000);
  const l = d.recentEntries(db);
  assert.equal(l.find((e) => e.id === 1)!.category, 'mensalidade');
  assert.equal(l.find((e) => e.id === 2)!.category, 'outros');
  assert.ok(l.every((e) => /^\d{4}-\d{2}-\d{2}$/.test(e.occurred_on)));
  assert.ok(d.listCategories(db).length >= 7);
  // abrir de novo não muda nada
  db.close();
  assert.equal(d.balance(openDb(path)), -4000);
});
