import Fastify from 'fastify';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.ts';
import { MockPix, type PixProvider } from './pix.ts';
import { MercadoPagoPix, verifySignature, processPaymentNotification } from './mercadopago.ts';
import { handle, DEFAULT_PIX_TTL_MS, type Config } from './commands.ts';
import { runDueJobs } from './scheduler.ts';
import { DEFAULT_TZ } from './schedule.ts';
import { parseEvolution, sendReplies, type EvolutionCfg } from './whatsapp.ts';
import { snapshot, markPaid } from './domain.ts';
import { fmtMoney, firstName } from './util.ts';

const env = process.env;
const need = (k: string): string => {
  const v = env[k];
  if (!v) throw new Error(`Variável de ambiente obrigatória ausente: ${k}`);
  return v;
};

const db = openDb();
const PIX_PROVIDER = env.PIX_PROVIDER ?? 'mock'; // 'mock' | 'mercadopago'

let pix: PixProvider;
let mp: MercadoPagoPix | null = null;
if (PIX_PROVIDER === 'mercadopago') {
  mp = new MercadoPagoPix({
    accessToken: need('MP_ACCESS_TOKEN'),
    notificationUrl: `${need('PUBLIC_URL').replace(/\/$/, '')}/webhook/mercadopago`,
    payerEmail: need('MP_PAYER_EMAIL'),
    expirationDays: env.MP_PIX_EXPIRATION_DAYS ? Number(env.MP_PIX_EXPIRATION_DAYS) : undefined,
  });
  pix = mp;
  need('MP_WEBHOOK_SECRET'); // falha cedo se faltar
} else {
  pix = new MockPix();
}

// Validade assumida do código Pix: PIX_TTL_HOURS > MP_PIX_EXPIRATION_DAYS > 24h.
const pixTtlMs = env.PIX_TTL_HOURS
  ? Number(env.PIX_TTL_HOURS) * 3_600_000
  : env.MP_PIX_EXPIRATION_DAYS ? Number(env.MP_PIX_EXPIRATION_DAYS) * 86_400_000 : DEFAULT_PIX_TTL_MS;

const cfg: Config = {
  admins: new Set((env.ADMIN_PHONES ?? '5511900000001').split(',').map((s) => s.trim()).filter(Boolean)),
  pix,
  tz: env.TZ_BOT ?? DEFAULT_TZ,
  pixTtlMs,
};
const evo: EvolutionCfg = {
  url: env.EVOLUTION_URL ?? 'http://localhost:8080',
  apikey: env.EVOLUTION_APIKEY ?? '',
  instance: env.EVOLUTION_INSTANCE ?? 'turma',
};
const GROUP_JID = env.GROUP_JID ?? ''; // só reage a este grupo (ex.: 1203630...@g.us)
const WEBHOOK_TOKEN = env.WEBHOOK_TOKEN ?? '';
const SIM_ENABLED = env.SIM_ENABLED !== 'false';
const SIM_GROUP = 'sim-group';

const app = Fastify({ logger: { level: 'info' } });

// ── WhatsApp (Evolution API) — rede interna, NÃO exponha na internet ───
app.post('/webhook/evolution', async (req, reply) => {
  if (WEBHOOK_TOKEN && (req.query as any)?.token !== WEBHOOK_TOKEN) return reply.code(401).send({ error: 'token' });
  if (env.LOG_WEBHOOK === 'true') app.log.info({ evolution: req.body }, 'payload Evolution');
  const msg = parseEvolution(req.body);
  reply.send({ ok: true }); // responde logo; processa em seguida
  if (!msg) return;
  if (GROUP_JID && msg.groupId !== GROUP_JID) return; // ignora outros grupos
  try {
    const replies = await handle(db, msg, cfg);
    if (replies.length) await sendReplies(evo, msg.groupId, replies);
  } catch (e) {
    app.log.error(e);
    await sendReplies(evo, msg.groupId, [{ to: 'group', text: '⚠️ Deu erro aqui (provavelmente no Pix). Tente de novo em instantes.' }]).catch(() => {});
  }
});

