import type { DB } from './db.ts';
import type { PixProvider } from './pix.ts';
import * as d from './domain.ts';
import { norm, plain, parseMoney, fmtMoney, firstName, currentMonth, onlyDigits } from './util.ts';
import { llmFallback } from './llm.ts';
import { parseSchedule, addJob, listJobs, removeJob, describeJob, DEFAULT_TZ } from './schedule.ts';

export interface Incoming { groupId: string; senderPhone: string; senderName: string; text: string }
/** to: 'group' = responde no grupo; qualquer outra string = telefone (DM). */
export interface Reply { to: string; text: string }
export interface Config {
  admins: Set<string>;
  pix: PixProvider;
  /** Fuso dos agendamentos (padrão America/Sao_Paulo). */
  tz?: string;
  /** Depois disso o código Pix é considerado vencido e é regenerado no !pix (padrão 24h). */
  pixTtlMs?: number;
}
export const DEFAULT_PIX_TTL_MS = 24 * 3_600_000;

const G = 'group';
const group = (text: string): Reply => ({ to: G, text });
const dm = (phone: string, text: string): Reply => ({ to: phone, text });

const IN_PHRASES = new Set([
  'vou', 'eu vou', 'vou sim', 'to dentro', 'tô dentro', 'estou dentro', 'bora', 'confirmo', 'confirmado',
  'conta comigo', 'pode contar comigo', 'presente', 'to dentro sim', 'fechado',
].map(plain));
const OUT_PHRASES = new Set([
  'nao vou', 'nao posso', 'nao da', 'nao consigo', 'nao vou conseguir', 'nao vai dar', 'furo', 'furei',
  'to fora', 'estou fora', 'fora', 'nao vou dessa vez', 'infelizmente nao vou',
].map(plain));

export async function handle(db: DB, msg: Incoming, cfg: Config): Promise<Reply[]> {
  const isAdminPhone = cfg.admins.has(msg.senderPhone);
  const me = d.getOrCreateMember(db, msg.senderPhone, msg.senderName, isAdminPhone);
  const ctx = { db, msg, cfg, me, admin: !!me.is_admin };
  const text = msg.text.trim();
  if (!text) return [];

  // 1) Comandos explícitos: "!lista" ou "@assessor lista"
  const n = norm(text);
  if (text.startsWith('!') || n.startsWith('@assessor')) {
    const body = text.startsWith('!') ? text.slice(1) : text.replace(/^@\S+\s*/, '');
    return runCommand(ctx, body.trim());
  }

  // 2) Linguagem natural curta: confirmação de presença
  const p = plain(text);
  const ev = d.openEvent(db, msg.groupId);
  if (ev && (IN_PHRASES.has(p) || OUT_PHRASES.has(p))) return doRsvp(ctx, ev, IN_PHRASES.has(p) ? 'in' : 'out');

  // 3) "paguei" -> avisa os admins (a baixa é do admin ou do webhook do Pix)
  if (/\b(paguei|pix feito|fiz o pix|ja paguei)\b/.test(p)) {
    const pend = d.pendingCharges(db, me.id);
    if (!pend.length) return [group(`${firstName(me.name)}, você não tem nada pendente. 👍`)];
    return [
      group(`👍 ${firstName(me.name)}, avisei o admin para conferir.`),
      ...[...cfg.admins].map((a) => dm(a, `${me.name} disse que pagou (${fmtMoney(pend.reduce((s, c) => s + c.amount_cents, 0))}). Confirme com: !pagou ${firstName(me.name)}`)),
    ];
  }

  // 4) Nada casou: só tenta o LLM se mencionaram o assessor; senão fica quieto (não polui o grupo)
  if (n.includes('@assessor')) {
    const guess = await llmFallback(text);
    return [group(guess ?? 'Não entendi. Mande !ajuda para ver os comandos.')];
  }
  return [];
}

type Ctx = { db: DB; msg: Incoming; cfg: Config; me: d.Member; admin: boolean };

