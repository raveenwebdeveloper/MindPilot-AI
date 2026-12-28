import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sqlDir = path.resolve(__dirname, '../sql');

async function ensureDb() {
  const url = new URL(config.DATABASE_URL);
  const dbName = url.pathname.replace(/^\//, '');
  const adminUrl = new URL(config.DATABASE_URL);
  adminUrl.pathname = '/postgres';
  const adminPool = new pg.Pool({ connectionString: adminUrl.toString(), ssl: config.DATABASE_SSL ? { rejectUnauthorized: false } : false });
  try {
    const ex = await adminPool.query('SELECT 1 FROM pg_database WHERE datname=$1', [dbName]);
    if (!ex.rows[0]) {
      await adminPool.query(`CREATE DATABASE "${dbName.replace(/"/g, '')}"`);
      console.log(`Created PostgreSQL database: ${dbName}`);
    }
  } finally { await adminPool.end(); }
}

if (!config.DATABASE_SSL) await ensureDb();
const pool = new pg.Pool({ connectionString: config.DATABASE_URL, ssl: config.DATABASE_SSL ? { rejectUnauthorized: false } : false });
try {
  const files = (await fs.readdir(sqlDir)).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) {
    await pool.query(await fs.readFile(path.join(sqlDir, f), 'utf8'));
    console.log(`Applied ${f}`);
  }
  console.log('MindPilot AI schema is up to date.');
} finally { await pool.end(); }
