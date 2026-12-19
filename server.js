'use strict';
// A1 Grid Game: two-player game server. No dependencies, just Node 18+.
// Games live in memory; the server is the referee (it validates every move and keeps hands hidden).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const accounts = require('./accounts');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
// [row delta, col delta, my side, their side]
const DIRS = [[-1, 0, 'top', 'bottom'], [0, 1, 'right', 'left'], [1, 0, 'bottom', 'top'], [0, -1, 'left', 'right']];
const rooms = new Map();
const rnd = n => crypto.randomInt(n);
const other = p => (p === 'a' ? 'b' : 'a');

// name: [lowest sum, highest sum, draw chance out of 1000]. The sum is all four numbers added together.
const RARITIES = {
  common: [8, 16, 450], uncommon: [11, 19, 250], rare: [14, 22, 150],
  epic: [18, 26, 90], legendary: [21, 29, 45], mythic: [24, 32, 15]
};
// Most cards of a rarity allowed in one deck.
const DECK_LIMITS = { mythic: 1, legendary: 2 };
const withinLimits = cards => Object.entries(DECK_LIMITS).every(([r, max]) => cards.filter(c => c.rarity === r).length <= max);
function rollRarity() {
  let n = rnd(1000);
  for (const [name, r] of Object.entries(RARITIES)) if ((n -= r[2]) < 0) return name;
}
// Random numbers from 0 to 9 whose sum falls in the rarity's range.
function rollSides(rarity) {
  const [low, high] = RARITIES[rarity];
  return sidesFor(low + rnd(high - low + 1));
}
// Four random numbers from 0 to 9 that add up to exactly `total`.
function sidesFor(total) {
  let n;
  do { n = [rnd(10), rnd(10), rnd(10), rnd(10)]; } while (n[0] + n[1] + n[2] + n[3] !== total);
  return { top: n[0], right: n[1], bottom: n[2], left: n[3] };
}
function drawCard(fixed) {
  const defs = pictures().cards;
  const names = Object.keys(defs).filter(k => !/^[A-I]$/i.test(defs[k].name));   // A to I belong to classic mode
  const pool = names.length ? names : 'ABCDEFGHI'.split('');
  const rarity = fixed || rollRarity();
  const art = pool[rnd(pool.length)];
  return { id: crypto.randomBytes(9).toString('hex'), art, name: defs[art] ? defs[art].name : art, rarity, sides: rollSides(rarity) };
}
const MIN_CARDS = 5;
// A collection must always be able to fill a legal deck.
const canFillDeck = cards => cards.length - Object.entries(DECK_LIMITS)
  .reduce((extra, [r, max]) => extra + Math.max(0, cards.filter(c => c.rarity === r).length - max), 0) >= MIN_CARDS;
const MAX_CARDS = 500;   // per player, so the save file can't grow without end

// Classic mode: nine shared cards, A to I, with new random numbers every game.
const classicDeck = () => 'ABCDEFGHI'.split('').map(name => ({
  name, sides: { top: rnd(10), right: rnd(10), bottom: rnd(10), left: rnd(10) }
}));

function createRoom(mode, ai = false) {
  let code;
  do { code = Array.from({ length: 5 }, () => CODE_CHARS[rnd(CODE_CHARS.length)]).join(''); } while (rooms.has(code));
  const room = {
    code, mode, ai,   // ai: a computer plays seat b
    deck: mode === 'classic' ? classicDeck() : Array(10).fill(null),   // custom: 0-4 are player a's cards, 5-9 are player b's
    tokens: { a: crypto.randomBytes(12).toString('hex'), b: ai ? crypto.randomBytes(12).toString('hex') : null },   // the CPU's token is never shared
    ids: { a: null, b: null }, h2h: null,   // Twitch ids of the two players, and their record once the game ends
    picks: { a: null, b: null }, used: { a: [], b: [] },
    board: Array(9).fill(-1), owners: Array(9).fill(''),
    turn: null, last: -1, lastBy: '', flipped: [], rev: 0,
    clients: { a: new Set(), b: new Set() }, touched: Date.now()
  };
  rooms.set(code, room);
  return room;
}

function phase(room, me) {
  if (!room.tokens.b) return 'lobby';
  if (!room.picks[me]) return 'pick';
  if (!room.picks[other(me)]) return 'wait';
  return room.board.every(i => i >= 0) ? 'over' : 'play';
}

