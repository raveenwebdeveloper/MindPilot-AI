import crypto from 'node:crypto';
import { config } from './config.js';
import { pool, writeAudit } from './db.js';

export const SESSION_COOKIE = 'mindpilot_sid';

export function sha256(str) { return crypto.createHash('sha256').update(String(str)).digest('hex'); }
export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(String(password), salt, 64).toString('hex')}`;
}
export function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, keyHex] = stored.split(':');
  const d = crypto.scryptSync(String(password), salt, 64);
  const s = Buffer.from(keyHex, 'hex');
  return d.length === s.length && crypto.timingSafeEqual(d, s);
}

export async function createSession(res, userId, activeTenantId = null) {
  const raw = crypto.randomBytes(32).toString('hex');
  await pool.query(
    `INSERT INTO app_sessions (token_hash, user_id, active_tenant_id, expires_at)
     VALUES ($1,$2,$3, now() + ($4 || ' hours')::interval)`,
    [sha256(raw), userId, activeTenantId, String(config.SESSION_TTL_HOURS)],
  );
  res.cookie(SESSION_COOKIE, raw, {
    httpOnly: true, sameSite: config.COOKIE_SAME_SITE,
    secure: config.COOKIE_SECURE,
    maxAge: config.SESSION_TTL_HOURS * 3600 * 1000, path: '/',
  });
}

export function clearSessionCookie(res) { res.clearCookie(SESSION_COOKIE, { path: '/' }); }
export function publicUser(u) {
  if (!u) return null;
  const { password_hash, verify_token, reset_token, ...safe } = u;
  return safe;
}

export async function resolveAuth(req) {
  const apiKey = req.headers['x-api-key'];
  if (apiKey && typeof apiKey === 'string') {
    const { rows } = await pool.query(
      `SELECT k.*, t.name AS tenant_name, t.slug, t.plan_code, t.subscription_status,
              t.runs_used_month, t.tokens_used_month, t.billing_period, t.status AS tenant_status,
              p.name AS plan_name, p.max_agents, p.max_docs, p.max_chunks, p.monthly_runs,
              p.monthly_tokens, p.max_steps_per_run, p.max_seats, p.log_days
       FROM api_keys k JOIN tenants t ON t.id=k.tenant_id JOIN plans p ON p.code=t.plan_code
       WHERE k.key_hash=$1 AND k.revoked=false AND t.status='active'`,
      [sha256(apiKey.trim())],
    );
    if (!rows[0]) return null;
    await pool.query('UPDATE api_keys SET last_used_at=now() WHERE id=$1', [rows[0].id]).catch(() => {});
    const r = rows[0];
    const roleMap = { read: 'user', run: 'builder', admin: 'owner' };
    return {
      user: { id: r.created_by, display_name: `API Key (${r.name})`, email: r.key_prefix, platform_role: 'user', email_verified: true, isApiKey: true },
      activeTenant: {
        id: r.tenant_id, name: r.tenant_name, slug: r.slug, plan_code: r.plan_code, plan_name: r.plan_name,
        subscription_status: r.subscription_status, runs_used_month: r.runs_used_month, tokens_used_month: r.tokens_used_month,
        billing_period: r.billing_period, status: r.tenant_status, role: roleMap[r.scope] || 'user',
        max_agents: r.max_agents, max_docs: r.max_docs, max_chunks: r.max_chunks, monthly_runs: r.monthly_runs,
        monthly_tokens: r.monthly_tokens, max_steps_per_run: r.max_steps_per_run, max_seats: r.max_seats, log_days: r.log_days,
      },
      workspaces: [], tokenHash: null, apiKeyScope: r.scope,
    };
  }

  const raw = req.cookies?.[SESSION_COOKIE];
  if (!raw) return null;
  const tokenHash = sha256(raw);
  const { rows } = await pool.query(
    `SELECT u.id, u.display_name, u.email, u.platform_role, u.email_verified, u.status, u.created_at, s.active_tenant_id
     FROM app_sessions s JOIN users u ON u.id=s.user_id
     WHERE s.token_hash=$1 AND s.expires_at>now() AND u.status='active'`,
    [tokenHash],
  );
  if (!rows[0]) return null;
  const mRes = await pool.query(
    `SELECT t.id, t.name, t.slug, t.plan_code, t.subscription_status, t.runs_used_month, t.tokens_used_month,
            t.billing_period, t.status, m.role, p.name AS plan_name, p.max_agents, p.max_docs, p.max_chunks,
            p.monthly_runs, p.monthly_tokens, p.max_steps_per_run, p.max_seats, p.log_days
     FROM memberships m JOIN tenants t ON t.id=m.tenant_id JOIN plans p ON p.code=t.plan_code
     WHERE m.user_id=$1 ORDER BY m.created_at ASC`,
    [rows[0].id],
  );
  const workspaces = mRes.rows;
  const activeTenant = workspaces.find((w) => w.id === rows[0].active_tenant_id) || workspaces[0] || null;
  return { user: publicUser(rows[0]), workspaces, activeTenant, tokenHash };
}

export function requireAuth(req, res, next) {
  resolveAuth(req).then((ctx) => {
    if (!ctx) return res.status(401).json({ error: 'Authentication required (session or valid X-API-Key).' });
    req.auth = ctx; req.user = ctx.user; req.tenant = ctx.activeTenant; req.workspaces = ctx.workspaces;
    return next();
  }).catch(next);
}

export function requireTenantRole(...roles) {
  return (req, res, next) => {
    if (!req.tenant) return res.status(403).json({ error: 'No active workspace.' });
    if (req.tenant.status !== 'active') return res.status(403).json({ error: 'Workspace is suspended.' });
    if (!roles.includes(req.tenant.role)) {
      writeAudit(pool, { tenantId: req.tenant.id, actorUserId: req.user?.id, action: 'rbac.denied', entityType: 'route', entityId: req.originalUrl, requestId: req.requestId }).catch(() => {});
      return res.status(403).json({ error: 'Insufficient role for this action.' });
    }
    return next();
  };
}

export function requirePlatformRoles(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user?.platform_role)) return res.status(403).json({ error: 'Platform admin access required.' });
    return next();
  };
}
