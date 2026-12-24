# 聖誕猜歌王 (Christmas Song Guesser)

A Kahoot-style live song quiz for a Christmas party: one computer hosts and
plays the music through the speakers, and everyone scans a QR code and answers
on their phones. It's built for up to about 200 people in one room.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/ablueboyy/xmas-songguesser)

425 songs can come up. A ten-question game is four Mandarin (one of them may be
Taiwanese), three Japanese, one English, one Korean, and always a Christmas
song last; the three Christmas songs take turns from game to game. (Extreme
mode has no last question, so no Christmas song.) To change the mix, edit `BLOCKS` at the top of
`lib/questions.js`. Most Christmas songs and the less famous Japanese ones are
benched with `ask: false` in `data/songs.js`; delete the flag to bring one back.

There are two modes, picked in the lobby:

- **經典模式 (classic)** — ten songs, twelve seconds each, points for speed
  (300 + up to 700), leaderboard between questions, podium at the end.
- **極限模式 (extreme)** — a survival round. The clip plays for a few seconds
  and *then* stops; only after it stops do the nine titles appear. One wrong
  answer (or no answer) and you are out. The clip gets shorter every five
  questions — **8 秒 × 5 題 → 5 秒 × 5 題 → 3 秒 無限題** — and the last
  stage runs until one player is left. What you take home is how many
  questions you survived (活了幾題).

## Running it

```
npm install          # first time only
npm start
```

The terminal prints:

```
主持人畫面   http://localhost:3000/host?key=a1b2c3
玩家加入     http://192.168.0.107:3000/
```

Open the host URL on the computer connected to the projector and speakers. The
key changes every time the server starts; to keep a fixed one, set
`HOST_KEY=xxx npm start`.

## How the game runs (經典模式)

1. **Lobby**: the big screen shows the QR code and names appear as people
   join. You can set the question count and seconds per question here, and turn on
   "最後一題雙倍" (the last question scores double; off by default).
   "音樂 10/10 首已就緒" means every clip has been downloaded. Clicking a name
   twice removes that player (for nicknames that shouldn't be on a big
   screen).
2. **Start**: each question gets a 3-second countdown, then the music plays.
   The big screen shows the nine options and how many people have answered.
   Phones show the same nine options, and faster answers score more.
3. **Time's up, or everyone has answered**: the answer is revealed, with the
   number of people who picked each option. Each phone shows its points for
   the question, total score, current rank, and the gap to the player ahead.
4. **Leaderboard**: the top 10, animated. It starts in the previous order,
   counts each score up, then slides rows to their new places; players pushed
   out of the top 10 slide off the bottom, and ▲▼ show places moved.
5. **After the last question**: the awards ceremony. Each click plays a
   drumroll, then reveals: 4th and 5th together, then 3rd, 2nd and 1st
   (1st gets confetti). The podium is laid out 4 · 2 · 1 · 3 · 5.
   Phones only show final ranks once 1st place is revealed, so nobody sees
   the result early.

Press Space, → or Enter for the next step. "再玩一局" (play again) keeps every
player and resets scores to zero.

## How the game runs (極限模式)

Pick 極限模式 in the lobby. The 題數 / 每題秒數 selectors are replaced by
作答秒數 — how long players get to pick once the music has stopped (10 seconds
by default).

1. **Countdown**, then **the clip plays alone**: the big screen is one number
   draining around a ring, and the phones show the same number. No titles
   anywhere — that's the whole point.
2. **The music stops and the grid appears** on the big screen and on every
   phone at the same moment. Speed earns nothing here; only being right does.
3. **Reveal**: the answer, how many picked each option, and how many players
   that question knocked out.
4. **存活名單 (survivors)**: the names that just went out, struck through,
   over a wall of everyone still in.
5. Repeat until one player is left, then **揭曉生還者** — a drumroll, then the
   winner with the number of questions they survived. Every phone shows its
   own 活了 N 題 and final rank.

Clip lengths are `RULES.stages` at the top of `server.js` (8 秒 × 5 題 →
5 秒 × 5 題 → 3 秒 無限題).

Two rules worth announcing before you start:

- **No answer counts as a wrong answer**, so a phone that fell asleep is out.
- **If everybody misses the same question, nobody goes out** — otherwise the
  round could end with no winner. The screen says 全員答錯 —— 這題不淘汰.

Anyone who joins after the round has started watches instead of playing, and
is in for the next one. "直接結束,現在結算" (next to the step button, press twice) ends the
round early and crowns whoever is still standing — co-champions if there is
more than one.

## Deploy to Render (players use a fixed web address)

