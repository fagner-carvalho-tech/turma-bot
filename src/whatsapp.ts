import type { Attachment, Incoming, Reply } from './commands.ts';
import { onlyDigits } from './util.ts';

/**
 * Adaptador da Evolution API v2 (WhatsApp não oficial). Fica isolado aqui para que
 * trocar de ferramenta (WAHA, Baileys direto) ou de número não mexa no resto.
 *
 * ATENÇÃO: o formato do payload varia por versão. Confira com uma mensagem real
 * (LOG_WEBHOOK=true no primeiro teste). Conferido com texto na Evolution 2.3.8: o participante
 * do grupo vem como "@lid" (id interno do WhatsApp) e o telefone em key.participantAlt.
 */
export interface EvolutionCfg { url: string; apikey: string; instance: string }

/** Telefone de quem mandou: o endereço "@s.whatsapp.net", venha ele em participant ou participantAlt. */
function senderPhone(key: any): string {
  const ids = [key.participant, key.participantAlt, key.senderPn].filter((x): x is string => typeof x === 'string' && !!x);
  const jid = ids.find((x) => x.endsWith('@s.whatsapp.net')) ?? ids[0] ?? '';
  return onlyDigits(jid.split('@')[0]!.split(':')[0]!); // "5511...:12@" = aparelho 12 da mesma pessoa
}

/** Baixa o arquivo de uma mensagem (imagem/PDF). Recebe o `data` do webhook. */
export type MediaLoader = (data: any) => Promise<Uint8Array>;

export function parseEvolution(body: any, loadMedia?: MediaLoader): Incoming | null {
  if (!body || !String(body.event ?? '').toLowerCase().replace('_', '.').includes('messages.upsert')) return null;
  const data = Array.isArray(body.data) ? body.data[0] : body.data;
  const key = data?.key;
  if (!key || key.fromMe) return null; // ignora as próprias mensagens do bot
  const jid: string = key.remoteJid ?? '';
  if (!jid.endsWith('@g.us')) return null; // só grupos
  const m = data.message ?? {};

  // Comprovante: foto, ou PDF (às vezes vem dentro de documentWithCaptionMessage).
  const doc = m.documentMessage ?? m.documentWithCaptionMessage?.message?.documentMessage;
  const media = m.imageMessage ?? (doc && /pdf|image/i.test(doc.mimetype ?? '') ? doc : null);
  const text: string = m.conversation ?? m.extendedTextMessage?.text ?? media?.caption ?? '';

  let attachment: Attachment | undefined;
  if (media && loadMedia) {
    attachment = { mimetype: media.mimetype ?? (m.imageMessage ? 'image/jpeg' : 'application/pdf'), load: () => loadMedia(data) };
  }
  if (!text && !attachment) return null;
  return { groupId: jid, senderPhone: senderPhone(key), senderName: data.pushName ?? '', text, attachment };
}

/**
 * Conteúdo do arquivo: vem no próprio webhook se a Evolution estiver com WEBHOOK_BASE64=true;
 * senão é pedido à Evolution (POST /chat/getBase64FromMediaMessage).
 */
export function evolutionMediaLoader(cfg: EvolutionCfg): MediaLoader {
  return async (data) => {
    const inline: string | undefined = data?.message?.base64;
    if (inline) return Buffer.from(inline, 'base64');
    const res = await fetch(`${cfg.url}/chat/getBase64FromMediaMessage/${cfg.instance}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', apikey: cfg.apikey },
      body: JSON.stringify({ message: { key: { id: data.key.id } }, convertToMp4: false }),
    });
    if (!res.ok) throw new Error(`Evolution ${res.status}: ${await res.text()}`);
    const j = (await res.json()) as { base64?: string };
    if (!j.base64) throw new Error('Evolution não devolveu o arquivo');
    return Buffer.from(j.base64, 'base64');
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Envia com pausa "humana" entre mensagens (ajuda a reduzir risco de banimento). */
export async function sendReplies(cfg: EvolutionCfg, groupId: string, replies: Reply[]) {
  for (const r of replies) {
    const number = r.to === 'group' ? groupId : `${r.to}@s.whatsapp.net`;
    await sleep(1200 + Math.random() * 1800);
    const res = await fetch(`${cfg.url}/message/sendText/${cfg.instance}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', apikey: cfg.apikey },
      body: JSON.stringify({ number, text: r.text }),
    });
    if (!res.ok) console.error('[evolution] falha ao enviar', res.status, await res.text());
  }
}
