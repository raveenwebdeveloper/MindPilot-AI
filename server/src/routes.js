import crypto from 'node:crypto';
import express from 'express';
import rateLimit from 'express-rate-limit';
import {
  clearSessionCookie, createSession, hashPassword, publicUser,
  requireAuth, requirePlatformRoles, requireTenantRole, resolveAuth, sha256, verifyPassword,
} from './auth.js';
import { signWebhook, verifyWebhook } from './billingAdapter.js';
import { config } from './config.js';
import { currentPeriod, pool, writeAudit } from './db.js';
import { runAgentLoop } from './engine/agentRuntime.js';
import { getProviderStatus } from './engine/modelAdapter.js';
import { chunkText, detectPromptInjection, searchChunks } from './engine/ragEngine.js';
import { executeApprovedTool, TOOL_CATALOG } from './engine/toolGateway.js';
import { createCheckout, getExternalProviders, sendEmail, verifyStripeSignature } from './providers.js';

export const router = express.Router();

const authLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false });
const runLimiter = rateLimit({ windowMs: 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false });
const demoLimiter = rateLimit({ windowMs: 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false });

function slugify(n) { return `${String(n || 'ws').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 26) || 'ws'}-${crypto.randomBytes(3).toString('hex')}`; }
async function getKillSwitch() { return (await pool.query(`SELECT value_json FROM platform_settings WHERE key='kill_switch'`)).rows[0]?.value_json || { paused: false, reason: '' }; }

// Public demo agent chunks (isolated ephemeral sample!)
const DEMO_CHUNKS = chunkText('MindPilot AI enables versioned AI agents with local TF-IDF vector RAG, opt-in memory, safe calculator math, prompt-injection defense, and human approval gates before sending emails or creating escalated tickets. Refund window is 7 days.').map((c, i) => ({
  ...c, id: `demo-${i}`, source_id: 'demo-src', source_title: 'MindPilot Overview',
}));

router.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    return res.json({ status: 'ok', product: 'MindPilot AI', provider: getProviderStatus(), providers: getExternalProviders(), kill_switch: await getKillSwitch() });
  } catch (e) { return res.status(500).json({ status: 'error', error: e.message }); }
});

router.get('/plans', async (_req, res, next) => {
  try { return res.json({ plans: (await pool.query('SELECT * FROM plans ORDER BY price_cents ASC')).rows }); }
  catch (e) { return next(e); }
});

router.get('/tools', (_req, res) => res.json({ tools: Object.values(TOOL_CATALOG) }));

router.post('/demo/chat', demoLimiter, async (req, res) => {
  try {
    const prompt = String(req.body?.prompt || '').trim();
    if (!prompt) return res.status(400).json({ error: 'Enter a prompt.' });
    const out = await runAgentLoop({
      agent: { allowed_tools: ['knowledge_search', 'calculator', 'policy_lookup', 'send_email_draft'], max_steps: 4, token_ceiling: 600, memory_enabled: false },
      systemPrompt: 'Demo agent answering concisely.',
      userPrompt: prompt,
      chunkRows: DEMO_CHUNKS,
    });
    return res.json({ result: out });
  } catch (e) { return res.status(400).json({ error: e.message }); }
});

// ---------- 1.0 AUTH, VERIFY, RESET ----------
router.get('/auth/me', async (req, res, next) => {
  try {
    const ctx = await resolveAuth(req);
    return res.json({ user: ctx?.user || null, workspaces: ctx?.workspaces || [], activeTenant: ctx?.activeTenant || null, provider: getProviderStatus() });
  } catch (e) { return next(e); }
});

router.post('/auth/register', authLimiter, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const display_name = String(req.body?.display_name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const wsName = String(req.body?.workspace_name || `${display_name}'s Agent Lab`).trim();
    if (display_name.length < 2 || !email.includes('@') || password.length < 6) {
      return res.status(400).json({ error: 'Enter valid name, email, and password (min 6 chars).' });
    }
    await client.query('BEGIN');
    if ((await client.query('SELECT 1 FROM users WHERE email=$1', [email])).rows[0]) {
      await client.query('ROLLBACK'); return res.status(409).json({ error: 'Email already registered.' });
    }
    const vTok = crypto.randomBytes(12).toString('hex');
    const u = (await client.query(`INSERT INTO users (display_name, email, password_hash, verify_token) VALUES ($1,$2,$3,$4) RETURNING *`, [display_name, email, hashPassword(password), vTok])).rows[0];
    const t = (await client.query(`INSERT INTO tenants (name, slug, plan_code, owner_user_id, billing_period) VALUES ($1,$2,'free',$3,$4) RETURNING *`, [wsName, slugify(wsName), u.id, currentPeriod()])).rows[0];
    await client.query(`INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1,$2,'owner')`, [t.id, u.id]);
    const ag = (await client.query(`INSERT INTO agents (tenant_id, name, description, created_by) VALUES ($1,'Starter Assistant','My first MindPilot AI agent',$2) RETURNING *`, [t.id, u.id])).rows[0];
    await client.query(`INSERT INTO prompt_versions (tenant_id, agent_id, version_num, system_prompt, change_note, created_by) VALUES ($1,$2,1,'You are a helpful, grounded assistant. Cite knowledge base sources when available.','Initial v1',$3)`, [t.id, ag.id, u.id]);
    await writeAudit(client, { tenantId: t.id, actorUserId: u.id, action: 'auth.register', entityType: 'user', entityId: u.id, requestId: req.requestId });
    await client.query('COMMIT');
    await createSession(res, u.id, t.id);
    const mail = await sendEmail({ to: u.email, subject: 'Verify your MindPilot AI email', text: `Verification token: ${vTok}` }).catch(() => ({ sent: false, provider: 'dev_preview' }));
    return res.status(201).json({ user: publicUser(u), email_provider: mail.provider, ...(mail.sent ? {} : { dev_verify_token: vTok }) });
  } catch (e) { await client.query('ROLLBACK'); return next(e); }
  finally { client.release(); }
});

router.post('/auth/login', authLimiter, async (req, res, next) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const u = (await pool.query('SELECT * FROM users WHERE email=$1', [email])).rows[0];
    if (!u || !verifyPassword(password, u.password_hash)) return res.status(401).json({ error: 'Invalid email or password.' });
    if (u.status !== 'active') return res.status(403).json({ error: 'Account suspended.' });
    const tid = (await pool.query('SELECT tenant_id FROM memberships WHERE user_id=$1 ORDER BY created_at ASC LIMIT 1', [u.id])).rows[0]?.tenant_id || null;
    await createSession(res, u.id, tid);
    await writeAudit(pool, { tenantId: tid, actorUserId: u.id, action: 'auth.login', entityType: 'user', entityId: u.id, requestId: req.requestId });
    return res.json({ user: publicUser(u) });
  } catch (e) { return next(e); }
});

