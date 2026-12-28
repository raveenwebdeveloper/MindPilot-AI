# MindPilot AI — AI Agents as a Service (Zero-SaaS v2.0)

Built strictly following `mindpilot-ai-agents_BRD_DFD.pdf` (`v2.0`).

## Ports & Architecture
- **React 19 Studio UI**: `http://localhost:5183`
- **Express Control API**: `http://localhost:3009`
- **PostgreSQL Control Plane (`mindpilot_db`)**: `001_schema.sql` + `002_rls.sql` (defense-in-depth RLS)

## Custom Zero-Key AI Engine (`server/src/engine/`)
- `ragEngine.js` — Overlapping text chunker, TF-IDF normalized vectors, cosine similarity retrieval, prompt-injection scanner
- `toolGateway.js` — Allowlisted tools (`knowledge_search`, safe recursive-descent `calculator` with zero `eval`, `policy_lookup`, plus approval-gated `send_email_draft` & `create_ticket`)
- `modelAdapter.js` — Local deterministic reasoning engine by default + plug-and-play `OPENAI_API_KEY` adapter in `.env`
- `agentRuntime.js` — Traceable `guard → RAG → memory → tool/approval gate → synthesize` loop with step & token ceilings

## Run (Windows PowerShell)
```powershell
cd "E:\profile\MundPilot AI"
npm.cmd install
npm.cmd run db:migrate
npm.cmd run db:seed

# Terminal 1 — API (:3009)
npm.cmd run dev:api

# Terminal 2 — UI (:5183)
npm.cmd run dev
```

## Demo Logins
- **Platform Admin:** `admin@mindpilot.local` / `Admin@123`
- **Tenant Owner:** `owner@mindpilot.local` / `Owner@123`
- **Agent Builder:** `builder@mindpilot.local` / `Builder@123`
- **Reviewer:** `reviewer@mindpilot.local` / `Review@123`
