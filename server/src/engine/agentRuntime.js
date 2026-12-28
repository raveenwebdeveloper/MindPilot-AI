// MindPilot AI — Traceable Agent Runtime Loop (Guard -> RAG -> Memory -> Plan -> Tool/Approval -> Observe)
import { generateCompletion } from './modelAdapter.js';
import { detectPromptInjection, searchChunks } from './ragEngine.js';
import { executeApprovedTool, TOOL_CATALOG } from './toolGateway.js';

function extractMathExpression(prompt) {
  const m = String(prompt || '').match(/(?:calculate|calc|compute|what is|eval|=)\s*([0-9+\-*/().\s]{3,80})/i);
  if (m && /\d/.test(m[1]) && /[+\-*/]/.test(m[1])) return m[1].trim().replace(/[?.]+$/, '');
  const pure = String(prompt || '').trim();
  if (/^[0-9+\-*/().\s]+$/.test(pure) && /[+\-*/]/.test(pure)) return pure;
  return null;
}

function detectSensitiveAction(prompt) {
  const s = String(prompt || '');
  const em = s.match(/(?:send\s+(?:an\s+)?email|email\s+to)\s+([^\s,;]+@[^\s,;]+)/i);
  if (em) {
    const subj = s.match(/subject[:\s]+([^.;\n]+)/i)?.[1]?.trim() || 'Follow-up from MindPilot AI';
    return { tool: 'send_email_draft', input: { to: em[1], subject: subj, body: s.slice(0, 260) } };
  }
  if (/(?:create|open|file|raise)\s+(?:a\s+)?(?:support\s+)?ticket/i.test(s)) {
    return { tool: 'create_ticket', input: { title: s.slice(0, 90), priority: /urgent|high|critical/i.test(s) ? 'high' : 'medium' } };
  }
  return null;
}

export async function runAgentLoop({
  agent,
  systemPrompt,
  userPrompt,
  chunkRows = [],
  memoryItems = [],
  maxStepsCap = 4,
  tokenCeilingCap = 2500,
}) {
  const t0 = Date.now();
  const steps = [];
  const allowedTools = new Set(Array.isArray(agent.allowed_tools) ? agent.allowed_tools : []);
  const maxSteps = Math.min(Number(agent.max_steps || 4), maxStepsCap);
  const tokenBudget = Math.min(Number(agent.token_ceiling || 2500), tokenCeilingCap);

  // Step 1: Prompt-Injection Guard
  const inj = detectPromptInjection(userPrompt);
  steps.push({ step: 1, type: 'guard_scan', ok: !inj.flagged, detail: inj.flagged ? `Blocked override pattern: ${inj.matches.join(', ')}` : 'Clean input — zero override patterns.' });
  if (inj.flagged) {
    return {
      status: 'blocked',
      answer: `🛡️ **Guardrail Blocked:** Your message triggered MindPilot's prompt-injection defense (\`${inj.matches[0]}\`). Sensitive instructions and tools were protected.`,
      citations: [],
      steps,
      pendingApproval: null,
      providerUsed: 'guardrail',
      injectionFlagged: true,
      tokensUsed: 12,
      costMicros: 0,
      latencyMs: Date.now() - t0,
    };
  }

  // Step 2: Check for High-Impact Approval-Gated Tool Action
  const sensitive = detectSensitiveAction(userPrompt);
  if (sensitive && allowedTools.has(sensitive.tool)) {
    const meta = TOOL_CATALOG[sensitive.tool];
    if (meta?.requires_approval) {
      steps.push({ step: 2, type: 'approval_pause', tool: sensitive.tool, input: sensitive.input, detail: `Paused — '${sensitive.tool}' requires Human-in-the-Loop sign-off.` });
      return {
        status: 'pending_approval',
        answer: `⏸️ **Approval Required:** I prepared tool call **\`${sensitive.tool}\`** and paused execution safely until a Reviewer or Owner approves it in the **Approvals** tab.`,
        citations: [],
        steps,
        pendingApproval: { tool_name: sensitive.tool, tool_input: sensitive.input },
        providerUsed: 'approval-gate',
        injectionFlagged: false,
        tokensUsed: 28,
        costMicros: 0,
        latencyMs: Date.now() - t0,
      };
    }
  }

  // Step 3: Local TF-IDF Vector RAG Retrieval
  let citations = [];
  let docInjFlagged = false;
  if (allowedTools.has('knowledge_search') && chunkRows.length && steps.length < maxSteps) {
    citations = searchChunks(userPrompt, chunkRows, 3);
    docInjFlagged = citations.some((c) => c.injection_flagged);
    steps.push({
      step: steps.length + 1,
      type: 'rag_search',
      detail: `Retrieved ${citations.length} chunk(s)${docInjFlagged ? ' [⚠ untrusted injection marker isolated]' : ''}.`,
      sources: citations.map((c) => ({ title: c.source_title, score: c.score })),
    });
  }

  // Step 4: Safe Allowlisted Tools (Calculator / Policy Lookup)
  const toolResults = [];
  const mathExpr = extractMathExpression(userPrompt);
  if (mathExpr && allowedTools.has('calculator') && steps.length < maxSteps) {
    try {
      const output = executeApprovedTool('calculator', { expression: mathExpr });
      toolResults.push({ tool: 'calculator', output });
      steps.push({ step: steps.length + 1, type: 'tool_call', tool: 'calculator', output, detail: `Calculated ${mathExpr} = ${output.result}` });
    } catch (e) {
      steps.push({ step: steps.length + 1, type: 'tool_error', tool: 'calculator', detail: e.message });
    }
  }

  if (/(refund|sla|uptime|security|privacy|policy)/i.test(userPrompt) && allowedTools.has('policy_lookup') && steps.length < maxSteps) {
    const output = executeApprovedTool('policy_lookup', { topic: userPrompt });
    toolResults.push({ tool: 'policy_lookup', output });
    steps.push({ step: steps.length + 1, type: 'tool_call', tool: 'policy_lookup', output, detail: `Fetched policy '${output.topic}'.` });
  }

  // Step 5: Synthesize Response via Model Adapter (with budget cap)
  const safeMemory = agent.memory_enabled ? memoryItems : [];
  const completion = await generateCompletion({
    systemPrompt,
    userPrompt,
    citations: citations.filter((c) => !c.injection_flagged), // strip flagged doc chunks from execution context!
    memory: safeMemory,
    toolResults,
    temperature: Number(agent.temperature ?? 0.2),
    maxTokens: Math.min(800, tokenBudget),
  });
  const tokensUsed = Math.min(tokenBudget, completion.tokens);
  steps.push({ step: steps.length + 1, type: 'synthesize', provider: completion.provider, tokens: tokensUsed, detail: `Generated cited response (${tokensUsed} tokens).` });

  return {
    status: 'completed',
    answer: completion.text,
    citations,
    steps,
    pendingApproval: null,
    providerUsed: completion.provider,
    injectionFlagged: docInjFlagged,
    tokensUsed,
    costMicros: completion.provider === 'local-mindpilot-v2' ? 0 : Math.round(tokensUsed * 0.4),
    latencyMs: Date.now() - t0,
  };
}
