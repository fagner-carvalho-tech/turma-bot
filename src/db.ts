import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type DB = DatabaseSync;

// Dinheiro sempre em centavos (inteiro). Datas em epoch ms.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS members (
  id        INTEGER PRIMARY KEY,
  phone     TEXT NOT NULL UNIQUE,
  name      TEXT NOT NULL,
  kind      TEXT NOT NULL DEFAULT 'avulso' CHECK (kind IN ('mensalista','avulso')),
  active    INTEGER NOT NULL DEFAULT 1,
  is_admin  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY,
  group_id    TEXT NOT NULL,
  title       TEXT NOT NULL,
  capacity    INTEGER NOT NULL,
  price_cents INTEGER NOT NULL DEFAULT 0,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','canceled')),
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rsvps (
  id        INTEGER PRIMARY KEY,
  event_id  INTEGER NOT NULL REFERENCES events(id),
  member_id INTEGER NOT NULL REFERENCES members(id),
  status    TEXT NOT NULL CHECK (status IN ('in','wait','out')),
  ts        INTEGER NOT NULL,
  UNIQUE (event_id, member_id)
);

-- kind: jogo | mensal | compra ; ref: id do jogo, 'AAAA-MM' ou id da compra.
-- O UNIQUE evita cobrar duas vezes a mesma coisa.
CREATE TABLE IF NOT EXISTS charges (
  id           INTEGER PRIMARY KEY,
  member_id    INTEGER NOT NULL REFERENCES members(id),
  kind         TEXT NOT NULL,
  ref          TEXT NOT NULL,
  description  TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','canceled')),
  pix_code     TEXT,
  provider_ref TEXT,                          -- id do pagamento no provedor (Mercado Pago), para cancelar
  canceled_at  INTEGER,
  pix_attempt  INTEGER NOT NULL DEFAULT 1,   -- sobe a cada Pix regenerado (muda a chave de idempotência)
  pix_issued_at INTEGER,                      -- quando o código Pix atual foi emitido
  created_at   INTEGER NOT NULL,
  paid_at      INTEGER,
  UNIQUE (member_id, kind, ref)
);

CREATE TABLE IF NOT EXISTS ledger (
  id           INTEGER PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('in','out')),
  amount_cents INTEGER NOT NULL,
  description  TEXT NOT NULL,
  member_id    INTEGER REFERENCES members(id),
  charge_id    INTEGER REFERENCES charges(id),
  created_at   INTEGER NOT NULL
);

-- Agendamentos: weekday 0=dom..6=sab OU monthday 1..28; hhmm = minutos desde 00:00 (fuso do bot).
CREATE TABLE IF NOT EXISTS jobs (
  id         INTEGER PRIMARY KEY,
  group_id   TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('convocar','lembrar','mensalidade','devedores')),
  weekday    INTEGER,
  monthday   INTEGER,
  hhmm       INTEGER NOT NULL,
  args       TEXT NOT NULL DEFAULT '',
  active     INTEGER NOT NULL DEFAULT 1,
  last_run   TEXT,                 -- 'AAAA-MM-DD' da última execução (evita rodar 2x no dia)
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS purchases (
  id           INTEGER PRIMARY KEY,
  description  TEXT NOT NULL,
  total_cents  INTEGER NOT NULL,
  created_by   INTEGER REFERENCES members(id),
  created_at   INTEGER NOT NULL
);
`;

export function openDb(path = process.env.DB_PATH ?? './data/turma.db'): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

type Col = { name: string };
const cols = (db: DB, t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as unknown as Col[]).map((c) => c.name);

/** Atualiza bancos de versões anteriores sem perder dados. */
function migrate(db: DB) {
  // v1–v3: o CHECK de status não aceitava 'canceled'. SQLite não altera CHECK: reconstrói a tabela.
  for (const t of ['events', 'charges']) {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(t) as { sql: string } | undefined;
    if (row && !row.sql.includes("'canceled'")) rebuild(db, t);
  }
  const c = cols(db, 'charges');
  if (!c.includes('pix_attempt')) db.exec('ALTER TABLE charges ADD COLUMN pix_attempt INTEGER NOT NULL DEFAULT 1');
  if (!c.includes('pix_issued_at')) db.exec('ALTER TABLE charges ADD COLUMN pix_issued_at INTEGER');
  if (!c.includes('provider_ref')) db.exec('ALTER TABLE charges ADD COLUMN provider_ref TEXT');
  if (!c.includes('canceled_at')) db.exec('ALTER TABLE charges ADD COLUMN canceled_at INTEGER');
}

/** Procedimento recomendado pelo SQLite: cria a nova, copia, apaga a velha, renomeia (FKs desligadas). */
function rebuild(db: DB, t: string) {
  const m = SCHEMA.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${t} \\([\\s\\S]*?\\n\\);`));
  if (!m) throw new Error(`schema de ${t} não encontrado`);
  const oldCols = cols(db, t);
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN');
    db.exec(m[0].replace(`CREATE TABLE IF NOT EXISTS ${t} (`, `CREATE TABLE ${t}__new (`));
    const common = oldCols.filter((c) => cols(db, `${t}__new`).includes(c)).join(', ');
    db.exec(`INSERT INTO ${t}__new (${common}) SELECT ${common} FROM ${t}; DROP TABLE ${t}; ALTER TABLE ${t}__new RENAME TO ${t};`);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}