router.post('/auth/logout', async (req, res) => {
  const ctx = await resolveAuth(req).catch(() => null);
  if (ctx?.tokenHash) await pool.query('DELETE FROM app_sessions WHERE token_hash=$1', [ctx.tokenHash]).catch(() => {});
  clearSessionCookie(res);
  return res.json({ ok: true });
});

router.post('/auth/verify-email', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`UPDATE users SET email_verified=true, verify_token=NULL WHERE verify_token=$1 RETURNING *`, [String(req.body?.token || '')]);
    if (!rows[0]) return res.status(400).json({ error: 'Invalid verification token.' });
    return res.json({ ok: true, user: publicUser(rows[0]) });
  } catch (e) { return next(e); }
});

router.post('/auth/resend-verify', requireAuth, async (req, res, next) => {
  try {
    const tok = crypto.randomBytes(12).toString('hex');
    await pool.query('UPDATE users SET verify_token=$1 WHERE id=$2', [tok, req.user.id]);
    return res.json({ ok: true, dev_verify_token: tok });
  } catch (e) { return next(e); }
});

router.post('/auth/forgot-password', authLimiter, async (req, res, next) => {
  try {
    const u = (await pool.query('SELECT id FROM users WHERE email=$1', [String(req.body?.email || '').trim().toLowerCase()])).rows[0];
    if (!u) return res.json({ ok: true });
    const tok = crypto.randomBytes(10).toString('hex');
    await pool.query(`UPDATE users SET reset_token=$1, reset_expires_at=now()+interval '30 minutes' WHERE id=$2`, [tok, u.id]);
    const mail = await sendEmail({ to: String(req.body?.email || '').trim().toLowerCase(), subject: 'MindPilot AI password reset', text: `Reset token (30 min): ${tok}` }).catch(() => ({ sent: false, provider: 'dev_preview' }));
    return res.json({ ok: true, email_provider: mail.provider, ...(mail.sent ? {} : { dev_reset_token: tok }) });
  } catch (e) { return next(e); }
});

router.post('/auth/reset-password', authLimiter, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const token = String(req.body?.token || '').trim();
    const pwd = String(req.body?.new_password || '');
    if (!token || pwd.length < 6) return res.status(400).json({ error: 'Token & password (min 6) required.' });
    await client.query('BEGIN');
    const u = (await client.query(`SELECT id FROM users WHERE reset_token=$1 AND reset_expires_at>now() FOR UPDATE`, [token])).rows[0];
    if (!u) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Invalid/expired token.' }); }
    await client.query(`UPDATE users SET password_hash=$1, reset_token=NULL, reset_expires_at=NULL WHERE id=$2`, [hashPassword(pwd), u.id]);
    await client.query('DELETE FROM app_sessions WHERE user_id=$1', [u.id]);
    await client.query('COMMIT');
    clearSessionCookie(res);
    return res.json({ ok: true });
  } catch (e) { await client.query('ROLLBACK'); return next(e); }
  finally { client.release(); }
});

router.delete('/auth/me', requireAuth, async (req, res, next) => {
  try { await pool.query('DELETE FROM users WHERE id=$1', [req.user.id]); clearSessionCookie(res); return res.json({ ok: true }); }
  catch (e) { return next(e); }
});

// ---------- WORKSPACE, TEAM RBAC & API KEYS ----------
router.post('/tenants/switch', requireAuth, async (req, res, next) => {
  try {
    const tid = String(req.body?.tenant_id || '');
    if (!req.workspaces.some((w) => w.id === tid)) return res.status(403).json({ error: 'Cross-tenant denied.' });
    await pool.query('UPDATE app_sessions SET active_tenant_id=$1 WHERE token_hash=$2', [tid, req.auth.tokenHash]);
    return res.json({ ok: true });
  } catch (e) { return next(e); }
});

router.get('/tenants/members', requireAuth, requireTenantRole('owner', 'builder', 'reviewer', 'user'), async (req, res, next) => {
  try {
    const [members, invites] = await Promise.all([
      pool.query(`SELECT u.id, u.display_name, u.email, m.role, m.created_at FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_id=$1 ORDER BY m.created_at ASC`, [req.tenant.id]),
      pool.query(`SELECT id, email, role, status, invite_token, created_at FROM tenant_invites WHERE tenant_id=$1 ORDER BY created_at DESC`, [req.tenant.id]),
    ]);
    return res.json({ members: members.rows, invites: invites.rows });
  } catch (e) { return next(e); }
});

router.post('/tenants/invites', requireAuth, requireTenantRole('owner'), async (req, res, next) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const role = ['builder', 'reviewer', 'user'].includes(req.body?.role) ? req.body.role : 'builder';
    const seats = (await pool.query(`SELECT (SELECT COUNT(*)::int FROM memberships WHERE tenant_id=$1)+(SELECT COUNT(*)::int FROM tenant_invites WHERE tenant_id=$1 AND status='pending') AS c`, [req.tenant.id])).rows[0].c;
    if (seats >= req.tenant.max_seats) return res.status(429).json({ error: `Seat limit (${req.tenant.max_seats}) reached.` });
    const tok = crypto.randomBytes(10).toString('hex');
    const { rows } = await pool.query(`INSERT INTO tenant_invites (tenant_id, email, role, invite_token, invited_by) VALUES ($1,$2,$3,$4,$5) RETURNING *`, [req.tenant.id, email, role, tok, req.user.id]);
    return res.status(201).json({ invite: rows[0] });
  } catch (e) { return next(e); }
});

router.post('/tenants/invites/accept', requireAuth, async (req, res, next) => {
  try {
    const inv = (await pool.query(`SELECT * FROM tenant_invites WHERE invite_token=$1 AND status='pending'`, [String(req.body?.invite_token || '').trim()])).rows[0];
    if (!inv) return res.status(404).json({ error: 'Invite not found.' });
    await pool.query(`INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT (tenant_id,user_id) DO UPDATE SET role=EXCLUDED.role`, [inv.tenant_id, req.user.id, inv.role]);
    await pool.query(`UPDATE tenant_invites SET status='accepted' WHERE id=$1`, [inv.id]);
    return res.json({ ok: true, role: inv.role });
  } catch (e) { return next(e); }
});

