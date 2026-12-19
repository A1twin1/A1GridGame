'use strict';
// Twitch login and saved player profiles.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const makeRewards = require('./rewards');

const env = process.env;
const BASE_URL = (env.BASE_URL || 'http://localhost:' + (env.PORT || 3000)).replace(/\/+$/, '');
const REDIRECT = BASE_URL + '/auth/twitch/callback';
const configured = !!(env.TWITCH_CLIENT_ID && env.TWITCH_CLIENT_SECRET);
const DATA_DIR = env.DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DATA_DIR, 'players.json');
const MONTH = 30 * 24 * 3600;
const SECRET = env.SESSION_SECRET || env.CARD_SECRET || crypto.randomBytes(32).toString('hex');
if (!env.SESSION_SECRET && !env.CARD_SECRET) console.warn('SESSION_SECRET is not set. Players are logged out on every restart.');
if (!configured) console.warn('TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET are not set, so nobody can log in.');

// A damaged file stops the server here, so it is never overwritten with an empty one.
fs.mkdirSync(DATA_DIR, { recursive: true });
const players = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : {};
function save() {
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(players));
  fs.renameSync(FILE + '.tmp', FILE);   // swap in one step so a crash can't leave half a file
}

const rewards = makeRewards({ players, save, baseUrl: BASE_URL,
  secret: crypto.createHmac('sha256', SECRET).update('eventsub').digest('hex') });

// Cookies are signed so nobody can pretend to be another player.
const mac = s => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
function seal(data, seconds) {
  const body = Buffer.from(JSON.stringify({ ...data, exp: Date.now() + seconds * 1000 })).toString('base64url');
  return body + '.' + mac(body);
}
function open(req, name) {
  const found = (req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(name + '='));
  if (!found) return null;
  const [body, sig] = found.slice(name.length + 1).split('.');
  const a = Buffer.from(sig || ''), b = Buffer.from(mac(body || ''));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const data = JSON.parse(Buffer.from(body, 'base64url'));
  return data.exp > Date.now() ? data : null;
}
const cookie = (name, value, seconds) =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${BASE_URL.startsWith('https:') ? '; Secure' : ''}`;

const current = req => {
  const s = open(req, 'gc_session');
  return s && Object.hasOwn(players, s.id) ? players[s.id] : null;
};

const redirect = (res, location, cookies = []) => { res.writeHead(302, { Location: location, 'Set-Cookie': cookies, 'Cache-Control': 'no-store' }); res.end(); };

async function twitchJson(url, options) {
  const r = await fetch(url, { ...options, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('Twitch replied ' + r.status);
  return r.json();
}

// Handles /auth/... addresses.
async function route(req, res, url) {
  if (url.pathname === '/auth/logout' && req.method === 'POST') {
    res.writeHead(204, { 'Set-Cookie': cookie('gc_session', '', 0) });
    return res.end();
  }
  if (url.pathname === '/auth/twitch') {
    if (!configured) return redirect(res, '/?login=unavailable');
    const state = crypto.randomBytes(16).toString('hex');
    const game = (url.searchParams.get('game') || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 6);
    const q = new URLSearchParams({ client_id: env.TWITCH_CLIENT_ID, redirect_uri: REDIRECT, response_type: 'code', state });
    // The channel owner visits /auth/twitch?setup=1 once, to let the game see chat and subscriptions.
    const setup = url.searchParams.get('setup') === '1';
    if (setup) q.set('scope', 'user:read:chat user:bot channel:read:subscriptions');
    return redirect(res, 'https://id.twitch.tv/oauth2/authorize?' + q, [cookie('gc_state', seal({ state, game, setup }, 600), 600)]);
  }
  if (url.pathname === '/auth/twitch/callback') {
    const saved = open(req, 'gc_state');
    const home = saved && saved.game ? '/?game=' + saved.game : '/';
    const failed = () => redirect(res, home + (home === '/' ? '?' : '&') + 'login=failed');
    const code = url.searchParams.get('code');
    if (!saved || !code || url.searchParams.get('state') !== saved.state) return failed();
    try {
      const token = await twitchJson('https://id.twitch.tv/oauth2/token', {
        method: 'POST',
        body: new URLSearchParams({ client_id: env.TWITCH_CLIENT_ID, client_secret: env.TWITCH_CLIENT_SECRET, code, grant_type: 'authorization_code', redirect_uri: REDIRECT })
      });
      const user = (await twitchJson('https://api.twitch.tv/helix/users', {
        headers: { Authorization: 'Bearer ' + token.access_token, 'Client-Id': env.TWITCH_CLIENT_ID }
      })).data[0];
      // Profiles are keyed by Twitch's user id, so a player keeps their cards after changing their name.
      const p = players[user.id] || { cards: [], started: false };
      players[user.id] = { ...p, id: user.id, name: user.display_name, avatar: user.profile_image_url };
      save();
      let next = home;
      if (saved.setup) {
        next = '/?setup=notowner';
        if (user.login.toLowerCase() === rewards.channel) {
          next = await rewards.subscribe(user.id).then(() => '/?setup=ok', e => { console.error(e.message); return '/?setup=failed'; });
        }
      }
      return redirect(res, next, [cookie('gc_session', seal({ id: user.id }, MONTH), MONTH), cookie('gc_state', '', 0)]);
    } catch (e) {
      console.error('Twitch login failed:', e.message);
      return failed();
    }
  }
  res.writeHead(404); res.end('Not found');
}

module.exports = { route, current, save, rewards, players };