// What one player is allowed to see: the shared deck and board, their own hand, only a count of the other's.
function view(room, me) {
  const o = other(me);
  const side = p => (p === '' ? '' : p === me ? 'you' : 'them');
  return {
    code: room.code, mode: room.mode, vsAi: room.ai, phase: phase(room, me), rev: room.rev,
    // your own cards, plus only those of your friend's that are on the board
    deck: room.deck.map((c, i) => c && (room.mode === 'classic' || (i < 5) === (me === 'a') || room.board.includes(i)) ? { art: c.art, name: latest([c])[0].name, sides: c.sides } : null),
    myHand: (room.picks[me] || []).filter(i => !room.used[me].includes(i)).sort((x, y) => x - y),
    theirCount: room.picks[o] ? 5 - room.used[o].length : 0,
    board: room.board, owners: room.owners.map(side),
    turn: room.turn ? side(room.turn) : null,
    last: room.last, lastBy: side(room.lastBy), flipped: room.flipped,
    h2h: room.h2h && room.h2h[me]
  };
}

function push(room) {
  room.touched = Date.now();
  for (const p of ['a', 'b']) {
    const msg = 'data: ' + JSON.stringify(view(room, p)) + '\n\n';
    for (const res of room.clients[p]) res.write(msg);
  }
}

