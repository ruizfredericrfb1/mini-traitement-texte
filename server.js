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

function buildPrompt(html, commande, selection) {
  const couleurs = 'rouge C0392B, bleu 2E75B6, vert 3B8E4F, jaune E5B80B, orange E67E22, violet 7D3C98, rose E91E8C, gris 888888, noir 000000, blanc FFFFFF, marron 8B5A2B';
  return 'Tu es le moteur d’un traitement de texte complet (comme Word). Voici le document actuel en HTML, puis une commande de l’utilisateur, écrite en français courant (elle peut contenir des fautes, être incomplète ou corriger une commande précédente).\n\n' +
    'Règles générales :\n' +
    '- Applique la commande au document et change le moins de choses possible : tout ce qui n’est pas concerné reste identique.\n' +
    '- N’invente aucun contenu que l’utilisateur n’a pas donné (laisse les cellules vides si on ne te dit pas quoi y mettre).\n' +
    '- Quand tu déplaces du texte existant (dans un tableau par exemple), retire-le de sa place d’origine pour ne pas l’avoir en double.\n' +
    '- Quand l’utilisateur dit « le titre », c’est le premier titre (h1, h2, h3) ou à défaut la première ligne ; « le texte » ou « tout » = tout le document ; « le paragraphe » = le paragraphe cité ou le dernier.\n' +
    (selection ? '- L’utilisateur a sélectionné ce passage : « ' + selection.replace(/[\r\n]+/g, ' ') + ' ». Si la commande parle de « ça », « la sélection », « ce passage », « ce mot », elle s’applique à ce passage seulement.\n' : '') +
    '\nVocabulaire de mise en forme (tout est exprimé par des balises et des attributs, jamais par style) :\n' +
    '- Gras : <b>…</b>. Italique : <i>…</i>. Souligné : <u>…</u>. Barré : <s>…</s>. Exposant : <sup>…</sup>. Indice : <sub>…</sub>.\n' +
    '- Couleur du texte : <span data-couleur="C0392B">…</span> (code de 6 caractères sans #). Couleurs : ' + couleurs + '. Surlignage (fond derrière le texte) : <span data-surlignage="E5B80B">…</span>.\n' +
    '- Taille du texte en points (8 à 72) : <span data-taille="14">…</span>. Police : <span data-police="Arial">…</span> parmi Arial, Times New Roman, Calibri, Verdana, Georgia, Courier New, Comic Sans MS. Ces attributs peuvent aussi se mettre sur p, h1, h2, h3, li, td, th pour tout le bloc ; on peut combiner plusieurs attributs sur le même span.\n' +
    '- Alignement d’un paragraphe ou titre : data-align="left|center|right|justify" sur p, h1, h2, h3, li, td, th.\n' +
    '- Retrait (décalage vers la droite) : data-retrait="1" à "8" sur p. Interligne : data-interligne="1", "1.15", "1.5" ou "2" sur p.\n' +
    '- Descendre d’une ligne / ligne vide : ajoute un <p><br></p>. Retour à la ligne dans un même paragraphe : <br>.\n' +
    '- Nouveau paragraphe : <p>…</p>. Titres : h1 (grand), h2, h3. Listes à puces : <ul><li>…</li></ul>, numérotées : <ol><li>…</li></ol>.\n' +
    '- Ligne de séparation horizontale : <hr>. Saut de page : <div data-saut="page"></div>.\n' +
    '- Tableau : <table><tr><th>…</th></tr><tr><td>…</td></tr></table>, première ligne en <th>.\n' +
    '- Pour placer un élément (un carré de couleur, ou un bloc de texte) à côté d’un texte, de façon qui ne bouge jamais : tableau invisible à une ligne, <table data-invisible="1"><tr><td data-largeur="75">…le texte…</td><td data-largeur="25" data-fond="2E75B6"></td></tr></table>. Le carré est la cellule colorée (data-fond = couleur hexadécimale 6 caractères sans #) et data-largeur = pourcentage (entier, total 100). Le carré à gauche ou à droite dépend de l’ordre des cellules.\n' +
    '- Pour mettre en forme SEULEMENT un mot ou une phrase au milieu d’un texte : entoure exactement ce mot ou cette phrase par la balise ou le span voulu (ex. Il faut <span data-couleur="C0392B">absolument</span> venir.), sans toucher au reste ; si le mot apparaît plusieurs fois, applique-le à toutes les occurrences sauf si l’utilisateur précise laquelle.\n' +
    '- Déplacer, descendre ou monter une phrase, un paragraphe ou un mot : retire-le de son emplacement d’origine et remets-le à son nouvel emplacement (« à la fin » = tout en bas du document, « au début » = tout en haut). Supprimer : retire-le. Remplacer / corriger : modifie le texte, y compris toutes les occurrences si on dit « tous ». Dupliquer / copier : ajoute une copie. Mettre en majuscules ou minuscules : change les lettres du texte lui-même. Corriger l’orthographe : corrige sans changer le sens.\n' +
    '- Lien internet : <a href="https://…">texte</a> (adresse complète commençant par http:// ou https://). Case à cocher : écris « ☐ » devant la ligne. Symboles et caractères spéciaux : écris-les directement (€, °, →, ✓…).\n' +
    '- Mise en page du document (orientation, marges, numéros de page, en-tête, pied de page) : le TOUT premier élément du document est un bloc unique <div data-page="1" data-orientation="portrait|paysage" data-marges="etroites|normales|larges" data-numeros="1" data-entete="texte" data-pied="texte"></div> ; crée-le s’il n’existe pas, modifie ses attributs s’il existe, ne mets que les attributs voulus, garde les autres, et ne mets jamais de texte dedans. Numéros de page = data-numeros="1" ; les retirer = enlève l’attribut.\n' +
    '- Si on te pose une question sur le document (combien de mots, de phrases, de lignes, quel est le titre…), renvoie le document IDENTIQUE et mets la réponse dans "message".\n' +
    '- Une demande de couleur pour du TEXTE (« titre en rouge ») se fait avec data-couleur, jamais avec un carré ni une cellule colorée. Un carré coloré n’est fait que si on demande explicitement un carré, un cadre ou un fond.\n' +
    '- Attributs autorisés uniquement : href (sur a), data-page, data-orientation, data-marges, data-numeros, data-entete, data-pied, data-invisible, data-fond, data-largeur, data-couleur, data-surlignage, data-taille, data-police, data-align, data-retrait, data-interligne, data-saut. Balises autorisées uniquement : div, p, table, thead, tbody, tr, th, td, b, strong, i, em, u, s, sub, sup, a, ul, ol, li, h1, h2, h3, br, hr, span. Aucun attribut style.\n' +
    '- Si la commande est impossible avec ce vocabulaire (images, colonnes, notes de bas de page, table des matières…), ou trop floue, ne modifie RIEN : renvoie le document identique et dis clairement dans "message" que ce n’est pas possible. Ne remplace jamais une demande par autre chose.\n\n' +
    'Réponds uniquement par un objet JSON : {"html":"<le document complet modifié>","message":"<une phrase courte en français, au passé, qui dit ce qui a été fait, ex. : Titre mis en rouge et en gras.>"}\n\n' +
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
  async function once(cfg) {
    const r0 = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(25000),
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
      body: JSON.stringify({ contents: [{ role: 'user', parts: parts }], generationConfig: cfg })
    });
    const j0 = await r0.json().catch(function () { return {}; });
    return { r: r0, j: j0 };
  }
  let res0 = await once(Object.assign({}, generationConfig, { thinkingConfig: { thinkingBudget: 0 } }));
  if (res0.r.status === 400) res0 = await once(generationConfig);
  const r = res0.r, j = res0.j;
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