router.patch('/tenants/members/:userId', requireAuth, requireTenantRole('owner'), async (req, res, next) => {
  try {
    const role = ['owner', 'builder', 'reviewer', 'user'].includes(req.body?.role) ? req.body.role : null;
    if (!role) return res.status(400).json({ error: 'Invalid role.' });
    const target = (await pool.query(`SELECT role FROM memberships WHERE tenant_id=$1 AND user_id=$2`, [req.tenant.id, req.params.userId])).rows[0];
    if (!target) return res.status(404).json({ error: 'Member not found.' });
    if (target.role === 'owner' && role !== 'owner') {
      const owners = (await pool.query(`SELECT COUNT(*)::int AS c FROM memberships WHERE tenant_id=$1 AND role='owner'`, [req.tenant.id])).rows[0].c;
      if (owners <= 1) return res.status(400).json({ error: 'Cannot demote the last workspace owner.' });
    }
    const { rows } = await pool.query(`UPDATE memberships SET role=$1 WHERE tenant_id=$2 AND user_id=$3 RETURNING user_id, role`, [role, req.tenant.id, req.params.userId]);
    await writeAudit(pool, { tenantId: req.tenant.id, actorUserId: req.user.id, action: 'team.role_changed', entityType: 'membership', entityId: req.params.userId, requestId: req.requestId, meta: { role } });
    return res.json({ member: rows[0] });
  } catch (e) { return next(e); }
});

router.delete('/tenants/members/:userId', requireAuth, requireTenantRole('owner'), async (req, res, next) => {
  try {
    const target = (await pool.query(`SELECT role FROM memberships WHERE tenant_id=$1 AND user_id=$2`, [req.tenant.id, req.params.userId])).rows[0];
    if (!target) return res.status(404).json({ error: 'Member not found.' });
    if (target.role === 'owner') {
      const owners = (await pool.query(`SELECT COUNT(*)::int AS c FROM memberships WHERE tenant_id=$1 AND role='owner'`, [req.tenant.id])).rows[0].c;
      if (owners <= 1) return res.status(400).json({ error: 'Cannot remove the last workspace owner.' });
    }
    await pool.query(`DELETE FROM memberships WHERE tenant_id=$1 AND user_id=$2`, [req.tenant.id, req.params.userId]);
    await writeAudit(pool, { tenantId: req.tenant.id, actorUserId: req.user.id, action: 'team.member_removed', entityType: 'membership', entityId: req.params.userId, requestId: req.requestId });
    return res.json({ ok: true });
  } catch (e) { return next(e); }
});

router.delete('/tenants/invites/:id', requireAuth, requireTenantRole('owner'), async (req, res, next) => {
  try {
    await pool.query(`UPDATE tenant_invites SET status='revoked' WHERE id=$1 AND tenant_id=$2 AND status='pending'`, [req.params.id, req.tenant.id]);
    return res.json({ ok: true });
  } catch (e) { return next(e); }
});

router.get('/api-keys', requireAuth, requireTenantRole('owner', 'builder'), async (req, res, next) => {
  try { return res.json({ api_keys: (await pool.query(`SELECT id, name, key_prefix, scope, revoked, last_used_at, created_at FROM api_keys WHERE tenant_id=$1 ORDER BY created_at DESC`, [req.tenant.id])).rows }); }
  catch (e) { return next(e); }
});

router.post('/api-keys', requireAuth, requireTenantRole('owner'), async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim();
    const scope = ['read', 'run', 'admin'].includes(req.body?.scope) ? req.body.scope : 'run';
    if (name.length < 2) return res.status(400).json({ error: 'Key name required.' });
    const raw = `mp_live_${crypto.randomBytes(18).toString('hex')}`;
    const { rows } = await pool.query(`INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, scope, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, name, key_prefix, scope, created_at`, [req.tenant.id, name, `${raw.slice(0, 12)}...`, sha256(raw), scope, req.user.id]);
    return res.status(201).json({ api_key: rows[0], plaintext_key_once: raw });
  } catch (e) { return next(e); }
});

router.post('/api-keys/:id/rotate', requireAuth, requireTenantRole('owner'), async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const old = (await client.query(`SELECT * FROM api_keys WHERE id=$1 AND tenant_id=$2 AND revoked=false FOR UPDATE`, [req.params.id, req.tenant.id])).rows[0];
    if (!old) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Key not found.' }); }
    await client.query(`UPDATE api_keys SET revoked=true WHERE id=$1`, [old.id]);
    const raw = `mp_live_${crypto.randomBytes(18).toString('hex')}`;
    const { rows } = await client.query(`INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, scope, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, name, key_prefix, scope, created_at`, [req.tenant.id, old.name, `${raw.slice(0, 12)}...`, sha256(raw), old.scope, req.user.id]);
    await client.query('COMMIT');
    return res.status(201).json({ api_key: rows[0], plaintext_key_once: raw });
  } catch (e) { await client.query('ROLLBACK'); return next(e); }
  finally { client.release(); }
});

router.delete('/api-keys/:id', requireAuth, requireTenantRole('owner'), async (req, res, next) => {
  try { await pool.query(`UPDATE api_keys SET revoked=true WHERE id=$1 AND tenant_id=$2`, [req.params.id, req.tenant.id]); return res.json({ ok: true }); }
  catch (e) { return next(e); }
});

// ---------- 2.0 AGENT STUDIO & IMMUTABLE PROMPT VERSIONS ----------
router.get('/agents', requireAuth, requireTenantRole('owner', 'builder', 'reviewer', 'user'), async (req, res, next) => {
  try {
    const agents = (await pool.query(
      `SELECT a.*, (SELECT pv.system_prompt FROM prompt_versions pv WHERE pv.agent_id=a.id AND pv.version_num=a.active_version) AS system_prompt
       FROM agents a WHERE a.tenant_id=$1 ORDER BY a.created_at ASC`,
      [req.tenant.id],
    )).rows;
    return res.json({ agents });
  } catch (e) { return next(e); }
});

