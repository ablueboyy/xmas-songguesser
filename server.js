/* 聖誕猜歌王 現場版 — live server.
 *
 * One process, one game. The host screen (/host) drives it and plays the
 * audio through the venue speakers; phones (/) only ever get the nine titles.
 * All timing and scoring happen here, so a phone cannot score itself.
 *
 * Two modes, both host-driven:
 *
 *   classic  lobby → countdown → question → reveal → board → … → podium → final
 *            Ten songs, twelve seconds each, points for speed.
 *
 *   extreme  lobby → countdown → listen → question → reveal → board → …
 *                  → champion → final
 *            The clip plays for a fixed number of seconds and then stops —
 *            only then do the titles appear. One wrong answer (or none) and
 *            you are out. The clip gets shorter every five questions
 *            (8s → 5s → 3s, and 3s runs until one player is left), and what
 *            you take home is how many questions you survived.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const Q = require('./lib/questions');

const PORT = +process.env.PORT || 3000;
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const HOST_KEY = process.env.HOST_KEY || crypto.randomBytes(3).toString('hex');

const RULES = {
  mode: 'classic',        // 'classic' | 'extreme'
  questionCount: 10,
  timeLimit: 12,          // classic: seconds per question
  baseScore: 300,         // same scoring as the solo game: 300 + up to 700 for speed
  speedScore: 700,
  doubleLast: false,      // host option: the last question scores double
  countdownMs: 3000,      // "第 N 題" card before the clip starts
  graceMs: 1000,          // late answers still in flight when the clock hits zero
  maxLatencyCredit: 1000, // how much of a phone's network delay we refund, at most

  /* ── extreme ── */
  answerTime: 10,         // seconds to pick, counted from when the clip stops
  stages: [               // how long the clip plays, per block of questions
    { secs: 8, count: 5 },
    { secs: 5, count: 5 },
    { secs: 3, count: null }   // null: runs until somebody is left standing
  ]
};

/* Extreme mode never ends on a fixed count, so questions are made — and their
   clips downloaded by the host — a few ahead of the one on stage. */
const AHEAD = 8;

// classic only: extreme has no last question, and no points to double either
const isDouble = i => RULES.doubleLast && G.mode !== 'extreme' && i === G.questions.length - 1;

/* ═══════════ static files ═══════════ */

const PUB = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.webp': 'image/webp', '.png': 'image/png', '.svg': 'image/svg+xml' };

function lanAddress(){
  const found = [];
  for(const list of Object.values(os.networkInterfaces())){
    for(const a of list || []){
      if(a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) found.push(a.address);
    }
  }
  // real home/venue ranges first; VPN adapters (e.g. 26.x) last
  const score = ip => /^192\.168\./.test(ip) ? 0 : /^10\./.test(ip) ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3;
  return found.sort((a, b) => score(a) - score(b))[0] || 'localhost';
}

function joinUrlFor(req){
  if(PUBLIC_URL) return PUBLIC_URL + '/';
  // Opened through a tunnel or a real hostname: that is what phones should use too.
  const host = req.headers['x-forwarded-host'] || req.headers.host || '';
  const hostname = host.replace(/:\d+$/, '');
  if(hostname && !/^(localhost|127\.|\[::1\]|::1)/.test(hostname)){
    const proto = req.headers['x-forwarded-proto'] || 'http';
    return `${proto}://${host}/`;
  }
  return `http://${lanAddress()}:${PORT}/`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  let p = url.pathname;

  if(p === '/join-info'){
    const joinUrl = joinUrlFor(req);
    const svg = await QRCode.toString(joinUrl, { type: 'svg', margin: 1, errorCorrectionLevel: 'M',
      color: { dark: '#081815', light: '#F6EBDD' } });
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ url: joinUrl, svg }));
  }

  if(p === '/') p = '/index.html';
  if(p === '/host') p = '/host.html';
  const file = path.normalize(path.join(PUB, p));
  if(!file.startsWith(PUB)){ res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if(err){ res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, {
      'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
      'cache-control': p.endsWith('.html') ? 'no-store' : 'public, max-age=3600'
    });
    res.end(buf);
  });
});

