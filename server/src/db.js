import pg from 'pg';
import { config } from './config.js';

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  ssl: config.DATABASE_SSL ? { rejectUnauthorized: false } : false,
  max: 12,
});

export function currentPeriod() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export async function writeAudit(db, { tenantId = null, actorUserId = null, action, entityType, entityId = null, requestId = null, meta = {} }) {
  try {
    await db.query(
      `INSERT INTO audit_events (tenant_id, actor_user_id, action, entity_type, entity_id, request_id, meta)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
      [tenantId, actorUserId, action, entityType, entityId ? String(entityId) : null, requestId, JSON.stringify(meta)],
    );
  } catch (e) { console.error('Audit error:', e.message); }
}
