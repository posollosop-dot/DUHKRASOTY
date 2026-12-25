// Дух Красоты — серверное хранилище состояния студии в Neon.
// Одна таблица dk_state(id=1, data jsonb): для студийного MVP этого достаточно,
// сервисы/мастера/записи/подписки/журнал живут в одном консистентном снимке.
import { neon } from '@neondatabase/serverless';

export function hasDb() {
  return !!process.env.DATABASE_URL;
}

function sql() {
  if (!process.env.DATABASE_URL) {
    const e = new Error('DATABASE_URL is not configured');
    e.code = 'NO_DB';
    throw e;
  }
  return neon(process.env.DATABASE_URL);
}

let inited = false;
export async function initDb() {
  if (inited) return;
  const q = sql();
  await q`CREATE TABLE IF NOT EXISTS dk_state (
    id int PRIMARY KEY,
    data jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`;
  inited = true;
}

export async function loadState() {
  await initDb();
  const q = sql();
  const rows = await q`SELECT data FROM dk_state WHERE id = 1`;
  if (!rows.length) return null;
  const data = rows[0].data;
  return typeof data === 'string' ? JSON.parse(data) : data;
}

export async function saveState(data) {
  await initDb();
  const q = sql();
  await q`INSERT INTO dk_state (id, data) VALUES (1, ${JSON.stringify(data)}::jsonb)
          ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`;
  return data;
}
