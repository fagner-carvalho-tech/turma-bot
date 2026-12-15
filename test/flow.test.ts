import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as d from '../src/domain.ts';
import { parseEvolution } from '../src/whatsapp.ts';
import { parseMoney, fmtMoney, parseDateBR, parseMonthBR, nextWeekdayIn } from '../src/util.ts';
import { setup, gtext, ADMIN, G } from './helpers.ts';

test('dinheiro e datas: parse e formatação', () => {
  assert.equal(parseMoney('25'), 2500);
  assert.equal(parseMoney('25,50'), 2550);
  assert.equal(parseMoney('R$ 1.250,00'), 125000);
  assert.equal(parseMoney('1.250'), 125000);
  assert.equal(parseMoney('abc'), null);
  assert.equal(parseMoney('0'), null);
  assert.equal(fmtMoney(125000), 'R$ 1.250,00');
  assert.equal(parseDateBR('12/03', '2026-01-10'), '2026-03-12');
  assert.equal(parseDateBR('12/03/25', '2026-01-10'), '2025-03-12');
  assert.equal(parseDateBR('31/02', '2026-01-10'), null);
  assert.equal(parseMonthBR('03/2026'), '2026-03');
  assert.equal(parseMonthBR('13/2026'), null);
  assert.equal(nextWeekdayIn('Quinta 20h', '2026-03-20'), '2026-03-26'); // 20/03/2026 é sexta
  assert.equal(nextWeekdayIn('sexta', '2026-03-20'), '2026-03-20');
  assert.equal(nextWeekdayIn('Pelada', '2026-03-20'), null);
});

