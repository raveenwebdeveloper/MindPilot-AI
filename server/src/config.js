import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

export const config = {
  NODE_ENV: process.env.NODE_ENV || 'development',
  PORT: Number(process.env.PORT || 3009),
  DATABASE_URL: process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/mindpilot_db',
  DATABASE_SSL: process.env.DATABASE_SSL === 'true',
  CORS_ORIGINS: (process.env.CORS_ORIGINS || 'http://localhost:5183,http://127.0.0.1:5183').split(',').map((s) => s.trim()).filter(Boolean),
  SESSION_TTL_HOURS: Number(process.env.SESSION_TTL_HOURS || 24),
  COOKIE_SAME_SITE: process.env.COOKIE_SAME_SITE || 'lax',
  COOKIE_SECURE: process.env.COOKIE_SECURE === 'true' || process.env.COOKIE_SECURE === '1',
  BILLING_WEBHOOK_SECRET: process.env.BILLING_WEBHOOK_SECRET || 'mindpilot_dev_webhook_secret_change_in_prod',
  // Optional plug-and-play keys
  OPENAI_API_KEY: process.env.OPENAI_API_KEY || '',
  OPENAI_MODEL: process.env.OPENAI_MODEL || 'gpt-4o-mini',
  RESEND_API_KEY: process.env.RESEND_API_KEY || '',
  EMAIL_FROM: process.env.EMAIL_FROM || 'MindPilot AI <noreply@mindpilot.local>',
  STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY || '',
  STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET || '',
  RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID || '',
  RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET || '',
};
