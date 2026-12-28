import crypto from 'node:crypto';
import { config } from './config.js';

export function signWebhook(rawBody) {
  return crypto.createHmac('sha256', config.BILLING_WEBHOOK_SECRET).update(rawBody).digest('hex');
}
export function verifyWebhook(rawBody, signature) {
  if (!signature || typeof signature !== 'string') return false;
  const a = Buffer.from(signature, 'hex');
  const b = Buffer.from(signWebhook(rawBody), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