router.post('/agents', requireAuth, requireTenantRole('owner', 'builder'), async (req, res, next) => {
  const client = await pool.connect();
  try {
    const name = String(req.body?.name || '').trim();
    const systemPrompt = String(req.body?.system_prompt || 'You are a helpful MindPilot AI agent.').trim();
    if (name.length < 2) return res.status(400).json({ error: 'Agent name required.' });
    const count = (await pool.query('SELECT COUNT(*)::int AS c FROM agents WHERE tenant_id=$1', [req.tenant.id])).rows[0].c;
    if (count >= req.tenant.max_agents) return res.status(429).json({ error: `Agent limit (${req.tenant.max_agents}) reached.` });
    const tools = Array.isArray(req.body?.allowed_tools) ? req.body.allowed_tools.filter((t) => TOOL_CATALOG[t]) : ['knowledge_search', 'calculator', 'policy_lookup'];
    await client.query('BEGIN');
    const ag = (await client.query(
      `INSERT INTO agents (tenant_id, name, description, active_version, model_name, max_steps, token_ceiling, allowed_tools, memory_enabled, created_by)
       VALUES ($1,$2,$3,1,'local-mindpilot-v2',$4,$5,$6::jsonb,$7,$8) RETURNING *`,
      [req.tenant.id, name, String(req.body?.description || ''), Math.min(req.tenant.max_steps_per_run, Number(req.body?.max_steps || 4)), Number(req.body?.token_ceiling || 2500), JSON.stringify(tools), req.body?.memory_enabled !== false, req.user.id],
    )).rows[0];
    await client.query(`INSERT INTO prompt_versions (tenant_id, agent_id, version_num, system_prompt, change_note, created_by) VALUES ($1,$2,1,$3,'Initial v1',$4)`, [req.tenant.id, ag.id, systemPrompt, req.user.id]);
    await writeAudit(client, { tenantId: req.tenant.id, actorUserId: req.user.id, action: 'agent.created', entityType: 'agent', entityId: ag.id, requestId: req.requestId });
    await client.query('COMMIT');
    return res.status(201).json({ agent: { ...ag, system_prompt: systemPrompt } });
  } catch (e) { await client.query('ROLLBACK'); return next(e); }
  finally { client.release(); }
});

router.put('/agents/:id', requireAuth, requireTenantRole('owner', 'builder'), async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ag = (await client.query('SELECT * FROM agents WHERE id=$1 AND tenant_id=$2 FOR UPDATE', [req.params.id, req.tenant.id])).rows[0];
    if (!ag) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Agent not found.' }); }
    const nextVer = ag.active_version + 1;
    const tools = Array.isArray(req.body?.allowed_tools) ? req.body.allowed_tools.filter((t) => TOOL_CATALOG[t]) : ag.allowed_tools;
    const sysPrompt = String(req.body?.system_prompt || '').trim();
    if (sysPrompt) {
      await client.query(
        `INSERT INTO prompt_versions (tenant_id, agent_id, version_num, system_prompt, change_note, created_by) VALUES ($1,$2,$3,$4,$5,$6)`,
        [req.tenant.id, ag.id, nextVer, sysPrompt, String(req.body?.change_note || `Updated to v${nextVer}`), req.user.id],
      );
    }
    const upd = (await client.query(
      `UPDATE agents SET name=$1, description=$2, active_version=$3, max_steps=$4, token_ceiling=$5, allowed_tools=$6::jsonb, memory_enabled=$7, updated_at=now() WHERE id=$8 RETURNING *`,
      [String(req.body?.name || ag.name), String(req.body?.description ?? ag.description), sysPrompt ? nextVer : ag.active_version, Math.min(req.tenant.max_steps_per_run, Number(req.body?.max_steps || ag.max_steps)), Number(req.body?.token_ceiling || ag.token_ceiling), JSON.stringify(tools), req.body?.memory_enabled ?? ag.memory_enabled, ag.id],
    )).rows[0];
    await writeAudit(client, { tenantId: req.tenant.id, actorUserId: req.user.id, action: 'agent.versioned', entityType: 'agent', entityId: ag.id, requestId: req.requestId, meta: { version: upd.active_version } });
    await client.query('COMMIT');
    return res.json({ agent: { ...upd, system_prompt: sysPrompt } });
  } catch (e) { await client.query('ROLLBACK'); return next(e); }
  finally { client.release(); }
});

router.get('/agents/:id/versions', requireAuth, requireTenantRole('owner', 'builder', 'reviewer', 'user'), async (req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT * FROM prompt_versions WHERE agent_id=$1 AND tenant_id=$2 ORDER BY version_num DESC`, [req.params.id, req.tenant.id]);
    return res.json({ versions: rows });
  } catch (e) { return next(e); }
});

router.post('/agents/:id/rollback', requireAuth, requireTenantRole('owner', 'builder'), async (req, res, next) => {
  try {
    const targetVer = Number(req.body?.version_num);
    const pv = (await pool.query(`SELECT * FROM prompt_versions WHERE agent_id=$1 AND tenant_id=$2 AND version_num=$3`, [req.params.id, req.tenant.id, targetVer])).rows[0];
    if (!pv) return res.status(404).json({ error: 'Version not found.' });
    await pool.query(`UPDATE agents SET active_version=$1, updated_at=now() WHERE id=$2 AND tenant_id=$3`, [targetVer, req.params.id, req.tenant.id]);
    await writeAudit(pool, { tenantId: req.tenant.id, actorUserId: req.user.id, action: 'agent.rollback', entityType: 'agent', entityId: req.params.id, requestId: req.requestId, meta: { to_version: targetVer } });
    return res.json({ ok: true, active_version: targetVer, system_prompt: pv.system_prompt });
  } catch (e) { return next(e); }
});

router.delete('/agents/:id', requireAuth, requireTenantRole('owner'), async (req, res, next) => {
  try { await pool.query(`DELETE FROM agents WHERE id=$1 AND tenant_id=$2`, [req.params.id, req.tenant.id]); return res.json({ ok: true }); }
  catch (e) { return next(e); }
});

// ---------- 3.0 KNOWLEDGE BASE (LOCAL TF-IDF RAG) ----------
router.get('/knowledge', requireAuth, requireTenantRole('owner', 'builder', 'reviewer', 'user'), async (req, res, next) => {
  try { return res.json({ sources: (await pool.query(`SELECT * FROM knowledge_sources WHERE tenant_id=$1 ORDER BY created_at DESC`, [req.tenant.id])).rows }); }
  catch (e) { return next(e); }
});

router.post('/knowledge', requireAuth, requireTenantRole('owner', 'builder'), async (req, res, next) => {
  try {
    const title = String(req.body?.title || '').trim();
    const content = String(req.body?.content || '').trim();
    if (title.length < 2 || content.length < 15) return res.status(400).json({ error: 'Provide title and content (min 15 chars).' });
    const dCount = (await pool.query('SELECT COUNT(*)::int AS c FROM knowledge_sources WHERE tenant_id=$1', [req.tenant.id])).rows[0].c;
    if (dCount >= req.tenant.max_docs) return res.status(429).json({ error: `Document limit (${req.tenant.max_docs}) reached.` });
    const chunks = chunkText(content);
    const cCount = (await pool.query('SELECT COUNT(*)::int AS c FROM knowledge_chunks WHERE tenant_id=$1', [req.tenant.id])).rows[0].c;
    if (cCount + chunks.length > req.tenant.max_chunks) return res.status(413).json({ error: `RAG chunk quota (${req.tenant.max_chunks}) exceeded.` });
    const flagged = detectPromptInjection(content).flagged || chunks.some((c) => c.injection_flagged);
    const src = (await pool.query(
      `INSERT INTO knowledge_sources (tenant_id, title, doc_type, content_hash, size_bytes, chunk_count, injection_flagged, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [req.tenant.id, title, req.body?.doc_type || 'text', sha256(content), Buffer.byteLength(content, 'utf8'), chunks.length, flagged, req.user.id],
    )).rows[0];
    for (const ch of chunks) {
      await pool.query(`INSERT INTO knowledge_chunks (tenant_id, source_id, chunk_index, content, tfidf_vec, injection_flagged) VALUES ($1,$2,$3,$4,$5::jsonb,$6)`, [req.tenant.id, src.id, ch.chunk_index, ch.content, JSON.stringify(ch.tfidf_vec), ch.injection_flagged]);
    }
    return res.status(201).json({ source: src, chunks_created: chunks.length });
  } catch (e) { return next(e); }
});

