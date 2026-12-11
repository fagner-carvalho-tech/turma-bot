import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { openDb } from '../src/db.ts';
import { MercadoPagoPix, verifySignature, processPaymentNotification } from '../src/mercadopago.ts';
import * as d from '../src/domain.ts';

type Call = { url: string; init: RequestInit };

/** fetch falso: registra chamadas e responde conforme o roteador. */
function fakeFetch(route: (url: string, init: RequestInit) => { status?: number; json: unknown }) {
  const calls: Call[] = [];
  const fn = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    const r = route(url, init);
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, json: async () => r.json } as Response;
  }) as typeof fetch;
  return { fn, calls };
}

const mkMp = (fetchFn: typeof fetch) =>
  new MercadoPagoPix({ accessToken: 'TOKEN', notificationUrl: 'https://x.test/webhook/mercadopago', payerEmail: 'pagador@x.test', fetchFn });

test('createCharge: monta a requisição do Pix e devolve o copia-e-cola', async () => {
  const f = fakeFetch(() => ({ status: 201, json: { id: 99, point_of_interaction: { transaction_data: { qr_code: '0002012658...PIXCODE' } } } }));
  const out = await mkMp(f.fn).createCharge({ id: 7, amountCents: 2550, description: 'Quinta' });
  assert.equal(out.code, '0002012658...PIXCODE');
  const { url, init } = f.calls[0]!;
  assert.equal(url, 'https://api.mercadopago.com/v1/payments');
  const h = init.headers as Record<string, string>;
  assert.equal(h.authorization, 'Bearer TOKEN');
  assert.equal(h['x-idempotency-key'], 'turma-charge-7-1'); // estável por (cobrança, tentativa): retry não duplica
  const b = JSON.parse(init.body as string);
  assert.equal(b.transaction_amount, 25.5);
  assert.equal(b.payment_method_id, 'pix');
  assert.equal(b.external_reference, '7');
  assert.equal(b.notification_url, 'https://x.test/webhook/mercadopago');
  assert.equal(b.payer.email, 'pagador@x.test');
});

test('createCharge: erro do MP não deixa cobrança "fantasma" e permite tentar de novo', async () => {
  const db = openDb(':memory:');
  const m = d.getOrCreateMember(db, '5511', 'João');
  const bad = mkMp(fakeFetch(() => ({ status: 400, json: { message: 'invalid payer' } })).fn);
  const args = { memberId: m.id, kind: 'jogo' as const, ref: '1', description: 'Quinta', amountCents: 2500 };
  await assert.rejects(() => d.createCharge(db, bad, args), /Mercado Pago 400/);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM charges').get() as any).n, 0);
  const good = mkMp(fakeFetch(() => ({ status: 201, json: { point_of_interaction: { transaction_data: { qr_code: 'OK' } } } })).fn);
  const c = await d.createCharge(db, good, args);
  assert.equal(c?.pix_code, 'OK');
});

test('verifySignature: aceita assinatura correta e rejeita adulterada', () => {
  const secret = 's3cret', dataId = '123456', rid = 'req-1', ts = '1742505638683';
  const v1 = createHmac('sha256', secret).update(`id:${dataId};request-id:${rid};ts:${ts};`).digest('hex');
  const ok = { secret, xSignature: `ts=${ts},v1=${v1}`, xRequestId: rid, dataId };
  assert.equal(verifySignature(ok), true);
  assert.equal(verifySignature({ ...ok, dataId: '999' }), false);
  assert.equal(verifySignature({ ...ok, secret: 'outro' }), false);
  assert.equal(verifySignature({ ...ok, xSignature: undefined }), false);
  assert.equal(verifySignature({ ...ok, xSignature: `ts=${ts},v1=abc` }), false);
});

async function chargeFixture(amountCents = 2500) {
  const db = openDb(':memory:');
  const m = d.getOrCreateMember(db, '5511', 'João Silva');
  const noop = { createCharge: async () => ({ code: 'X' }) };
  const c = (await d.createCharge(db, noop, { memberId: m.id, kind: 'jogo', ref: '1', description: 'Quinta', amountCents }))!;
  return { db, c };
}

test('webhook: pagamento aprovado dá baixa uma única vez e lança no caixa', async () => {
  const { db, c } = await chargeFixture();
  const f = fakeFetch(() => ({ json: { status: 'approved', external_reference: String(c.id), transaction_amount: 25 } }));
  const mp = mkMp(f.fn);
  const first = await processPaymentNotification(db, mp, '555');
  assert.equal(first?.memberName, 'João Silva');
  assert.equal(d.balance(db), 2500);
  assert.equal(await processPaymentNotification(db, mp, '555'), null); // reentrega do MP: ignorada
  assert.equal(d.balance(db), 2500);
  assert.match(f.calls[0]!.url, /\/v1\/payments\/555$/);
});

test('webhook: não baixa se status != approved ou valor divergente', async () => {
  const { db, c } = await chargeFixture();
  const pending = mkMp(fakeFetch(() => ({ json: { status: 'pending', external_reference: String(c.id), transaction_amount: 25 } })).fn);
  assert.equal(await processPaymentNotification(db, pending, '1'), null);
  const wrongAmount = mkMp(fakeFetch(() => ({ json: { status: 'approved', external_reference: String(c.id), transaction_amount: 1 } })).fn);
  assert.equal(await processPaymentNotification(db, wrongAmount, '1'), null);
  const unknownRef = mkMp(fakeFetch(() => ({ json: { status: 'approved', external_reference: '9999', transaction_amount: 25 } })).fn);
  assert.equal(await processPaymentNotification(db, unknownRef, '1'), null);
  assert.equal(d.balance(db), 0);
});