/* ═══════════ game state ═══════════ */

function buildForMode(){
  return RULES.mode === 'extreme'
    ? Q.appendQuestions([], AHEAD)
    : Q.buildQuestions(RULES.questionCount);
}

const G = {
  mode: RULES.mode,
  phase: 'lobby',
  questions: buildForMode(),
  index: -1,          // current question
  qStart: 0,          // server time the clip started (extreme: the answer window opened)
  listenEnd: 0,       // extreme: server time the clip stops
  timer: null,
  podiumStep: 0,      // reveal steps done: 4th+5th together, then 3rd, 2nd, 1st (see podiumSteps)
  lastBoard: [],      // ranks before the latest question, for the ↑↓ arrows
  lastOut: [],        // extreme: who the latest question knocked out
  allWrong: false     // extreme: everyone missed it, so nobody goes out
};

const players = new Map();   // pid -> player
const kicked = new Set();
let host = null;             // the host socket

function newPlayer(name){
  return {
    pid: crypto.randomBytes(8).toString('hex'),
    token: crypto.randomBytes(12).toString('hex'),
    name, score: 0, time: 0, correct: 0,
    answers: {},     // qIndex -> { choice, ms, gained, correct }
    sockets: new Set(),
    joinedAt: Date.now(),
    /* extreme */
    alive: true,     // still in the game
    survived: 0,     // questions lived through — the score of extreme mode
    outAt: null,     // question index that knocked this player out
    late: false      // joined after the round started: watching, not playing
  };
}

/* Ranking: score, then total time spent on correct answers (faster wins),
   then who joined first. Always a strict order, so the podium never ties.

   Extreme mode ranks by how far you got instead: survivors above the dead,
   then questions survived, then speed. */
function ranking(){
  const list = [...players.values()];
  if(G.mode === 'extreme'){
    return list.sort((a, b) =>
      (b.alive ? 1 : 0) - (a.alive ? 1 : 0) ||
      b.survived - a.survived || a.time - b.time || a.joinedAt - b.joinedAt);
  }
  return list.sort((a, b) =>
    b.score - a.score || a.time - b.time || a.joinedAt - b.joinedAt);
}

const alivePlayers = () => [...players.values()].filter(p => p.alive);

/* Which stage question `index` belongs to: how long its clip plays, and how
   many questions are left before the clip gets shorter (null = the last
   stage, which has no end). */
function stageOf(index){
  let i = Math.max(0, index);
  for(let n = 0; n < RULES.stages.length; n++){
    const st = RULES.stages[n];
    if(st.count == null || i < st.count){
      return { secs: st.secs, no: n + 1, total: RULES.stages.length,
        left: st.count == null ? null : st.count - i, first: i === 0 };
    }
    i -= st.count;
  }
  const last = RULES.stages[RULES.stages.length - 1];
  return { secs: last.secs, no: RULES.stages.length, total: RULES.stages.length, left: null, first: false };
}

const limitMs = () => (G.mode === 'extreme' ? RULES.answerTime : RULES.timeLimit) * 1000;

/* ═══════════ views ═══════════ */

function questionPublic(){
  const q = G.questions[G.index];
  return { qIndex: G.index, qTotal: G.questions.length, options: q.options };
}

function standing(p, order){
  const i = order.indexOf(p);
  const behind = order[i + 1] || null;
  /* "Who to chase" is the nearest player with a strictly higher score — the
     row directly above is often a tie (everyone on 0 after a hard question),
     and "0 points behind" says nothing. Ties only surface when you are tied
     with the very top. */
  let j = i - 1;
  while(j >= 0 && order[j].score === p.score) j--;
  const ahead = j >= 0 ? order[j] : (i > 0 ? order[i - 1] : null);
  return {
    score: p.score, rank: i + 1, total: order.length, correctCount: p.correct,
    ahead: ahead ? { name: ahead.name, gap: ahead.score - p.score, rank: order.indexOf(ahead) + 1 } : null,
    lead: !ahead && behind ? p.score - behind.score : null
  };
}