router.post('/knowledge/search', requireAuth, requireTenantRole('owner', 'builder', 'reviewer', 'user'), async (req, res, next) => {
  try {
    const query = String(req.body?.query || '').trim();
    const { rows } = await pool.query(`SELECT c.*, s.title AS source_title FROM knowledge_chunks c JOIN knowledge_sources s ON s.id=c.source_id WHERE c.tenant_id=$1`, [req.tenant.id]);
    return res.json({ hits: searchChunks(query, rows, 5) });
  } catch (e) { return next(e); }
});

router.delete('/knowledge/:id', requireAuth, requireTenantRole('owner', 'builder'), async (req, res, next) => {
  try { await pool.query(`DELETE FROM knowledge_sources WHERE id=$1 AND tenant_id=$2`, [req.params.id, req.tenant.id]); return res.json({ ok: true }); }
  catch (e) { return next(e); }
});

// ---------- 4.0–7.0 AGENT RUN, MEMORY, APPROVALS & TRACES ----------
router.post('/agents/:id/run', runLimiter, requireAuth, requireTenantRole('owner', 'builder', 'reviewer', 'user'), async (req, res, next) => {
  const ks = await getKillSwitch();
  if (ks.paused) return res.status(503).json({ error: 'Agent runtime paused by Platform Admin.' });
  const agent = (await pool.query(
    `SELECT a.*, (SELECT pv.system_prompt FROM prompt_versions pv WHERE pv.agent_id=a.id AND pv.version_num=a.active_version) AS system_prompt
     FROM agents a WHERE a.id=$1 AND a.tenant_id=$2`,
    [req.params.id, req.tenant.id],
  )).rows[0];
  if (!agent) {
    await writeAudit(pool, { tenantId: req.tenant.id, actorUserId: req.user?.id, action: 'cross_tenant.blocked', entityType: 'agent', entityId: req.params.id, requestId: req.requestId });
    return res.status(404).json({ error: 'Agent not found in active workspace.' });
  }
  const userPrompt = String(req.body?.prompt || '').trim();
  if (!userPrompt) return res.status(400).json({ error: 'Prompt cannot be empty.' });

  const period = currentPeriod();
  const qInc = await pool.query(
    `UPDATE tenants SET runs_used_month = CASE WHEN billing_period=$2 THEN runs_used_month+1 ELSE 1 END,
       tokens_used_month = CASE WHEN billing_period=$2 THEN tokens_used_month ELSE 0 END,
       billing_period=$2, updated_at=now()
     WHERE id=$1 AND (billing_period <> $2 OR (runs_used_month < $3 AND tokens_used_month < $4))
     RETURNING runs_used_month, tokens_used_month`,
    [req.tenant.id, period, req.tenant.monthly_runs, req.tenant.monthly_tokens],
  );
  if (!qInc.rows[0]) return res.status(429).json({ error: 'Monthly run/token quota reached. Upgrade plan.' });

  const [chunkRes, memRes] = await Promise.all([
    pool.query(`SELECT c.*, s.title AS source_title FROM knowledge_chunks c JOIN knowledge_sources s ON s.id=c.source_id WHERE c.tenant_id=$1`, [req.tenant.id]),
    pool.query(`SELECT fact_key, fact_value FROM memory_items WHERE tenant_id=$1 AND (agent_id IS NULL OR agent_id=$2) AND (expires_at IS NULL OR expires_at > now())`, [req.tenant.id, agent.id]),
  ]);

  let convId = req.body?.conversation_id || null;
  if (!convId) {
    convId = (await pool.query(`INSERT INTO conversations (tenant_id, agent_id, user_id, title) VALUES ($1,$2,$3,$4) RETURNING id`, [req.tenant.id, agent.id, req.user.id, userPrompt.slice(0, 60)])).rows[0].id;
  }
  await pool.query(`INSERT INTO messages (tenant_id, conversation_id, role, content) VALUES ($1,$2,'user',$3)`, [req.tenant.id, convId, userPrompt]);

  const out = await runAgentLoop({
    agent, systemPrompt: agent.system_prompt || 'You are a helpful assistant.', userPrompt,
    chunkRows: chunkRes.rows, memoryItems: memRes.rows,
    maxStepsCap: req.tenant.max_steps_per_run, tokenCeilingCap: Math.min(Number(agent.token_ceiling), req.tenant.monthly_tokens),
  });

  await pool.query(`UPDATE tenants SET tokens_used_month = tokens_used_month + $1 WHERE id=$2`, [out.tokensUsed, req.tenant.id]);
  let approvalId = null;
  if (out.pendingApproval) {
    approvalId = (await pool.query(
      `INSERT INTO approvals (tenant_id, agent_id, conversation_id, requested_by, tool_name, tool_input, status) VALUES ($1,$2,$3,$4,$5,$6::jsonb,'pending') RETURNING id`,
      [req.tenant.id, agent.id, convId, req.user.id, out.pendingApproval.tool_name, JSON.stringify(out.pendingApproval.tool_input)],
    )).rows[0].id;
  }
  await pool.query(`INSERT INTO messages (tenant_id, conversation_id, role, content, citations) VALUES ($1,$2,'assistant',$3,$4::jsonb)`, [req.tenant.id, convId, out.answer, JSON.stringify(out.citations)]);
  const trace = (await pool.query(
    `INSERT INTO run_traces (request_id, tenant_id, agent_id, conversation_id, provider_used, status, user_prompt, steps_json, citations_json, injection_flagged, tokens_used, cost_usd_micros, latency_ms)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12,$13) RETURNING *`,
    [req.requestId, req.tenant.id, agent.id, convId, out.providerUsed, out.status, userPrompt, JSON.stringify(out.steps), JSON.stringify(out.citations), out.injectionFlagged, out.tokensUsed, out.costMicros, out.latencyMs],
  )).rows[0];

  return res.json({ conversation_id: convId, approval_id: approvalId, result: out, trace, request_id: req.requestId });
});

