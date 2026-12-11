import { createHmac, timingSafeEqual } from 'node:crypto';
import type { DB } from './db.ts';
import type { PixProvider } from './pix.ts';
import { markPaid, memberById, type Charge } from './domain.ts';

type FetchFn = typeof fetch;
const API = 'https://api.mercadopago.com';

export interface MpOptions {
  accessToken: string;
  /** URL pública HTTPS que o Mercado Pago chamará (…/webhook/mercadopago). */
  notificationUrl: string;
  /** O MP exige e-mail do pagador; o bot não conhece o e-mail de cada membro, então usa um fixo. */
  payerEmail: string;
  /** Opcional: validade do código Pix em dias (se vazio, vale o padrão do Mercado Pago). */
  expirationDays?: number;
  fetchFn?: FetchFn;
}

export class MercadoPagoPix implements PixProvider {
  private f: FetchFn;
  constructor(private o: MpOptions) { this.f = o.fetchFn ?? fetch; }

  /** Cria o pagamento Pix. external_reference = id da nossa cobrança (é como achamos de volta). */
  async createCharge(p: { id: number; amountCents: number; description: string; attempt?: number }): Promise<{ code: string; ref?: string }> {
    const body: Record<string, unknown> = {
      transaction_amount: p.amountCents / 100,
      description: p.description.slice(0, 200),
      payment_method_id: 'pix',
      external_reference: String(p.id),
      notification_url: this.o.notificationUrl,
      payer: { email: this.o.payerEmail },
    };
    if (this.o.expirationDays) body.date_of_expiration = expirationDate(this.o.expirationDays);

    const res = await this.f(`${API}/v1/payments`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.o.accessToken}`,
        // Estável por (cobrança, tentativa): repetir a mesma chamada não duplica; regenerar (attempt+1) cria um Pix novo.
        'x-idempotency-key': `turma-charge-${p.id}-${p.attempt ?? 1}`,
      },
      body: JSON.stringify(body),
    });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Mercado Pago ${res.status}: ${json?.message ?? JSON.stringify(json).slice(0, 300)}`);
    const code: string | undefined = json?.point_of_interaction?.transaction_data?.qr_code;
    if (!code) throw new Error('Mercado Pago não devolveu o código Pix (qr_code).');
    return { code, ref: json?.id != null ? String(json.id) : undefined };
  }

  /** Cancela um pagamento Pix pendente (PUT status=cancelled). Pagamento já aprovado não é afetado. */
  async cancel(ref: string): Promise<void> {
    const res = await this.f(`${API}/v1/payments/${encodeURIComponent(ref)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.o.accessToken}` },
      body: JSON.stringify({ status: 'cancelled' }),
    });
    if (!res.ok) {
      const j: any = await res.json().catch(() => ({}));
      throw new Error(`Mercado Pago ${res.status} ao cancelar ${ref}: ${j?.message ?? ''}`);
    }
  }

  async getPayment(id: string): Promise<{ status: string; external_reference?: string; transaction_amount: number } | null> {
    const res = await this.f(`${API}/v1/payments/${encodeURIComponent(id)}`, {
      headers: { authorization: `Bearer ${this.o.accessToken}` },
    });
    if (!res.ok) return null;
    return (await res.json()) as any;
  }
}

/** Formato do MP: yyyy-MM-dd'T'HH:mm:ss.SSS-03:00 (horário de Brasília). */
function expirationDate(days: number, now = Date.now()): string {
  const t = new Date(now + days * 86_400_000 - 3 * 3_600_000).toISOString().replace('Z', '-03:00');
  return t;
}

/**
 * Valida o header x-signature ("ts=...,v1=...") conforme a documentação do MP:
 * HMAC-SHA256 (hex) da string  id:<data.id>;request-id:<x-request-id>;ts:<ts>;  com a assinatura secreta.
 */
export function verifySignature(p: { secret: string; xSignature?: string; xRequestId?: string; dataId?: string }): boolean {
  if (!p.xSignature) return false;
  const parts = Object.fromEntries(
    p.xSignature.split(',').map((kv) => { const i = kv.indexOf('='); return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()]; }),
  );
  const { ts, v1 } = parts as { ts?: string; v1?: string };
  if (!ts || !v1) return false;
  // Se algum valor não vier na notificação, esse par é omitido do manifesto.
  let manifest = '';
  if (p.dataId) manifest += `id:${p.dataId.toLowerCase()};`;
  if (p.xRequestId) manifest += `request-id:${p.xRequestId};`;
  manifest += `ts:${ts};`;
  const expected = createHmac('sha256', p.secret).update(manifest).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(v1);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface PaidInfo { chargeId: number; memberName: string; amountCents: number; description: string }

/**
 * Processa a notificação: NUNCA confia no corpo do webhook. Busca o pagamento na API do MP
 * (fonte da verdade), confere status e valor, e só então dá baixa (idempotente).
 * Retorna os dados se foi uma baixa nova; null se ignorada/duplicada.
 */
export async function processPaymentNotification(db: DB, mp: MercadoPagoPix, paymentId: string): Promise<PaidInfo | null> {
  const pay = await mp.getPayment(paymentId);
  if (!pay || pay.status !== 'approved') return null;
  const chargeId = Number(pay.external_reference);
  if (!Number.isInteger(chargeId)) return null;
  const c = db.prepare('SELECT * FROM charges WHERE id = ?').get(chargeId) as unknown as Charge | undefined;
  if (!c) return null;
  if (Math.round(pay.transaction_amount * 100) !== c.amount_cents) return null; // valor não bate: não baixa
  if (!markPaid(db, chargeId)) return null; // já estava paga
  return { chargeId, memberName: memberById(db, c.member_id).name, amountCents: c.amount_cents, description: c.description };
}