function playerView(p, order){
  const v = { t: 'state', mode: G.mode, phase: G.phase, name: p.name, pid: p.pid };
  if(G.mode === 'extreme') return extremePlayerView(p, order, v);
  if(G.phase === 'lobby') return Object.assign(v, { count: players.size });

  if(G.phase === 'countdown'){
    return Object.assign(v, { qIndex: G.index, qTotal: G.questions.length, remaining: G.qStart - Date.now(), double: isDouble(G.index) });
  }
  if(G.phase === 'question'){
    const a = p.answers[G.index];
    return Object.assign(v, questionPublic(), {
      timeLimit: RULES.timeLimit,
      remaining: Math.max(0, RULES.timeLimit * 1000 - (Date.now() - G.qStart)),
      choice: a ? a.choice : null,
      double: isDouble(G.index)
    });
  }
  if(G.phase === 'reveal' || G.phase === 'board'){
    const q = G.questions[G.index];
    const a = p.answers[G.index];
    return Object.assign(v, questionPublic(), {
      answer: q.answer, title: q.title, artist: q.artist,
      choice: a ? a.choice : null, correct: !!(a && a.correct), gained: a ? a.gained : 0,
      last: G.index === G.questions.length - 1, double: isDouble(G.index)
    }, standing(p, order));
  }
  if(G.phase === 'podium') return v;   // no spoilers until the host has revealed first place
  if(G.phase === 'final') return Object.assign(v, { qTotal: G.questions.length }, standing(p, order));
  return v;
}

/* Extreme mode. The titles are withheld during 'listen': the phone has
   nothing to show but the clock, which is the whole point — you have to
   listen first, and only then does the grid arrive. */
function extremePlayerView(p, order, v){
  Object.assign(v, {
    alive: p.alive, late: p.late, survived: p.survived, outAt: p.outAt,
    aliveCount: alivePlayers().length, playerCount: players.size
  });
  if(G.phase === 'lobby') return Object.assign(v, { count: players.size });

  Object.assign(v, { qIndex: G.index, stage: stageOf(G.index) });

  if(G.phase === 'countdown') return Object.assign(v, { remaining: G.qStart - Date.now() });
  if(G.phase === 'listen')    return Object.assign(v, { remaining: Math.max(0, G.listenEnd - Date.now()) });
  if(G.phase === 'question'){
    const a = p.answers[G.index];
    return Object.assign(v, questionPublic(), {
      timeLimit: RULES.answerTime,
      remaining: Math.max(0, RULES.answerTime * 1000 - (Date.now() - G.qStart)),
      choice: a ? a.choice : null
    });
  }
  if(G.phase === 'reveal' || G.phase === 'board'){
    const q = G.questions[G.index];
    const a = p.answers[G.index];
    return Object.assign(v, questionPublic(), {
      answer: q.answer, title: q.title, artist: q.artist,
      choice: a ? a.choice : null, correct: !!(a && a.correct),
      justOut: G.lastOut.some(o => o.pid === p.pid),
      allWrong: G.allWrong, outCount: G.lastOut.length,
      rank: order.indexOf(p) + 1, total: order.length
    });
  }
  if(G.phase === 'champion') return v;   // no spoilers until the host has revealed the winner
  if(G.phase === 'final'){
    return Object.assign(v, {
      rank: order.indexOf(p) + 1, total: order.length,
      champion: p.alive, champions: order.filter(x => x.alive).map(x => x.name),
      best: order.length ? order[0].survived : 0
    });
  }
  return v;
}

/* Top n, plus whoever was in the top n before this question and has dropped
   out — the host animates the board from the old order to the new one, so it
   needs the leavers too (they slide off the bottom). Leavers come last and
   carry rank > n.

   Previous ranks are recomputed over players still in the game, so a kick
   does not leave a hole in the old order. Before the first question the
   order is only join order, so there is no previous board at all. */
