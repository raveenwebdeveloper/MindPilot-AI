// MindPilot AI Plug-and-Play Third-Party Provider Layer (Zero Extra Dependencies!)
import crypto from 'node:crypto';
import { config } from './config.js';
import { getProviderStatus as getLlmStatus } from './engine/modelAdapter.js';

export function getExternalProviders() {
  return {
    llm: getLlmStatus(),
    email: config.RESEND_API_KEY ? 'resend' : 'dev_preview',
    billing: config.STRIPE_SECRET_KEY
      ? 'stripe'
      : (config.RAZORPAY_KEY_ID && config.RAZORPAY_KEY_SECRET ? 'razorpay' : 'mock_hmac'),
  };
}

export async function sendEmail({ to, subject, text, html }) {
  if (!config.RESEND_API_KEY) return { sent: false, provider: 'dev_preview' };
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: config.EMAIL_FROM,
      to: Array.isArray(to) ? to : [to],
      subject, text,
      html: html || `<pre style="font-family:sans-serif">${String(text || '').replace(/</g, '&lt;')}</pre>`,
    }),
    signal: AbortSignal.timeout(8000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Resend failed (${res.status}): ${data?.message || 'error'}`);
  return { sent: true, provider: 'resend', id: data.id || null };
}

export async function createCheckout({ tenantId, plan, returnUrl }) {
  if (config.STRIPE_SECRET_KEY && plan.price_cents > 0) {
    const params = new URLSearchParams({
      mode: 'subscription',
      success_url: `${returnUrl}?billing=success`,
      cancel_url: `${returnUrl}?billing=cancelled`,
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': 'usd',
      'line_items[0][price_data][unit_amount]': String(plan.price_cents),
      'line_items[0][price_data][recurring][interval]': 'month',
      'line_items[0][price_data][product_data][name]': `MindPilot AI ${plan.name}`,
      'metadata[tenant_id]': tenantId,
      'metadata[plan_code]': plan.code,
    });
    const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Stripe error (${res.status}): ${data?.error?.message || 'error'}`);
    return { mode: 'stripe', checkout_url: data.url, session_id: data.id };
  }
  if (config.RAZORPAY_KEY_ID && config.RAZORPAY_KEY_SECRET && plan.price_cents > 0) {
    const auth = Buffer.from(`${config.RAZORPAY_KEY_ID}:${config.RAZORPAY_KEY_SECRET}`).toString('base64');
    const res = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: plan.price_cents, currency: 'USD', receipt: `mp_${tenantId.slice(0, 8)}_${Date.now()}`, notes: { tenant_id: tenantId, plan_code: plan.code } }),
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Razorpay error (${res.status}): ${data?.error?.description || 'error'}`);
    return { mode: 'razorpay', order_id: data.id, key_id: config.RAZORPAY_KEY_ID, amount: data.amount };
  }
  return { mode: 'mock_hmac' };
}

export function verifyStripeSignature(rawBody, sigHeader) {
  if (!config.STRIPE_WEBHOOK_SECRET || !sigHeader || typeof sigHeader !== 'string') return false;
  const parts = Object.fromEntries(sigHeader.split(',').map((kv) => kv.trim().split('=')));
  if (!parts.t || !parts.v1) return false;
  const expected = crypto.createHmac('sha256', config.STRIPE_WEBHOOK_SECRET).update(`${parts.t}.${rawBody}`).digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(parts.v1, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
