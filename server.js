const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ACCESS_CODE = process.env.ACCESS_CODE || '';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';
const GEMINI_API_BASE = process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com';
const PER_IP_MAX = parseInt(process.env.PER_IP_MAX || '20', 10);
const PER_IP_WINDOW_MS = 10 * 60 * 1000;
const DAILY_MAX = parseInt(process.env.DAILY_MAX || '400', 10);

const PAGE = fs.readFileSync(path.join(__dirname, 'index.html'));
const ipHits = new Map();
let dayKey = new Date().toISOString().slice(0, 10);
let dayCount = 0;

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  return (xf ? String(xf).split(',')[0].trim() : req.socket.remoteAddress) || 'inconnue';
}

function tooManyForIp(ip) {
  const now = Date.now();
  const list = (ipHits.get(ip) || []).filter(function (t) { return now - t < PER_IP_WINDOW_MS; });
  if (list.length >= PER_IP_MAX) { ipHits.set(ip, list); return true; }
  list.push(now);
  ipHits.set(ip, list);
  return false;
}

function dayLimitReached() {
  const k = new Date().toISOString().slice(0, 10);
  if (k !== dayKey) { dayKey = k; dayCount = 0; }
  if (dayCount >= DAILY_MAX) return true;
  dayCount++;
  return false;
}

function buildPrompt(html, commande) {
  return 'Tu es le moteur d’un traitement de texte. Voici le document actuel en HTML, puis une commande de l’utilisateur, écrite en français courant (elle peut contenir des fautes, être incomplète ou corriger une commande précédente).\n\n' +
    'Règles :\n' +
    '- Applique la commande au document et change le moins de choses possible : tout ce qui n’est pas concerné reste identique.\n' +
    '- N’invente aucun contenu que l’utilisateur n’a pas donné (laisse les cellules vides si on ne te dit pas quoi y mettre).\n' +
    '- Quand tu mets des noms ou du texte existant dans un tableau, retire-les de leur place d’origine pour ne pas les avoir en double.\n' +
    '- Pour un tableau : <table><tr><th>…</th></tr><tr><td>…</td></tr></table>, avec la première ligne en <th>.\n' +
    '- Pour placer un élément (un carré de couleur, ou un bloc de texte) à côté d’un texte, de façon qui ne bouge jamais : utilise un tableau invisible à une ligne, <table data-invisible="1"><tr><td data-largeur="75">…le texte…</td><td data-largeur="25" data-fond="2E75B6"></td></tr></table>. Le carré est la cellule colorée : data-fond = couleur en 6 caractères hexadécimaux sans # (bleu 2E75B6, rouge C0392B, vert 3B8E4F, jaune E5B80B, orange E67E22, gris 888888) et data-largeur = pourcentage de la largeur (nombre entier ; les largeurs de la ligne doivent faire 100 au total). Le carré à gauche ou à droite dépend de l’ordre des cellules. Le texte qui devait être à côté du carré passe dans l’autre cellule, et sort de son emplacement d’origine.\n' +
    '- Attributs autorisés uniquement : data-invisible, data-fond, data-largeur. Balises autorisées uniquement : div, p, table, thead, tbody, tr, th, td, b, strong, i, em, u, ul, ol, li, h1, h2, h3, br, span. Aucun style.\n' +
    '- Si la commande est impossible ou trop floue, ne modifie rien et explique en une phrase dans "message".\n\n' +
    'Réponds uniquement par un objet JSON : {"html":"<le document complet modifié>","message":"<une phrase courte en français, au passé, qui dit ce qui a été fait, ex. : Tableau de 4 colonnes créé, 6 noms placés dans la colonne Élèves.>"}\n\n' +
    'DOCUMENT :\n' + html + '\n\nCOMMANDE :\n' + commande;
}