test('RSVP: limite, fila de espera e promoção automática', async () => {
  const { say, admin } = setup();
  await admin('!jogo Quinta 20h limite 2');
  assert.match(gtext(await say('11', 'João', 'vou')), /João confirmado \(1\/2\)/);
  assert.match(gtext(await say('12', 'Maria', 'Tô dentro!')), /Maria confirmado \(2\/2\)/);
  assert.match(gtext(await say('13', 'Pedro', 'bora')), /espera \(#1\)/);
  assert.match(gtext(await say('14', 'Ana', 'vou')), /espera \(#2\)/);
  const out = gtext(await say('11', 'João', 'não vou'));
  assert.match(out, /João saiu/);
  assert.match(out, /Pedro saiu da espera e está \*confirmado\*/);
  assert.match(gtext(await say('12', 'Maria', 'vou')), /já está confirmado/); // idempotente
});

test('!jogo: data explícita, pelo dia da semana do título, ou hoje; "valor" antigo é ignorado', async () => {
  const { db, admin } = setup();
  assert.match(gtext(await admin('!jogo Quinta 20h limite 14 valor 25')), /Quinta 20h\* \(26\/03\/2026\)/);
  await admin('!jogo Amistoso 05/04 limite 10');
  assert.equal(d.openEvent(db, G)?.game_date, '2026-04-05');
  assert.equal(d.openEvent(db, G)?.capacity, 10);
  await admin('!jogo Pelada');
  assert.equal(d.openEvent(db, G)?.game_date, '2026-03-20');
  assert.match(gtext(await admin('!jogo Teste 31/02')), /Data inválida/);
});

test('sem jogo aberto, "vou" não faz nada (bot fica quieto)', async () => {
  const { say } = setup();
  assert.deepEqual(await say('11', 'João', 'vou'), []);
  assert.deepEqual(await say('11', 'João', 'bom dia galera'), []);
});

test('admin-only: não-admin não cria jogo nem lança caixa', async () => {
  const { say } = setup();
  for (const c of ['!jogo Teste', '!mensalidade valor 20', '!pagou João 20', '!saida 10 outros x', '!entrada 10 outros x', '!apagarlancamento 1'])
    assert.match(gtext(await say('11', 'João', c)), /só para admin/, c);
});

test('quem fala no grupo é mensalista; "paguei" pede o comprovante', async () => {
  const { db, say } = setup();
  assert.match(gtext(await say('11', 'João', 'paguei')), /manda o comprovante/);
  assert.equal(d.findMembers(db, 'João')[0]!.kind, 'mensalista');
});

test('convidado: qualquer um coloca, nome com 2 palavras, sem repetir nome de mensalista', async () => {
  const { db, say, admin } = setup();
  assert.match(gtext(await say('11', 'João', '!convidado Pedro')), /Nenhum jogo aberto/);
  await admin('!jogo Quinta limite 3');
  await say('12', 'Maria Souza', 'vou');
  assert.match(gtext(await say('11', 'João', '!convidado Pedro')), /nome e sobrenome/);
  assert.match(gtext(await say('11', 'João', '!convidado maria souza')), /Já existe alguém do grupo/);
  assert.match(gtext(await say('11', 'João', '!convidado Pedro Gordo 11 99999-0000')), /Convidado Pedro Gordo \(de João\) confirmado \(2\/3\)/);
  assert.match(gtext(await say('13', 'Ana', '!convidado pedro gordo')), /já está na lista/); // mesma pessoa, não duplica
  assert.match(gtext(await say('13', 'Ana', '!convidado Zé Ruela')), /confirmado \(3\/3\)/);
  assert.match(gtext(await say('14', 'Carlos', '!convidado Beto Lima')), /espera \(#1\)/);
  const guest = d.findMembers(db, 'Pedro Gordo')[0]!;
  assert.equal(guest.kind, 'convidado');
  assert.equal(guest.phone, '11999990000');
  const lista = gtext(await say('11', 'João', '!lista'));
  assert.match(lista, /Pedro Gordo \(convidado de João\)/);
  assert.match(lista, /Espera\*\n1\. Beto Lima \(convidado de Carlos\)/);

  // só quem convidou (ou admin) tira; a espera anda
  assert.match(gtext(await say('13', 'Ana', '!tirarconvidado Pedro Gordo')), /Só quem convidou \(João\)/);
  const t = gtext(await say('11', 'João', '!tirarconvidado pedro gordo'));
  assert.match(t, /Convidado Pedro Gordo saiu/);
  assert.match(t, /Beto Lima saiu da espera/);
  assert.match(gtext(await admin('!tirarconvidado Zé Ruela')), /saiu/);

  // convidado não recebe mensalidade
  await admin('!mensalidade valor 20');
  assert.equal(d.pendingCharges(db, guest.id).length, 0);
});

test('convidado que volta em outro jogo é a mesma pessoa', async () => {
  const { db, say, admin } = setup();
  await admin('!jogo Quinta limite 10');
  await say('11', 'João', '!convidado Pedro Gordo');
  await admin('!jogo Sábado limite 10');
  await say('12', 'Maria', '!convidado Pedro Gordo');
  assert.equal(d.findMembers(db, 'Pedro Gordo').length, 1);
  assert.match(gtext(await say('12', 'Maria', '!lista')), /Pedro Gordo \(convidado de Maria\)/);
});

test('parse do webhook da Evolution: texto, foto, PDF; ignora o próprio bot e privados', async () => {
  const base = { event: 'messages.upsert', data: { key: { id: 'X1', remoteJid: '1203@g.us', participant: '5511999990001@s.whatsapp.net', fromMe: false }, pushName: 'João', message: { conversation: 'vou' } as any } };
  assert.deepEqual(parseEvolution(base), { groupId: '1203@g.us', senderPhone: '5511999990001', senderName: 'João', text: 'vou', attachment: undefined });
  assert.equal(parseEvolution({ ...base, data: { ...base.data, key: { ...base.data.key, fromMe: true } } }), null);
  assert.equal(parseEvolution({ ...base, data: { ...base.data, key: { ...base.data.key, remoteJid: '5511@s.whatsapp.net' } } }), null);

  const loaded: string[] = [];
  const loader = async (data: any) => { loaded.push(data.key.id); return new Uint8Array([1, 2, 3]); };
  const img = parseEvolution({ ...base, data: { ...base.data, message: { imageMessage: { mimetype: 'image/jpeg', caption: 'confraternizacao' } } } }, loader)!;
  assert.equal(img.text, 'confraternizacao');
  assert.equal(img.attachment?.mimetype, 'image/jpeg');
  assert.deepEqual(await img.attachment!.load(), new Uint8Array([1, 2, 3]));
  assert.deepEqual(loaded, ['X1']);

  const pdf = parseEvolution({ ...base, data: { ...base.data, message: { documentWithCaptionMessage: { message: { documentMessage: { mimetype: 'application/pdf', fileName: 'comprovante.pdf' } } } } } }, loader)!;
  assert.equal(pdf.attachment?.mimetype, 'application/pdf');
  assert.equal(pdf.text, '');
  // outros documentos (planilha, zip...) não viram comprovante
  assert.equal(parseEvolution({ ...base, data: { ...base.data, message: { documentMessage: { mimetype: 'application/zip' } } } }, loader), null);
});

test('webhook com @lid: usa o telefone de participantAlt (formato real da Evolution 2.3.8)', () => {
  const body = (key: object) => ({ event: 'messages.upsert', data: { key: { id: 'X', remoteJid: '1203@g.us', fromMe: false, ...key }, pushName: 'João', message: { conversation: 'Oi' } } });
  const phone = (key: object) => parseEvolution(body(key))!.senderPhone;
  assert.equal(phone({ participant: '30000000000001@lid', participantAlt: '5511999990001@s.whatsapp.net', addressingMode: 'lid' }), '5511999990001');
  assert.equal(phone({ participant: '5511999990001:12@s.whatsapp.net', participantAlt: '30000000000001@lid' }), '5511999990001');
  assert.equal(phone({ participant: '30000000000001@lid' }), '30000000000001'); // sem telefone: usa o id, que é estável
});

test('!ajuda: geral curta para todos; admin por assunto; todo comando citado existe', async () => {
  const { say, admin } = setup();
  const geral = gtext(await say('11', 'João', '!ajuda'));
  assert.match(geral, /▪️ \*!lista\*\nMostra quem vai/);
  assert.doesNotMatch(geral, /!ajuda admin|!saida/);
  assert.match(gtext(await admin('!ajuda')), /!ajuda admin/);
  const index = gtext(await admin('!ajuda admin'));
  const topics = [...index.matchAll(/!ajuda (\w+)/g)].map((m) => m[1]!);
  assert.equal(topics.length, 5);
  for (const text of [geral, ...(await Promise.all(topics.map((x) => admin(`!ajuda ${x}`)))).map(gtext)]) {
    for (const [, c] of text.matchAll(/▪️ \*(![^*]+)\*/g)) {
      const s = setup(); // banco novo: só interessa se o comando é reconhecido
      assert.doesNotMatch(gtext(await s.admin(c!)), /Não entendi|^Uso:|inválid/, c);
    }
  }
});

test('admin é reconhecido pelo telefone', async () => {
  const { db, say } = setup();
  await say(ADMIN, 'Fulano', '!lista');
  assert.equal(d.findMembers(db, 'Fulano')[0]!.is_admin, 1);
});
