# A1 Grid Game

Two people play each other by sharing a link. One creates a game and sends the link; the other opens it and is in.

## Run it on your computer

    node server.js

Open http://localhost:3000, click **Create a game**, and open the invite link in a second tab
(or a private window; each tab counts as its own player).

## Put it online so anyone with the link can play

The game needs a host that runs Node and keeps a process running. No database or build step, but it needs storage that survives restarts (see below).

**Render (easiest)**
1. Push this folder to a GitHub repository.
2. On render.com choose New, then Web Service, and connect the repository.
3. Runtime: Node. Build command: leave empty (or `npm install`). Start command: `node server.js`.
4. Deploy. Your site is at the `onrender.com` address shown. Share it.

Railway, Fly.io, Glitch and Replit work the same way: run `node server.js`; the port comes from the `PORT` variable.

## Twitch login setup
1. At https://dev.twitch.tv/console/apps choose **Register Your Application**. Your Twitch account needs two-factor authentication turned on.
2. Add the OAuth Redirect URL `https://YOUR-SITE/auth/twitch/callback` (for your computer: `http://localhost:3000/auth/twitch/callback`).
3. Copy the Client ID and create a Client Secret.
4. Set these environment variables on your host:

| Name | Value |
|---|---|
| `TWITCH_CLIENT_ID` | from step 3 |
| `TWITCH_CLIENT_SECRET` | from step 3, keep it private and out of GitHub |
| `BASE_URL` | your site, such as `https://my-game.onrender.com` |
| `SESSION_SECRET` | a long random value |
| `DATA_DIR` | a folder that survives restarts |

**Back up `players.json` in `DATA_DIR`. It holds everyone's cards.** Free hosting usually erases files on restart or redeploy, so attach a persistent disk (or use a host that keeps files) and point `DATA_DIR` at it. Run only one copy of the server.

### Connect your channel
1. Also set `TWITCH_CHANNEL` to your channel's login name, and 
2. The site must be on public `https`. Twitch can't reach `localhost`.
3. After deploying, visit `https://YOUR-SITE/auth/twitch?setup=1` once, logged in to Twitch as the channel owner, and approve. Do it again if you change your site address or `SESSION_SECRET` (remove the old EventSub subscriptions first).

A server that sleeps when idle will miss chat messages, so use an always-on host.

Classic mode works without logging in.

## Things to know
- Games are kept in memory. A restart or redeploy clears them, and free hosting plans that sleep when idle will drop games in progress.
- Games nobody touches for 12 hours are removed.
- Hands stay hidden: the server only sends you your own cards and a count of your friend's.
- The server checks every move, so a modified browser can't cheat.
- Two modes, chosen when creating a game. **Own decks**: each player uses 5 collected cards, with at most 1 mythic and 2 legendary. **Classic**: both pick 5 from the same nine cards, A to I, with new random numbers each game. Pictures named `A` to `I` are used only in classic mode.
- Only you can make cards, by putting pictures in `public/pictures/`. Name each one with a number and a name, such as `001 Fire Dragon.png`. `board.jpg` is the board. `.jpg`, `.jpeg`, `.png` and `.webp` work. Push and redeploy. With no card pictures, placeholder cards A to I are drawn.
- **Changing cards:** keep the number and change the name or picture, and every already-drawn copy changes too. Don't reuse a number for a different card. If you have files without numbers, add the numbers in one deploy with names unchanged, then rename later.
- A player's first draw gives 5 free common cards, once per Twitch account. Every later draw is earned:
  - 1 per hour for sending a chat message in your channel while you're live (60 minutes after their last chat draw).
  - 1 for subscribing or sharing a resub message.
  - 1 for each subscription gifted (anonymous gifts earn nothing).
- Trade in: 5 cards of one rarity become 1 random card of the next rarity (common up to legendary). Players choose the cards under "My cards".
- Players always keep at least 5 cards that can make a legal deck, so deleting and trading are blocked below that. A trade needs 9 or more cards.
- Classic vs CPU: the CPU picks the 5 cards from the nine with the highest totals (with a little randomness). No login needed.
- Play the CPU: a third way to start a game, using your own deck (login needed). After you lock in your deck, the CPU gets one card per card of yours, with the same rarity and a total of numbers within 2 of yours. The CPU picks the move that captures the most cards while avoiding weak sides facing empty slots. It never looks at your hand. Games against the CPU don't change career records.
- Career: the main page shows each logged-in player's wins and losses, overall and against each opponent. A match counts only if it's finished and both players are logged in with different accounts.
- Unused draws are saved. Draws count even if the player hasn't logged in to the game yet.
- Each draw after that picks one of your cards, rolls a rarity, then rolls four numbers from 0 to 9 whose sum fits it. Edit `RARITIES` in `server.js` to change these:

  | Rarity | Sum | Chance |
  |---|---|---|
  | Common | 8 to 16 | 45% |
  | Uncommon | 11 to 19 | 25% |
  | Rare | 14 to 22 | 15% |
  | Epic | 18 to 26 | 9% |
  | Legendary | 21 to 29 | 4.5% |
  | Mythic | 24 to 32 | 1.5% |

- Draws are unlimited.
- Players view their collection under "My cards" and can delete cards there (tap Delete, then Confirm).
- Cards are saved on the server under the player's Twitch account, up to 500 per player.
- The server holds at most 200 games at once.
- Rules: each player chooses 5 cards. A coin flip decides who starts. A placed card captures a touching card when its number
  on the shared edge is higher (ties do nothing). When the grid is full, whoever holds more cards wins.
