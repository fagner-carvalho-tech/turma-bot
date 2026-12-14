import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type DB = DatabaseSync;

// Dinheiro sempre em centavos (inteiro). Instantes em epoch ms; datas de calendário em 'AAAA-MM-DD'.
const SCHEMA = `
-- kind: mensalista (está no grupo, paga mensalidade) | convidado (fora do grupo, entra pela lista, não é cobrado)
CREATE TABLE IF NOT EXISTS members (
  id         INTEGER PRIMARY KEY,
  phone      TEXT UNIQUE,                       -- opcional para convidado
  name       TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'mensalista' CHECK (kind IN ('mensalista','convidado')),
  active     INTEGER NOT NULL DEFAULT 1,
  is_admin   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS events (
  id         INTEGER PRIMARY KEY,
  group_id   TEXT NOT NULL,
  title      TEXT NOT NULL,
  capacity   INTEGER NOT NULL,
  game_date  TEXT,                              -- dia do jogo
  status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','canceled')),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rsvps (
  id         INTEGER PRIMARY KEY,
  event_id   INTEGER NOT NULL REFERENCES events(id),
  member_id  INTEGER NOT NULL REFERENCES members(id),
  status     TEXT NOT NULL CHECK (status IN ('in','wait','out')),
  invited_by INTEGER REFERENCES members(id),    -- quem colocou o convidado na lista
  ts         INTEGER NOT NULL,
  UNIQUE (event_id, member_id)
);

-- Pendências. kind 'mensal' + ref 'AAAA-MM'. due = data usada para quitar "as mais antigas primeiro".
-- Quanto já foi pago sai das allocations; o UNIQUE evita lançar duas vezes o mesmo mês.
CREATE TABLE IF NOT EXISTS charges (
  id           INTEGER PRIMARY KEY,
  member_id    INTEGER NOT NULL REFERENCES members(id),
  kind         TEXT NOT NULL DEFAULT 'mensal',
  ref          TEXT NOT NULL,
  due          TEXT NOT NULL DEFAULT '',
  description  TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','canceled')),
  created_at   INTEGER NOT NULL,
  paid_at      INTEGER,
  canceled_at  INTEGER,
  UNIQUE (member_id, kind, ref)
);

-- Dinheiro recebido de um membro para pagar pendências. O que não foi distribuído é crédito.
CREATE TABLE IF NOT EXISTS payments (
  id           INTEGER PRIMARY KEY,
  member_id    INTEGER NOT NULL REFERENCES members(id),
  amount_cents INTEGER NOT NULL,
  method       TEXT NOT NULL CHECK (method IN ('pix','dinheiro')),
  source       TEXT NOT NULL CHECK (source IN ('comprovante','manual')),
  paid_on      TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS allocations (
  id           INTEGER PRIMARY KEY,
  payment_id   INTEGER NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
  charge_id    INTEGER NOT NULL REFERENCES charges(id),
  amount_cents INTEGER NOT NULL
);

-- Fluxo de caixa. occurred_on = data do fato (compra, pagamento), que pode ser diferente do lançamento.
CREATE TABLE IF NOT EXISTS ledger (
  id           INTEGER PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('in','out')),
  amount_cents INTEGER NOT NULL,
  category     TEXT NOT NULL DEFAULT 'outros',
  description  TEXT NOT NULL,
  method       TEXT NOT NULL DEFAULT 'pix' CHECK (method IN ('pix','dinheiro')),
  occurred_on  TEXT NOT NULL DEFAULT '',
  member_id    INTEGER REFERENCES members(id),
  payment_id   INTEGER REFERENCES payments(id),
  created_by   INTEGER REFERENCES members(id),
  created_at   INTEGER NOT NULL,
  deleted_at   INTEGER
);

CREATE TABLE IF NOT EXISTS categories (
  id    INTEGER PRIMARY KEY,
  key   TEXT NOT NULL UNIQUE,                   -- sem acento, minúsculo
  label TEXT NOT NULL,
  kind  TEXT NOT NULL CHECK (kind IN ('in','out','both'))
);

-- Comprovantes já usados: impede lançar o mesmo Pix duas vezes.
CREATE TABLE IF NOT EXISTS receipts (
  id         INTEGER PRIMARY KEY,
  member_id  INTEGER REFERENCES members(id),
  e2e        TEXT UNIQUE,                       -- ID da transação Pix (E2E), quando legível
  file_hash  TEXT NOT NULL UNIQUE,              -- sha256 do arquivo
  ledger_id  INTEGER REFERENCES ledger(id),
  created_at INTEGER NOT NULL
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
`;

const SEED_CATEGORIES: [key: string, label: string, kind: 'in' | 'out' | 'both'][] = [
  ['mensalidade', 'Mensalidade', 'in'],
  ['convidados', 'Convidados', 'in'],
  ['aluguel', 'Aluguel', 'out'],
  ['equipamentos', 'Equipamentos', 'out'],
  ['arbitragem', 'Arbitragem', 'out'],
  ['confraternizacao', 'Confraternização', 'both'],
  ['outros', 'Outros', 'both'],
];

export function openDb(path = process.env.DB_PATH ?? './data/turma.db'): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  migrate(db); // antes do SCHEMA: tabelas antigas são reconstruídas no formato novo
  db.exec(SCHEMA);
  const seed = db.prepare('INSERT OR IGNORE INTO categories(key, label, kind) VALUES (?,?,?)');
  for (const c of SEED_CATEGORIES) seed.run(...c);
  return db;
}

type Col = { name: string };
const cols = (db: DB, t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as unknown as Col[]).map((c) => c.name);
const tableSql = (db: DB, t: string) =>
  (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(t) as { sql: string } | undefined)?.sql;

/**
 * Atualiza bancos de versões anteriores sem perder dados.
 * v1 (com Mercado Pago): avulso, valor por jogo, Pix por cobrança, caixa sem categoria.
 */
function migrate(db: DB) {
  // Cada tabela antiga é reconhecida por não ter a marca da versão nova.
  const marks: Record<string, string> = { members: "'convidado'", events: 'game_date', rsvps: 'invited_by', charges: 'due', ledger: 'category' };
  const old = Object.entries(marks).filter(([t, mark]) => { const s = tableSql(db, t); return s && !s.includes(mark); }).map(([t]) => t);
  if (!old.length) return;

  // Quem estava no grupo como "avulso" vira mensalista (o tipo avulso deixou de existir).
  if (old.includes('members')) db.exec("UPDATE members SET kind = 'mensalista' WHERE kind NOT IN ('mensalista','convidado')");
  for (const t of old) rebuild(db, t);

  const day = (col: string) => `date(${col} / 1000, 'unixepoch', 'localtime')`;
  if (old.includes('events')) db.exec(`UPDATE events SET game_date = ${day('created_at')} WHERE game_date IS NULL`);
  if (old.includes('charges')) {
    db.exec(`UPDATE charges SET due = CASE WHEN kind = 'mensal' THEN ref || '-01' ELSE ${day('created_at')} END WHERE due = ''`);
  }
  if (old.includes('ledger')) {
    db.exec(`UPDATE ledger SET occurred_on = ${day('created_at')} WHERE occurred_on = ''`);
    db.exec("UPDATE ledger SET category = 'mensalidade' WHERE kind = 'in' AND description LIKE 'Mensalidade%'");
  }
}

/** Procedimento recomendado pelo SQLite: cria a nova, copia as colunas em comum, apaga a velha, renomeia. */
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