function parseModelText(t) {
  t = String(t || '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b < 0) throw new Error('format');
  return JSON.parse(t.slice(a, b + 1));
}

let modelCache = { at: 0, list: [] };
async function discoverModels() {
  if (Date.now() - modelCache.at < 3600000) return modelCache.list;
  let list = [];
  try {
    const r = await fetch(GEMINI_API_BASE + '/v1beta/models?pageSize=200', {
      headers: { 'x-goog-api-key': GEMINI_API_KEY },
      signal: AbortSignal.timeout(8000)
    });
    const j = await r.json();
    list = ((j && j.models) || [])
      .filter(function (m) { return (m.supportedGenerationMethods || []).indexOf('generateContent') >= 0; })
      .map(function (m) { return String(m.name || '').replace(/^models\//, ''); })
      .filter(function (n) { return /flash/.test(n) && !/(image|tts|live|audio|robotics|embedding|exp|latest)/.test(n); })
      .sort(function (x, y) {
        const lx = /lite/.test(x) ? 1 : 0, ly = /lite/.test(y) ? 1 : 0;
        if (lx !== ly) return lx - ly;
        const vx = parseFloat((x.match(/(\d+(?:\.\d+)?)/) || [0, 0])[1]), vy = parseFloat((y.match(/(\d+(?:\.\d+)?)/) || [0, 0])[1]);
        return vy - vx;
      });
  } catch (e) { list = []; }
  modelCache = { at: Date.now(), list: list };
  return list;
}

async function callGeminiModel(model, parts, generationConfig) {
  const url = GEMINI_API_BASE + '/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
  const t0 = Date.now();
  const r = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(25000),
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: parts }],
      generationConfig: generationConfig
    })
  });
  const j = await r.json().catch(function () { return {}; });
  console.log('Gemini', model, r.status, (Date.now() - t0) + ' ms');
  if (!r.ok) {
    const e = new Error('gemini');
    e.status = r.status;
    e.detail = (j && j.error && j.error.message) ? String(j.error.message).slice(0, 200) : '';
    throw e;
  }
  const out = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
  return out.filter(function (p) { return !p.thought; }).map(function (p) { return p.text || ''; }).join('');
}

async function callGemini(parts, generationConfig) {
  const tried = [GEMINI_MODEL];
  let lastErr;
  try { return await callGeminiModel(GEMINI_MODEL, parts, generationConfig); }
  catch (e) {
    lastErr = e;
    const again = e && (e.name === 'TimeoutError' || e.name === 'AbortError' || [404, 429, 500, 503].indexOf(e.status) >= 0);
    if (!again) throw e;
  }
  const others = (await discoverModels()).filter(function (m) { return tried.indexOf(m) < 0; }).slice(0, 3);
  for (let i = 0; i < others.length; i++) {
    try { return await callGeminiModel(others[i], parts, generationConfig); }
    catch (e) {
      lastErr = e;
      const again = e && (e.name === 'TimeoutError' || e.name === 'AbortError' || [404, 429, 500, 503].indexOf(e.status) >= 0);
      if (!again) throw e;
    }
  }
  throw lastErr;
}

async function askGemini(prompt) {
  const text = await callGemini([{ text: prompt }], { temperature: 0.2, responseMimeType: 'application/json' });
  return parseModelText(text);
}

async function transcribe(audioBase64) {
  const text = await callGemini([
    { text: 'Transcris fidèlement cet enregistrement audio, qui est en français : c’est une consigne donnée à voix haute à un traitement de texte. Réponds uniquement par le texte prononcé, sans guillemets, sans commentaire et sans rien ajouter. S’il n’y a aucune parole audible, réponds par un texte vide.' },
    { inlineData: { mimeType: 'audio/wav', data: audioBase64 } }
  ], { temperature: 0 });
  return text.trim().replace(/^["«»\s]+|["«»\s]+$/g, '');
}

function geminiProblem(res, e) {
  if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) { send(res, 502, { error: 'gemini', message: 'Gemini met trop de temps à répondre (plus de 25 secondes). Réessaie dans une minute.' }); return; }
  console.log('Erreur Gemini :', e && e.status, e && e.detail, e && e.message);
  if (e && e.status === 429) send(res, 502, { error: 'gemini', message: 'Gemini est saturé ou le quota gratuit est atteint. Réessaie dans une minute.' });
  else if (e && e.status === 404) send(res, 502, { error: 'gemini', message: 'Le modèle Gemini indiqué n’existe pas. Vérifie la variable GEMINI_MODEL.' });
  else if (e && (e.status === 400 || e.status === 403)) send(res, 502, { error: 'gemini', message: 'Gemini a refusé la demande (' + e.status + '). Vérifie la clé et le modèle. ' + (e.detail || '') });
  else if (e && e.status) send(res, 502, { error: 'gemini', message: 'Gemini ne répond pas correctement (erreur ' + e.status + '). Réessaie dans une minute. ' + (e.detail || '') });
  else send(res, 502, { error: 'gemini', message: 'L’IA n’a pas donné une réponse exploitable. Réessaie ou reformule.' });
}

