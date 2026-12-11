import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type DB } from '../src/db.ts';
import { MockPix, type PixProvider } from '../src/pix.ts';
import { handle, type Config, type Reply } from '../src/commands.ts';
import { runDueJobs, remind, dunning } from '../src/scheduler.ts';
import { parseSchedule, addJob, localParts, listJobs } from '../src/schedule.ts';
import * as d from '../src/domain.ts';
import { MercadoPagoPix } from '../src/mercadopago.ts';

const ADMIN = '5511900000001';
const G = 'g1';
const TZ = 'America/Sao_Paulo';

/** Provedor que registra as chamadas e pode ser "derrubado". */
function recorder() {
  const calls: { id: number; attempt?: number }[] = [];
  const state = { fail: false };
  const pix: PixProvider = {
    async createCharge(p) {
      if (state.fail) throw new Error('provedor fora do ar');
      calls.push({ id: p.id, attempt: p.attempt });
      return { code: `CODE-${p.id}-v${p.attempt ?? 1}` };
    },
  };
  return { pix, calls, state };
}

function setup(pix: PixProvider = new MockPix()) {
  const db = openDb(':memory:');
  const cfg: Config = { admins: new Set([ADMIN]), pix, tz: TZ };
  const say = (phone: string, name: string, text: string): Promise<Reply[]> =>
    handle(db, { groupId: G, senderPhone: phone, senderName: name, text }, cfg);
  return { db, cfg, say };
}
const gtext = (r: Reply[]) => r.filter((x) => x.to === 'group').map((x) => x.text).join('\n');
const dms = (r: Reply[]) => r.filter((x) => x.to !== 'group');
const at = (iso: string) => new Date(iso);

// ───────── Pix vencido ─────────
test('!pix regenera só o código vencido (attempt+1) e preserva o que ainda vale', async () => {
  const rec = recorder();
  const { db, say } = setup(rec.pix);
  await say(ADMIN, 'Admin', '!jogo Quinta limite 10 valor 25');
  await say('5511900000011', 'João', 'vou');
  await say(ADMIN, 'Admin', '!cobrar');
  assert.equal(rec.calls.length, 1);

  const fresh = await say('5511900000011', 'João', '!pix');
  assert.equal(rec.calls.length, 1); // não regenerou: ainda vale
  assert.match(dms(fresh)[0]!.text, /CODE-1-v1/);

  db.prepare('UPDATE charges SET pix_issued_at = ?').run(Date.now() - 25 * 3_600_000); // venceu
  const renewed = await say('5511900000011', 'João', '!pix');
  assert.deepEqual(rec.calls[1], { id: 1, attempt: 2 });
  assert.match(dms(renewed)[0]!.text, /CODE-1-v2/);
  assert.equal((db.prepare('SELECT pix_attempt a FROM charges').get() as any).a, 2);
});

test('!pix: se o provedor falhar, não manda código morto e avisa', async () => {
  const rec = recorder();
  const { db, say } = setup(rec.pix);
  await say(ADMIN, 'Admin', '!jogo Quinta valor 25');
  await say('5511900000011', 'João', 'vou');
  await say(ADMIN, 'Admin', '!cobrar');
  db.prepare('UPDATE charges SET pix_issued_at = ?').run(Date.now() - 48 * 3_600_000);
  rec.state.fail = true;
  const r = await say('5511900000011', 'João', '!pix');
  assert.equal(dms(r).length, 0);
  assert.match(gtext(r), /não consegui gerar/);
  assert.equal((db.prepare('SELECT pix_attempt a FROM charges').get() as any).a, 1); // nada mudou
});

test('Mercado Pago: regenerar usa nova chave de idempotência', async () => {
  const keys: string[] = [];
  const fetchFn = (async (_u: string, init: RequestInit) => {
    keys.push((init.headers as Record<string, string>)['x-idempotency-key']!);
    return { ok: true, status: 201, json: async () => ({ point_of_interaction: { transaction_data: { qr_code: 'Q' } } }) } as Response;
  }) as typeof fetch;
  const mp = new MercadoPagoPix({ accessToken: 't', notificationUrl: 'https://x/w', payerEmail: 'p@x', fetchFn });
  await mp.createCharge({ id: 7, amountCents: 100, description: 'x' });
  await mp.createCharge({ id: 7, amountCents: 100, description: 'x', attempt: 2 });
  assert.deepEqual(keys, ['turma-charge-7-1', 'turma-charge-7-2']);
});