async function runCommand(ctx: Ctx, body: string): Promise<Reply[]> {
  const [cmdRaw = '', ...rest] = body.split(/\s+/);
  const cmd = norm(cmdRaw);
  const args = rest.join(' ').trim();
  const { db, msg, me } = ctx;
  const needAdmin = (): Reply[] | null => (ctx.admin ? null : [group('🔒 Esse comando é só para admin.')]);

  switch (cmd) {
    case 'ajuda': case 'help': case 'comandos':
      return [group(HELP)];

    case 'jogo': case 'novojogo': {
      const deny = needAdmin(); if (deny) return deny;
      const cap = args.match(/\blimite\s+(\d+)/i);
      const val = args.match(/\bvalor\s+(?:r\$\s*)?([\d.,]+)/i);
      const title = args.replace(/\blimite\s+\d+/i, '').replace(/\bvalor\s+(?:r\$\s*)?[\d.,]+/i, '').trim() || 'Pelada';
      const ev = d.createEvent(db, {
        groupId: msg.groupId, title, capacity: cap ? parseInt(cap[1]!, 10) : 14, priceCents: val ? (parseMoney(val[1]!) ?? 0) : 0,
      });
      return [group(
        `⚽ *${ev.title}* aberto!\nVagas: ${ev.capacity}${ev.price_cents ? ` · ${fmtMoney(ev.price_cents)} por avulso` : ''}\n` +
        `Responda *vou* ou *não vou*. Lista: !lista`,
      )];
    }

    case 'lista': case 'confirmados': {
      const ev = d.openEvent(db, msg.groupId);
      return [group(ev ? renderList(db, ev) : 'Nenhum jogo aberto. Admin: !jogo <título> limite 14 valor 25')];
    }

    case 'vou': case 'naovou': {
      const ev = d.openEvent(db, msg.groupId);
      if (!ev) return [group('Nenhum jogo aberto.')];
      return doRsvp(ctx, ev, cmd === 'vou' ? 'in' : 'out');
    }

    case 'fechar': {
      const deny = needAdmin(); if (deny) return deny;
      const ev = d.openEvent(db, msg.groupId);
      if (!ev) return [group('Nenhum jogo aberto.')];
      const text = renderList(db, ev);
      d.closeEvent(db, ev.id);
      return [group(`🔒 Lista fechada.\n${text}`)];
    }

    case 'cancelar': case 'cancelarjogo': {
      const deny = needAdmin(); if (deny) return deny;
      const ev = d.openEvent(db, msg.groupId);
      if (!ev) return [group('Nenhum jogo aberto para cancelar.')];
      const r = await d.cancelEvent(db, ctx.cfg.pix, ev);
      const lines = [`❌ *${ev.title}* cancelado${args ? `: ${args}` : '.'}`];
      if (r.canceled.length) lines.push(`${r.canceled.length} cobrança(s) pendente(s) cancelada(s). Não paguem o Pix antigo.`);
      if (r.paid.length) {
        const names = r.paid.map((c) => firstName(d.memberById(db, c.member_id).name)).join(', ');
        lines.push(`⚠️ Já tinham pago: ${names}. Combine a devolução ou use como crédito.`);
      }
      return [
        group(lines.join('\n')),
        ...r.canceled.map((c) => dm(d.memberById(db, c.member_id).phone, `🗑️ A cobrança *${c.description}* (${fmtMoney(c.amount_cents)}) foi cancelada. Não pague aquele Pix.`)),
      ];
    }

    case 'pendencias': case 'cobrancas': {
      // Sem nome: as suas. Com nome: só admin.
      let who = me;
      if (args) {
        const deny = needAdmin(); if (deny) return deny;
        const found = d.findMembers(db, args);
        if (found.length !== 1) return [group(found.length ? `Mais de um: ${found.map((f) => f.name).join(', ')}.` : 'Não achei esse nome.')];
        who = found[0]!;
      }
      const pend = d.pendingCharges(db, who.id);
      if (!pend.length) return [group(`${firstName(who.name)}: nada pendente. ✅`)];
      return [group(`📋 *Pendências de ${who.name}*\n` + pend.map((c) => `#${c.id} ${c.description}: ${fmtMoney(c.amount_cents)}`).join('\n') +
        (ctx.admin ? '\nCancelar: !cancelarcobranca #id ou !cancelarcobranca <nome> (todas)' : ''))];
    }

    case 'cancelarcobranca': case 'perdoar': {
      const deny = needAdmin(); if (deny) return deny;
      if (!args) return [group('Uso: !cancelarcobranca #12 (uma) ou !cancelarcobranca João (todas pendentes dele). Veja os #ids em !pendencias João')];
      let targets: d.Charge[];
      let who: d.Member;
      const idm = args.match(/^#?(\d+)$/);
      if (idm) {
        const c = d.chargeById(db, Number(idm[1]));
        if (!c) return [group(`Não existe a cobrança #${idm[1]}.`)];
        if (c.status !== 'pending') return [group(`A cobrança #${c.id} já está ${c.status === 'paid' ? 'paga' : 'cancelada'}.`)];
        targets = [c];
        who = d.memberById(db, c.member_id);
      } else {
        const found = d.findMembers(db, args);
        if (found.length !== 1) return [group(found.length ? `Mais de um: ${found.map((f) => f.name).join(', ')}. Seja mais específico.` : 'Não achei esse nome.')];
        who = found[0]!;
        targets = d.pendingCharges(db, who.id);
        if (!targets.length) return [group(`${who.name} não tem nada pendente.`)];
      }
      const done: d.Charge[] = [];
      for (const c of targets) if (await d.cancelCharge(db, ctx.cfg.pix, c)) done.push(c);
      const total = fmtMoney(done.reduce((s, c) => s + c.amount_cents, 0));
      return [
        group(`🗑️ ${done.length} cobrança(s) de ${who.name} cancelada(s) (${total}).`),
        dm(who.phone, `🗑️ Cancelada(s): ${done.map((c) => `${c.description} (${fmtMoney(c.amount_cents)})`).join(', ')}. Não pague o Pix antigo.`),
      ];
    }

    case 'cobrar': {
      const deny = needAdmin(); if (deny) return deny;
      const ev = d.openEvent(db, msg.groupId);
      if (!ev) return [group('Nenhum jogo aberto para cobrar.')];
      if (!ev.price_cents) return [group('Esse jogo não tem valor. Crie com "valor 25".')];
      const { confirmed } = d.rsvpList(db, ev.id);
      const out: Reply[] = [];
      let n = 0;
      for (const m of confirmed.filter((x) => x.kind === 'avulso')) {
        const c = await d.createCharge(db, ctx.cfg.pix, {
          memberId: m.id, kind: 'jogo', ref: String(ev.id), description: ev.title, amountCents: ev.price_cents,
        });
        if (c) { n++; out.push(dm(m.phone, chargeDm(c))); }
      }
      return [group(n ? `💸 Cobrança de ${fmtMoney(ev.price_cents)} enviada no privado para ${n} avulso(s). Mensalistas não pagam por jogo.` : 'Nada novo para cobrar (já cobrado ou só mensalistas).'), ...out];
    }

    case 'mensalidade': {
      const deny = needAdmin(); if (deny) return deny;
      const m = args.match(/(?:valor\s+)?(?:r\$\s*)?([\d.,]+)/i);
      const cents = m ? parseMoney(m[1]!) : null;
      if (!cents) return [group('Uso: !mensalidade valor 80')];
      const ref = currentMonth();
      const out: Reply[] = [];
      let n = 0;
      const all = (db.prepare("SELECT * FROM members WHERE kind = 'mensalista' AND active = 1").all() as unknown as d.Member[]);
      for (const mem of all) {
        const c = await d.createCharge(db, ctx.cfg.pix, { memberId: mem.id, kind: 'mensal', ref, description: `Mensalidade ${ref}`, amountCents: cents });
        if (c) { n++; out.push(dm(mem.phone, chargeDm(c))); }
      }
      return [group(n ? `💸 Mensalidade ${ref} (${fmtMoney(cents)}) enviada no privado para ${n} mensalista(s).` : `Mensalidade ${ref} já cobrada (ou não há mensalistas).`), ...out];
    }

    case 'pix': {
      const pend = d.pendingCharges(db, me.id);
      if (!pend.length) return [group(`${firstName(me.name)}, nada pendente. ✅`)];
      const { sent, failed } = await freshPixDms(db, ctx.cfg, me, pend);
      return [
        group(failed ? `${firstName(me.name)}, não consegui gerar seu Pix agora. Tente de novo em instantes.` : `${firstName(me.name)}, mandei seu Pix no privado.`),
        ...sent,
      ];
    }

    case 'agendar': {
      const deny = needAdmin(); if (deny) return deny;
      const p = parseSchedule(args);
      if (!p.ok) return [group(p.error)];
      const j = addJob(db, msg.groupId, p, ctx.cfg.tz ?? DEFAULT_TZ);
      return [group(`⏰ Agendado ${describeJob(j)}`)];
    }

    case 'agenda': {
      const jobs = listJobs(db, msg.groupId);
      return [group(jobs.length ? '⏰ *Agenda*\n' + jobs.map(describeJob).join('\n') : 'Nenhum agendamento. Veja !agendar')];
    }

    case 'desagendar': {
      const deny = needAdmin(); if (deny) return deny;
      const id = Number(args.replace('#', ''));
      return [group(Number.isInteger(id) && removeJob(db, msg.groupId, id) ? `🗑️ Agendamento #${id} removido.` : 'Não achei esse número. Veja !agenda')];
    }

    case 'devendo': case 'devedores': {
      const ds = d.debtors(db);
      if (!ds.length) return [group('✅ Ninguém devendo.')];
      return [group('💸 *Pendentes*\n' + ds.map((x) => `• ${x.name}: ${fmtMoney(x.total)}`).join('\n') + `\nTotal: ${fmtMoney(ds.reduce((s, x) => s + x.total, 0))}`)];
    }

    case 'pagou': {
      const deny = needAdmin(); if (deny) return deny;
      const found = d.findMembers(db, args);
      if (found.length !== 1) return [group(found.length ? `Mais de um: ${found.map((f) => f.name).join(', ')}. Seja mais específico.` : 'Não achei esse nome. Uso: !pagou João')];
      const pend = d.pendingCharges(db, found[0]!.id);
      if (!pend.length) return [group(`${found[0]!.name} não tem nada pendente.`)];
      pend.forEach((c) => d.markPaid(db, c.id));
      return [group(`✅ Baixa de ${fmtMoney(pend.reduce((s, c) => s + c.amount_cents, 0))} para ${found[0]!.name}.`)];
    }

    case 'caixa': {
      const l = d.recentLedger(db);
      return [group(`💰 *Caixa:* ${fmtMoney(d.balance(db))}` + (l.length ? '\nÚltimos:\n' + l.map((x) => `${x.kind === 'in' ? '＋' : '－'} ${fmtMoney(x.amount_cents)} ${x.description}`).join('\n') : ''))];
    }

    case 'compra': {
      const deny = needAdmin(); if (deny) return deny;
      const toks = args.split(/\s+/);
      const cents = parseMoney(toks.pop() ?? '');
      const desc = toks.join(' ').trim();
      if (!cents || !desc) return [group('Uso: !compra bola 120')];
      const ev = d.openEvent(db, msg.groupId);
      const split = ev ? d.rsvpList(db, ev.id).confirmed : [];
      if (!split.length) return [group('Preciso de um jogo aberto com confirmados para ratear. (O gasto não foi lançado.)')];
      const r = await d.createPurchase(db, ctx.cfg.pix, { description: desc, totalCents: cents, createdBy: me.id, split });
      return [
        group(`🛒 *${desc}* ${fmtMoney(cents)} rateado entre ${split.length} confirmados: ${fmtMoney(r.share)} cada. Pix no privado.`),
        ...r.charges.map((c) => dm(d.memberById(db, c.member_id).phone, chargeDm(c))),
      ];
    }

    case 'membro': {
      const deny = needAdmin(); if (deny) return deny;
      const phone = args.match(/\d[\d\s()+-]{8,}\d/)?.[0];
      const kind = /mensalista/i.test(args) ? 'mensalista' : 'avulso';
      const name = args.replace(phone ?? '', '').replace(/mensalista|avulso/gi, '').trim();
      if (!phone || !name) return [group('Uso: !membro João Silva 5511999990000 mensalista')];
      const m = d.upsertMember(db, onlyDigits(phone), name, kind);
      return [group(`👤 ${m.name} cadastrado como ${m.kind}.`)];
    }

    case 'tipo': {
      const deny = needAdmin(); if (deny) return deny;
      const kind = /mensalista/i.test(args) ? 'mensalista' : /avulso/i.test(args) ? 'avulso' : null;
      const found = d.findMembers(db, args.replace(/mensalista|avulso/gi, '').trim());
      if (!kind || found.length !== 1) return [group('Uso: !tipo João mensalista')];
      d.setKind(db, found[0]!.id, kind);
      return [group(`${found[0]!.name} agora é ${kind}.`)];
    }

    default:
      return [group('Não entendi esse comando. !ajuda')];
  }
}

function doRsvp(ctx: Ctx, ev: d.GameEvent, want: 'in' | 'out'): Reply[] {
  const r = d.rsvp(ctx.db, ev, ctx.me.id, want);
  const l = d.rsvpList(ctx.db, ev.id);
  const who = firstName(ctx.me.name);
  const out: Reply[] = [];
  if (want === 'in') {
    if (!r.changed) out.push(group(r.status === 'wait' ? `${who}, você já está na espera (#${r.position}).` : `${who}, você já está confirmado. ✅`));
    else if (r.status === 'in') out.push(group(`✅ ${who} confirmado (${l.confirmed.length}/${ev.capacity})`));
    else out.push(group(`⏳ Lista cheia. ${who} entrou na espera (#${r.position}).`));
  } else {
    if (!r.changed) out.push(group(`${who}, você já estava fora.`));
    else out.push(group(`❌ ${who} saiu (${l.confirmed.length}/${ev.capacity})`));
    if (r.promoted) out.push(group(`🔔 ${firstName(r.promoted.name)} saiu da espera e está *confirmado*!`));
  }
  return out;
}

function renderList(db: DB, ev: d.GameEvent): string {
  const l = d.rsvpList(db, ev.id);
  const lines = [`⚽ *${ev.title}* — ${l.confirmed.length}/${ev.capacity} confirmados`];
  l.confirmed.forEach((m, i) => lines.push(`${i + 1}. ${m.name}${m.kind === 'mensalista' ? ' ⭐' : ''}`));
  if (l.waiting.length) { lines.push('⏳ *Espera*'); l.waiting.forEach((m, i) => lines.push(`${i + 1}. ${m.name}`)); }
  if (l.out.length) lines.push(`❌ Fora: ${l.out.map((m) => firstName(m.name)).join(', ')}`);
  return lines.join('\n');
}

export const chargeDm = (c: d.Charge) =>
  `💸 *${c.description}* — ${fmtMoney(c.amount_cents)}\nPix copia e cola:\n${c.pix_code}\n(a baixa é automática quando o Pix cair)`;

/**
 * Monta as DMs de Pix de um membro. Códigos vencidos são regenerados; se o provedor falhar
 * para uma cobrança, ela é pulada (e contada em `failed`) em vez de mandar um código morto.
 */
export async function freshPixDms(db: DB, cfg: Config, member: d.Member, charges: d.Charge[]) {
  const ttl = cfg.pixTtlMs ?? DEFAULT_PIX_TTL_MS;
  const sent: Reply[] = [];
  let failed = 0;
  for (let c of charges) {
    if (d.pixIsStale(c, ttl)) {
      try { c = await d.refreshPix(db, cfg.pix, c); } catch (e) { console.error('[pix] falha ao regenerar', e); failed++; continue; }
    }
    sent.push(dm(member.phone, chargeDm(c)));
  }
  return { sent, failed };
}

const HELP = `*Comandos*
Todos: vou · não vou · !lista · !pix · !devendo · !caixa
Todos também: !pendencias (as suas)
Admin: !jogo <título> limite 14 valor 25 · !fechar (encerra a lista, mantém cobranças) · !cancelar [motivo] (cancela o jogo e as cobranças pendentes dele) · !pendencias <nome> · !cancelarcobranca #id | <nome> · !cobrar · !mensalidade valor 80 · !pagou <nome> · !compra <item> <valor> · !membro <nome> <telefone> mensalista|avulso · !tipo <nome> mensalista|avulso
Agenda (admin): !agendar seg 09:00 convocar Quinta 20h limite 14 valor 25 · !agenda · !desagendar <n> (ações: convocar, lembrar, mensalidade, devedores)`;
