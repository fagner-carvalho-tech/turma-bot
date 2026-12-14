import type { DB } from './db.ts';
import * as d from './domain.ts';
import {
  norm, plain, parseMoney, fmtMoney, firstName, currentMonth, onlyDigits, isoDate, parseDateBR, parseMonthBR,
  fmtDate, fmtDay, fmtMonth, daysBetween, nextWeekdayIn, DATE_TOKEN, MONTH_TOKEN, DEFAULT_TZ,
} from './util.ts';
import { parseReceipt, sha256 } from './receipt.ts';
import { llmFallback } from './llm.ts';
import { parseSchedule, addJob, listJobs, removeJob, describeJob } from './schedule.ts';

/** Anexo (imagem ou PDF) mandado no grupo. O conteúdo só é baixado se for preciso. */
export interface Attachment { mimetype: string; load: () => Promise<Uint8Array> }
export interface Incoming { groupId: string; senderPhone: string; senderName: string; text: string; attachment?: Attachment }
/** to: 'group' = responde no grupo; qualquer outra string = telefone (DM). */
export interface Reply { to: string; text: string }
export interface Config {
  admins: Set<string>;
  /** Fuso das datas e dos agendamentos (padrão America/Sao_Paulo). */
  tz?: string;
  /** Chave Pix da turma (mostrada nos lembretes e conferida no comprovante). */
  pixKey?: string;
  /** Nome do titular da chave (conferido no comprovante). */
  pixName?: string;
  /** Lê o texto de um comprovante (PDF/imagem). Injetado para facilitar os testes. */
  readReceipt?: (bytes: Uint8Array, mimetype: string) => Promise<string>;
  /** Comprovante com data mais antiga que isso precisa de conferência do admin (padrão 45 dias). */
  receiptMaxAgeDays?: number;
  /** "Agora" (testes). */
  now?: () => Date;
}

const G = 'group';
const group = (text: string): Reply => ({ to: G, text });

const IN_PHRASES = new Set([
  'vou', 'eu vou', 'vou sim', 'to dentro', 'tô dentro', 'estou dentro', 'bora', 'confirmo', 'confirmado',
  'conta comigo', 'pode contar comigo', 'presente', 'to dentro sim', 'fechado',
].map(plain));
const OUT_PHRASES = new Set([
  'nao vou', 'nao posso', 'nao da', 'nao consigo', 'nao vou conseguir', 'nao vai dar', 'furo', 'furei',
  'to fora', 'estou fora', 'fora', 'nao vou dessa vez', 'infelizmente nao vou',
].map(plain));

type Ctx = { db: DB; msg: Incoming; cfg: Config; me: d.Member; admin: boolean; today: string };

export async function handle(db: DB, msg: Incoming, cfg: Config): Promise<Reply[]> {
  const isAdminPhone = cfg.admins.has(msg.senderPhone);
  const me = d.getOrCreateMember(db, msg.senderPhone, msg.senderName, isAdminPhone);
  const today = isoDate(cfg.now?.() ?? new Date(), cfg.tz ?? DEFAULT_TZ);
  const ctx: Ctx = { db, msg, cfg, me, admin: !!me.is_admin, today };

  // 0) Comprovante (imagem/PDF). A legenda pode dizer a categoria ("confraternização").
  if (msg.attachment) return receiptFlow(ctx, msg.attachment);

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

  // 3) "paguei" sem comprovante -> pede o comprovante
  if (/\b(paguei|pix feito|fiz o pix|ja paguei)\b/.test(p)) {
    return [group(`📎 ${firstName(me.name)}, manda o comprovante do Pix aqui no grupo que eu dou a baixa.`)];
  }

  // 4) Nada casou: só tenta o LLM se mencionaram o assessor; senão fica quieto (não polui o grupo)
  if (n.includes('@assessor')) {
    const guess = await llmFallback(text);
    return [group(guess ?? 'Não entendi. Mande !ajuda para ver os comandos.')];
  }
  return [];
}