function boardRows(order, n){
  const prevOrder = G.index > 0 ? G.lastBoard.filter(pid => players.has(pid)) : [];
  const prev = new Map(prevOrder.map((pid, i) => [pid, i + 1]));
  const row = p => {
    const gained = G.index >= 0 && p.answers[G.index] ? p.answers[G.index].gained : 0;
    return {
      pid: p.pid, name: p.name, score: p.score, rank: order.indexOf(p) + 1,
      prevRank: prev.get(p.pid) || null, prevScore: p.score - gained, gained
    };
  };
  const top = order.slice(0, n);
  const inTop = new Set(top.map(p => p.pid));
  const leavers = prevOrder.slice(0, n).filter(pid => !inTop.has(pid)).map(pid => players.get(pid));
  return top.concat(leavers).map(row);
}

function hostView(){
  const order = ranking();
  const v = {
    t: 'state', mode: G.mode, phase: G.phase, rules: RULES,
    // extreme keeps making questions as it goes: send the ones worth preloading
    questions: G.mode === 'extreme' ? G.questions.slice(0, G.index + 1 + AHEAD) : G.questions,
    index: G.index,
    playerCount: players.size,
    online: [...players.values()].filter(p => p.sockets.size).length
  };
  if(G.mode === 'extreme') return extremeHostView(v, order);
  if(G.phase === 'lobby'){
    v.players = [...players.values()].sort((a, b) => b.joinedAt - a.joinedAt)
      .map(p => ({ pid: p.pid, name: p.name, online: p.sockets.size > 0 }));
  }
  if(G.phase === 'countdown') v.remaining = G.qStart - Date.now();
  if(G.phase === 'question'){
    v.remaining = Math.max(0, RULES.timeLimit * 1000 - (Date.now() - G.qStart));
    v.answered = [...players.values()].filter(p => p.answers[G.index]).length;
    v.elapsed = Date.now() - G.qStart;
  }
  if(G.phase === 'reveal' || G.phase === 'board'){
    Object.assign(v, answerTally(), { board: boardRows(order, 10),
      last: G.index === G.questions.length - 1 });
  }
  if(G.phase === 'podium' || G.phase === 'final'){
    v.podiumStep = G.podiumStep;
    v.board = order.slice(0, 10).map((p, i) => ({ pid: p.pid, name: p.name, score: p.score, rank: i + 1 }));
  }
  return v;
}

function answerTally(){
  const counts = Array(9).fill(0);
  let answered = 0, right = 0;
  for(const p of players.values()){
    const a = p.answers[G.index];
    if(!a) continue;
    answered++; counts[a.choice]++;
    if(a.correct) right++;
  }
  return { counts, answered, right };
}

/* The extreme host screen is a survivor count, not a leaderboard: how many
   are still in, who just went out, and how deep the round has got. */
function extremeHostView(v, order){
  const alive = alivePlayers();
  v.aliveCount = alive.length;

  if(G.phase === 'lobby'){
    v.players = [...players.values()].sort((a, b) => b.joinedAt - a.joinedAt)
      .map(p => ({ pid: p.pid, name: p.name, online: p.sockets.size > 0 }));
    return v;
  }

  v.stage = stageOf(G.index);
  if(G.phase === 'countdown') v.remaining = G.qStart - Date.now();
  if(G.phase === 'listen')    v.remaining = Math.max(0, G.listenEnd - Date.now());
  if(G.phase === 'question'){
    v.remaining = Math.max(0, RULES.answerTime * 1000 - (Date.now() - G.qStart));
    v.answered = alive.filter(p => p.answers[G.index]).length;
    v.elapsed = Date.now() - G.qStart;
  }
  if(G.phase === 'reveal' || G.phase === 'board'){
    Object.assign(v, answerTally(), {
      out: G.lastOut, allWrong: G.allWrong,
      alive: alive.map(p => ({ pid: p.pid, name: p.name, survived: p.survived }))
    });
  }
  if(G.phase === 'champion' || G.phase === 'final'){
    v.podiumStep = G.podiumStep;
    v.champions = order.filter(p => p.alive).map(p => ({ pid: p.pid, name: p.name, survived: p.survived }));
    v.board = order.slice(0, 24).map((p, i) => ({
      pid: p.pid, name: p.name, survived: p.survived, alive: p.alive, rank: i + 1 }));
    v.deepest = order.length ? order[0].survived : 0;
  }
  return v;
}

