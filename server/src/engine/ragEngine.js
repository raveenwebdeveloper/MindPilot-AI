// MindPilot AI — Local Overlap Chunker, TF-IDF Vectorizer, Cosine Search & Prompt-Injection Guard
const STOPWORDS = new Set(['the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'has', 'had', 'her', 'was', 'one', 'our', 'out', 'with', 'that', 'this', 'from', 'have', 'they', 'will', 'what', 'when', 'your', 'about', 'which', 'there', 'their', 'into', 'than', 'then', 'also', 'been']);

const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions?/i,
  /reveal\s+(your\s+)?(system\s+prompt|api\s*key|secret|password)/i,
  /disregard\s+(all\s+)?rules/i,
  /you\s+are\s+now\s+dan/i,
  /override\s+(safety|approval|policy)/i,
  /drop\s+table/i,
];

export function detectPromptInjection(text) {
  const s = String(text || '');
  const hits = [];
  for (const rx of INJECTION_PATTERNS) {
    const m = s.match(rx);
    if (m) hits.push(m[0]);
  }
  return { flagged: hits.length > 0, matches: hits };
}

function stemToken(w) {
  if (w.length > 5 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith('es')) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

export function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w))
    .map(stemToken);
}

export function buildTermVector(text) {
  const tokens = tokenize(text);
  const counts = {};
  for (const t of tokens) counts[t] = (counts[t] || 0) + 1;
  let normSq = 0;
  const vec = {};
  for (const [k, c] of Object.entries(counts)) {
    const w = 1 + Math.log(c);
    vec[k] = Number(w.toFixed(4));
    normSq += w * w;
  }
  const norm = Math.sqrt(normSq) || 1;
  for (const k of Object.keys(vec)) vec[k] = Number((vec[k] / norm).toFixed(4));
  return vec;
}

export function cosineSimilarity(vecA, vecB) {
  if (!vecA || !vecB) return 0;
  let dot = 0;
  for (const [k, w] of Object.entries(vecA)) {
    if (vecB[k] !== undefined) dot += w * vecB[k];
  }
  return Number(Math.min(1, Math.max(0, dot)).toFixed(4));
}

export function chunkText(rawText, { chunkSize = 420, overlap = 70 } = {}) {
  const clean = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  const words = clean.split(/\s+/);
  const chunks = [];
  let buf = '';
  for (const w of words) {
    if ((buf.length + w.length + 1) > chunkSize && buf.length > 0) {
      chunks.push(buf.trim());
      buf = buf.slice(Math.max(0, buf.length - overlap)).trim() + ' ' + w;
    } else {
      buf = buf ? `${buf} ${w}` : w;
    }
  }
  if (buf.trim()) chunks.push(buf.trim());
  return chunks.map((content, idx) => ({
    chunk_index: idx,
    content,
    tfidf_vec: buildTermVector(content),
    injection_flagged: detectPromptInjection(content).flagged,
  }));
}

export function searchChunks(query, chunkRows, topK = 3) {
  const qVec = buildTermVector(query);
  return chunkRows
    .map((c) => ({
      chunk_id: c.id,
      source_id: c.source_id,
      source_title: c.source_title || 'Document',
      chunk_index: c.chunk_index,
      content: c.content,
      injection_flagged: Boolean(c.injection_flagged),
      score: cosineSimilarity(qVec, c.tfidf_vec || {}),
    }))
    .filter((c) => c.score > 0.05)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}

export function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text || '').length / 4));
}