GitHub Pages only serves static files and can't run this server, so the game
itself runs on [Render](https://render.com)'s free plan. The repo includes a
`render.yaml`.

1. Click the **Deploy to Render** button above and sign in (or choose
   **New → Blueprint** and select this repo), then press **Apply**.
2. Once it deploys you get `https://xmas-songguesser.onrender.com` (or
   similar).
3. Under **Environment** in the Render dashboard, look up `HOST_KEY`. The host
   screen is `https://<your-address>/host?key=<HOST_KEY>`.
4. Every push to `main` redeploys automatically.

Notes on the free plan:
- **It sleeps after 15 minutes with no incoming traffic.** The first visit
  wakes it, which takes about a minute. **Open the host screen 5–10 minutes
  before the event**; the host screen sends a keep-alive every minute, so the
  server stays awake while it is open.
- Tested under the same limits (0.1 CPU, 512MB) with 250 simulated players:
  every score, rank and gap was correct. Memory peaked at 65MB. CPU briefly
  hits the cap during the join rush, but no answer is lost and nobody loses
  points to server lag (the server credits up to 1s of delay).
- Game state lives in memory. A sleep, redeploy or restart clears the game
  (players have to rejoin), so **don't push new code during the event**.
- If it's unstable on the day, fall back to running it on your own computer
  (below). The code is identical.

## Network (running on your own computer)

Phones must be able to reach this computer. There are two ways:

**A. Same Wi-Fi.** It's simplest, but campus and venue Wi-Fi often block
devices from reaching each other (client isolation). Also, 200 phones on
one access point is a gamble.

**B. A tunnel.** Players can use mobile data, and you don't need to know how
the venue network is set up.

> ⚠️ **Don't use the quick tunnel (`cloudflared tunnel --url ...`) for 200
> people.** Quick tunnels allow at most 200 concurrent requests, and every
> phone's WebSocket holds one open for the whole game. Tested: 230 players
> connecting, exactly 200 got in, the other 30 got HTTP 429. With the host
> screen also connected, that's 199 players at most. It's fine for a
> rehearsal or a small group.

For 200 people, use a **named tunnel**. It has no such limit, but needs a free
Cloudflare account and a domain added to Cloudflare:

```
cloudflared tunnel login
cloudflared tunnel create songguesser
cloudflared tunnel route dns songguesser quiz.your-domain.com
cloudflared tunnel run --url http://localhost:3000 songguesser
```

Then set `PUBLIC_URL=https://quiz.your-domain.com npm start` so the QR code
points there. The host screen can stay on `http://localhost:3000/host?key=...`.

Players only exchange small messages with the server, and audio plays only on
the host computer, so traffic is very low.

## Rehearsal

```
npm run loadtest                       # 200 bots join localhost:3000
node tools/loadtest.js 50 http://192.168.0.107:3000
```

The bots answer at random. Run the whole flow from the host screen to check
the leaderboard and awards. In extreme mode random answers mean about 1 in 9
bots survives each question, so twelve bots will produce a winner in two or
three questions — enough to walk the screens, but use real people to rehearse
the later stages.

## Design notes

- **The server keeps time and scores.** Phones only receive the nine titles
  and don't learn the correct answer until the reveal. Each phone reports how
  long it took to answer, and the server accepts that figure only within 1
  second of what it measured itself. That offsets slow mobile data without
  letting anyone fake a faster time.
- **Ties**: equal scores are ranked by the total time spent on correct
  answers (faster ranks higher), so the podium never has a tie. The phone's
  "gap to the player ahead" skips anyone on the same score and shows the
  nearest higher score instead. Extreme mode ranks by questions survived,
  with the same time tiebreak between players knocked out together.
- **Extreme mode's question bank is endless.** It has no question count, so
  questions are made a few at a time as the round runs and the host only ever
  downloads the next eight clips; played clips are dropped. A song is never
  repeated while its genre still has unheard ones.
- **Disconnects and locked screens**: the phone keeps its seat in
  localStorage. Refreshing, locking the screen or losing signal and
  reconnecting returns the player to the game with their score. Refreshing the
  host screen also restores its state.
- **Audio**: the host downloads every clip in full before the game (one at a
  time) and plays them with the Web Audio API, so nothing buffers on stage. A
  clip that can't be downloaded is automatically replaced with another song of
  the same genre.
- A browser won't play sound until the page has been clicked, which is why the
  host screen starts with a "進入主持人畫面" (enter host screen) button. If
  sound is blocked, it shows "點一下恢復聲音" (click to restore sound).
- There is one game per server. State lives in memory, so restarting the
  server clears it.

## Files

```
server.js            HTTP + WebSocket, game flow, scoring
lib/questions.js     question mix and building
data/                songs.js / decoys.js / previews.js (Apple 30-second preview URLs)
public/index.html    player (phone)
public/host.html     host (projector)
public/base.css      shared visual system
public/snow.js       falling snow
public/assets/       the village and the fairy lights
tools/loadtest.js    rehearsal bots
tools/fetch-previews.js  finds preview URLs for new songs
```

To add a song, put it in `data/songs.js`, then run `npm run previews` to look up
its clip. Check any match it flags: covers and music-box versions slip in.

Based on [ntupm-songguesser-live](https://github.com/ntupm18th/ntupm-songguesser-live) (MIT).