/* ═══════════ broadcasting ═══════════ */

function send(ws, msg){
  if(ws.readyState === 1) ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
}

function pushHost(){ if(host) send(host, hostView()); }

function pushPlayer(p, order){
  if(!p.sockets.size) return;
  const msg = JSON.stringify(playerView(p, order || ranking()));
  for(const ws of p.sockets) send(ws, msg);
}

function pushAll(){
  const order = ranking();
  for(const p of players.values()) pushPlayer(p, order);
  pushHost();
}

// Lobby joins arrive in bursts of dozens a second; one host update per 300ms is plenty.
let hostPending = null;
function pushHostSoon(){
  if(hostPending) return;
  hostPending = setTimeout(() => { hostPending = null; pushHost(); }, 300);
}

/* ═══════════ game flow ═══════════ */

function clearTimer(){ clearTimeout(G.timer); G.timer = null; }

// extreme: keep a few questions (and so a few downloaded clips) in hand
function ensureQuestions(){
  const want = G.index + 1 + AHEAD;
  if(G.questions.length < want) G.questions = Q.appendQuestions(G.questions, want - G.questions.length);
}

function startCountdown(){
  clearTimer();
  G.index++;
  G.lastBoard = ranking().map(p => p.pid);
  G.lastOut = [];
  G.allWrong = false;
  if(G.mode === 'extreme') ensureQuestions();
  else if(G.index === G.questions.length - 1) Q.finalePlayed(G.questions[G.index].id);
  G.phase = 'countdown';
  G.qStart = Date.now() + RULES.countdownMs;
  pushAll();
  G.timer = setTimeout(G.mode === 'extreme' ? startListen : startQuestion, RULES.countdownMs);
}

/* Extreme: the clip plays alone for its few seconds. No titles yet — the
   grid only shows up once the music has stopped. */
function startListen(){
  clearTimer();
  const secs = stageOf(G.index).secs;
  G.phase = 'listen';
  G.qStart = Date.now();
  G.listenEnd = G.qStart + secs * 1000;
  pushAll();
  G.timer = setTimeout(startQuestion, secs * 1000);
}

function startQuestion(){
  clearTimer();
  G.phase = 'question';
  G.qStart = Date.now();
  pushAll();
  G.timer = setTimeout(endQuestion, limitMs() + RULES.graceMs);
}

function endQuestion(){
  if(G.phase !== 'question') return;
  clearTimer();
  if(G.mode === 'extreme') resolveExtreme();
  G.phase = 'reveal';
  pushAll();
}

/* Wrong answer, or no answer at all, and you are out. The one exception is
   everybody missing the same question: knocking the whole room out at once
   would end the game with no winner, so that question simply does not count
   against anyone and the round goes on. */
function resolveExtreme(){
  const alive = alivePlayers();
  const losers = alive.filter(p => { const a = p.answers[G.index]; return !a || !a.correct; });
  G.allWrong = alive.length > 0 && losers.length === alive.length;
  if(G.allWrong){
    G.lastOut = [];
    for(const p of alive) p.survived = G.index + 1;
    return;
  }
  for(const p of losers){ p.alive = false; p.outAt = G.index; p.survived = G.index; }
  for(const p of alive) if(p.alive) p.survived = G.index + 1;
  G.lastOut = losers.map(p => ({ pid: p.pid, name: p.name, survived: p.survived }));
}

