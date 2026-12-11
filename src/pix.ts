/**
 * Provedor de Pix. Em produção, troque o Mock por Asaas / Mercado Pago / Efí:
 *  - createCharge: cria a cobrança no provedor e devolve o "copia e cola";
 *  - o provedor chama POST /webhook/pix quando o pagamento cai (ver server.ts).
 */
export interface PixProvider {
  /** attempt: 1 na emissão original; 2, 3… quando o Pix vencido é regenerado (muda a chave de idempotência). */
  createCharge(p: { id: number; amountCents: number; description: string; attempt?: number }): Promise<{ code: string; ref?: string }>;
  /** Cancela no provedor um Pix ainda não pago (ref = id devolvido em createCharge). Opcional. */
  cancel?(ref: string): Promise<void>;
}

/** MOCK: gera um código falso, só para o fluxo funcionar no protótipo. */
export class MockPix implements PixProvider {
  async createCharge(p: { id: number; amountCents: number; description: string; attempt?: number }) {
    return { code: `MOCK-PIX-${String(p.id).padStart(5, '0')}-${p.amountCents}-v${p.attempt ?? 1}` };
  }
}
