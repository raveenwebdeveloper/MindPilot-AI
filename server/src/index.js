import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cookieParser from 'cookie-parser';
import express from 'express';
import helmet from 'helmet';
import { config } from './config.js';
import { router } from './routes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clientDist = path.resolve(__dirname, '../../dist');

const app = express();
app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

app.use((req, res, next) => {
  req.requestId = `mp-${crypto.randomBytes(6).toString('hex')}`;
  res.setHeader('X-Request-Id', req.requestId);
  const origin = req.headers.origin;
  if (origin && config.CORS_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key, X-MindPilot-Signature');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  return next();
});

app.use('/api', router);
app.use('/api', (_req, res) => res.status(404).json({ error: 'api_route_not_found' }));

if (config.NODE_ENV === 'production' && existsSync(path.join(clientDist, 'index.html'))) {
  app.use(express.static(clientDist));
  app.use((req, res, next) => {
    if (req.method === 'GET' && !req.path.startsWith('/api')) return res.sendFile(path.join(clientDist, 'index.html'));
    return next();
  });
}

app.use((err, _req, res, _next) => {
  console.error('MindPilot AI error:', err);
  if (res.headersSent) return;
  return res.status(500).json({ error: err.message || 'internal_server_error' });
});

app.listen(config.PORT, '0.0.0.0', () => {
  console.log(`MindPilot AI API running on http://0.0.0.0:${config.PORT}`);
});