function everyoneAnswered(){
  let online = 0;
  for(const p of players.values()){
    if(!p.sockets.size) continue;
    if(G.mode === 'extreme' && !p.alive) continue;   // the dead are watching, not answering
    online++;
    if(!p.answers[G.index]) return false;
  }
  return online > 0;
}

function onAnswer(p, msg){
  if(G.phase !== 'question' || msg.q !== G.index) return;
  if(G.mode === 'extreme' && !p.alive) return;
  // a retry of an answer we already have: the phone missed the confirmation, send it again
  if(p.answers[G.index]) return pushPlayer(p);
  const choice = msg.choice | 0;
  if(choice < 0 || choice > 8) return;

  const limit = limitMs();
  const serverMs = Date.now() - G.qStart;
  if(serverMs > limit + RULES.graceMs) return;

  /* The phone reports how long it took from when the options appeared on it.
     Trusted only within maxLatencyCredit of what the server saw — enough to
     refund a slow 4G link, not enough to fake a fast answer. */
  const clientMs = Number(msg.elapsed);
  let ms = Number.isFinite(clientMs)
    ? Math.min(serverMs, Math.max(serverMs - RULES.maxLatencyCredit, clientMs))
    : serverMs;
  ms = Math.max(0, ms);
  if(ms > limit) return;

  const q = G.questions[G.index];
  const correct = choice === q.answer;
  // extreme pays nothing for speed: surviving is the whole score. Time is
  // still kept, as the tiebreak between players who went out together.
  const gained = correct && G.mode !== 'extreme'
    ? Math.round(RULES.baseScore + RULES.speedScore * (1 - ms / limit)) * (isDouble(G.index) ? 2 : 1)
    : 0;
  p.answers[G.index] = { choice, ms, gained, correct };
  if(correct){ p.score += gained; p.time += ms; p.correct++; }

  pushPlayer(p);
  pushHostSoon();
  if(everyoneAnswered()){
    // a beat so the last tap registers on screen before everything flips
    clearTimer();
    G.timer = setTimeout(endQuestion, 600);
  }
}

/* The awards reveal, one entry per host click: 4th and 5th together, then
   3rd, 2nd and 1st on their own. Places nobody holds are skipped, so a
   three-player game goes straight to 3rd. host.html has the same table. */
function podiumSteps(n){
  return [[5, 4], [3], [2], [1]].map(s => s.filter(r => r <= n)).filter(s => s.length);
}

/* Extreme mode's steps. 'board' either starts the next question or, once
   there is nobody left to knock out, moves to the winner's reveal. */
function hostNextExtreme(){
  switch(G.phase){
    case 'lobby':
      if(!players.size) return;
      for(const p of players.values()) Object.assign(p, { alive: true, survived: 0, outAt: null, late: false });
      G.index = -1;
      return startCountdown();
    case 'listen':   return startQuestion();   // host cuts the clip short
    case 'question': return endQuestion();
    case 'reveal':   G.phase = 'board'; return pushAll();
    case 'board':
      if(alivePlayers().length <= 1){ G.phase = 'champion'; G.podiumStep = 0; return pushAll(); }
      return startCountdown();
    case 'champion':
      G.podiumStep++;
      if(G.podiumStep >= 1) G.phase = 'final';
      return pushAll();
  }
}

function hostNext(){
  if(G.mode === 'extreme') return hostNextExtreme();
  switch(G.phase){
    case 'lobby':
      if(!players.size) return;
      G.index = -1;
      return startCountdown();
    case 'question': return endQuestion();           // host skips the rest of the clock
    case 'reveal':  G.phase = 'board'; return pushAll();
    case 'board':
      if(G.index < G.questions.length - 1) return startCountdown();
      G.phase = 'podium'; G.podiumStep = 0; return pushAll();
    case 'podium':
      G.podiumStep++;
      if(G.podiumStep >= podiumSteps(players.size).length) G.phase = 'final';
      return pushAll();
  }
}

