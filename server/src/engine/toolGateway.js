// MindPilot AI — Allowlisted Tool Gateway (Zero eval()! Safe Math Parser + Approval-Gated Tools)
export const TOOL_CATALOG = {
  knowledge_search: {
    name: 'knowledge_search',
    description: 'Search tenant-scoped TF-IDF vector knowledge base with source citations.',
    requires_approval: false,
    schema: { query: 'string' },
  },
  calculator: {
    name: 'calculator',
    description: 'Safe arithmetic evaluator supporting +, -, *, / and parentheses (zero eval).',
    requires_approval: false,
    schema: { expression: 'string' },
  },
  policy_lookup: {
    name: 'policy_lookup',
    description: 'Lookup standard workspace SLA, refund, or security policy snippet.',
    requires_approval: false,
    schema: { topic: 'string' },
  },
  send_email_draft: {
    name: 'send_email_draft',
    description: 'Queue an outbound customer email draft (HIGH IMPACT — requires Human Approval).',
    requires_approval: true,
    schema: { to: 'string', subject: 'string', body: 'string' },
  },
  create_ticket: {
    name: 'create_ticket',
    description: 'Open an escalated support/billing ticket (HIGH IMPACT — requires Human Approval).',
    requires_approval: true,
    schema: { title: 'string', priority: 'string' },
  },
};

const POLICY_KB = {
  refund: 'Refund Policy: Subscriptions are refundable within 7 days of initial billing via support ticket.',
  sla: 'SLA Policy: Target uptime is 99.5% on Builder Pro/Team Ops; scheduled maintenance announced 24h prior.',
  security: 'Security Policy: All API keys are SHA-256 hashed, model keys stay server-side, and tenant RAG is isolated.',
  privacy: 'Privacy Policy: Conversation memory is opt-in only with full edit/delete and JSON export support.',
};

// Safe recursive-descent arithmetic evaluator (ZERO eval / Function!)
export function safeCalculate(rawExpr) {
  const expr = String(rawExpr || '').replace(/\s+/g, '');
  if (!/^[0-9+\-*/().]+$/.test(expr) || expr.length === 0 || expr.length > 120) {
    throw new Error('INVALID_EXPRESSION: Only digits, +, -, *, /, (, ) allowed.');
  }
  let pos = 0;
  const peek = () => expr[pos];
  const parseExpr = () => {
    let val = parseTerm();
    while (peek() === '+' || peek() === '-') {
      const op = expr[pos++];
      const rhs = parseTerm();
      val = op === '+' ? val + rhs : val - rhs;
    }
    return val;
  };
  const parseTerm = () => {
    let val = parseFactor();
    while (peek() === '*' || peek() === '/') {
      const op = expr[pos++];
      const rhs = parseFactor();
      if (op === '/' && rhs === 0) throw new Error('DIVISION_BY_ZERO');
      val = op === '*' ? val * rhs : val / rhs;
    }
    return val;
  };
  const parseFactor = () => {
    if (peek() === '-') { pos += 1; return -parseFactor(); }
    if (peek() === '+') { pos += 1; return parseFactor(); }
    if (peek() === '(') {
      pos += 1;
      const val = parseExpr();
      if (expr[pos++] !== ')') throw new Error('UNMATCHED_PAREN');
      return val;
    }
    const start = pos;
    while (/[0-9.]/.test(peek() || '')) pos += 1;
    const num = Number(expr.slice(start, pos));
    if (!Number.isFinite(num) || pos === start) throw new Error('INVALID_NUMBER');
    return num;
  };
  const result = parseExpr();
  if (pos !== expr.length || !Number.isFinite(result)) throw new Error('SYNTAX_ERROR');
  return Number(result.toFixed(6));
}

export function executeApprovedTool(toolName, input = {}) {
  if (toolName === 'calculator') {
    return { expression: input.expression, result: safeCalculate(input.expression) };
  }
  if (toolName === 'policy_lookup') {
    const topic = String(input.topic || '').toLowerCase();
    const key = Object.keys(POLICY_KB).find((k) => topic.includes(k)) || 'security';
    return { topic: key, summary: POLICY_KB[key] };
  }
  if (toolName === 'send_email_draft') {
    return { status: 'queued_for_dispatch', draft_id: `em_${Date.now()}`, to: input.to, subject: input.subject, body: input.body };
  }
  if (toolName === 'create_ticket') {
    return { status: 'ticket_opened', ticket_id: `TK-${Math.floor(1000 + Math.random() * 9000)}`, title: input.title, priority: input.priority || 'medium' };
  }
  throw new Error(`UNKNOWN_TOOL: '${toolName}' not in allowlist.`);
}
