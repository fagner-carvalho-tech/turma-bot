import Fastify from 'fastify';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.ts';
import { handle, type Config } from './commands.ts';
import { runDueJobs } from './scheduler.ts';
import { DEFAULT_TZ } from './schedule.ts';
import { parseEvolution, sendReplies, evolutionMediaLoader, type EvolutionCfg } from './whatsapp.ts';
import { readReceiptText, stopOcr } from './receipt.ts';
import { snapshot } from './domain.ts';

const env = process.env;
const db = openDb();

const cfg: Config = {
  admins: new Set((env.ADMIN_PHONES ?? '5511900000001').split(',').map((s) => s.trim()).filter(Boolean)),
  tz: env.TZ_BOT ?? DEFAULT_TZ,
  pixKey: env.PIX_CHAVE || undefined,
  pixName: env.PIX_RECEBEDOR || undefined,
  readReceipt: readReceiptText,
  receiptMaxAgeDays: env.COMPROVANTE_MAX_DIAS ? Number(env.COMPROVANTE_MAX_DIAS) : undefined,
};
const evo: EvolutionCfg = {
  url: env.EVOLUTION_URL ?? 'http://localhost:8080',
  apikey: env.EVOLUTION_APIKEY ?? '',
  instance: env.EVOLUTION_INSTANCE ?? 'turma',
};
const loadMedia = evolutionMediaLoader(evo);
const GROUP_JID = env.GROUP_JID ?? ''; // só reage a este grupo (ex.: 1203630...@g.us)
const WEBHOOK_TOKEN = env.WEBHOOK_TOKEN ?? '';
const SIM_ENABLED = env.SIM_ENABLED !== 'false';
const SIM_GROUP = 'sim-group';

const app = Fastify({ logger: { level: 'info' }, bodyLimit: 15 * 1024 * 1024 }); // comprovante em base64 no simulador

// ── WhatsApp (Evolution API) — rede interna, NÃO exponha na internet ───
app.post('/webhook/evolution', async (req, reply) => {
  if (WEBHOOK_TOKEN && (req.query as any)?.token !== WEBHOOK_TOKEN) return reply.code(401).send({ error: 'token' });
  if (env.LOG_WEBHOOK === 'true') app.log.info({ evolution: req.body }, 'payload Evolution');
  const msg = parseEvolution(req.body, loadMedia);
  reply.send({ ok: true }); // responde logo; processa em seguida
  if (!msg) return;
  if (GROUP_JID && msg.groupId !== GROUP_JID) return; // ignora outros grupos
  try {
    const replies = await handle(db, msg, cfg);
    if (replies.length) await sendReplies(evo, msg.groupId, replies);
  } catch (e) {
    app.log.error(e);
    await sendReplies(evo, msg.groupId, [{ to: 'group', text: '⚠️ Deu erro aqui. Tente de novo em instantes.' }]).catch(() => {});
  }
});

// ── Simulador do grupo (dev) ──────────────────────────────────────────
if (SIM_ENABLED) {
  const html = readFileSync(fileURLToPath(new URL('../public/sim.html', import.meta.url)), 'utf8');
  app.get('/', async (_q, r) => r.redirect('/sim'));
  app.get('/sim', async (_q, r) => r.type('text/html').send(html));
  app.post('/sim/message', async (req) => {
    const b = req.body as { phone: string; name: string; text: string; file?: { base64: string; mimetype: string } };
    const attachment = b.file ? { mimetype: b.file.mimetype, load: async () => Buffer.from(b.file!.base64, 'base64') } : undefined;
    const replies = await handle(db, { groupId: SIM_GROUP, senderPhone: b.phone, senderName: b.name, text: b.text ?? '', attachment }, cfg);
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

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, async () => { await app.close(); await stopOcr(); process.exit(0); });
}

const port = Number(env.PORT ?? 3000);
app.listen({ port, host: '0.0.0.0' }).then(() => {
  console.log(`Chave Pix: ${cfg.pixKey ?? '(não configurada: defina PIX_CHAVE)'}`);
  if (SIM_ENABLED) console.log(`Simulador: http://localhost:${port}/sim`);
});
