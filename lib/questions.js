/* Song bank + question building, server side.
 *
 * The data files in data/ are the same browser scripts the solo game ships
 * (they assign to window.*), so they are evaluated in a sandbox with a fake
 * window instead of being rewritten as modules.
 *
 * Questions are built here, not on the phones: players only ever receive the
 * nine titles, never which one is right, until the reveal.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadData(dir){
  const window = {};
  const ctx = vm.createContext({ window });
  for(const f of ['songs.js', 'decoys.js', 'previews.js']){
    vm.runInContext(fs.readFileSync(path.join(dir, f), 'utf8'), ctx, { filename: f });
  }
  return {
    songs: window.SONGS || [],
    decoys: window.DECOYS || [],
    previews: window.SONG_PREVIEWS || {}
  };
}

const DATA = loadData(path.join(__dirname, '..', 'data'));

// Only songs with a streamable preview can be asked: the host has no synth
// fallback, a placeholder melody on a 200-person PA is not a question.
const ASKABLE = DATA.songs.filter(s => s.ask !== false && DATA.previews[s.id] && DATA.previews[s.id].url);
const OPTION_POOL = DATA.songs.concat(DATA.decoys);

const OPTION_COUNT = 9;
const MAX_SAME_ARTIST = 2;
/* What a game is made of. Questions come in blocks of five, alternating
   between these two, and each block is shuffled: any ten are four Japanese,
   three Mandarin, one English and two wildcards. A list means "any of these
   genres". The Christmas genres (xmas, xmasjp, xmaszh) are benched with
   ask: false in data/songs.js; bring those back before adding a slot here. */
const WILD = ['kpop', 'tw', 'classic', 'west'];
const BLOCKS = [
  ['jp', 'jp', 'mando', 'west', WILD],
  ['jp', 'jp', 'mando', 'mando', WILD]
];
const BLOCK = 5;
const MIN_QUESTIONS = BLOCK;

const shuffle = arr => {
  const a = arr.slice();
  for(let i = a.length - 1; i > 0; i--){ const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};

// Same rules as cleanTitle in the solo game: decoys carry Apple's subtitles,
// and an unstripped subtitle gives the answer away.
function cleanTitle(t){
  const s = String(t || '')
    .replace(/\s*[（(【\[].*$/, '')
    .replace(/\s+[-–—]\s+.*$/, '')
    .trim();
  return s || String(t || '');
}
const titleKey = t => cleanTitle(t).toLowerCase();

const inSlot = (slot, genre) => [].concat(slot).includes(genre);

// The genre for the next question: a random slot its block has not used yet.
function nextGenre(questions){
  const start = questions.length - questions.length % BLOCK;
  const left = BLOCKS[(start / BLOCK) % BLOCKS.length].slice();
  for(const q of questions.slice(start)){
    let i = left.findIndex(slot => slot === q.genre);
    if(i < 0) i = left.findIndex(slot => inSlot(slot, q.genre));
    if(i >= 0) left.splice(i, 1);
  }
  return shuffle([].concat(shuffle(left)[0]))[0];
}

function buildOptions(answer){
  const options = [answer];
  const usedTitle = new Set([titleKey(answer.title)]);
  const byArtist = { [answer.artist]: 1 };
  const passes = [
    { list: OPTION_POOL.filter(o => o.genre === answer.genre), max: MAX_SAME_ARTIST },
    { list: OPTION_POOL, max: MAX_SAME_ARTIST },
    { list: OPTION_POOL, max: Infinity }
  ];
  for(const pass of passes){
    if(options.length >= OPTION_COUNT) break;
    for(const o of shuffle(pass.list)){
      if(options.length >= OPTION_COUNT) break;
      const key = titleKey(o.title);
      if(usedTitle.has(key)) continue;
      if((byArtist[o.artist] || 0) >= pass.max) continue;
      usedTitle.add(key);
      byArtist[o.artist] = (byArtist[o.artist] || 0) + 1;
      options.push(o);
    }
  }
  return shuffle(options);
}

function makeQuestion(song, avoidIndex){
  let grid = buildOptions(song);
  let idx = grid.indexOf(song);
  // never the same cell twice running
  if(idx === avoidIndex && grid.length > 1){
    const swap = (idx + 1 + Math.floor(Math.random() * (grid.length - 1))) % grid.length;
    [grid[idx], grid[swap]] = [grid[swap], grid[idx]];
    idx = swap;
  }
  const p = DATA.previews[song.id];
  return {
    id: song.id,
    title: song.title,
    artist: song.artist,
    genre: song.genre,
    url: p.url,
    offset: p.offset || 0,
    options: grid.map(o => cleanTitle(o.title)),
    answer: idx
  };
}

/* Adds n questions. Classic builds its whole game in one call; extreme mode
   has no question count (it runs until one player is left), so its questions
   are made a handful at a time and only the next few are sent to the host.

   Songs already asked never come back while their genre still has unheard
   ones; after that, anything but the recent half of the genre is fair game. */
function appendQuestions(questions, n){
  const out = questions.slice();
  for(let i = 0; i < n; i++){
    const genre = nextGenre(out);
    const bank = ASKABLE.filter(s => s.genre === genre);
    const used = out.map(q => q.id);
    let pool = bank.filter(s => !used.includes(s.id));
    if(!pool.length){
      const ids = new Set(bank.map(s => s.id));
      const recent = used.filter(id => ids.has(id)).slice(-Math.floor(bank.length / 2) || used.length);
      pool = bank.filter(s => !recent.includes(s.id));
    }
    const song = shuffle(pool.length ? pool : ASKABLE)[0];
    if(!song) break;
    out.push(makeQuestion(song, out.length ? out[out.length - 1].answer : -1));
  }
  return out;
}
const buildQuestions = count => appendQuestions([], count);

// Swap one question for a fresh song, e.g. when its preview will not load.
function replaceQuestion(questions, index){
  const used = new Set(questions.map(q => q.id));
  let fresh = ASKABLE.filter(s => !used.has(s.id));
  // a long extreme game can use up the whole bank: then anything but the
  // questions still to come will do
  if(!fresh.length){
    const soon = new Set(questions.slice(index).map(q => q.id));
    fresh = ASKABLE.filter(s => !soon.has(s.id));
  }
  // same genre if possible, so the round keeps its spread
  const sameGenre = fresh.filter(s => s.genre === questions[index].genre);
  const song = shuffle(sameGenre.length ? sameGenre : fresh)[0];
  if(!song) return questions[index];
  const prev = index > 0 ? questions[index - 1].answer : -1;
  return makeQuestion(song, prev);
}

module.exports = { buildQuestions, appendQuestions, replaceQuestion, MIN_QUESTIONS, stats: { songs: DATA.songs.length, askable: ASKABLE.length, decoys: DATA.decoys.length } };