router.get('/agents/:id/conversations', requireAuth, requireTenantRole('owner', 'builder', 'reviewer', 'user'), async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, title, created_at, updated_at FROM conversations WHERE tenant_id=$1 AND agent_id=$2 ORDER BY updated_at DESC LIMIT 30`,
      [req.tenant.id, req.params.id],
    );
    return res.json({ conversations: rows });
  } catch (e) { return next(e); }
});

router.get('/conversations/:id/messages', requireAuth, requireTenantRole('owner', 'builder', 'reviewer', 'user'), async (req, res, next) => {
  try {
    const conv = (await pool.query(`SELECT id FROM conversations WHERE id=$1 AND tenant_id=$2`, [req.params.id, req.tenant.id])).rows[0];
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    const { rows } = await pool.query(`SELECT id, role, content, citations, created_at FROM messages WHERE conversation_id=$1 AND tenant_id=$2 ORDER BY id ASC`, [conv.id, req.tenant.id]);
    return res.json({ messages: rows });
  } catch (e) { return next(e); }
});

router.get('/memory', requireAuth, requireTenantRole('owner', 'builder', 'reviewer', 'user'), async (req, res, next) => {
  try { return res.json({ items: (await pool.query(`SELECT m.*, a.name AS agent_name FROM memory_items m LEFT JOIN agents a ON a.id=m.agent_id WHERE m.tenant_id=$1 ORDER BY m.updated_at DESC`, [req.tenant.id])).rows }); }
  catch (e) { return next(e); }
});

router.post('/memory', requireAuth, requireTenantRole('owner', 'builder', 'reviewer', 'user'), async (req, res, next) => {
  try {
    const k = String(req.body?.fact_key || '').trim();
    const v = String(req.body?.fact_value || '').trim();
    if (!k || !v) return res.status(400).json({ error: 'Key & value required.' });
    const exp = req.body?.expires_at ? new Date(req.body.expires_at) : null;
    const validExp = exp && !Number.isNaN(exp.getTime()) ? exp.toISOString() : null;
    const { rows } = await pool.query(
      `INSERT INTO memory_items (tenant_id, user_id, agent_id, fact_key, fact_value, provenance, expires_at) VALUES ($1,$2,$3,$4,$5,'user_opt_in',$6) RETURNING *`,
      [req.tenant.id, req.user.id, req.body?.agent_id || null, k, v, validExp],
    );
    return res.status(201).json({ item: rows[0] });
  } catch (e) { return next(e); }
});

router.patch('/memory/:id', requireAuth, requireTenantRole('owner', 'builder', 'reviewer', 'user'), async (req, res, next) => {
  try {
    const cur = (await pool.query(`SELECT * FROM memory_items WHERE id=$1 AND tenant_id=$2`, [req.params.id, req.tenant.id])).rows[0];
    if (!cur) return res.status(404).json({ error: 'Memory item not found.' });
    const k = req.body?.fact_key !== undefined ? String(req.body.fact_key).trim() : cur.fact_key;
    const v = req.body?.fact_value !== undefined ? String(req.body.fact_value).trim() : cur.fact_value;
    if (!k || !v) return res.status(400).json({ error: 'Key & value cannot be empty.' });
    let exp = cur.expires_at;
    if (req.body?.expires_at !== undefined) {
      if (!req.body.expires_at) exp = null;
      else {
        const d = new Date(req.body.expires_at);
        exp = Number.isNaN(d.getTime()) ? cur.expires_at : d.toISOString();
      }
    }
    const { rows } = await pool.query(
      `UPDATE memory_items SET fact_key=$1, fact_value=$2, expires_at=$3, updated_at=now() WHERE id=$4 AND tenant_id=$5 RETURNING *`,
      [k, v, exp, cur.id, req.tenant.id],
    );
    return res.json({ item: rows[0] });
  } catch (e) { return next(e); }
});

router.delete('/memory/:id', requireAuth, requireTenantRole('owner', 'builder', 'reviewer', 'user'), async (req, res, next) => {
  try { await pool.query(`DELETE FROM memory_items WHERE id=$1 AND tenant_id=$2`, [req.params.id, req.tenant.id]); return res.json({ ok: true }); }
  catch (e) { return next(e); }
});

router.get('/approvals', requireAuth, requireTenantRole('owner', 'builder', 'reviewer', 'user'), async (req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT ap.*, a.name AS agent_name, u.display_name AS requester_name FROM approvals ap JOIN agents a ON a.id=ap.agent_id LEFT JOIN users u ON u.id=ap.requested_by WHERE ap.tenant_id=$1 ORDER BY ap.created_at DESC LIMIT 40`, [req.tenant.id]);
    return res.json({ approvals: rows });
  } catch (e) { return next(e); }
});