function resetGame(keepPlayers){
  clearTimer();
  G.phase = 'lobby';
  G.mode = RULES.mode;
  G.index = -1;
  G.podiumStep = 0;
  G.lastBoard = [];
  G.lastOut = [];
  G.allWrong = false;
  G.questions = buildForMode();
  if(keepPlayers){
    for(const p of players.values()) Object.assign(p, { score: 0, time: 0, correct: 0, answers: {},
      alive: true, survived: 0, outAt: null, late: false });
  }else{
    for(const p of players.values()){
      for(const ws of p.sockets) send(ws, { t: 'reset' });
    }
    players.clear();
  }
  pushAll();
}

/* ═══════════ names ═══════════ */

const BANNED = [
  // profanity
  '幹','靠北','靠杯','靠腰','白痴','白癡','智障','低能','腦殘','媽的','他媽','你媽','雞掰','機掰','雞巴','三小','北七',
  '屁眼','皮炎','懶叫','懶趴','屌','肏','操你','操他','傻逼','煞筆','婊','賤人','去死',
  'lp','fuck','shit','bitch','dick','cunt','pussy','cock','slut','whore','retard',
  // racist and hateful
  '黑鬼','尼哥','尼格','黑奴','支那','阿三','娘炮','人妖',
  'nigger','nigga','negro','faggot','nazi','hitler','kkk',
  // sexual
  '淫','強姦','性交','口交','打炮','約炮','做愛','奶子','陰莖','陰道','雞雞','porn','penis','vagina'
];
// ordinary words that contain a banned one
const ALLOWED = ['幹部','樹幹','能幹','幹勁','骨幹','主幹','才幹','幹練','苦幹','實幹','精幹','軀幹','幹道'];
const LEET = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's' };
function hasBanned(name){
  // ｆｕｃｋ, f.u.c.k, F u C k, 黑_鬼 and sh1t all count
  const low = name.normalize('NFKC').toLowerCase();
  const plain = low.replace(/[^\p{L}\p{N}]/gu, '');
  const leet = low.replace(/[013457@$]/g, c => LEET[c]).replace(/[^\p{L}\p{N}]/gu, '');
  return [plain, leet].some(s => {
    for(const w of ALLOWED) s = s.split(w).join('');
    return BANNED.some(w => s.includes(w));
  });
}
function nameError(raw){
  const n = String(raw || '').trim();
  if([...n].length < 1) return '請輸入暱稱';
  if([...n].length > 8) return '暱稱最多 8 個字';
  if(hasBanned(n)) return '這個暱稱會出現在大螢幕上,換一個吧';
  for(const p of players.values()) if(p.name.toLowerCase() === n.toLowerCase()) return '這個暱稱有人用了,換一個吧';
  return null;
}

/* ═══════════ sockets ═══════════ */

const wss = new WebSocketServer({ server, maxPayload: 4096 });

