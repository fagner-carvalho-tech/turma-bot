import type { Incoming, Reply } from './commands.ts';
import { onlyDigits } from './util.ts';

/**
 * Adaptador da Evolution API v2 (WhatsApp não oficial). Fica isolado aqui para que
 * trocar de ferramenta (WAHA, Baileys direto) ou de número não mexa no resto.
 *
 * ATENÇÃO: o formato do payload varia por versão. Confira com uma mensagem real
 * (logue o body no primeiro teste). Em versões recentes o participante do grupo pode
 * vir como "@lid" em vez do telefone; nesse caso procure o campo com o número
 * (ex.: key.participantAlt / senderPn) e ajuste parseEvolution().
 */
export interface EvolutionCfg { url: string; apikey: string; instance: string }

export function parseEvolution(body: any): Incoming | null {
  if (!body || !String(body.event ?? '').toLowerCase().replace('_', '.').includes('messages.upsert')) return null;
  const data = Array.isArray(body.data) ? body.data[0] : body.data;
  const key = data?.key;
  if (!key || key.fromMe) return null; // ignora as próprias mensagens do bot
  const jid: string = key.remoteJid ?? '';
  if (!jid.endsWith('@g.us')) return null; // só grupos
  const sender: string = key.participant ?? '';
  const text: string =
    data.message?.conversation ?? data.message?.extendedTextMessage?.text ?? data.message?.imageMessage?.caption ?? '';
  if (!text) return null;
  return { groupId: jid, senderPhone: onlyDigits(sender.split('@')[0] ?? ''), senderName: data.pushName ?? '', text };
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