router.post('/approvals/:id/decide', requireAuth, requireTenantRole('owner', 'reviewer'), async (req, res, next) => {
  try {
    const decision = req.body?.decision === 'approved' ? 'approved' : 'rejected';
    const reason = String(req.body?.reason || '').trim();
    const ap = (await pool.query(`SELECT * FROM approvals WHERE id=$1 AND tenant_id=$2 AND status='pending'`, [req.params.id, req.tenant.id])).rows[0];
    if (!ap) return res.status(404).json({ error: 'Pending approval not found.' });
    let toolOutput = null;
    if (decision === 'approved') {
      toolOutput = executeApprovedTool(ap.tool_name, ap.tool_input || {});
      if (ap.conversation_id) {
        await pool.query(`INSERT INTO messages (tenant_id, conversation_id, role, content) VALUES ($1,$2,'tool',$3)`, [req.tenant.id, ap.conversation_id, `Approved & executed \`${ap.tool_name}\`: ${JSON.stringify(toolOutput)}`]);
      }
    }
    const { rows } = await pool.query(`UPDATE approvals SET status=$1, decision_reason=$2, tool_output=$3::jsonb, decided_by=$4, decided_at=now() WHERE id=$5 RETURNING *`, [decision, reason, toolOutput ? JSON.stringify(toolOutput) : null, req.user.id, ap.id]);
    await writeAudit(pool, { tenantId: req.tenant.id, actorUserId: req.user.id, action: `approval.${decision}`, entityType: 'approval', entityId: ap.id, requestId: req.requestId, meta: { tool: ap.tool_name, reason } });
    return res.json({ approval: rows[0] });
  } catch (e) { return next(e); }
});

router.get('/traces', requireAuth, requireTenantRole('owner', 'builder', 'reviewer', 'user'), async (req, res, next) => {
  try { return res.json({ traces: (await pool.query(`SELECT t.*, a.name AS agent_name FROM run_traces t LEFT JOIN agents a ON a.id=t.agent_id WHERE t.tenant_id=$1 ORDER BY t.created_at DESC LIMIT 30`, [req.tenant.id])).rows }); }
  catch (e) { return next(e); }
});

// ---------- BILLING, GDPR, REPORTS & ADMIN ----------
router.get('/usage/summary', requireAuth, requireTenantRole('owner', 'builder', 'reviewer', 'user'), async (req, res, next) => {
  try {
    const period = currentPeriod();
    const invoices = (await pool.query(`SELECT * FROM billing_invoices WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 12`, [req.tenant.id])).rows;
    return res.json({
      period,
      runs_used: req.tenant.billing_period === period ? req.tenant.runs_used_month : 0,
      runs_limit: req.tenant.monthly_runs,
      tokens_used: req.tenant.billing_period === period ? req.tenant.tokens_used_month : 0,
      tokens_limit: req.tenant.monthly_tokens,
      plan_code: req.tenant.plan_code,
      plan_name: req.tenant.plan_name,
      invoices,
    });
  } catch (e) { return next(e); }
});

async function applyWebhook(raw, sig, actorId = null) {
  if (!verifyWebhook(raw, sig)) { const e = new Error('Invalid HMAC signature.'); e.status = 401; throw e; }
  const evt = JSON.parse(raw);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ins = await client.query(`INSERT INTO webhook_events (event_id, provider, event_type, payload_json) VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`, [evt.event_id, evt.provider || 'stripe', evt.event_type || 'plan.changed', raw]);
    if (!ins.rows[0]) { await client.query('ROLLBACK'); return { duplicate: true }; }
    if (evt.tenant_id && evt.plan_code) {
      await client.query(`UPDATE tenants SET plan_code=$1, subscription_status='active', updated_at=now() WHERE id=$2`, [evt.plan_code, evt.tenant_id]);
      await client.query(`INSERT INTO billing_invoices (tenant_id, plan_code, amount_cents, status, provider_ref) VALUES ($1,$2,$3,'paid',$4)`, [evt.tenant_id, evt.plan_code, Number(evt.amount_cents || 0), evt.event_id]);
      await writeAudit(client, { tenantId: evt.tenant_id, actorUserId: actorId, action: 'billing.plan_change', entityType: 'tenant', entityId: evt.tenant_id, meta: { plan: evt.plan_code } });
    }
    await client.query('COMMIT');
    return { duplicate: false };
  } catch (e) { await client.query('ROLLBACK'); throw e; }
  finally { client.release(); }
}

router.get('/providers/status', (_req, res) => res.json({ providers: getExternalProviders() }));

router.post('/billing/checkout', requireAuth, requireTenantRole('owner'), async (req, res, next) => {
  try {
    const plan = (await pool.query('SELECT * FROM plans WHERE code=$1', [String(req.body?.plan_code || '')])).rows[0];
    if (!plan) return res.status(400).json({ error: 'Invalid plan.' });
    const returnUrl = String(req.body?.return_url || config.CORS_ORIGINS[0] || 'http://localhost:5183');
    const checkout = await createCheckout({ tenantId: req.tenant.id, plan, returnUrl });
    if (checkout.mode === 'stripe' || checkout.mode === 'razorpay') {
      return res.json({ ok: true, ...checkout, plan_code: plan.code, message: `Redirecting to ${checkout.mode} checkout...` });
    }
    const raw = JSON.stringify({ event_id: `evt_${crypto.randomBytes(8).toString('hex')}`, provider: 'mock_stripe', event_type: 'subscription.updated', tenant_id: req.tenant.id, plan_code: plan.code, amount_cents: plan.price_cents });
    await applyWebhook(raw, signWebhook(raw), req.user.id);
    return res.json({ ok: true, mode: 'mock_hmac', message: `Switched to ${plan.name}!` });
  } catch (e) { return next(e); }
});

router.post('/webhooks/payments', async (req, res, next) => {
  try {
    const stripeSig = req.headers['stripe-signature'];
    const raw = JSON.stringify(req.body || {});
    if (stripeSig && config.STRIPE_WEBHOOK_SECRET) {
      if (!verifyStripeSignature(raw, stripeSig)) return res.status(401).json({ error: 'Invalid Stripe signature.' });
      const evt = req.body || {};
      const meta = evt?.data?.object?.metadata || {};
      if (meta.tenant_id && meta.plan_code) {
        const mapped = JSON.stringify({ event_id: evt.id || `evt_${Date.now()}`, provider: 'stripe', event_type: evt.type || 'checkout.session.completed', tenant_id: meta.tenant_id, plan_code: meta.plan_code, amount_cents: evt?.data?.object?.amount_total || 0 });
        const out = await applyWebhook(mapped, signWebhook(mapped));
        return res.json({ received: true, duplicate: out.duplicate });
      }
      return res.json({ received: true, ignored: true });
    }
    const out = await applyWebhook(raw, req.headers['x-mindpilot-signature'] || '');
    return res.json({ received: true, duplicate: out.duplicate });
  } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); return next(e); }
});

