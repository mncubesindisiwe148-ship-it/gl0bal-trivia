// Global live trivia server. Zero dependencies (Node 18+).
// One shared round for everyone: 30s to answer, 10s reveal, repeat.
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const QUESTION_MS = 30000;
const REVEAL_MS = 10000;
const QUESTIONS = JSON.parse(fs.readFileSync(path.join(__dirname, 'questions.json'), 'utf8'));
const INDEX_HTML = fs.readFileSync(path.join(__dirname, 'index.html'));

// ---------- answer matching ----------
function norm(s) {
  return String(s).toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}
function lev(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}
function isCorrect(input, accepted) {
  const x = norm(input);
  if (!x) return false;
  return accepted.some(raw => {
    const a = norm(raw);
    if (x === a) return true;
    if (/^\d+$/.test(a) || a.length < 5) return false; // no fuzzy for short/numeric
    const tol = a.length >= 9 ? 2 : 1;
    return lev(x, a) <= tol;
  });
}

// ---------- game state ----------
let deck = [];
let lastIdx = -1;
function drawQuestion() {
  if (!deck.length) {
    deck = QUESTIONS.map((_, i) => i).sort(() => Math.random() - 0.5);
    if (deck[deck.length - 1] === lastIdx) deck.unshift(deck.pop());
  }
  lastIdx = deck.pop();
  return QUESTIONS[lastIdx];
}

let round = null;
let roundCounter = 0;
const clients = new Map(); // res -> clientId

function send(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
function broadcast(event, data) {
  for (const res of clients.keys()) send(res, event, data);
}
function onlineCount() {
  return new Set(clients.values()).size;
}
function publicRound() {
  return {
    roundId: round.id, phase: round.phase, category: round.item.category,
    question: round.item.q, endsAt: round.endsAt, serverNow: Date.now(),
    online: onlineCount(),
  };
}

function startRound() {
  const item = drawQuestion();
  round = {
    id: ++roundCounter, item, phase: 'question',
    startsAt: Date.now(), endsAt: Date.now() + QUESTION_MS,
    answers: new Map(), result: null,
  };
  broadcast('round', publicRound());
  setTimeout(reveal, QUESTION_MS);
}

function reveal() {
  const byCountry = new Map();
  let totalCorrect = 0;
  for (const a of round.answers.values()) {
    const c = byCountry.get(a.country) || { country: a.country, correct: 0, total: 0, ms: 0 };
    c.total++;
    if (a.correct) { c.correct++; c.ms += a.ms; totalCorrect++; }
    byCountry.set(a.country, c);
  }
  const top10 = [...byCountry.values()]
    .filter(c => c.correct > 0 && c.country !== 'ZZ')
    .sort((a, b) => b.correct - a.correct
      || (b.correct / b.total) - (a.correct / a.total)
      || (a.ms / a.correct) - (b.ms / b.correct))
    .slice(0, 10)
    .map(c => ({ country: c.country, correct: c.correct, total: c.total }));

  round.phase = 'reveal';
  round.endsAt = Date.now() + REVEAL_MS;
  round.result = {
    answer: round.item.a[0], totalAnswers: round.answers.size, totalCorrect, top10,
  };
  for (const [res, id] of clients) {
    const mine = round.answers.get(id);
    send(res, 'reveal', {
      ...publicRound(), ...round.result,
      yours: mine ? { text: mine.text, correct: mine.correct } : null,
    });
  }
  setTimeout(startRound, REVEAL_MS);
}

// ---------- http ----------
function countryFrom(req, bodyCountry) {
  const h = req.headers;
  const c = h['cf-ipcountry'] || h['x-vercel-ip-country'] || h['x-appengine-country']
    || h['cloudfront-viewer-country'] || h['x-country-code'] || bodyCountry;
  return /^[A-Za-z]{2}$/.test(c || '') ? c.toUpperCase() : 'ZZ';
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];

  if (req.method === 'GET' && url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(INDEX_HTML);
  }

  if (req.method === 'GET' && url === '/events') {
    const id = new URL(req.url, 'http://x').searchParams.get('id') || Math.random().toString(36);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    clients.set(res, id);
    if (round.phase === 'reveal') {
      const mine = round.answers.get(id);
      send(res, 'reveal', {
        ...publicRound(), ...round.result,
        yours: mine ? { text: mine.text, correct: mine.correct } : null,
      });
    } else {
      send(res, 'round', { ...publicRound(), answered: round.answers.has(id) });
    }
    broadcast('online', { online: onlineCount() });
    req.on('close', () => {
      clients.delete(res);
      broadcast('online', { online: onlineCount() });
    });
    return;
  }

  if (req.method === 'POST' && url === '/answer') {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 2000) req.destroy(); });
    req.on('end', () => {
      let j;
      try { j = JSON.parse(body); } catch { res.writeHead(400); return res.end(); }
      const ok = j && j.clientId && j.roundId === round.id && round.phase === 'question'
        && Date.now() < round.endsAt && typeof j.text === 'string' && !round.answers.has(j.clientId);
      if (!ok) { res.writeHead(409); return res.end('{"ok":false}'); }
      const text = j.text.slice(0, 100);
      round.answers.set(j.clientId, {
        text, country: countryFrom(req, j.country),
        correct: isCorrect(text, round.item.a), ms: Date.now() - round.startsAt,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    return;
  }

  res.writeHead(404); res.end();
});

setInterval(() => { for (const res of clients.keys()) res.write(': ping\n\n'); }, 15000);
setInterval(() => broadcast('online', { online: onlineCount() }), 5000);

startRound();
server.listen(PORT, () => console.log(`Trivia running on http://localhost:${PORT}`));