wss.on('connection', ws => {
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });

  ws.on('message', raw => {
    let msg;
    try{ msg = JSON.parse(raw); }catch(e){ return; }
    if(!msg || typeof msg.t !== 'string') return;

    /* ---- host ---- */
    if(msg.t === 'host'){
      if(msg.key !== HOST_KEY) return send(ws, { t: 'denied' });
      if(host && host !== ws){ send(host, { t: 'replaced' }); host.close(); }
      host = ws; ws.isHost = true;
      return pushHost();
    }
    if(ws.isHost){
      if(ws !== host) return;
      switch(msg.t){
        case 'next': return hostNext();
        case 'rules': {
          if(G.phase !== 'lobby') return;
          const wasMode = RULES.mode;
          if(msg.mode === 'classic' || msg.mode === 'extreme') RULES.mode = msg.mode;
          const count = Math.min(30, Math.max(Q.MIN_QUESTIONS, msg.questionCount | 0));
          const time = Math.min(30, Math.max(5, msg.timeLimit | 0));
          RULES.doubleLast = !!msg.doubleLast;
          if(msg.answerTime) RULES.answerTime = Math.min(20, Math.max(3, msg.answerTime | 0));
          G.mode = RULES.mode;
          /* A fresh draw only when the draw itself changed — the mode, or
             classic's count or clock. Toggling double points, or extreme's
             answer seconds, keeps the songs and their downloaded clips. */
          const redraw = wasMode !== RULES.mode ||
            (RULES.mode === 'classic' && (count !== RULES.questionCount || time !== RULES.timeLimit));
          RULES.questionCount = count; RULES.timeLimit = time;
          if(redraw) G.questions = buildForMode();
          return pushHost();
        }
        case 'finish':     // extreme: stop here and crown whoever is still standing
          if(G.mode !== 'extreme') return;
          if(G.phase === 'lobby' || G.phase === 'champion' || G.phase === 'final') return;
          clearTimer();
          G.phase = 'champion'; G.podiumStep = 0;
          return pushAll();
        case 'reroll':          // host could not load this clip
          if(G.phase !== 'lobby' && msg.index <= G.index) return;
          if(!G.questions[msg.index] || G.questions[msg.index].id !== msg.id) return;
          G.questions[msg.index] = Q.replaceQuestion(G.questions, msg.index);
          return pushHost();
        case 'kick': {
          const p = players.get(msg.pid);
          if(!p) return;
          kicked.add(p.pid);
          for(const s of p.sockets) send(s, { t: 'kicked' });
          players.delete(p.pid);
          return pushAll();
        }
        case 'restart': return resetGame(true);
        case 'reset':   return resetGame(false);
      }
      return;
    }

    /* ---- players ---- */
    if(msg.t === 'resume'){
      const p = players.get(msg.pid);
      if(!p || p.token !== msg.token){
        return send(ws, { t: kicked.has(msg.pid) ? 'kicked' : 'unknown' });
      }
      ws.player = p; p.sockets.add(ws);
      pushPlayer(p);
      return pushHostSoon();
    }
    if(msg.t === 'join'){
      if(ws.player) return;
      const err = nameError(msg.name);
      if(err) return send(ws, { t: 'joinError', msg: err });
      const p = newPlayer(String(msg.name).trim());
      // extreme: a round already running cannot take a new contestant — you
      // would be joining with a life nobody else still has. Watch this one.
      if(G.mode === 'extreme' && G.phase !== 'lobby') Object.assign(p, { alive: false, late: true });
      players.set(p.pid, p);
      ws.player = p; p.sockets.add(ws);
      send(ws, { t: 'joined', pid: p.pid, token: p.token });
      pushPlayer(p);
      return pushHostSoon();
    }
    if(msg.t === 'answer' && ws.player) return onAnswer(ws.player, msg);
    if(msg.t === 'ping') return send(ws, { t: 'pong' });
  });

  ws.on('close', () => {
    if(ws === host) host = null;
    if(ws.player){
      ws.player.sockets.delete(ws);
      pushHostSoon();
    }
  });
});

// Keeps tunnels and NATs from dropping idle phones, and reaps dead sockets.
setInterval(() => {
  for(const ws of wss.clients){
    if(!ws.alive){ ws.terminate(); continue; }
    ws.alive = false;
    try{ ws.ping(); }catch(e){}
  }
}, 15000);

server.listen(PORT, () => {
  const lan = `http://${lanAddress()}:${PORT}`;
  console.log('');
  console.log('  聖誕猜歌王 現場版');
  console.log(`  題庫 ${Q.stats.askable} 首 · 干擾選項 ${Q.stats.decoys} 首`);
  console.log('');
  console.log(`  主持人畫面   http://localhost:${PORT}/host?key=${HOST_KEY}`);
  console.log(`  玩家加入     ${PUBLIC_URL || lan}/`);
  if(!PUBLIC_URL) console.log('  (用 tunnel 對外開放時,請設定 PUBLIC_URL 或直接從 tunnel 網址開主持人畫面)');
  console.log('');
});
