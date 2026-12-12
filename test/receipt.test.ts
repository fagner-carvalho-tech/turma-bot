import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as d from '../src/domain.ts';
import { parseReceipt, readReceiptText } from '../src/receipt.ts';
import { setup, gtext, file, pixText } from './helpers.ts';

const MARIA = '5511900000012';
const turma = { pixKey: 'turmadabola@gmail.com', pixName: 'Turma da Bola' };

// ───────── leitura do texto ─────────
test('parseReceipt: valor, data, E2E e destinatário em layouts diferentes', () => {
  const a = parseReceipt(pixText({ valor: '60,00' }), turma);
  assert.deepEqual(a, { looksLikeReceipt: true, amountCents: 6000, date: '2026-03-19', e2e: 'E00000000202603191032ABCDEF12345', toMatches: true });

  // estilo "11 DEZ 2026", valor na linha de baixo, tarifa no meio, E2E quebrado pelo OCR
  const b = parseReceipt([
    'Pix', 'Comprovante de pagamento', 'Tarifa R$ 0,00', 'Valor', 'R$ 1.020,50', '11 DEZ 2026 - 18:40',
    'Favorecido: TURMA DA BOLA', 'Chave: turmadabola@gmail.com', 'ID: E1823 6120202612112140 s0123456789',
  ].join('\n'), turma);
  assert.equal(b.amountCents, 102050);
  assert.equal(b.date, '2026-12-11');
  assert.equal(b.e2e, 'E18236120202612112140S0123456789');
  assert.equal(b.toMatches, true);

  // "18 de março de 2026", sem linha "valor": usa o maior R$
  const c = parseReceipt('Transferência Pix realizada\nR$ 20,00\n18 de março de 2026\nPara Joaquim Pereira', turma);
  assert.equal(c.amountCents, 2000);
  assert.equal(c.date, '2026-03-18');
  assert.equal(c.toMatches, false); // outro destinatário

  // chave telefone
  assert.equal(parseReceipt('Pix enviado\nValor R$ 5,00\nChave +55 (11) 98888-7777', { pixKey: '+5511988887777' }).toMatches, true);
  // nada configurado para conferir
  assert.equal(parseReceipt(pixText({ valor: '5,00' })).toMatches, null);
  // foto qualquer
  assert.equal(parseReceipt('Churrasco do sábado! Bora galera').looksLikeReceipt, false);
  assert.equal(parseReceipt('').looksLikeReceipt, false);
});

test('PDF: o texto embutido é extraído (sem OCR)', async () => {
  const pdf = minimalPdf(['Comprovante Pix', 'Valor R$ 40,00', 'Data 19/03/2026', 'Destino Turma da Bola']);
  const text = await readReceiptText(pdf, 'application/pdf');
  const r = parseReceipt(text, turma);
  assert.equal(r.looksLikeReceipt, true);
  assert.equal(r.amountCents, 4000);
  assert.equal(r.date, '2026-03-19');
  assert.equal(r.toMatches, true);
});

// ───────── fluxo no grupo ─────────
async function withMonths() {
  const s = setup(turma);
  await s.say(MARIA, 'Maria Silva', 'oi');
  for (const m of ['01/2026', '02/2026', '03/2026']) await s.admin(`!mensalidade valor 20 mes ${m}`);
  return { ...s, maria: d.findMembers(s.db, 'Maria')[0]! };
}

test('comprovante no grupo: baixa dos meses mais antigos, na data do Pix', async () => {
  const { db, say, maria } = await withMonths();
  const r = gtext(await say(MARIA, 'Maria Silva', '', file(pixText({ valor: '60,00', data: '19/03/2026' }))));
  assert.match(r, /Maria pagou R\$ 60,00 \(19\/03\)/);
  assert.match(r, /Quitado: 01\/2026, 02\/2026, 03\/2026/);
  assert.equal(d.pendingCharges(db, maria.id).length, 0);
  const e = d.recentEntries(db, 1)[0]!;
  assert.equal(e.category, 'mensalidade');
  assert.equal(e.occurred_on, '2026-03-19');
});

