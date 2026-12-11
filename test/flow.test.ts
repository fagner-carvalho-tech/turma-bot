import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { MockPix } from '../src/pix.ts';
import { handle, type Config, type Reply } from '../src/commands.ts';
import * as d from '../src/domain.ts';
import { parseEvolution } from '../src/whatsapp.ts';
import { parseMoney, fmtMoney } from '../src/util.ts';

const ADMIN = '5511900000001';
const cfg = (): Config => ({ admins: new Set([ADMIN]), pix: new MockPix() });
const G = 'g1';

function setup() {
  const db = openDb(':memory:');
  const c = cfg();
  const say = async (phone: string, name: string, text: string): Promise<Reply[]> =>
    handle(db, { groupId: G, senderPhone: phone, senderName: name, text }, c);
  return { db, say };
}
const groupText = (r: Reply[]) => r.filter((x) => x.to === 'group').map((x) => x.text).join('\n');

test('dinheiro: parse e formatação', () => {
  assert.equal(parseMoney('25'), 2500);
  assert.equal(parseMoney('25,50'), 2550);
  assert.equal(parseMoney('R$ 1.250,00'), 125000);
  assert.equal(parseMoney('abc'), null);
  assert.equal(fmtMoney(125000), 'R$ 1.250,00');
});

test('RSVP: limite, fila de espera e promoção automática', async () => {
  const { say } = setup();
  await say(ADMIN, 'Admin', '!jogo Quinta 20h limite 2 valor 25');
  assert.match(groupText(await say('11', 'João', 'vou')), /João confirmado \(1\/2\)/);
  assert.match(groupText(await say('12', 'Maria', 'Tô dentro!')), /Maria confirmado \(2\/2\)/);
  assert.match(groupText(await say('13', 'Pedro', 'bora')), /espera \(#1\)/);
  assert.match(groupText(await say('14', 'Ana', 'vou')), /espera \(#2\)/);
  const out = groupText(await say('11', 'João', 'não vou'));
  assert.match(out, /João saiu/);
  assert.match(out, /Pedro saiu da espera e está \*confirmado\*/);
  assert.match(groupText(await say('12', 'Maria', 'vou')), /já está confirmado/); // idempotente
});

test('sem jogo aberto, "vou" não faz nada (bot fica quieto)', async () => {
  const { say } = setup();
  assert.deepEqual(await say('11', 'João', 'vou'), []);
  assert.deepEqual(await say('11', 'João', 'bom dia galera'), []);
});

test('admin-only: não-admin não cria jogo', async () => {
  const { say } = setup();
  assert.match(groupText(await say('11', 'João', '!jogo Teste')), /só para admin/);
});

test('cobrança, Pix no privado, baixa e caixa', async () => {
  const { say, db } = setup();
  await say(ADMIN, 'Admin', '!jogo Quinta limite 10 valor 25');
  await say(ADMIN, 'Admin', '!membro Maria 5511900000012 mensalista');
  await say('5511900000011', 'João', 'vou');
  await say('5511900000012', 'Maria', 'vou');
  const r = await say(ADMIN, 'Admin', '!cobrar');
  assert.match(groupText(r), /1 avulso/); // Maria é mensalista: não paga por jogo
  const dms = r.filter((x) => x.to !== 'group');
  assert.equal(dms.length, 1);
  assert.equal(dms[0]!.to, '5511900000011');
  assert.match(dms[0]!.text, /MOCK-PIX/);
  assert.match(groupText(await say(ADMIN, 'Admin', '!cobrar')), /Nada novo/); // não cobra duas vezes
  assert.match(groupText(await say('x', 'Zé', '!devendo')), /João: R\$ 25,00/);

  const pay = await say('5511900000011', 'João', 'paguei');
  assert.ok(pay.some((x) => x.to === ADMIN)); // admin é avisado no privado
  assert.match(groupText(await say(ADMIN, 'Admin', '!pagou joão')), /Baixa de R\$ 25,00/);
  assert.match(groupText(await say(ADMIN, 'Admin', '!devendo')), /Ninguém devendo/);
  assert.equal(d.balance(db), 2500);
  // baixa idempotente (webhook do Pix chegando de novo)
  assert.equal(d.markPaid(db, 1), false);
  assert.equal(d.balance(db), 2500);
});

test('mensalidade e compra com rateio', async () => {
  const { say, db } = setup();
  await say(ADMIN, 'Admin', '!membro Maria 5511900000012 mensalista');
  assert.match(groupText(await say(ADMIN, 'Admin', '!mensalidade valor 80')), /1 mensalista/);
  await say(ADMIN, 'Admin', '!jogo Sábado limite 10');
  await say('5511900000011', 'João', 'vou');
  await say('5511900000012', 'Maria', 'vou');
  await say('5511900000013', 'Pedro', 'vou');
  const r = await say(ADMIN, 'Admin', '!compra bola 100');
  assert.match(groupText(r), /rateado entre 3 confirmados: R\$ 33,34 cada/);
  assert.equal(r.filter((x) => x.to !== 'group').length, 3);
  assert.equal(d.balance(db), -10000); // saiu 100 do caixa; rateio entra quando pagarem
});

test('parse do webhook da Evolution ignora mensagens do próprio bot e privados', () => {
  const base = { event: 'messages.upsert', data: { key: { remoteJid: '1203@g.us', participant: '5511999990001@s.whatsapp.net', fromMe: false }, pushName: 'João', message: { conversation: 'vou' } } };
  assert.deepEqual(parseEvolution(base), { groupId: '1203@g.us', senderPhone: '5511999990001', senderName: 'João', text: 'vou' });
  assert.equal(parseEvolution({ ...base, data: { ...base.data, key: { ...base.data.key, fromMe: true } } }), null);
  assert.equal(parseEvolution({ ...base, data: { ...base.data, key: { ...base.data.key, remoteJid: '5511@s.whatsapp.net' } } }), null);
});