// ───────── comprovante ─────────
async function receiptFlow(ctx: Ctx, att: Attachment): Promise<Reply[]> {
  const { db, cfg, me, msg, today } = ctx;
  const who = firstName(me.name);
  const caption = msg.text.trim();
  const hinted = /pix|comprovante|paguei|pagamento|mensalidade/.test(plain(caption)) || /pdf/i.test(att.mimetype);
  const manual = `Admin, confira e lance com: !pagou ${me.name} <valor>`;

  let bytes: Uint8Array;
  let text = '';
  try {
    bytes = await att.load();
    if (cfg.readReceipt) text = await cfg.readReceipt(bytes, att.mimetype);
  } catch (e) {
    console.error('[comprovante] falha ao ler', e);
    return hinted ? [group(`⚠️ ${who}, não consegui abrir esse arquivo. ${manual}`)] : [];
  }
  const r = parseReceipt(text, { pixKey: cfg.pixKey, pixName: cfg.pixName });
  if (!r.looksLikeReceipt) {
    // Foto qualquer no grupo: fica quieto. Só reclama se parecia ser um comprovante.
    return hinted ? [group(`⚠️ ${who}, não consegui ler esse comprovante. ${manual}`)] : [];
  }
  const hash = sha256(bytes);
  const seen = d.receiptSeen(db, hash, r.e2e);
  if (seen) return [group(`⚠️ ${who}, esse comprovante já foi lançado${seen.ledger_id ? ` (lançamento #${seen.ledger_id})` : ''}.`)];

  const amount = r.amountCents!;
  const paidOn = r.date ?? today;
  if (r.toMatches === false) {
    return [group(`⚠️ ${who}, não achei a chave/nome da turma nesse comprovante (${fmtMoney(amount)}). ${manual.replace('<valor>', moneyArg(amount))}`)];
  }
  const age = daysBetween(paidOn, today);
  if (age < -1 || age > (cfg.receiptMaxAgeDays ?? 45)) {
    return [group(`⚠️ ${who}, a data desse comprovante (${fmtDate(paidOn)}) não bate. ${manual.replace('<valor>', moneyArg(amount))}`)];
  }

  // Legenda com o nome de uma categoria (que não seja mensalidade): entra só no caixa, não mexe nas mensalidades.
  const cat = captionCategory(db, caption);
  if (cat) {
    const id = d.addEntry(db, {
      kind: 'in', amountCents: amount, category: cat.key, description: `${me.name}: ${caption}`, method: 'pix',
      occurredOn: paidOn, memberId: me.id,
    });
    d.saveReceipt(db, { memberId: me.id, fileHash: hash, e2e: r.e2e, ledgerId: id });
    return [group(`✅ Recebido ${fmtMoney(amount)} de ${who} em *${cat.label}* (${fmtDay(paidOn)}) · lançamento #${id}`)];
  }

  const res = d.registerPayment(db, { memberId: me.id, amountCents: amount, method: 'pix', source: 'comprovante', paidOn });
  d.saveReceipt(db, { memberId: me.id, fileHash: hash, e2e: r.e2e, ledgerId: res.ledgerId });
  return [group(paymentSummary(me, res, paidOn))];
}

function captionCategory(db: DB, caption: string): d.Category | undefined {
  if (!caption) return undefined;
  const words = plain(caption).split(' ');
  return d.categoriesFor(db, 'in').find((c) => c.key !== 'mensalidade' && (words.includes(c.key) || plain(caption).replace(/\s+/g, '').includes(c.key)));
}

const moneyArg = (cents: number) => (cents / 100).toFixed(2).replace('.', ',');

function paymentSummary(m: d.Member, r: d.PaymentResult, paidOn: string): string {
  const lines = [`✅ ${firstName(m.name)} pagou ${fmtMoney(r.amountCents)} (${fmtDay(paidOn)})`];
  const full = r.covered.filter((c) => c.full).map((c) => label(c.charge));
  const part = r.covered.filter((c) => !c.full);
  if (full.length) lines.push(`Quitado: ${full.join(', ')}`);
  for (const p of part) lines.push(`Parcial: ${label(p.charge)} (${fmtMoney(p.amount)})`);
  if (r.credit > 0) lines.push(`Crédito: ${fmtMoney(r.credit)} (abate a próxima mensalidade)`);
  const owe = r.stillPending.reduce((s, c) => s + c.remaining, 0);
  lines.push(owe ? `Ainda pendente: ${fmtMoney(owe)} (${r.stillPending.map(label).join(', ')})` : 'Nada pendente. 👍');
  lines.push(`Lançamento #${r.ledgerId}`);
  return lines.join('\n');
}

const label = (c: d.Charge) => (c.kind === 'mensal' ? fmtMonth(c.ref) : c.description);

// ───────── comandos ─────────
/** Separa de uma lista de palavras: data (dd/mm[/aaaa]), forma de pagamento e valor. */
function takeTokens(args: string, today: string) {
  const toks = args.split(/\s+/).filter(Boolean);
  let date: string | null = null;
  let badDate = false;
  let method: d.Method | null = null;
  const rest: string[] = [];
  for (const t of toks) {
    const p = plain(t);
    if (DATE_TOKEN.test(t)) {
      const v = parseDateBR(t, today);
      if (v) date = v; else badDate = true;
    } else if (p === 'dinheiro' || p === 'especie') method = 'dinheiro';
    else if (p === 'pix') method = 'pix';
    else rest.push(t);
  }
  return { date, badDate, method, rest };
}

async function runCommand(ctx: Ctx, body: string): Promise<Reply[]> {
  const [cmdRaw = '', ...restArgs] = body.split(/\s+/);
  const cmd = plain(cmdRaw);
  const args = restArgs.join(' ').trim();
  const { db, msg, me, today } = ctx;
  const needAdmin = (): Reply[] | null => (ctx.admin ? null : [group('🔒 Esse comando é só para admin.')]);
  const one = (q: string, opts?: Parameters<typeof d.findMembers>[2]): d.Member | Reply[] => {
    const found = d.findMembers(db, q, opts);
    if (found.length === 1) return found[0]!;
    return [group(found.length ? `Mais de um: ${found.map((f) => f.name).join(', ')}. Seja mais específico.` : `Não achei "${q}".`)];
  };

  switch (cmd) {
    case 'ajuda': case 'help': case 'comandos':
      return [group(HELP)];

    // ── jogo ──
    case 'jogo': case 'novojogo': {
      const deny = needAdmin(); if (deny) return deny;
      const cap = args.match(/\blimite\s+(\d+)/i);
      let rest = args.replace(/\blimite\s+\d+/i, '').replace(/\bvalor\s+(?:r\$\s*)?[\d.,]+/i, '');
      const { date, badDate, rest: words } = takeTokens(rest, today);
      if (badDate) return [group('Data inválida. Ex.: !jogo Quinta 12/03 limite 14')];
      rest = words.join(' ').trim();
      const title = rest || 'Pelada';
      const gameDate = date ?? nextWeekdayIn(title, today) ?? today;
      const ev = d.createEvent(db, { groupId: msg.groupId, title, capacity: cap ? parseInt(cap[1]!, 10) : 14, gameDate });
      return [group(
        `⚽ *${ev.title}* (${fmtDate(gameDate)}) aberto!\nVagas: ${ev.capacity}\n` +
        'Responda *vou* ou *não vou*. Convidado: !convidado Nome Sobrenome · Lista: !lista',
      )];
    }

    case 'lista': case 'confirmados': {
      const ev = d.openEvent(db, msg.groupId);
      return [group(ev ? renderList(db, ev) : 'Nenhum jogo aberto. Admin: !jogo Quinta 12/03 limite 14')];
    }

    case 'vou': case 'naovou': {
      const ev = d.openEvent(db, msg.groupId);
      if (!ev) return [group('Nenhum jogo aberto.')];
      return doRsvp(ctx, ev, cmd === 'vou' ? 'in' : 'out');
    }

    case 'convidado': case 'convidar': {
      const ev = d.openEvent(db, msg.groupId);
      if (!ev) return [group('Nenhum jogo aberto para colocar convidado.')];
      const phoneRaw = args.match(/\+?\d[\d\s()-]{8,}\d/)?.[0];
      const name = args.replace(phoneRaw ?? '', '').trim();
      const g = d.upsertGuest(db, name, phoneRaw ? onlyDigits(phoneRaw) : null);
      if (!g.ok) {
        return [group(g.error === 'nome'
          ? 'Coloque nome e sobrenome (ou nome e apelido) do convidado, para não confundir. Ex.: !convidado Pedro Souza'
          : `Já existe alguém do grupo chamado "${name}". Use nome e apelido para o convidado. Ex.: !convidado ${firstName(name)} Gordo`)];
      }
      const r = d.rsvp(db, ev, g.guest.id, 'in', me.id);
      const l = d.rsvpList(db, ev.id);
      if (!r.changed) return [group(r.status === 'wait' ? `${g.guest.name} já está na espera (#${r.position}).` : `${g.guest.name} já está na lista. ✅`)];
      return [group(r.status === 'in'
        ? `✅ Convidado ${g.guest.name} (de ${firstName(me.name)}) confirmado (${l.confirmed.length}/${ev.capacity})`
        : `⏳ Lista cheia. Convidado ${g.guest.name} entrou na espera (#${r.position}).`)];
    }

    case 'tirarconvidado': case 'removerconvidado': {
      const ev = d.openEvent(db, msg.groupId);
      if (!ev) return [group('Nenhum jogo aberto.')];
      if (!args) return [group('Uso: !tirarconvidado Pedro Souza')];
      const l = d.rsvpList(db, ev.id);
      const q = norm(args);
      const inList = [...l.confirmed, ...l.waiting].filter((m) => m.kind === 'convidado' && norm(m.name).includes(q));
      if (inList.length !== 1) return [group(inList.length ? `Mais de um: ${inList.map((m) => m.name).join(', ')}.` : `Não achei o convidado "${args}" na lista.`)];
      const g = inList[0]!;
      if (!ctx.admin && g.invited_by !== me.id) return [group(`🔒 Só quem convidou (${g.inviter_name ?? '?'}) ou um admin pode tirar ${g.name}.`)];
      const r = d.rsvp(db, ev, g.id, 'out');
      const after = d.rsvpList(db, ev.id);
      const out = [group(`❌ Convidado ${g.name} saiu (${after.confirmed.length}/${ev.capacity})`)];
      if (r.promoted) out.push(group(`🔔 ${r.promoted.name} saiu da espera e está *confirmado*!`));
      return out;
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
      d.cancelEvent(db, ev.id);
      return [group(`❌ *${ev.title}*${ev.game_date ? ` (${fmtDay(ev.game_date)})` : ''} cancelado${args ? `: ${args}` : '.'}`)];
    }

    // ── mensalidade ──
    case 'mensalidade': {
      const deny = needAdmin(); if (deny) return deny;
      const toks = args.split(/\s+/).filter(Boolean);
      const monthTok = toks.find((t) => MONTH_TOKEN.test(t));
      const month = monthTok ? parseMonthBR(monthTok) : currentMonth(ctx.cfg.now?.() ?? new Date(), ctx.cfg.tz ?? DEFAULT_TZ);
      if (!month) return [group('Mês inválido. Ex.: !mensalidade valor 20 mes 03/2026')];
      const moneyTok = toks.filter((t) => t !== monthTok && !/^(valor|mes|mês|r\$)$/i.test(t)).find((t) => parseMoney(t));
      const cents = moneyTok ? parseMoney(moneyTok) : null;
      if (!cents) return [group('Uso: !mensalidade valor 20 (mês atual) ou !mensalidade valor 20 mes 03/2026')];
      let n = 0;
      const credit: string[] = [];
      for (const m of d.activeMensalistas(db)) {
        const r = d.createMonthly(db, m.id, month, cents);
        if (!r) continue;
        n++;
        if (r.coveredByCredit) credit.push(firstName(m.name));
      }
      if (!n) return [group(`Mensalidade ${fmtMonth(month)} já foi lançada (ou não há mensalistas).`)];
      return [group(
        `💸 Mensalidade ${fmtMonth(month)} (${fmtMoney(cents)}) lançada para ${n} mensalista(s).` +
        (credit.length ? `\nJá quitada com crédito: ${credit.join(', ')}.` : '') +
        `\n${payHint(ctx.cfg)}`,
      )];
    }

    case 'pagou': {
      const deny = needAdmin(); if (deny) return deny;
      const { date, badDate, method, rest } = takeTokens(args, today);
      if (badDate) return [group('Data inválida. Ex.: !pagou Maria 60 dinheiro 05/03')];
      const paidOn = date ?? today;
      const idTok = rest.length === 1 ? rest[0]!.match(/^#(\d+)$/) : null;
      if (idTok) {
        const c = d.chargeById(db, Number(idTok[1]));
        if (!c) return [group(`Não existe a pendência #${idTok[1]}.`)];
        if (c.status !== 'pending') return [group(`A pendência #${c.id} já está ${c.status === 'paid' ? 'paga' : 'cancelada'}.`)];
        const open = d.pendingCharges(db, c.member_id).find((x) => x.id === c.id)!;
        const m = d.memberById(db, c.member_id);
        const r = d.registerPayment(db, { memberId: m.id, amountCents: open.remaining, method: method ?? 'pix', source: 'manual', paidOn, createdBy: me.id, only: [c.id] });
        return [group(paymentSummary(m, r, paidOn))];
      }
      const amountTok = rest.length > 1 ? rest[rest.length - 1]! : '';
      const amount = parseMoney(amountTok);
      const name = (amount ? rest.slice(0, -1) : rest).join(' ');
      if (!name) return [group('Uso: !pagou Maria 60 [dinheiro] [05/03] · !pagou Maria (tudo que deve) · !pagou #15')];
      const m = one(name, { includeInactive: true });
      if (Array.isArray(m)) return m;
      const owed = d.pendingCharges(db, m.id).reduce((s, c) => s + c.remaining, 0);
      if (!amount && !owed) return [group(`${m.name} não tem nada pendente. Para lançar adiantado: !pagou ${m.name} <valor>`)];
      const r = d.registerPayment(db, { memberId: m.id, amountCents: amount ?? owed, method: method ?? 'pix', source: 'manual', paidOn, createdBy: me.id });
      return [group(paymentSummary(m, r, paidOn) + (method === 'dinheiro' ? ' · dinheiro' : ''))];
    }

    case 'pendencias': case 'cobrancas': {
      // Sem nome: as suas. Com nome: só admin.
      let who = me;
      if (args) {
        const deny = needAdmin(); if (deny) return deny;
        const m = one(args, { includeInactive: true });
        if (Array.isArray(m)) return m;
        who = m;
      }
      const pend = d.pendingCharges(db, who.id);
      const credit = d.creditOf(db, who.id);
      const creditLine = credit > 0 ? `\nCrédito: ${fmtMoney(credit)}` : '';
      if (!pend.length) return [group(`${firstName(who.name)}: nada pendente. ✅${creditLine}`)];
      const total = pend.reduce((s, c) => s + c.remaining, 0);
      return [group(
        `📋 *Pendências de ${who.name}*\n` +
        pend.map((c) => `#${c.id} ${c.description}: ${fmtMoney(c.remaining)}${c.paid_cents ? ` (falta; pagou ${fmtMoney(c.paid_cents)})` : ''}`).join('\n') +
        `\nTotal: ${fmtMoney(total)}${creditLine}` +
        (ctx.admin ? '\nBaixa: !pagou #id · Perdoar: !cancelarcobranca #id' : `\n${payHint(ctx.cfg)}`),
      )];
    }

    case 'devendo': case 'devedores': {
      const ds = d.debtors(db);
      if (!ds.length) return [group('✅ Ninguém devendo.')];
      return [group('💸 *Pendentes*\n' + ds.map((x) => `• ${x.name}: ${fmtMoney(x.total)} (${x.charges.map(label).join(', ')})`).join('\n') +
        `\nTotal: ${fmtMoney(ds.reduce((s, x) => s + x.total, 0))}`)];
    }

    case 'cancelarcobranca': case 'perdoar': {
      const deny = needAdmin(); if (deny) return deny;
      if (!args) return [group('Uso: !cancelarcobranca #12 (uma) ou !cancelarcobranca João (todas pendentes dele). Veja os #ids em !pendencias João')];
      let targets: d.Charge[];
      let who: d.Member;
      const idm = args.match(/^#?(\d+)$/);
      if (idm) {
        const c = d.chargeById(db, Number(idm[1]));
        if (!c) return [group(`Não existe a pendência #${idm[1]}.`)];
        if (c.status !== 'pending') return [group(`A pendência #${c.id} já está ${c.status === 'paid' ? 'paga' : 'cancelada'}.`)];
        targets = [c];
        who = d.memberById(db, c.member_id);
      } else {
        const m = one(args, { includeInactive: true });
        if (Array.isArray(m)) return m;
        who = m;
        targets = d.pendingCharges(db, who.id);
        if (!targets.length) return [group(`${who.name} não tem nada pendente.`)];
      }
      const done = targets.filter((c) => d.cancelCharge(db, c.id));
      return [group(`🗑️ Cancelada(s) de ${who.name}: ${done.map(label).join(', ')}.`)];
    }

    // ── caixa ──
    case 'entrada': case 'saida': {
      const deny = needAdmin(); if (deny) return deny;
      const kind = cmd === 'entrada' ? 'in' : 'out';
      const usage = kind === 'in'
        ? 'Uso: !entrada 20,00 convidados avulso de Pedro Souza [05/03] [dinheiro]'
        : 'Uso: !saida 120,00 equipamentos bola nova [10/03] [dinheiro]';
      const { date, badDate, method, rest } = takeTokens(args, today);
      if (badDate) return [group(`Data inválida. ${usage}`)];
      const cents = parseMoney(rest[0] ?? '');
      if (!cents) return [group(usage)];
      const catTok = rest[1] ?? '';
      const cat = d.findCategory(db, catTok, kind);
      if (!cat) {
        return [group(`${catTok ? `Categoria "${catTok}" não existe.` : 'Falta a categoria.'} Use uma destas: ${d.categoriesFor(db, kind).map((c) => c.key).join(', ')}\n${usage}\n(Admin cria outra com !categoria nova <nome> ${kind === 'in' ? 'entrada' : 'saida'})`)];
      }
      if (cat.key === 'mensalidade') return [group('Pagamento de mensalidade é com !pagou <nome> <valor> (dá baixa nos meses certos).')];
      const description = rest.slice(2).join(' ').trim() || cat.label;
      const occurredOn = date ?? today;
      const id = d.addEntry(db, { kind, amountCents: cents, category: cat.key, description, method: method ?? 'pix', occurredOn, createdBy: me.id });
      return [group(`${kind === 'in' ? '➕ Entrada' : '➖ Saída'} #${id}: ${fmtMoney(cents)} · *${cat.label}* · ${description} · ${fmtDate(occurredOn)} · ${method ?? 'pix'}\nSaldo: ${fmtMoney(d.balance(db))}`)];
    }

    case 'compra':
      return [group('O !compra virou !saida. Ex.: !saida 120,00 equipamentos bola nova 10/03')];

    case 'lancamentos': case 'lançamentos': {
      const n = Math.min(30, Math.max(1, Number(args) || 10));
      const l = d.recentEntries(db, n);
      return [group(l.length ? `🧾 *Últimos lançamentos*\n${l.map((e) => fmtEntry(db, e)).join('\n')}` : 'Nenhum lançamento ainda.')];
    }

    case 'apagarlancamento': case 'apagar': {
      const deny = needAdmin(); if (deny) return deny;
      const id = Number(args.replace('#', ''));
      if (!Number.isInteger(id) || id <= 0) return [group('Uso: !apagarlancamento #23 (veja os números em !lancamentos)')];
      const r = d.deleteEntry(db, id);
      if (!r) return [group(`Não achei o lançamento #${id}.`)];
      const lines = [`🗑️ Lançamento #${id} apagado: ${fmtEntry(db, r.entry)}`];
      if (r.reopened.length) lines.push(`Voltou a ficar pendente: ${r.reopened.map(label).join(', ')}`);
      lines.push(`Saldo: ${fmtMoney(d.balance(db))}`);
      return [group(lines.join('\n'))];
    }

    case 'caixa': {
      const l = d.recentEntries(db, 5);
      return [group(
        `💰 *Caixa:* ${fmtMoney(d.balance(db))}\nPix ${fmtMoney(d.balance(db, 'pix'))} · Dinheiro ${fmtMoney(d.balance(db, 'dinheiro'))}` +
        (l.length ? '\nÚltimos:\n' + l.map((e) => fmtEntry(db, e)).join('\n') : '') + '\nPor categoria: !extrato',
      )];
    }

    case 'extrato': {
      const a = args.trim();
      let from: string, to: string, title: string;
      if (/^\d{4}$/.test(a)) { from = `${a}-01-01`; to = `${a}-12-31`; title = a; }
      else {
        const month = a ? parseMonthBR(a) : today.slice(0, 7);
        if (!month) return [group('Uso: !extrato (mês atual) · !extrato 03/2026 · !extrato 2026')];
        from = `${month}-01`; to = `${month}-31`; title = fmtMonth(month);
      }
      const s = d.statement(db, from, to);
      const block = (k: 'in' | 'out') => s.rows.filter((r) => r.kind === k).map((r) => `  ${d.categoryLabel(db, r.category)}: ${fmtMoney(r.total)}`).join('\n');
      return [group([
        `📊 *Caixa ${title}*`,
        `Entradas: ${fmtMoney(s.totalIn)}`, block('in'),
        `Saídas: ${fmtMoney(s.totalOut)}`, block('out'),
        `Resultado: ${fmtMoney(s.totalIn - s.totalOut)}`,
        `Saldo atual: ${fmtMoney(d.balance(db))} (Pix ${fmtMoney(d.balance(db, 'pix'))} · Dinheiro ${fmtMoney(d.balance(db, 'dinheiro'))})`,
      ].filter(Boolean).join('\n'))];
    }

    case 'categorias': {
      const fmt = (k: 'in' | 'out') => d.categoriesFor(db, k).map((c) => c.key).join(', ');
      return [group(`🏷️ *Categorias*\nEntradas: ${fmt('in')}\nSaídas: ${fmt('out')}`)];
    }

    case 'categoria': {
      const deny = needAdmin(); if (deny) return deny;
      const m = args.match(/^nova\s+(.+?)\s+(entrada|saida|saída|ambos)$/i);
      if (!m) return [group('Uso: !categoria nova uniformes saida (ou entrada, ou ambos)')];
      const k = plain(m[2]!);
      const c = d.addCategory(db, m[1]!, k === 'entrada' ? 'in' : k === 'ambos' ? 'both' : 'out');
      return [group(c ? `🏷️ Categoria *${c.label}* criada (use: ${c.key}).` : 'Essa categoria já existe. Veja !categorias')];
    }

    case 'chave': case 'pix':
      return [group(payHint(ctx.cfg))];

    // ── agenda ──
    case 'agendar': {
      const deny = needAdmin(); if (deny) return deny;
      const p = parseSchedule(args);
      if (!p.ok) return [group(p.error)];
      const j = addJob(db, msg.groupId, p, ctx.cfg.tz ?? DEFAULT_TZ, ctx.cfg.now?.());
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

    // ── pessoas ──
    case 'membro': {
      const deny = needAdmin(); if (deny) return deny;
      const phone = args.match(/\+?\d[\d\s()-]{8,}\d/)?.[0];
      const kind: d.Kind = /convidado/i.test(args) ? 'convidado' : 'mensalista';
      const name = args.replace(phone ?? '', '').replace(/mensalista|convidado/gi, '').trim();
      if (!phone || !name) return [group('Uso: !membro João Silva 5511999990000 (mensalista) · acrescente "convidado" se for convidado')];
      const m = d.upsertMember(db, onlyDigits(phone), name, kind);
      return [group(`👤 ${m.name} cadastrado como ${m.kind}.`)];
    }

    case 'tipo': {
      const deny = needAdmin(); if (deny) return deny;
      const kind: d.Kind | null = /mensalista/i.test(args) ? 'mensalista' : /convidado/i.test(args) ? 'convidado' : null;
      if (!kind) return [group('Uso: !tipo João mensalista (ou convidado)')];
      const m = one(args.replace(/mensalista|convidado/gi, '').trim(), { includeInactive: true });
      if (Array.isArray(m)) return m;
      d.setKind(db, m.id, kind);
      return [group(`${m.name} agora é ${kind}.`)];
    }

    case 'inativo': case 'ativo': {
      const deny = needAdmin(); if (deny) return deny;
      const m = one(args, { includeInactive: true });
      if (Array.isArray(m)) return m;
      d.setActive(db, m.id, cmd === 'ativo');
      return [group(cmd === 'ativo'
        ? `${m.name} está ativo de novo.`
        : `${m.name} ficou inativo: não recebe mais mensalidade nem lembrete (pendências antigas continuam).`)];
    }

    default:
      return [group('Não entendi esse comando. !ajuda')];
  }
}

function payHint(cfg: Config): string {
  return cfg.pixKey
    ? `Pix da turma: *${cfg.pixKey}*${cfg.pixName ? ` (${cfg.pixName})` : ''}. Pague e mande o comprovante aqui no grupo.`
    : 'Pague no Pix da turma e mande o comprovante aqui no grupo.';
}

function fmtEntry(db: DB, e: d.LedgerEntry): string {
  return `#${e.id} ${fmtDay(e.occurred_on)} ${e.kind === 'in' ? '＋' : '－'}${fmtMoney(e.amount_cents)} ${d.categoryLabel(db, e.category)} · ${e.description}${e.method === 'dinheiro' ? ' (dinheiro)' : ''}`;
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
    if (r.promoted) out.push(group(`🔔 ${r.promoted.kind === 'convidado' ? r.promoted.name : firstName(r.promoted.name)} saiu da espera e está *confirmado*!`));
  }
  return out;
}

function renderList(db: DB, ev: d.GameEvent): string {
  const l = d.rsvpList(db, ev.id);
  const tag = (m: d.ListedMember) => (m.kind === 'convidado' ? ` (convidado${m.inviter_name ? ` de ${firstName(m.inviter_name)}` : ''})` : '');
  const lines = [`⚽ *${ev.title}*${ev.game_date ? ` (${fmtDay(ev.game_date)})` : ''} — ${l.confirmed.length}/${ev.capacity} confirmados`];
  l.confirmed.forEach((m, i) => lines.push(`${i + 1}. ${m.name}${tag(m)}`));
  if (l.waiting.length) { lines.push('⏳ *Espera*'); l.waiting.forEach((m, i) => lines.push(`${i + 1}. ${m.name}${tag(m)}`)); }
  if (l.out.length) lines.push(`❌ Fora: ${l.out.map((m) => firstName(m.name)).join(', ')}`);
  return lines.join('\n');
}

const HELP = `*Comandos*
Todos: vou · não vou · !lista · !convidado Nome Sobrenome · !tirarconvidado Nome · !pendencias · !devendo · !chave · !caixa · !extrato [03/2026] · !lancamentos · !categorias
Pagar: Pix na chave da turma e mande o comprovante (foto ou PDF) aqui no grupo. Legenda com uma categoria (ex.: confraternizacao) lança nela em vez da mensalidade.
Admin (jogo): !jogo Quinta 12/03 limite 14 · !fechar · !cancelar [motivo]
Admin (mensalidade): !mensalidade valor 20 [mes 03/2026] · !pagou Maria 60 [dinheiro] [05/03] · !pagou #id · !pendencias <nome> · !cancelarcobranca #id | <nome>
Admin (caixa): !entrada 20,00 convidados descrição [data] [dinheiro] · !saida 120,00 equipamentos descrição [data] [dinheiro] · !apagarlancamento #id · !categoria nova <nome> entrada|saida|ambos
Admin (pessoas): !membro <nome> <telefone> [convidado] · !tipo <nome> mensalista|convidado · !inativo <nome> · !ativo <nome>
Agenda (admin): !agendar seg 09:00 convocar Quinta 20h limite 14 · !agenda · !desagendar <n> (ações: convocar, lembrar, mensalidade, devedores)`;
