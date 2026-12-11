import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.ts';
import type { PixProvider } from '../src/pix.ts';
import { handle, type Config, type Reply } from '../src/commands.ts';
import { MercadoPagoPix } from '../src/mercadopago.ts';
import * as d from '../src/domain.ts';

const ADMIN = '5511900000001';
const JOAO = '5511900000011';
const MARIA = '5511900000012';
const G = 'g1';

function provider() {
  const canceled: string[] = [];
  let n = 0;
  const pix: PixProvider = {
    async createCharge(p) { n++; return { code: `CODE-${p.id}-v${p.attempt ?? 1}`, ref: `MP${n}` }; },
    async cancel(ref) { canceled.push(ref); },
  };
  return { pix, canceled };
}

function setup() {
  const db = openDb(':memory:');
  const prov = provider();
  const cfg: Config = { admins: new Set([ADMIN]), pix: prov.pix };
  const say = (phone: string, name: string, text: string): Promise<Reply[]> =>
    handle(db, { groupId: G, senderPhone: phone, senderName: name, text }, cfg);
  return { db, say, prov };
}
const gtext = (r: Reply[]) => r.filter((x) => x.to === 'group').map((x) => x.text).join('\n');
const dms = (r: Reply[]) => r.filter((x) => x.to !== 'group');

async function gameWithCharges(s: ReturnType<typeof setup>) {
  await s.say(ADMIN, 'Admin', '!jogo Quinta limite 10 valor 25');
  await s.say(JOAO, 'João', 'vou');
  await s.say(MARIA, 'Maria', 'vou');
  await s.say(ADMIN, 'Admin', '!cobrar');
}

test('!cancelar: cancela o jogo, as cobranças pendentes e o Pix no provedor; avisa quem já pagou', async () => {
  const s = setup();
  await gameWithCharges(s);
  await s.say(ADMIN, 'Admin', '!pagou maria');

  const r = await s.say(ADMIN, 'Admin', '!cancelar chuva');
  const t = gtext(r);
  assert.match(t, /Quinta\* cancelado: chuva/);
  assert.match(t, /1 cobrança\(s\) pendente\(s\) cancelada/);
  assert.match(t, /Já tinham pago: Maria/);
  assert.equal(dms(r).length, 1);
  assert.equal(dms(r)[0]!.to, JOAO);
  assert.deepEqual(s.prov.canceled, ['MP1']); // só o Pix do João (o da Maria foi pago)

  assert.equal(d.openEvent(s.db, G), undefined);
  assert.match(gtext(await s.say(ADMIN, 'Admin', '!devendo')), /Ninguém devendo/);
  assert.deepEqual(await s.say(JOAO, 'João', 'vou'), []); // sem jogo aberto: bot quieto
  assert.equal(d.balance(s.db), 2500); // o pagamento da Maria continua no caixa
});

test('!cancelar: só admin, e precisa de jogo aberto', async () => {
  const s = setup();
  assert.match(gtext(await s.say(ADMIN, 'Admin', '!cancelar')), /Nenhum jogo aberto/);
  await s.say(ADMIN, 'Admin', '!jogo Quinta');
  assert.match(gtext(await s.say(JOAO, 'João', '!cancelar')), /só para admin/);
  assert.ok(d.openEvent(s.db, G));
});