function retryable(e) {
  return e && (e.name === 'TimeoutError' || e.name === 'AbortError' || [404, 429, 500, 503].indexOf(e.status) >= 0);
}

async function callGemini(parts, generationConfig) {
  const HEDGE_MS = 6000;
  const queue = [GEMINI_MODEL];
  let lastErr, finished = false, pending = 0, started = 0, discovered = false;
  return new Promise(function (resolve, reject) {
    let timer = null;
    function fail(e) { if (!finished) { finished = true; clearTimeout(timer); reject(e); } }
    async function startNext() {
      if (finished) return;
      if (started >= queue.length && !discovered) {
        discovered = true;
        const more = (await discoverModels()).filter(function (m) { return queue.indexOf(m) < 0; }).slice(0, 3);
        more.forEach(function (m) { queue.push(m); });
      }
      if (finished) return;
      if (started >= queue.length) { if (pending === 0) fail(lastErr); return; }
      const model = queue[started++];
      pending++;
      clearTimeout(timer);
      timer = setTimeout(startNext, HEDGE_MS);
      callGeminiModel(model, parts, generationConfig).then(function (t) {
        if (!finished) { finished = true; clearTimeout(timer); resolve(t); }
      }, function (e) {
        lastErr = e;
        pending--;
        if (finished) return;
        if (!retryable(e)) { fail(e); return; }
        startNext();
      });
    }
    startNext();
  });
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
        const selection = typeof data.selection === 'string' ? data.selection.slice(0, 600) : '';
        const out = await askGemini(buildPrompt(html, commande, selection));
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