router.get('/tenants/export.json', requireAuth, requireTenantRole('owner'), async (req, res, next) => {
  try {
    const [agents, sources, memory, traces, invoices] = await Promise.all([
      pool.query('SELECT * FROM agents WHERE tenant_id=$1', [req.tenant.id]),
      pool.query('SELECT * FROM knowledge_sources WHERE tenant_id=$1', [req.tenant.id]),
      pool.query('SELECT * FROM memory_items WHERE tenant_id=$1', [req.tenant.id]),
      pool.query('SELECT id, request_id, status, tokens_used, latency_ms, injection_flagged, created_at FROM run_traces WHERE tenant_id=$1', [req.tenant.id]),
      pool.query('SELECT * FROM billing_invoices WHERE tenant_id=$1', [req.tenant.id]),
    ]);
    return res.json({ exported_at: new Date().toISOString(), workspace: req.tenant, agents: agents.rows, sources: sources.rows, memory: memory.rows, traces: traces.rows, invoices: invoices.rows });
  } catch (e) { return next(e); }
});

router.post('/reports', requireAuth, async (req, res, next) => {
  try {
    const subject = String(req.body?.subject || '').trim();
    const details = String(req.body?.details || '').trim();
    if (subject.length < 3 || details.length < 5) return res.status(400).json({ error: 'Enter subject & details.' });
    const { rows } = await pool.query(`INSERT INTO abuse_reports (tenant_id, reporter_id, category, subject, details) VALUES ($1,$2,$3,$4,$5) RETURNING *`, [req.tenant?.id || null, req.user.id, req.body?.category || 'support', subject, details]);
    return res.status(201).json({ report: rows[0] });
  } catch (e) { return next(e); }
});

router.get('/admin/overview', requireAuth, requirePlatformRoles('platform_admin', 'support'), async (_req, res, next) => {
  try {
    const [stats, tenants, reports, audit, ks] = await Promise.all([
      pool.query(`SELECT (SELECT COUNT(*)::int FROM users) AS total_users, (SELECT COUNT(*)::int FROM tenants) AS total_tenants, (SELECT COUNT(*)::int FROM agents) AS total_agents, (SELECT COUNT(*)::int FROM approvals WHERE status='pending') AS pending_approvals`),
      pool.query(`SELECT id, name, slug, plan_code, runs_used_month, tokens_used_month, status FROM tenants ORDER BY created_at DESC LIMIT 30`),
      pool.query(`SELECT r.*, u.email AS reporter_email FROM abuse_reports r LEFT JOIN users u ON u.id=r.reporter_id ORDER BY r.created_at DESC LIMIT 20`),
      pool.query(`SELECT a.*, u.email AS actor_email FROM audit_events a LEFT JOIN users u ON u.id=a.actor_user_id ORDER BY a.id DESC LIMIT 30`),
      getKillSwitch(),
    ]);
    return res.json({ stats: stats.rows[0], provider: getProviderStatus(), tenants: tenants.rows, reports: reports.rows, audit: audit.rows, kill_switch: ks });
  } catch (e) { return next(e); }
});

router.patch('/admin/kill-switch', requireAuth, requirePlatformRoles('platform_admin'), async (req, res, next) => {
  try {
    const val = { paused: Boolean(req.body?.paused), reason: String(req.body?.reason || '') };
    await pool.query(`INSERT INTO platform_settings (key, value_json, updated_at) VALUES ('kill_switch',$1::jsonb,now()) ON CONFLICT (key) DO UPDATE SET value_json=EXCLUDED.value_json, updated_at=now()`, [JSON.stringify(val)]);
    await writeAudit(pool, { actorUserId: req.user.id, action: 'admin.kill_switch', entityType: 'platform', meta: val, requestId: req.requestId });
    return res.json({ kill_switch: val });
  } catch (e) { return next(e); }
});

router.patch('/admin/tenants/:id/status', requireAuth, requirePlatformRoles('platform_admin'), async (req, res, next) => {
  try { return res.json({ tenant: (await pool.query(`UPDATE tenants SET status=$1 WHERE id=$2 RETURNING id, name, status`, [req.body?.status === 'suspended' ? 'suspended' : 'active', req.params.id])).rows[0] }); }
  catch (e) { return next(e); }
});

router.patch('/admin/tenants/:id/plan', requireAuth, requirePlatformRoles('platform_admin'), async (req, res, next) => {
  try { return res.json({ tenant: (await pool.query(`UPDATE tenants SET plan_code=$1, subscription_status='active' WHERE id=$2 RETURNING id, name, plan_code`, [String(req.body?.plan_code || 'free'), req.params.id])).rows[0] }); }
  catch (e) { return next(e); }
});

router.post('/admin/maintenance/cleanup', requireAuth, requirePlatformRoles('platform_admin'), async (req, res, next) => {
  try {
    const traceDays = Math.max(1, Math.min(365, Math.trunc(Number(req.body?.trace_days) || 30)));
    const [sess, tr, mem] = await Promise.all([
      pool.query(`DELETE FROM app_sessions WHERE expires_at < now()`),
      pool.query(`DELETE FROM run_traces WHERE created_at < now() - ($1 || ' days')::interval`, [String(traceDays)]),
      pool.query(`DELETE FROM memory_items WHERE expires_at IS NOT NULL AND expires_at < now()`),
    ]);
    const summary = { expired_sessions: sess.rowCount, pruned_traces: tr.rowCount, expired_memory: mem.rowCount, trace_days: traceDays };
    await writeAudit(pool, { actorUserId: req.user.id, action: 'admin.ttl_cleanup', entityType: 'platform', requestId: req.requestId, meta: summary });
    return res.json({ ok: true, summary });
  } catch (e) { return next(e); }
});

router.patch('/admin/reports/:id', requireAuth, requirePlatformRoles('platform_admin', 'support'), async (req, res, next) => {
  try {
    const status = ['reviewed', 'actioned', 'dismissed'].includes(req.body?.status) ? req.body.status : 'reviewed';
    return res.json({ report: (await pool.query(`UPDATE abuse_reports SET status=$1, reviewed_by=$2, updated_at=now() WHERE id=$3 RETURNING *`, [status, req.user.id, req.params.id])).rows[0] });
  } catch (e) { return next(e); }
});