const whoami = (room, token) => (!room || !token ? null : room.tokens.a === token ? 'a' : room.tokens.b === token ? 'b' : null);

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > limit) { reject(new Error('Too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

// Saves a finished match. Only counts when both players are logged in with different Twitch accounts.
function recordResult(room) {
  const a = accounts.players[room.ids.a], b = accounts.players[room.ids.b];
  if (!a || !b || a === b) return;
  const aWon = room.owners.filter(o => o === 'a').length > 4;
  for (const [p, o, won] of [[a, b, aWon], [b, a, !aWon]]) {
    p.record = p.record || { wins: 0, losses: 0, vs: {} };
    const vs = p.record.vs[o.id] = p.record.vs[o.id] || { wins: 0, losses: 0 };
    const key = won ? 'wins' : 'losses';
    p.record[key]++; vs[key]++;
  }
  accounts.save();
  room.h2h = { a: { name: b.name, ...a.record.vs[b.id] }, b: { name: a.name, ...b.record.vs[a.id] } };
}

// What the main page shows.
function career(p) {
  const r = p.record || { wins: 0, losses: 0, vs: {} };
  const rivals = Object.entries(r.vs).map(([id, x]) => ({ name: (accounts.players[id] || {}).name || 'Unknown', wins: x.wins, losses: x.losses }))
    .sort((x, y) => (y.wins + y.losses) - (x.wins + x.losses));
  return { wins: r.wins, losses: r.losses, rivals };
}

// The computer opponent. After you lock in a deck, it gets one card for each of yours with the same rarity and
// nearly the same total of numbers (within 2 either way), so the two decks are close in power.
function buildAiDeck(room, playerCards) {
  const defs = pictures().cards;
  const pool = Object.keys(defs).filter(k => !/^[A-I]$/i.test(defs[k].name));
  if (!pool.length) pool.push(...'ABCDEFGHI'.split(''));
  playerCards.forEach((c, i) => {
    const [low, high] = RARITIES[c.rarity];
    const mine = c.sides.top + c.sides.right + c.sides.bottom + c.sides.left;
    const total = Math.min(high, Math.max(low, mine + rnd(5) - 2));
    const art = pool[rnd(pool.length)];
    room.deck[5 + i] = { art, name: defs[art] ? defs[art].name : art, sides: sidesFor(total) };
  });
  room.picks.b = [5, 6, 7, 8, 9];
}

// How many cards this placement would capture.
function wouldCapture(room, me, deckIdx, cell) {
  const card = room.deck[deckIdx], row = Math.floor(cell / 3), col = cell % 3;
  let n = 0;
  for (const [dr, dc, mine, theirs] of DIRS) {
    const r = row + dr, c = col + dc;
    if (r < 0 || r > 2 || c < 0 || c > 2) continue;
    const t = r * 3 + c;
    if (room.board[t] >= 0 && room.owners[t] !== me && card.sides[mine] > room.deck[room.board[t]].sides[theirs]) n++;
  }
  return n;
}

// It looks only at the board and its own cards, never at your hand. It likes captures, and it avoids
// leaving weak sides facing empty slots, where you could capture the card back.
function aiChoose(room) {
  const hand = room.picks.b.filter(i => !room.used.b.includes(i));
  let best = null;
  for (const idx of hand) for (let cell = 0; cell < 9; cell++) {
    if (room.board[cell] >= 0) continue;
    const row = Math.floor(cell / 3), col = cell % 3, card = room.deck[idx];
    let risk = 0;
    for (const [dr, dc, mine] of DIRS) {
      const r = row + dr, c = col + dc;
      if (r >= 0 && r <= 2 && c >= 0 && c <= 2 && room.board[r * 3 + c] < 0) risk += (9 - card.sides[mine]) / 9;
    }
    const score = 100 * wouldCapture(room, 'b', idx, cell) - 12 * risk + Math.random();
    if (!best || score > best.score) best = { idx, cell, score };
  }
  return best;
}
function aiTurn(room) {
  if (!room.ai || room.turn !== 'b' || phase(room, 'a') !== 'play') return;
  setTimeout(() => {
    if (!rooms.has(room.code) || room.turn !== 'b' || phase(room, 'a') !== 'play') return;
    const m = aiChoose(room);
    place(room, 'b', m.idx, m.cell);
    push(room);
    aiTurn(room);
  }, 1000 + rnd(700));
}

// A card captures a touching card when its number on the shared edge is higher. Ties do nothing. No chains.
function place(room, me, deckIdx, cell) {
  const card = room.deck[deckIdx];
  room.board[cell] = deckIdx;
  room.owners[cell] = me;
  room.flipped = [];
  const row = Math.floor(cell / 3), col = cell % 3;
  for (const [dr, dc, mine, theirs] of DIRS) {
    const r = row + dr, c = col + dc;
    if (r < 0 || r > 2 || c < 0 || c > 2) continue;
    const n = r * 3 + c;
    if (room.board[n] < 0 || room.owners[n] === me) continue;
    if (card.sides[mine] > room.deck[room.board[n]].sides[theirs]) { room.owners[n] = me; room.flipped.push(n); }
  }
  room.used[me].push(deckIdx);
  room.turn = other(me);
  room.last = cell; room.lastBy = me; room.rev++;
}

// Cards and pictures come only from the files in public/pictures, so only whoever deploys the game can change them.
// board.jpg is the board. Every other picture is a card. "001 Fire Dragon.png" is card number 1, named "Fire Dragon".
// The number is the card's permanent identity: change the name or picture and already-drawn copies change too.
function pictures() {
  const out = { board: '', cards: {} };
  let files = [];
  try { files = fs.readdirSync(path.join(PUBLIC, 'pictures')).sort(); } catch (e) {}
  for (const f of files) {
    const m = /^(.+)\.(jpe?g|png|webp)$/i.exec(f);
    if (!m) continue;
    // the date changes the address when a picture is replaced, so browsers don't show the old one
    const src = '/pictures/' + encodeURIComponent(f) + '?v=' + Math.floor(fs.statSync(path.join(PUBLIC, 'pictures', f)).mtimeMs);
    if (m[1].toLowerCase() === 'board') { out.board = src; continue; }
    const numbered = /^(\d+)[ ._-]+(.+)$/.exec(m[1]);
    const key = numbered ? '#' + Number(numbered[1]) : m[1];
    if (Object.hasOwn(out.cards, key)) { console.warn('Two card pictures share one number or name:', f); continue; }
    out.cards[key] = { name: numbered ? numbered[2] : m[1], src };
  }
  return out;
}

// Gives saved cards the latest name. A card whose picture was removed keeps the last name it had.
function latest(cards, defs = pictures().cards) {
  return cards.map(c => {
    if (!c) return c;
    const d = defs[c.art || c.name];
    return d ? { ...c, name: d.name } : c;
  });
}

// At startup, link cards drawn before numbering existed (matched by name), and save current names.
function syncSavedCards() {
  const defs = pictures().cards;
  for (const p of Object.values(accounts.players)) {
    for (const c of p.cards) {
      if (!c.art) c.art = Object.keys(defs).find(k => k === c.name || defs[k].name === c.name) || c.name;
      if (defs[c.art]) c.name = defs[c.art].name;
    }
  }
  accounts.save();
}

async function api(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/pictures') return json(res, 200, pictures());
  if (req.method === 'GET' && url.pathname === '/api/events') {
    const room = rooms.get((url.searchParams.get('code') || '').toUpperCase());
    const me = whoami(room, url.searchParams.get('token'));
    if (!me) return json(res, 404, { error: 'Game not found.' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\ndata: ' + JSON.stringify(view(room, me)) + '\n\n');
    room.clients[me].add(res);
    req.on('close', () => room.clients[me].delete(res));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/me') {
    const p = accounts.current(req);
    if (p && p.started && p.cards.length < MIN_CARDS) {
      while (p.cards.length < MIN_CARDS) p.cards.push(drawCard('common'));
      accounts.save();
    }
    const channel = accounts.rewards.channel;
    return json(res, 200, p ? { user: { name: p.name, avatar: p.avatar }, career: career(p), cards: latest(p.cards), started: p.started, draws: p.draws || 0, channel } : { user: null, cards: [], channel });
  }
  if (req.method !== 'POST') return json(res, 405, { error: 'Not allowed.' });
  let body;
  try { body = await readBody(req, 4096); } catch (e) { return json(res, 400, { error: 'Bad request.' }); }

    if (url.pathname === '/api/create') {
    if (rooms.size >= 200) return json(res, 503, { error: 'The server is busy. Try again in a little while.' });
    const ai = body.ai === true, mode = body.mode === 'classic' ? 'classic' : 'custom';
    if (ai && mode === 'custom' && !accounts.current(req)) return json(res, 401, { error: 'Log in with Twitch to play the CPU with your own deck.' });
    const room = createRoom(mode, ai);
    return json(res, 200, { code: room.code, token: room.tokens.a });
  }

  if (url.pathname === '/api/draw' || url.pathname === '/api/cards/delete' || url.pathname === '/api/cards/trade') {
    const p = accounts.current(req);
    if (!p) return json(res, 401, { error: 'Log in with Twitch first.' });
    if (url.pathname === '/api/cards/delete') {
      const rest = p.cards.filter(c => c.id !== body.id);
      if (rest.length < p.cards.length && !canFillDeck(rest)) return json(res, 409, { error: 'You must keep at least 5 cards that can make a deck.' });
      p.cards = rest;
      accounts.save();
      return json(res, 200, { cards: latest(p.cards) });
    }
    if (url.pathname === '/api/cards/trade') {
      const ids = new Set(Array.isArray(body.ids) ? body.ids : []);
      const given = p.cards.filter(c => ids.has(c.id));
      const tiers = Object.keys(RARITIES);
      const next = given.length ? tiers[tiers.indexOf(given[0].rarity) + 1] : null;
      if (ids.size !== 5 || given.length !== 5 || given.some(c => c.rarity !== given[0].rarity) || !next) {
        return json(res, 400, { error: 'Choose 5 cards of the same rarity, below mythic.' });
      }
      const card = drawCard(next);
      const rest = [...p.cards.filter(c => !ids.has(c.id)), card];
      if (!canFillDeck(rest)) return json(res, 409, { error: 'You must keep at least 5 cards that can make a deck.' });
      p.cards = rest;
      accounts.save();
      return json(res, 200, { card, cards: latest(p.cards) });
    }
    // A player's first draw is a free starter pack of 5 commons. Every draw after that must be earned.
    if (p.started && !(p.draws > 0)) return json(res, 403, { error: 'You have no draws left. Chat during a live stream or subscribe to earn more.' });
    if (p.cards.length >= MAX_CARDS) return json(res, 409, { error: `You have ${MAX_CARDS} cards. Delete some to draw more.` });
    const drawn = p.started ? [drawCard()] : Array.from({ length: 5 }, () => drawCard('common'));
    if (p.started) p.draws--;
    p.cards.push(...drawn); p.started = true;
    accounts.save();
    return json(res, 200, { drawn, cards: latest(p.cards), draws: p.draws || 0 });
  }

  const room = rooms.get(String(body.code || '').toUpperCase());
  if (!room) return json(res, 404, { error: 'No game found with that code.' });

  if (url.pathname === '/api/join') {
    let me = whoami(room, body.token);
    if (me) return json(res, 200, { code: room.code, token: body.token });
    if (room.tokens.b) return json(res, 409, { error: 'That game already has two players.' });
    room.tokens.b = crypto.randomBytes(12).toString('hex');
    push(room);
    return json(res, 200, { code: room.code, token: room.tokens.b });
  }

  const me = whoami(room, body.token);
  if (!me) return json(res, 403, { error: 'You are not in this game.' });

  if (url.pathname === '/api/picks') {
    if (phase(room, me) !== 'pick') return json(res, 409, { error: 'You can’t pick right now.' });
    const account = accounts.current(req);
    if (account) room.ids[me] = account.id;
    if (room.mode === 'classic') {
      const p = body.picks;
      const ok = Array.isArray(p) && p.length === 5 && new Set(p).size === 5 && p.every(i => Number.isInteger(i) && i >= 0 && i < 9);
      if (!ok) return json(res, 400, { error: 'Pick exactly 5 different cards.' });
      room.picks[me] = [...p].sort((x, y) => x - y);
      if (room.ai) {   // the CPU takes the 5 cards with the highest totals, with a little luck so it isn't always the same
        const total = i => Object.values(room.deck[i].sides).reduce((x, y) => x + y, 0) + rnd(4);
        room.picks.b = [0, 1, 2, 3, 4, 5, 6, 7, 8].sort((x, y) => total(y) - total(x)).slice(0, 5).sort((x, y) => x - y);
      }
    } else {
      const player = accounts.current(req);
      if (!player) return json(res, 401, { error: 'Log in with Twitch to use your cards.' });
      const ids = body.ids;
      const p = Array.isArray(ids) ? ids.map(id => player.cards.find(c => c.id === id)) : [];
      const ok = p.length === 5 && p.every(Boolean) && new Set(ids).size === 5;
      if (!ok) return json(res, 400, { error: 'Choose 5 different cards from your collection.' });
      if (!withinLimits(p)) return json(res, 400, { error: 'A deck can have at most 1 mythic and 2 legendary cards.' });
      const start = me === 'a' ? 0 : 5;
      p.forEach((c, i) => { room.deck[start + i] = { art: c.art, name: c.name, sides: c.sides }; });
      room.picks[me] = [0, 1, 2, 3, 4].map(i => start + i);
      if (room.ai) buildAiDeck(room, p);
    }
    if (room.picks.a && room.picks.b) room.turn = rnd(2) === 0 ? 'a' : 'b';   // coin flip
    push(room);
    aiTurn(room);   // the CPU goes first if the coin flip said so
    return json(res, 200, { ok: true });
  }

  if (url.pathname === '/api/move') {
    const { hand, cell } = body;
    if (phase(room, me) !== 'play') return json(res, 409, { error: 'The game isn’t in play.' });
    if (room.turn !== me) return json(res, 409, { error: 'It isn’t your turn.' });
    if (!Number.isInteger(cell) || cell < 0 || cell > 8 || room.board[cell] >= 0) return json(res, 400, { error: 'That slot isn’t open.' });
    if (!room.picks[me].includes(hand) || room.used[me].includes(hand)) return json(res, 400, { error: 'That card isn’t in your hand.' });
    place(room, me, hand, cell);
    if (phase(room, me) === 'over') recordResult(room);
    push(room);
    aiTurn(room);
    return json(res, 200, { ok: true });
  }

  return json(res, 404, { error: 'Not found.' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/twitch/events' && req.method === 'POST') return accounts.rewards.webhook(req, res);
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (url.pathname.startsWith('/auth/')) return await accounts.route(req, res, url);
    if (url.pathname === '/healthz') return json(res, 200, { ok: true, games: rooms.size });
    const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const file = path.normalize(path.join(PUBLIC, rel));
    if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(data);
    });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: 'Server error.' });
  }
});

// Keep connections alive through proxies, and forget games nobody has touched for 12 hours.
setInterval(() => {
  for (const [code, room] of rooms) {
    if (Date.now() - room.touched > 12 * 3600 * 1000) { rooms.delete(code); continue; }
    for (const p of ['a', 'b']) for (const res of room.clients[p]) res.write(': ping\n\n');
  }
}, 20000).unref();

syncSavedCards();
server.listen(PORT, () => console.log('A1 Grid Game running on port ' + PORT));