function readBody(req, limit) {
  return new Promise(function (resolve, reject) {
    let size = 0;
    const chunks = [];
    req.on('data', function (c) {
      size += c.length;
      if (size > limit) { reject(new Error('trop gros')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', function () { resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });
}

const server = http.createServer(async function (req, res) {
  try {
    const url = (req.url || '/').split('?')[0];
    if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(PAGE);
      return;
    }
    if (req.method === 'GET' && url === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (req.method === 'POST' && url === '/api/commande') {
      let data;
      try { data = JSON.parse(await readBody(req, 120000)); } catch (e) { send(res, 400, { error: 'requete', message: 'Demande illisible.' }); return; }
      if (!ACCESS_CODE || !data || data.code !== ACCESS_CODE) { send(res, 401, { error: 'code', message: 'Code d’accès incorrect.' }); return; }
      const html = typeof data.html === 'string' ? data.html : '';
      const commande = typeof data.commande === 'string' ? data.commande.trim() : '';
      if (!commande || commande.length > 600) { send(res, 400, { error: 'requete', message: 'Commande vide ou trop longue.' }); return; }
      if (html.length > 40000) { send(res, 400, { error: 'requete', message: 'Le document est trop long pour ce prototype.' }); return; }
      if (!GEMINI_API_KEY) { send(res, 500, { error: 'config', message: 'La clé Gemini n’est pas configurée sur le serveur.' }); return; }
      if (tooManyForIp(clientIp(req))) { send(res, 429, { error: 'limite', message: 'Trop de demandes d’affilée. Patiente quelques minutes.' }); return; }
      if (dayLimitReached()) { send(res, 429, { error: 'limite', message: 'La limite du jour est atteinte. Réessaie demain.' }); return; }
      try {
        const out = await askGemini(buildPrompt(html, commande));
        if (typeof out.html !== 'string') throw new Error('format');
        send(res, 200, { html: out.html, message: typeof out.message === 'string' ? out.message : 'Fait.' });
      } catch (e) {
        geminiProblem(res, e);
      }
      return;
    }
    if (req.method === 'POST' && url === '/api/transcrire') {
      let data;
      try { data = JSON.parse(await readBody(req, 3500000)); } catch (e) { send(res, 400, { error: 'requete', message: 'Enregistrement illisible ou trop long.' }); return; }
      if (!ACCESS_CODE || !data || data.code !== ACCESS_CODE) { send(res, 401, { error: 'code', message: 'Code d’accès incorrect.' }); return; }
      const audio = typeof data.audio === 'string' ? data.audio : '';
      if (!audio || audio.length > 2800000 || !/^[A-Za-z0-9+/=]+$/.test(audio)) { send(res, 400, { error: 'requete', message: 'Enregistrement vide ou trop long.' }); return; }
      if (!GEMINI_API_KEY) { send(res, 500, { error: 'config', message: 'La clé Gemini n’est pas configurée sur le serveur.' }); return; }
      if (tooManyForIp(clientIp(req))) { send(res, 429, { error: 'limite', message: 'Trop de demandes d’affilée. Patiente quelques minutes.' }); return; }
      if (dayLimitReached()) { send(res, 429, { error: 'limite', message: 'La limite du jour est atteinte. Réessaie demain.' }); return; }
      try {
        const texte = await transcribe(audio);
        send(res, 200, { texte: texte.slice(0, 600) });
      } catch (e) {
        geminiProblem(res, e);
      }
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Introuvable');
  } catch (e) {
    try { send(res, 500, { error: 'serveur', message: 'Erreur du serveur.' }); } catch (e2) { /* rien */ }
  }
});

server.listen(PORT, function () {
  console.log('Serveur prêt sur le port ' + PORT);
});
