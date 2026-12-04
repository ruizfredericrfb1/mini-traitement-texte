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
    '- Pour placer un élément (un carré de couleur, ou un bloc de texte) à côté d’un texte, de façon qui ne bouge jamais : utilise un tableau invisible à une ligne, <table data-invisible="1"><tr><td data-largeur="75">…le texte…</td><td data-largeur="25" data-fond="2E75B6"></td></tr></table>. Le