// ── Mercado Pago: notificação de pagamento (rota pública, com assinatura) ──
if (mp) {
  const secret = need('MP_WEBHOOK_SECRET');
  app.post('/webhook/mercadopago', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const body = (req.body ?? {}) as any;
    const dataId = q['data.id'] ?? body?.data?.id?.toString();
    const ok = verifySignature({
      secret,
      xSignature: req.headers['x-signature'] as string | undefined,
      xRequestId: req.headers['x-request-id'] as string | undefined,
      dataId: q['data.id'], // a assinatura usa o data.id da URL
    });
    if (!ok) return reply.code(401).send({ error: 'assinatura inválida' });
    reply.send({ ok: true }); // o MP exige 200/201 rápido; o resto é assíncrono
    if ((q.type ?? body?.type) !== 'payment' || !dataId) return;
    try {
      const paid = await processPaymentNotification(db, mp!, String(dataId));
      if (paid && GROUP_JID) {
        await sendReplies(evo, GROUP_JID, [
          { to: 'group', text: `✅ ${firstName(paid.memberName)} pagou ${fmtMoney(paid.amountCents)} (${paid.description}). Baixa automática feita.` },
        ]);
      }
    } catch (e) {
      app.log.error(e);
    }
  });
} else {
  // Só no modo mock: simula "o Pix caiu" (POST {"chargeId": 3}). Em produção esta rota NÃO existe.
  app.post('/webhook/pix', async (req, reply) => {
    if (WEBHOOK_TOKEN && (req.query as any)?.token !== WEBHOOK_TOKEN) return reply.code(401).send({ error: 'token' });
    const id = Number((req.body as any)?.chargeId);
    return { paid: Number.isFinite(id) && markPaid(db, id) };
  });
}

// ── Simulador do grupo (dev) ──────────────────────────────────────────
if (SIM_ENABLED) {
  const html = readFileSync(fileURLToPath(new URL('../public/sim.html', import.meta.url)), 'utf8');
  app.get('/', async (_q, r) => r.redirect('/sim'));
  app.get('/sim', async (_q, r) => r.type('text/html').send(html));
  app.post('/sim/message', async (req) => {
    const b = req.body as { phone: string; name: string; text: string };
    const replies = await handle(db, { groupId: SIM_GROUP, senderPhone: b.phone, senderName: b.name, text: b.text }, cfg);
    return { replies, state: snapshot(db, SIM_GROUP) };
  });
  app.get('/sim/state', async () => snapshot(db, SIM_GROUP));
  // Roda o agendador "como se fosse" o horário informado (ISO). Sem 'at' = agora.
  app.post('/sim/tick', async (req) => {
    const at = (req.body as { at?: string } | null)?.at;
    const outs = await runDueJobs(db, cfg, at ? new Date(at) : new Date());
    return { replies: outs.flatMap((o) => o.replies), jobs: outs.map((o) => o.job.id), state: snapshot(db, SIM_GROUP) };
  });
}

app.get('/health', async () => ({ ok: true }));

// ── Agendador: confere a cada minuto (o job só roda 1x por dia; ver schedule.ts) ──
if (env.SCHEDULER !== 'off') {
  setInterval(async () => {
    try {
      for (const o of await runDueJobs(db, cfg)) {
        if (o.groupId === SIM_GROUP) continue; // o grupo do simulador não tem WhatsApp; use /sim/tick
        await sendReplies(evo, o.groupId, o.replies);
      }
    } catch (e) {
      app.log.error(e);
    }
  }, 60_000).unref();
}

const port = Number(env.PORT ?? 3000);
app.listen({ port, host: '0.0.0.0' }).then(() => {
  console.log(`Pix: ${PIX_PROVIDER}`);
  if (SIM_ENABLED) console.log(`Simulador: http://localhost:${port}/sim`);
});