test('migração: banco antigo (sem colunas novas) é atualizado ao abrir', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const path = join(mkdtempSync(join(tmpdir(), 'turma-')), 'old.db');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE members (id INTEGER PRIMARY KEY, phone TEXT UNIQUE, name TEXT, kind TEXT DEFAULT 'avulso', active INTEGER DEFAULT 1, is_admin INTEGER DEFAULT 0);
    CREATE TABLE charges (id INTEGER PRIMARY KEY, member_id INTEGER, kind TEXT, ref TEXT, description TEXT, amount_cents INTEGER, status TEXT DEFAULT 'pending', pix_code TEXT, created_at INTEGER, paid_at INTEGER, UNIQUE(member_id, kind, ref));`);
  old.close();
  const db: DB = openDb(path);
  const cols = (db.prepare('PRAGMA table_info(charges)').all() as unknown as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes('pix_attempt') && cols.includes('pix_issued_at'));
});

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

test('mensalidade no dia 5: cobra mensalistas por DM e resume no grupo', async () => {
  const { db, cfg, say } = setup();
  await say(ADMIN, 'Admin', '!membro Maria 5511900000012 mensalista');
  await say(ADMIN, 'Admin', '!agendar dia 5 10:00 mensalidade valor 80');
  const out = await runDueJobs(db, cfg, at('2026-12-05T13:00:00Z'));
  assert.equal(out.length, 1);
  assert.match(gtext(out[0]!.replies), /Mensalidade 20\d\d-\d\d.*1 mensalista/);
  assert.equal(dms(out[0]!.replies)[0]!.to, '5511900000012');
  assert.match(dms(out[0]!.replies)[0]!.text, /R\$ 80,00/);
});

test('lembrar: mostra vagas e quem ainda não respondeu; quieto sem jogo', async () => {
  const { db, say } = setup();
  assert.deepEqual(remind(db, G), []);
  await say(ADMIN, 'Admin', '!membro Pedro 5511900000013 avulso');
  await say(ADMIN, 'Admin', '!membro Ana 5511900000014 avulso');
  await say(ADMIN, 'Admin', '!jogo Quinta limite 4');
  await say('5511900000011', 'João', 'vou');
  const t = gtext(remind(db, G));
  assert.match(t, /1\/4 confirmados · faltam 3 vaga/);
  assert.match(t, /Ainda sem resposta: .*Pedro/);
  assert.match(t, /Ainda sem resposta: .*Ana/);
  assert.doesNotMatch(t, /sem resposta:.*João/);
});

test('devedores: DM com Pix para cada pendente (regenerando vencidos) e resumo no grupo', async () => {
  const rec = recorder();
  const { db, cfg, say } = setup(rec.pix);
  assert.deepEqual(await dunning(db, cfg), []); // ninguém devendo → silencioso
  await say(ADMIN, 'Admin', '!jogo Quinta valor 25');
  await say('5511900000011', 'João', 'vou');
  await say('5511900000012', 'Maria', 'vou');
  await say(ADMIN, 'Admin', '!cobrar');
  db.prepare("UPDATE charges SET pix_issued_at = ? WHERE member_id = (SELECT id FROM members WHERE phone = '5511900000011')").run(Date.now() - 30 * 3_600_000); // só a do João venceu
  const r = await dunning(db, cfg);
  assert.match(gtext(r), /2 pessoa\(s\).*R\$ 50,00/);
  assert.equal(dms(r).length, 2);
  assert.match(dms(r).find((x) => x.to === '5511900000011')!.text, /v2/); // regenerado
  assert.match(dms(r).find((x) => x.to === '5511900000012')!.text, /v1/); // ainda valia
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
