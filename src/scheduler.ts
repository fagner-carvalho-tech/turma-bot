import type { DB } from './db.ts';
import { handle, freshPixDms, type Config, type Reply } from './commands.ts';
import * as d from './domain.ts';
import { takeDueJobs, DEFAULT_TZ, type Job } from './schedule.ts';
import { firstName, fmtMoney } from './util.ts';

export interface JobOutput { groupId: string; job: Job; replies: Reply[] }

/**
 * Executa os agendamentos vencidos. Chamado a cada minuto pelo servidor (e por /sim/tick no simulador).
 * Convocar/mensalidade reaproveitam os próprios comandos de admin, então têm exatamente o mesmo
 * comportamento de digitar o comando no grupo.
 */
export async function runDueJobs(db: DB, cfg: Config, now = new Date()): Promise<JobOutput[]> {
  const out: JobOutput[] = [];
  for (const job of takeDueJobs(db, cfg.tz ?? DEFAULT_TZ, now)) {
    try {
      const replies = await execute(db, cfg, job);
      if (replies.length) out.push({ groupId: job.group_id, job, replies });
    } catch (e) {
      console.error(`[agenda] job #${job.id} (${job.kind}) falhou`, e);
    }
  }
  return out;
}

async function execute(db: DB, cfg: Config, job: Job): Promise<Reply[]> {
  switch (job.kind) {
    case 'convocar':
      return asAdmin(db, cfg, job, `!jogo ${job.args}`);
    case 'mensalidade':
      return asAdmin(db, cfg, job, `!mensalidade ${job.args}`);
    case 'lembrar':
      return remind(db, job.group_id);
    case 'devedores':
      return dunning(db, cfg);
  }
}

async function asAdmin(db: DB, cfg: Config, job: Job, text: string): Promise<Reply[]> {
  const admin = [...cfg.admins][0];
  if (!admin) return [];
  // Reaproveita o nome já cadastrado do admin (evita criar um "membro" com o telefone como nome).
  const known = db.prepare('SELECT name FROM members WHERE phone = ?').get(admin) as { name: string } | undefined;
  return handle(db, { groupId: job.group_id, senderPhone: admin, senderName: known?.name ?? 'Admin', text }, cfg);
}

/** Lembrete de presença: vagas restantes + quem (já cadastrado) ainda não respondeu. Quieto se não há jogo. */
export function remind(db: DB, groupId: string): Reply[] {
  const ev = d.openEvent(db, groupId);
  if (!ev) return [];
  const l = d.rsvpList(db, ev.id);
  const answered = new Set([...l.confirmed, ...l.waiting, ...l.out].map((m) => m.id));
  const silent = (db.prepare('SELECT * FROM members WHERE active = 1').all() as unknown as d.Member[])
    .filter((m) => !answered.has(m.id));
  const free = Math.max(0, ev.capacity - l.confirmed.length);
  const lines = [`⏰ *${ev.title}* — ${l.confirmed.length}/${ev.capacity} confirmados · ${free ? `faltam ${free} vaga(s)` : 'lista cheia'}`];
  if (silent.length) lines.push(`Ainda sem resposta: ${silent.map((m) => firstName(m.name)).join(', ')}`);
  lines.push('Responda *vou* ou *não vou*.');
  return [{ to: 'group', text: lines.join('\n') }];
}

/** Cobrança de pendentes: cada devedor recebe o Pix (regenerado se vencido) no privado; o grupo só vê o resumo. */
export async function dunning(db: DB, cfg: Config): Promise<Reply[]> {
  const debtors = d.debtors(db);
  if (!debtors.length) return [];
  const replies: Reply[] = [];
  let ok = 0;
  let total = 0;
  for (const x of debtors) {
    const m = d.memberById(db, x.member_id);
    const { sent } = await freshPixDms(db, cfg, m, d.pendingCharges(db, m.id));
    if (sent.length) { ok++; total += x.total; replies.push(...sent); }
  }
  const head: Reply = {
    to: 'group',
    text: `💸 Lembrete de pagamento: mandei o Pix no privado para ${ok} pessoa(s) com pendência (${fmtMoney(total)} no total). Quem já pagou, desconsidere.`,
  };
  return ok ? [head, ...replies] : [];
}
