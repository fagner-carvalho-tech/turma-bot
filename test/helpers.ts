import { openDb } from '../src/db.ts';
import { handle, type Attachment, type Config, type Reply } from '../src/commands.ts';

export const ADMIN = '5511900000001';
export const G = 'g1';
export const TZ = 'America/Sao_Paulo';

/**
 * Banco em memória + "relógio" fixo (20/03/2026, 12:00 em SP).
 * Comprovantes de teste: o conteúdo do arquivo É o texto do comprovante (readReceipt só decodifica).
 */
export function setup(over: Partial<Config> = {}) {
  const db = openDb(':memory:');
  const clock = { now: new Date('2026-03-20T15:00:00Z') };
  const cfg: Config = {
    admins: new Set([ADMIN]),
    tz: TZ,
    readReceipt: async (bytes) => new TextDecoder().decode(bytes),
    now: () => clock.now,
    ...over,
  };
  const say = (phone: string, name: string, text: string, attachment?: Attachment): Promise<Reply[]> =>
    handle(db, { groupId: G, senderPhone: phone, senderName: name, text, attachment }, cfg);
  const admin = (text: string) => say(ADMIN, 'Admin', text);
  return { db, cfg, clock, say, admin };
}

export const file = (content: string, mimetype = 'image/jpeg'): Attachment => ({
  mimetype,
  load: async () => new TextEncoder().encode(content),
});

export const gtext = (r: Reply[]) => r.filter((x) => x.to === 'group').map((x) => x.text).join('\n');

/** Texto típico de comprovante de Pix (estilo app de banco). */
export function pixText(p: { valor: string; data?: string; para?: string; e2e?: string; de?: string }) {
  return [
    'Comprovante de transferência',
    'Pix enviado',
    `Valor R$ ${p.valor}`,
    `Data ${p.data ?? '19/03/2026'} - 10:32:11`,
    'Destino',
    `Nome ${p.para ?? 'Turma da Bola'}`,
    'Instituição BANCO EXEMPLO S.A.',
    'Origem',
    `Nome ${p.de ?? 'Maria Silva'}`,
    `ID da transação: ${p.e2e ?? 'E00000000202603191032abcdef12345'}`,
  ].join('\n');
}
