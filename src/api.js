const BASE = '/api';

async function request(path, options = {}) {
  const res = await fetch(`${BASE}${path}`, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) {
    const fallback = res.status >= 500 && !data
      ? 'Backend API (:3009) reachable nahi hai — Terminal mein `npm.cmd run dev:api` start karein.'
      : `Request failed (${res.status})`;
    const err = new Error(data?.error || fallback);
    err.status = res.status;
    throw err;
  }
  return data;
}

export const api = {
  health: () => request('/health'),
  plans: () => request('/plans'),
  tools: () => request('/tools'),
  demoChat: (prompt) => request('/demo/chat', { method: 'POST', body: { prompt } }),

  me: () => request('/auth/me'),
  register: (payload) => request('/auth/register', { method: 'POST', body: payload }),
  login: (payload) => request('/auth/login', { method: 'POST', body: payload }),
  logout: () => request('/auth/logout', { method: 'POST' }),
  verifyEmail: (token) => request('/auth/verify-email', { method: 'POST', body: { token } }),
  resendVerify: () => request('/auth/resend-verify', { method: 'POST' }),
  forgotPassword: (email) => request('/auth/forgot-password', { method: 'POST', body: { email } }),
  resetPassword: (payload) => request('/auth/reset-password', { method: 'POST', body: payload }),
  deleteMe: () => request('/auth/me', { method: 'DELETE' }),

  switchTenant: (tenant_id) => request('/tenants/switch', { method: 'POST', body: { tenant_id } }),
  members: () => request('/tenants/members'),
  createInvite: (payload) => request('/tenants/invites', { method: 'POST', body: payload }),
  acceptInvite: (invite_token) => request('/tenants/invites/accept', { method: 'POST', body: { invite_token } }),
  changeMemberRole: (userId, role) => request(`/tenants/members/${userId}`, { method: 'PATCH', body: { role } }),
  removeMember: (userId) => request(`/tenants/members/${userId}`, { method: 'DELETE' }),
  revokeInvite: (id) => request(`/tenants/invites/${id}`, { method: 'DELETE' }),
  exportJson: () => request('/tenants/export.json'),

  apiKeys: () => request('/api-keys'),
  createApiKey: (payload) => request('/api-keys', { method: 'POST', body: payload }),
  rotateApiKey: (id) => request(`/api-keys/${id}/rotate`, { method: 'POST' }),
  revokeApiKey: (id) => request(`/api-keys/${id}`, { method: 'DELETE' }),

  agents: () => request('/agents'),
  createAgent: (payload) => request('/agents', { method: 'POST', body: payload }),
  updateAgent: (id, payload) => request(`/agents/${id}`, { method: 'PUT', body: payload }),
  agentVersions: (id) => request(`/agents/${id}/versions`),
  rollbackAgent: (id, version_num) => request(`/agents/${id}/rollback`, { method: 'POST', body: { version_num } }),
  deleteAgent: (id) => request(`/agents/${id}`, { method: 'DELETE' }),
  runAgent: (id, prompt, conversation_id) => request(`/agents/${id}/run`, { method: 'POST', body: { prompt, conversation_id } }),
  conversations: (agentId) => request(`/agents/${agentId}/conversations`),
  conversationMessages: (convId) => request(`/conversations/${convId}/messages`),

  knowledge: () => request('/knowledge'),
  uploadDoc: (payload) => request('/knowledge', { method: 'POST', body: payload }),
  searchKnowledge: (query) => request('/knowledge/search', { method: 'POST', body: { query } }),
  deleteDoc: (id) => request(`/knowledge/${id}`, { method: 'DELETE' }),

  memory: () => request('/memory'),
  addMemory: (payload) => request('/memory', { method: 'POST', body: payload }),
  updateMemory: (id, payload) => request(`/memory/${id}`, { method: 'PATCH', body: payload }),
  deleteMemory: (id) => request(`/memory/${id}`, { method: 'DELETE' }),

  approvals: () => request('/approvals'),
  decideApproval: (id, decision, reason) => request(`/approvals/${id}/decide`, { method: 'POST', body: { decision, reason } }),
  traces: () => request('/traces'),

  usageSummary: () => request('/usage/summary'),
  checkout: (plan_code) => request('/billing/checkout', { method: 'POST', body: { plan_code } }),
  createReport: (payload) => request('/reports', { method: 'POST', body: payload }),

  adminOverview: () => request('/admin/overview'),
  setKillSwitch: (payload) => request('/admin/kill-switch', { method: 'PATCH', body: payload }),
  setTenantStatus: (id, status) => request(`/admin/tenants/${id}/status`, { method: 'PATCH', body: { status } }),
  setTenantPlan: (id, plan_code) => request(`/admin/tenants/${id}/plan`, { method: 'PATCH', body: { plan_code } }),
  runCleanup: (trace_days = 30) => request('/admin/maintenance/cleanup', { method: 'POST', body: { trace_days } }),
  resolveReport: (id, status) => request(`/admin/reports/${id}`, { method: 'PATCH', body: { status } }),
};
