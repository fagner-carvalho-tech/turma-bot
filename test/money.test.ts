import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as d from '../src/domain.ts';
import { setup, gtext } from './helpers.ts';

const MARIA = '5511900000012';

/** Maria e João no grupo + mensalidades de jan, fev e mar/2026 (R$ 20). */
async function withMonths() {
  const s = setup();
  await s.say(MARIA, 'Maria Silva', 'oi');
  await s.say('5511900000011', 'João', 'oi');
  // lançadas fora de ordem de propósito: a baixa segue o mês, não a ordem do lançamento
  for (const m of ['03/2026', '01/2026', '02/2026']) await s.admin(`!mensalidade valor 20 mes ${m}`);
  const maria = d.findMembers(s.db, 'Maria')[0]!;
  return { ...s, maria };
}

test('!mensalidade: uma pendência por mês/ano, sem duplicar, só mensalistas ativos', async () => {
  const s = setup();
  await s.say(MARIA, 'Maria', 'oi');
  await s.say('5511900000011', 'João', 'oi');
  await s.say('5511900000013', 'Pedro', 'oi');
  await s.admin('!inativo Pedro');
  assert.match(gtext(await s.admin('!mensalidade valor 20')), /Mensalidade 03\/2026 \(R\$ 20,00\) lançada para 3 mensalista/); // Maria, João e o admin
  assert.match(gtext(await s.admin('!mensalidade valor 20')), /já foi lançada/);
  assert.match(gtext(await s.admin('!mensalidade valor 20 mes 04/2026')), /04\/2026/);
  assert.equal(d.pendingCharges(s.db, d.findMembers(s.db, 'Pedro', { includeInactive: true })[0]!.id).length, 0);
  assert.match(gtext(await s.admin('!mensalidade valor 20 mes 13/2026')), /Mês inválido/);
  assert.match(gtext(await s.admin('!mensalidade')), /Uso/);
});

test('!pagou 60 quita os 3 meses, dos mais antigos para os mais novos', async () => {
  const { db, admin, maria } = await withMonths();
  const r = gtext(await admin('!pagou Maria 60'));
  assert.match(r, /Maria pagou R\$ 60,00 \(20\/03\)/);
  assert.match(r, /Quitado: 01\/2026, 02\/2026, 03\/2026/);
  assert.match(r, /Nada pendente/);
  assert.equal(d.pendingCharges(db, maria.id).length, 0);
  assert.equal(d.balance(db), 6000);
  const e = d.recentEntries(db, 1)[0]!;
  assert.equal(e.category, 'mensalidade');
  assert.match(e.description, /Maria Silva — 01\/2026, 02\/2026, 03\/2026/);
});

test('pagamento parcial e crédito que abate a próxima mensalidade sozinho', async () => {
  const { db, admin, maria } = await withMonths();
  let r = gtext(await admin('!pagou Maria 30'));
  assert.match(r, /Quitado: 01\/2026/);
  assert.match(r, /Parcial: 02\/2026 \(R\$ 10,00\)/);
  assert.match(r, /Ainda pendente: R\$ 30,00 \(02\/2026, 03\/2026\)/);
  r = gtext(await admin('!pagou Maria 50'));
  assert.match(r, /Quitado: 02\/2026, 03\/2026/);
  assert.match(r, /Crédito: R\$ 20,00/);
  assert.equal(d.creditOf(db, maria.id), 2000);
  assert.match(gtext(await admin('!mensalidade valor 20 mes 04/2026')), /Já quitada com crédito: Maria/);
  assert.equal(d.creditOf(db, maria.id), 0);
  assert.equal(d.pendingCharges(db, maria.id).length, 0);
  assert.equal(d.balance(db), 8000);
});

test('!pagou sem valor quita tudo; !pagou #id quita só aquela; dinheiro e data ficam registrados', async () => {
  const { db, admin, maria } = await withMonths();
  const mar = d.pendingCharges(db, maria.id).find((c) => c.ref === '2026-03')!;
  assert.match(gtext(await admin(`!pagou #${mar.id} dinheiro 15/03`)), /Quitado: 03\/2026/);
  assert.deepEqual(d.pendingCharges(db, maria.id).map((c) => c.ref), ['2026-01', '2026-02']);
  const e = d.recentEntries(db, 1)[0]!;
  assert.equal(e.method, 'dinheiro');
  assert.equal(e.occurred_on, '2026-03-15');
  assert.match(gtext(await admin(`!pagou #${mar.id}`)), /já está paga/);
  assert.match(gtext(await admin('!pagou maria')), /Quitado: 01\/2026, 02\/2026/);
  assert.match(gtext(await admin('!pagou maria')), /não tem nada pendente/);
  assert.equal(d.balance(db, 'dinheiro'), 2000);
  assert.equal(d.balance(db, 'pix'), 4000);
  assert.match(gtext(await admin('!pagou Maria 20 31/02')), /Data inválida/);
});

test('!pendencias e !devendo mostram cada mês e o que falta', async () => {
  const { say, admin } = await withMonths();
  await admin('!pagou Maria 25');
  const p = gtext(await say(MARIA, 'Maria Silva', '!pendencias'));
  assert.match(p, /Mensalidade 02\/2026: R\$ 15,00 \(falta; pagou R\$ 5,00\)/);
  assert.match(p, /Mensalidade 03\/2026: R\$ 20,00/);
  assert.match(p, /Total: R\$ 35,00/);
  assert.match(gtext(await say('5511900000011', 'João', '!pendencias Maria')), /só para admin/);
  const dev = gtext(await say('5511900000011', 'João', '!devendo'));
  assert.match(dev, /João: R\$ 60,00 \(01\/2026, 02\/2026, 03\/2026\)/);
  assert.match(dev, /Maria Silva: R\$ 35,00 \(02\/2026, 03\/2026\)/);
});

test('!cancelarcobranca perdoa um mês; o que já tinha sido pago nele vira crédito', async () => {
  const { db, admin, maria } = await withMonths();
  await admin('!pagou Maria 30'); // jan pago, fev com 10
  const fev = d.pendingCharges(db, maria.id).find((c) => c.ref === '2026-02')!;
  assert.match(gtext(await admin(`!cancelarcobranca #${fev.id}`)), /Cancelada\(s\) de Maria Silva: 02\/2026/);
  // os R$ 10 que estavam em fevereiro foram para março
  const mar = d.pendingCharges(db, maria.id);
  assert.deepEqual(mar.map((c) => [c.ref, c.remaining]), [['2026-03', 1000]]);
  assert.match(gtext(await admin('!cancelarcobranca João')), /01\/2026, 02\/2026, 03\/2026/);
  assert.match(gtext(await admin('!devendo')), /Maria Silva: R\$ 10,00/);
});

test('!apagarlancamento desfaz o pagamento: os meses voltam a ficar pendentes', async () => {
  const { db, admin, maria } = await withMonths();
  await admin('!pagou Maria 60');
  const id = d.recentEntries(db, 1)[0]!.id;
  const r = gtext(await admin(`!apagarlancamento #${id}`));
  assert.match(r, /Voltou a ficar pendente: 01\/2026, 02\/2026, 03\/2026/);
  assert.match(r, /Saldo: R\$ 0,00/);
  assert.equal(d.pendingCharges(db, maria.id).length, 3);
  assert.equal(d.creditOf(db, maria.id), 0);
  assert.match(gtext(await admin(`!apagarlancamento #${id}`)), /Não achei/);
});
