import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as d from '../src/domain.ts';
import { setup, gtext } from './helpers.ts';

test('!saida / !entrada: valor, categoria, descrição, data do fato e forma de pagamento', async () => {
  const { db, admin } = setup();
  let r = gtext(await admin('!saida 120,00 equipamentos bola nova 10/03'));
  assert.match(r, /Saída #1: R\$ 120,00 · \*Equipamentos\* · bola nova · 10\/03\/2026 · pix/);
  r = gtext(await admin('!saida 180 Confraternização churrasco de fim de ano 15/12/2025 dinheiro'));
  assert.match(r, /\*Confraternização\* · churrasco de fim de ano · 15\/12\/2025 · dinheiro/);
  r = gtext(await admin('!entrada 20,00 convidados avulso de Pedrinho Silva e Joaquim Gordo'));
  assert.match(r, /Entrada #3: R\$ 20,00 · \*Convidados\* · avulso de Pedrinho Silva e Joaquim Gordo · 20\/03\/2026/);
  await admin('!saida 350 aluguel');
  const e = d.recentEntries(db, 10);
  assert.equal(e.find((x) => x.category === 'aluguel')!.description, 'Aluguel'); // sem descrição = nome da categoria
  assert.equal(d.balance(db), 2000 - 12000 - 18000 - 35000);
  assert.equal(d.balance(db, 'dinheiro'), -18000);
});

test('categoria inexistente ou do lado errado é recusada e o bot lista as válidas', async () => {
  const { db, admin } = setup();
  const r = gtext(await admin('!saida 50 equipamento bola'));
  assert.match(r, /Categoria "equipamento" não existe/);
  assert.match(r, /aluguel.*equipamentos/);
  assert.match(gtext(await admin('!saida 50 convidados x')), /não existe/); // convidados é só entrada
  assert.match(gtext(await admin('!entrada 50 mensalidade Maria')), /use !pagou|é com !pagou/);
  assert.match(gtext(await admin('!saida bola')), /Uso: !saida/);
  assert.match(gtext(await admin('!saida 50 outros x 40/40')), /Data inválida/);
  assert.equal(d.recentEntries(db).length, 0);
});

test('!categoria nova e !categorias', async () => {
  const { admin, say } = setup();
  assert.match(gtext(await admin('!categoria nova Uniformes saida')), /Uniformes\* criada \(use: uniformes\)/);
  assert.match(gtext(await admin('!categoria nova uniformes saida')), /já existe/);
  assert.match(gtext(await admin('!categoria nova Rifa entrada')), /criada/);
  assert.match(gtext(await admin('!saida 300 uniformes camisas')), /Uniformes/);
  const c = gtext(await say('11', 'João', '!categorias'));
  assert.match(c, /Entradas: .*rifa/);
  assert.match(c, /Saídas: .*uniformes/);
  assert.match(gtext(await say('11', 'João', '!categoria nova X saida')), /só para admin/);
});

test('!extrato agrupa por categoria pela data do fato (mês ou ano)', async () => {
  const { admin, say } = setup();
  await say('5511900000012', 'Maria', 'oi');
  await admin('!mensalidade valor 20 mes 03/2026');
  await admin('!pagou Maria 20 05/03');
  await admin('!entrada 20 convidados Pedro Souza 12/03');
  await admin('!saida 350 aluguel quadra de março 01/03');
  await admin('!saida 120 equipamentos bola 28/02'); // fevereiro, mesmo lançado em março
  const mar = gtext(await say('11', 'João', '!extrato 03/2026'));
  assert.match(mar, /Caixa 03\/2026/);
  assert.match(mar, /Entradas: R\$ 40,00\n {2}(Mensalidade|Convidados): R\$ 20,00/);
  assert.match(mar, /Saídas: R\$ 350,00\n {2}Aluguel: R\$ 350,00/);
  assert.doesNotMatch(mar, /Equipamentos/);
  assert.match(mar, /Resultado: −R\$ 310,00/);
  assert.match(mar, /Saldo atual: −R\$ 430,00/);
  assert.match(gtext(await say('11', 'João', '!extrato')), /Caixa 03\/2026/); // padrão: mês atual
  const ano = gtext(await say('11', 'João', '!extrato 2026'));
  assert.match(ano, /Saídas: R\$ 470,00/);
  assert.match(gtext(await say('11', 'João', '!extrato xyz')), /Uso: !extrato/);
});

test('!caixa e !lancamentos mostram saldo por forma de pagamento e os números', async () => {
  const { admin, say } = setup();
  await admin('!entrada 100 outros rifa dinheiro');
  await admin('!saida 30 arbitragem juiz');
  const c = gtext(await say('11', 'João', '!caixa'));
  assert.match(c, /Caixa:\* R\$ 70,00\nPix −R\$ 30,00 · Dinheiro R\$ 100,00/);
  const l = gtext(await say('11', 'João', '!lancamentos'));
  assert.match(l, /#2 20\/03 －R\$ 30,00 Arbitragem · juiz/);
  assert.match(l, /#1 20\/03 ＋R\$ 100,00 Outros · rifa \(dinheiro\)/);
  assert.match(gtext(await admin('!apagarlancamento #2')), /apagado[\s\S]*Saldo: R\$ 100,00/);
  assert.match(gtext(await admin('!compra bola 100')), /virou !saida/);
});