test('comprovante repetido (mesmo arquivo ou mesmo ID de transação) é recusado', async () => {
  const { db, say } = await withMonths();
  const txt = pixText({ valor: '20,00' });
  await say(MARIA, 'Maria Silva', '', file(txt));
  assert.match(gtext(await say(MARIA, 'Maria Silva', '', file(txt))), /já foi lançado \(lançamento #1\)/);
  // print diferente (outro arquivo) do mesmo Pix
  assert.match(gtext(await say(MARIA, 'Maria Silva', '', file(txt + '\nCompartilhado via app'))), /já foi lançado/);
  assert.equal(d.balance(db), 2000);
});

test('apagar o lançamento libera o comprovante para ser mandado de novo', async () => {
  const { db, say, admin } = await withMonths();
  const txt = pixText({ valor: '20,00' });
  await say(MARIA, 'Maria Silva', '', file(txt));
  await admin('!apagarlancamento #1');
  assert.match(gtext(await say(MARIA, 'Maria Silva', '', file(txt))), /Maria pagou R\$ 20,00/);
  assert.equal(d.balance(db), 2000);
});

test('destinatário errado ou data estranha: não dá baixa e pede conferência do admin', async () => {
  const { db, say } = await withMonths();
  let r = gtext(await say(MARIA, 'Maria Silva', '', file(pixText({ valor: '20,00', para: 'Fulano de Tal', e2e: 'E11111111202603191032abcdef12345' }))));
  assert.match(r, /não achei a chave\/nome da turma[\s\S]*!pagou Maria Silva 20,00/);
  r = gtext(await say(MARIA, 'Maria Silva', '', file(pixText({ valor: '20,00', data: '01/01/2025', e2e: 'E22222222202501011032abcdef12345' }))));
  assert.match(r, /data desse comprovante \(01\/01\/2025\) não bate/);
  assert.equal(d.balance(db), 0);
});

test('legenda com categoria: lança nela e não mexe na mensalidade', async () => {
  const { db, say, maria } = await withMonths();
  const r = gtext(await say(MARIA, 'Maria Silva', 'Confraternização', file(pixText({ valor: '45,00' }))));
  assert.match(r, /Recebido R\$ 45,00 de Maria em \*Confraternização\*/);
  assert.equal(d.pendingCharges(db, maria.id).length, 3);
  assert.equal(d.recentEntries(db, 1)[0]!.category, 'confraternizacao');
  // legenda que não é categoria ("mensalidade de março") segue como mensalidade
  assert.match(gtext(await say(MARIA, 'Maria Silva', 'mensalidade de março', file(pixText({ valor: '20,00', e2e: 'E33333333202603191032abcdef12345' })))), /Quitado: 01\/2026/);
});

test('foto qualquer: bot fica quieto; comprovante ilegível: avisa o admin', async () => {
  const { say } = await withMonths();
  assert.deepEqual(await say(MARIA, 'Maria Silva', 'olha o gol', file('foto do campo')), []);
  assert.match(gtext(await say(MARIA, 'Maria Silva', 'comprovante', file('borrado ###'))), /não consegui ler[\s\S]*!pagou Maria Silva <valor>/);
  assert.match(gtext(await say(MARIA, 'Maria Silva', '', file('xx', 'application/pdf'))), /não consegui ler/);
  const broken = { mimetype: 'image/jpeg', load: async () => { throw new Error('download falhou'); } };
  assert.match(gtext(await say(MARIA, 'Maria Silva', 'pix', broken)), /não consegui abrir/);
});

test('sem chave configurada, aceita qualquer destinatário', async () => {
  const s = setup();
  await s.say(MARIA, 'Maria', 'oi');
  await s.admin('!mensalidade valor 20');
  assert.match(gtext(await s.say(MARIA, 'Maria', '', file(pixText({ valor: '20,00', para: 'Qualquer Um' })))), /Quitado: 03\/2026/);
});

/** PDF mínimo com uma linha de texto por item (Helvetica), para testar a extração. */
function minimalPdf(lines: string[]): Uint8Array {
  const stream = 'BT /F1 12 Tf 50 750 Td 14 TL ' + lines.map((l) => `(${l}) Tj T*`).join(' ') + ' ET';
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(out);
}
