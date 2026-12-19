'use strict';
// Earns players card draws from what they do in one Twitch channel, using Twitch EventSub webhooks.
const crypto = require('crypto');

const env = process.env;
const CHANNEL = (env.TWITCH_CHANNEL || '').trim().toLowerCase();
const CHAT_GAP = 60 * 60 * 1000;          // a player can earn one draw from chat this often
const SUB_GAP = 20 * 24 * 3600 * 1000;    // one draw per monthly subscription, however many notices Twitch sends

module.exports = function rewards({ players, save, secret, baseUrl }) {
  const callback = baseUrl + '/twitch/events';
  let appToken = null, live = { at: 0, value: false };

  async function getAppToken() {
    if (appToken && appToken.until > Date.now()) return appToken.value;
    const r = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST', signal: AbortSignal.timeout(10000),
      body: new URLSearchParams({ client_id: env.TWITCH_CLIENT_ID, client_secret: env.TWITCH_CLIENT_SECRET, grant_type: 'client_credentials' })
    });
    if (!r.ok) throw new Error('Twitch token request replied ' + r.status);
    const j = await r.json();
    appToken = { value: j.access_token, until: Date.now() + (j.expires_in - 60) * 1000 };
    return appToken.value;
  }
  async function helix(path, options = {}) {
    return fetch('https://api.twitch.tv/helix/' + path, {
      ...options, signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + await getAppToken(), 'Client-Id': env.TWITCH_CLIENT_ID, 'Content-Type': 'application/json' }
    });
  }

  // Run once, after the channel owner has approved the permissions.
  async function subscribe(channelId) {
    const own = { broadcaster_user_id: channelId };
    const wanted = [['channel.chat.message', { ...own, user_id: channelId }], ['channel.subscribe', own],
      ['channel.subscription.message', own], ['channel.subscription.gift', own]];
    for (const [type, condition] of wanted) {
      const r = await helix('eventsub/subscriptions', { method: 'POST',
        body: JSON.stringify({ type, version: '1', condition, transport: { method: 'webhook', callback, secret } }) });
      if (!r.ok && r.status !== 409) throw new Error(`Subscribing to ${type} failed: ${r.status} ${await r.text()}`);   // 409: already set up
    }
  }

  async function isLive(channelId) {
    if (Date.now() - live.at < 60000) return live.value;
    const r = await helix('streams?user_id=' + channelId);
    if (!r.ok) throw new Error('Stream check replied ' + r.status);
    live = { at: Date.now(), value: (await r.json()).data.length > 0 };
    return live.value;
  }

  // Players who haven't logged in yet still collect draws, saved under their Twitch id.
  const profile = id => (players[id] = players[id] || { id, cards: [], started: false });

  async function apply(messageId, type, e) {
    if (e.broadcaster_user_login.toLowerCase() !== CHANNEL) return;
    if (type === 'channel.chat.message') {
      const id = e.chatter_user_id, ready = p => Date.now() - ((p && p.lastChat) || 0) >= CHAT_GAP;
      if (id === e.broadcaster_user_id || !ready(players[id])) return;
      if (!await isLive(e.broadcaster_user_id)) return;
      const p = profile(id);
      if (!ready(p)) return;   // another message got here first
      p.lastChat = Date.now(); p.draws = (p.draws || 0) + 1;
      return save();
    }
    if (!e.user_id || e.is_anonymous) return;
    const p = profile(e.user_id);
    if ((p.seen || []).includes(messageId)) return;   // Twitch sometimes sends a notice twice
    let earned = 0;
    if (type === 'channel.subscription.gift') earned = e.total;   // one per gifted subscription
    else if (!e.is_gift && Date.now() - (p.lastSub || 0) > SUB_GAP) { earned = 1; p.lastSub = Date.now(); }
    p.draws = (p.draws || 0) + earned;
    p.seen = [...(p.seen || []), messageId].slice(-30);
    save();
  }

  // Twitch posts here. Every request must carry a signature made with our secret.
  function webhook(req, res) {
    const chunks = [];
    let size = 0;
    req.on('data', c => { size += c.length; if (size > 100000) req.destroy(); else chunks.push(c); });
    req.on('end', () => {
      try {
        const h = name => String(req.headers['twitch-eventsub-message-' + name] || '');
        const raw = Buffer.concat(chunks);
        const want = Buffer.from('sha256=' + crypto.createHmac('sha256', secret).update(h('id') + h('timestamp')).update(raw).digest('hex'));
        const got = Buffer.from(h('signature'));
        const fresh = Math.abs(Date.now() - Date.parse(h('timestamp'))) < 10 * 60 * 1000;
        if (got.length !== want.length || !crypto.timingSafeEqual(got, want) || !fresh) { res.writeHead(403); return res.end(); }
        const body = JSON.parse(raw);
        if (h('type') === 'webhook_callback_verification') {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          return res.end(body.challenge);
        }
        res.writeHead(204); res.end();
        if (h('type') === 'revocation') console.warn('Twitch stopped sending', body.subscription.type, body.subscription.status);
        else apply(h('id'), body.subscription.type, body.event).catch(e => console.error('Reward failed:', e.message));
      } catch (e) {
        console.error('Bad Twitch notice:', e.message);
        if (!res.headersSent) { res.writeHead(400); res.end(); }
      }
    });
  }

  return { webhook, subscribe, channel: CHANNEL };
};