test('!cancelarcobranca por nome cancela todas as pendentes; por #id cancela uma', async () => {
  const s = setup();
  await gameWithCharges(s);
  await s.say(ADMIN, 'Admin', '!membro João 5511900000011 mensalista');
  await s.say(ADMIN, 'Admin', '!mensalidade valor 80'); // João: jogo + mensal

  const list = gtext(await s.say(ADMIN, 'Admin', '!pendencias joão'));
  assert.match(list, /#1 Quinta: R\$ 25,00/);
  assert.match(list, /#3 Mensalidade .*: R\$ 80,00/);

  const one = await s.say(ADMIN, 'Admin', '!cancelarcobranca #3');
  assert.match(gtext(one), /1 cobrança\(s\) de João cancelada\(s\) \(R\$ 80,00\)/);
  assert.equal(dms(one)[0]!.to, JOAO);
  assert.match(gtext(await s.say(ADMIN, 'Admin', '!cancelarcobranca #3')), /já está cancelada/);

  const all = await s.say(ADMIN, 'Admin', '!perdoar joão');
  assert.match(gtext(all), /1 cobrança\(s\) de João cancelada\(s\) \(R\$ 25,00\)/);
  assert.match(gtext(await s.say(JOAO, 'João', '!pendencias')), /nada pendente/);
  assert.match(gtext(await s.say(ADMIN, 'Admin', '!devendo')), /Maria: R\$ 25,00/);
  assert.doesNotMatch(gtext(await s.say(ADMIN, 'Admin', '!devendo')), /João/);
  assert.match(gtext(await s.say(ADMIN, 'Admin', '!cancelarcobranca #99')), /Não existe/);
  assert.match(gtext(await s.say(JOAO, 'João', '!cancelarcobranca maria')), /só para admin/);
  assert.match(gtext(await s.say(JOAO, 'João', '!pendencias maria')), /só para admin/);
});

test('cobrança cancelada que acaba sendo paga ainda entra no caixa', async () => {
  const s = setup();
  await gameWithCharges(s);
  await s.say(ADMIN, 'Admin', '!cancelarcobranca #1');
  assert.equal(d.markPaid(s.db, 1), true);
  assert.equal(d.balance(s.db), 2500);
  assert.equal(d.chargeById(s.db, 1)!.status, 'paid');
});

test('regenerar Pix cancela o código antigo no provedor', async () => {
  const s = setup();
  await gameWithCharges(s);
  s.db.prepare('UPDATE charges SET pix_issued_at = ? WHERE id = 1').run(Date.now() - 48 * 3_600_000);
  await s.say(JOAO, 'João', '!pix');
  assert.deepEqual(s.prov.canceled, ['MP1']);
  assert.equal(d.chargeById(s.db, 1)!.provider_ref, 'MP3');
});

test('Mercado Pago: guarda o id do pagamento e cancela com PUT status=cancelled', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ id: 12345, point_of_interaction: { transaction_data: { qr_code: 'Q' } } }) } as Response;
  }) as typeof fetch;
  const mp = new MercadoPagoPix({ accessToken: 'T', notificationUrl: 'https://x/w', payerEmail: 'p@x', fetchFn });
  assert.deepEqual(await mp.createCharge({ id: 1, amountCents: 100, description: 'x' }), { code: 'Q', ref: '12345' });
  await mp.cancel('12345');
  assert.equal(calls[1]!.url, 'https://api.mercadopago.com/v1/payments/12345');
  assert.equal(calls[1]!.init.method, 'PUT');
  assert.deepEqual(JSON.parse(calls[1]!.init.body as string), { status: 'cancelled' });
});

test('migração: banco da v3 (CHECK sem "canceled") é reconstruído sem perder dados nem FKs', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'turma-')), 'v3.db');
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE members (id INTEGER PRIMARY KEY, phone TEXT NOT NULL UNIQUE, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'avulso', active INTEGER NOT NULL DEFAULT 1, is_admin INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE events (id INTEGER PRIMARY KEY, group_id TEXT NOT NULL, title TEXT NOT NULL, capacity INTEGER NOT NULL, price_cents INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')), created_at INTEGER NOT NULL);
    CREATE TABLE rsvps (id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES events(id), member_id INTEGER NOT NULL REFERENCES members(id), status TEXT NOT NULL, ts INTEGER NOT NULL, UNIQUE(event_id, member_id));
    CREATE TABLE charges (id INTEGER PRIMARY KEY, member_id INTEGER NOT NULL REFERENCES members(id), kind TEXT NOT NULL, ref TEXT NOT NULL, description TEXT NOT NULL,
      amount_cents INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid')), pix_code TEXT,
      pix_attempt INTEGER NOT NULL DEFAULT 1, pix_issued_at INTEGER, created_at INTEGER NOT NULL, paid_at INTEGER, UNIQUE(member_id, kind, ref));
    INSERT INTO members VALUES (1, '5511', 'João', 'avulso', 1, 0);
    INSERT INTO events VALUES (7, 'g1', 'Quinta', 10, 2500, 'open', 1);
    INSERT INTO rsvps VALUES (1, 7, 1, 'in', 1);
    INSERT INTO charges (id, member_id, kind, ref, description, amount_cents, pix_code, created_at) VALUES (5, 1, 'jogo', '7', 'Quinta', 2500, 'OLD', 1);`);
  old.close();

  const db = openDb(path);
  const c = d.chargeById(db, 5)!;
  assert.equal(c.pix_code, 'OLD');
  assert.equal(c.provider_ref, null);
  db.prepare("UPDATE charges SET status = 'canceled' WHERE id = 5").run(); // agora o CHECK aceita
  db.prepare("UPDATE events SET status = 'canceled' WHERE id = 7").run();
  assert.equal(d.rsvpList(db, 7).confirmed[0]!.name, 'João'); // rsvps continua ligado a events
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  const fk = db.prepare('PRAGMA foreign_key_list(rsvps)').all() as { table: string }[];
  assert.ok(fk.some((f) => f.table === 'events'));
  db.close();
  openDb(path).close(); // abrir de novo não reconstrói nada (idempotente)
});
