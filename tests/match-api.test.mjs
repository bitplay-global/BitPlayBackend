/**
 * Bit Match API end to end against an in-memory MongoDB: config and profile
 * defaults, start (level lock), end (win/loss, stars, first-clear bonus,
 * unlock, idempotent, plausibility rejections), +5 moves by ad once and by
 * Play Points (limit, no overspend), boosters (buy, stack limit, spend),
 * themes (buy, equip), and the 'Bit Match' game log.
 * Run: node tests/match-api.test.mjs
 */
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'matchtest' });
const Profile = (await import('../models/RunnerProfile.js')).default;
const MatchProfile = (await import('../models/MatchProfile.js')).default;
const Session = (await import('../models/MatchSession.js')).default;
const Log = (await import('../models/GameRewardLog.js')).default;
const PtsBonus = (await import('../models/PlayPointsBonus.js')).default;
await Promise.all([Profile.syncIndexes(), MatchProfile.syncIndexes(), Log.syncIndexes(), PtsBonus.syncIndexes()]);
const R = await import('../helpers/matchRules.js');
const { default: router } = await import('../routes/api_routes/match.js');
const app = express(); app.use(express.json());
app.use('/api/match', router);
const server = await new Promise(res => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
const base = `http://127.0.0.1:${server.address().port}`;

const quiet = () => {}; console.warn = quiet; console.error = quiet;
const log = console.log;
console.log = (...a) => { if (typeof a[0] === 'string' && /^( {2}(PASS|FAIL)|\n---|\n===)/.test(a[0])) log(...a); };

let pass = 0, fail = 0;
const check = (n, c, d = '') => c ? (pass++, console.log(`  PASS  ${n}`)) : (fail++, console.log(`  FAIL  ${n}  ${d}`));
const uid = () => new mongoose.Types.ObjectId().toString();
const post = (p, body) => request(base).post(`/api/match${p}`).send(body);
const get = p => request(base).get(`/api/match${p}`);
const pts = async u => (await Profile.findOne({ user: u }).lean())?.points || 0;
const setPts = (u, points) => Profile.updateOne({ user: u }, { $set: { points } }, { upsert: true });
const age = (id, sec) => Session.updateOne({ _id: id }, { $set: { startedAt: new Date(Date.now() - sec * 1000) } });
const start = async (u, level = 1, sec = 600) => {
  const r = await post('/start', { user_id: u, level });
  if (r.body.session_id) await age(r.body.session_id, sec);
  return r;
};
const end = (u, sid, g) => post('/end', { user_id: u, session_id: sid, offset: 0, ...g });
const win = (score, movesUsed = 15) => ({ score, movesUsed, won: true, durationMs: 90000 });
const lose = (score = 500) => ({ score, movesUsed: 20, won: false, durationMs: 90000 });

console.log('\n--- config and profile ---');
let r = await get('/config');
const c = r.body.config;
check('config', r.body.success && c.enabled && c.movesPrice === 100 && c.maxBoughtMoves === 2 && c.extraMoves === 5 && c.maxLevel === 100
  && c.themes.length === 4 && c.boosters.map(b => b.id).join() === 'hammer,shuffle', JSON.stringify(c));
const U = uid();
r = await get(`/profile/${U}`);
check('profile defaults', r.body.profile.unlocked === 0 && r.body.profile.stars.length === 0 && r.body.profile.owned.join() === 'match_theme_bitplay'
  && r.body.profile.equipped.theme === 'match_theme_bitplay' && r.body.profile.boosters.hammer === 0, JSON.stringify(r.body));

console.log('\n--- start ---');
r = await post('/start', { user_id: U, level: 2 });
check('level 2 locked before clearing 1', r.status === 403 && r.body.code === 'LEVEL_LOCKED');
r = await post('/start', { user_id: U, level: 0 });
check('level 0 rejected', r.status === 400);
r = await post('/start', { user_id: U, level: 1 });
check('level 1 starts', r.body.success && typeof r.body.seed === 'number' && r.body.level.moves === 20 && r.body.level.target === 2500, JSON.stringify(r.body));

console.log('\n--- end: win, stars, unlock, points ---');
let s = await start(U, 1);
r = await end(U, s.body.session_id, win(5100));
check('3-star first clear: 10 + 30 + 20 = 60', r.body.granted === 60 && r.body.stars === 3 && r.body.unlockedNext === true, JSON.stringify(r.body));
check('logged as Bit Match', (await Log.find({ user: U, game: 'Bit Match' }).lean()).length === 1);
r = await end(U, s.body.session_id, win(5100));
check('end is idempotent', r.body.duplicate === true && r.body.granted === 60);
r = await get(`/profile/${U}`);
check('profile: unlocked 1, stars [3]', r.body.profile.unlocked === 1 && r.body.profile.stars.join() === '3', JSON.stringify(r.body.profile));
s = await start(U, 1);
r = await end(U, s.body.session_id, win(2600));
check('replay: 1 star, no first-clear bonus, no unlock', r.body.granted === 20 && r.body.stars === 1 && r.body.unlockedNext === false, JSON.stringify(r.body));
r = await get(`/profile/${U}`);
check('best stars kept', r.body.profile.stars[0] === 3);
s = await start(U, 2);
check('level 2 open after clearing 1', s.body.success === true);
r = await end(U, s.body.session_id, lose());
check('loss: 0 points, no unlock', r.body.granted === 0 && r.body.reason === null && r.body.unlockedNext === false);
r = await post('/start', { user_id: U, level: 3 });
check('level 3 still locked after losing 2', r.status === 403);

console.log('\n--- plausibility ---');
const P = uid();
const reject = async (name, g, opts = {}) => {
  const ss = await start(P, 1, opts.sec ?? 600);
  const rr = await end(P, ss.body.session_id, g);
  check(`rejected: ${name}`, rr.body.granted === 0 && rr.body.reason && (await Session.findById(ss.body.session_id).lean()).flagged === true, JSON.stringify(rr.body));
};
await reject('win below target', win(2400));
await reject('too many moves', { ...win(2000), movesUsed: 21 });
await reject('moves too fast', { ...win(2000), durationMs: 1000 });
await reject('longer than the session', win(2000), { sec: 10 });
await reject('score too high', { score: 5_000_000, movesUsed: 10, won: true, durationMs: 90000 });
await reject('won without a move', { score: 2000, movesUsed: 0, won: true, durationMs: 90000 });
await reject('won not boolean', { score: 2000, movesUsed: 5, won: 'yes', durationMs: 90000 });
check('flagged win does not unlock', (await MatchProfile.findOne({ user: P }).lean()).unlocked === 0);

console.log('\n--- +5 moves ---');
const M = uid();
s = await start(M, 1);
let sid = s.body.session_id;
r = await post('/continue', { user_id: M, session_id: sid, method: 'ad' });
check('ad +5 moves', r.body.success && r.body.moves === 5);
r = await post('/continue', { user_id: M, session_id: sid, method: 'ad' });
check('ad once per level', r.status === 409 && r.body.code === 'CONTINUE_USED');
r = await post('/continue', { user_id: M, session_id: sid, method: 'points' });
check('paid moves without points 400, slot back', r.status === 400 && r.body.code === 'INSUFFICIENT_POINTS' && (await Session.findById(sid).lean()).boughtMoves === 0);
await setPts(M, 1000);
r = await post('/continue', { user_id: M, session_id: sid, method: 'points' });
check('paid +5 moves charges 100', r.body.success && r.body.balance === 900);
await post('/continue', { user_id: M, session_id: sid, method: 'points' });
r = await post('/continue', { user_id: M, session_id: sid, method: 'points' });
check('third paid top-up refused, no charge', r.status === 409 && r.body.code === 'NO_MOVES_LEFT' && (await pts(M)) === 800);
r = await end(M, sid, { ...win(3000), movesUsed: 35 });
check('20 + 5 ad + 10 paid = 35 moves accepted', r.body.granted > 0 && r.body.reason === null, JSON.stringify(r.body));
s = await start(M, 1);
await setPts(M, 100);
const cc = await Promise.all(Array.from({ length: 4 }, () => post('/continue', { user_id: M, session_id: s.body.session_id, method: 'points' })));
check('concurrent paid top-ups never overspend', cc.filter(z => z.status === 200).length === 1 && (await pts(M)) === 0);
r = await post('/continue', { user_id: M, session_id: s.body.session_id, method: 'free' });
check('bad method 400', r.status === 400);

{
  const ID = uid();
  const si = await start(ID, 1);
  await setPts(ID, 500);
  r = await post('/continue', { user_id: ID, session_id: si.body.session_id, method: 'points', expect: 1 });
  r = await post('/continue', { user_id: ID, session_id: si.body.session_id, method: 'points', expect: 1 });
  check('match: retried top-up not charged twice', r.body.success && r.body.duplicate === true && (await pts(ID)) === 400, JSON.stringify(r.body));
  await end(ID, si.body.session_id, lose());
  await MatchProfile.updateOne({ user: ID }, { $set: { 'boosters.hammer': 2 } });
  r = await post('/booster', { user_id: ID, session_id: si.body.session_id, booster: 'hammer' });
  check('booster on an ended level refused, not spent', r.status === 409 && (await MatchProfile.findOne({ user: ID }).lean()).boosters.hammer === 2);
  const s3 = await start(ID, 1);
  await MatchProfile.updateOne({ user: ID }, { $set: { 'boosters.shuffle': 0 } });
  r = await post('/booster', { user_id: ID, session_id: s3.body.session_id, booster: 'shuffle' });
  check('no booster: session count rolled back', r.status === 400 && (await Session.findById(s3.body.session_id).lean()).boostersUsed === 0);
}

console.log('\n--- boosters and themes ---');
const B = uid();
await start(B, 1);
r = await post('/shop/buy', { user_id: B, item: 'hammer' });
check('booster without points 400', r.status === 400 && r.body.code === 'INSUFFICIENT_POINTS');
check('failed buy leaves 0 hammers', (await MatchProfile.findOne({ user: B }).lean()).boosters.hammer === 0);
await setPts(B, 10000);
r = await post('/shop/buy', { user_id: B, item: 'hammer' });
check('buy hammer', r.body.success && r.body.balance === 9850 && r.body.boosters.hammer === 1, JSON.stringify(r.body));
await MatchProfile.updateOne({ user: B }, { $set: { 'boosters.shuffle': 20 } });
r = await post('/shop/buy', { user_id: B, item: 'shuffle' });
check('booster stack limit', r.status === 409 && r.body.code === 'MAX_STACK' && (await pts(B)) === 9850);
s = await start(B, 1);
r = await post('/booster', { user_id: B, session_id: s.body.session_id, booster: 'hammer' });
check('spend hammer', r.body.success && r.body.boosters.hammer === 0 && (await Session.findById(s.body.session_id).lean()).boostersUsed === 1);
r = await post('/booster', { user_id: B, session_id: s.body.session_id, booster: 'hammer' });
check('no hammer left 400', r.status === 400 && r.body.code === 'NO_BOOSTER');
r = await post('/booster', { user_id: B, session_id: s.body.session_id, booster: 'nuke' });
check('unknown booster 400', r.status === 400);
r = await post('/shop/buy', { user_id: B, item: 'match_theme_neon' });
check('buy theme', r.body.success && r.body.owned.includes('match_theme_neon') && r.body.balance === 3850, JSON.stringify(r.body));
r = await post('/shop/buy', { user_id: B, item: 'match_theme_neon' });
check('theme owned once', r.status === 409 && r.body.code === 'ALREADY_OWNED');
r = await post('/shop/buy', { user_id: B, item: 'match_theme_bitplay' });
check('free theme not for sale', r.status === 409);
r = await post('/equip', { user_id: B, theme: 'match_theme_neon' });
check('equip owned theme', r.body.success && r.body.equipped.theme === 'match_theme_neon');
r = await post('/equip', { user_id: B, theme: 'match_theme_gold' });
check('cannot equip unowned theme', r.status === 403);
r = await post('/equip', { user_id: B, theme: 'hammer' });
check('booster is not a theme', r.status === 400);

console.log('\n--- collect goal ---');
{
  const G = uid();
  // clear levels 1-3 so level 4 (a collect level: 16 gems of one kind) opens
  for (const lv of [1, 2, 3]) { const sl = await start(G, lv); await end(G, sl.body.session_id, win(R.levelDef(lv).target + 10)); }
  const def4 = R.levelDef(4);
  check('level 4 has a collect goal', def4.collect && def4.collect.count === 16);
  let sl = await start(G, 4);
  r = await end(G, sl.body.session_id, { ...win(def4.target + 10), collected: 10 });
  check('win without the collect goal rejected', r.body.granted === 0 && /collect/.test(r.body.reason), JSON.stringify(r.body));
  sl = await start(G, 4);
  r = await end(G, sl.body.session_id, win(def4.target + 10));
  check('win with no collected count rejected on a collect level', r.body.granted === 0 && /collect/.test(r.body.reason));
  sl = await start(G, 4);
  r = await end(G, sl.body.session_id, { ...win(def4.target + 10), collected: 99999 });
  check('impossible collected count rejected', r.body.granted === 0 && /too many gems/.test(r.body.reason));
  sl = await start(G, 4);
  r = await end(G, sl.body.session_id, { ...win(def4.target + 10), collected: 16 });
  check('win with the collect goal met accepted', r.body.granted > 0 && r.body.reason === null && r.body.unlockedNext === true, JSON.stringify(r.body));
}

console.log('\n--- leaderboard ---');
{
  // fresh users with known stars
  const A = uid(); const Bu = uid(); const Cu = uid();
  const s1 = await start(A, 1); await end(A, s1.body.session_id, win(R.levelDef(1).target * 2));   // 3 stars
  const s2 = await start(Bu, 1); await end(Bu, s2.body.session_id, win(R.levelDef(1).target));     // 1 star
  const s3 = await start(Cu, 1); await end(Cu, s3.body.session_id, win(R.levelDef(1).target * 1.5)); // 2 stars
  const s3b = await start(Cu, 1); await end(Cu, s3b.body.session_id, win(R.levelDef(1).target * 2)); // replay to 3 stars
  const pa = await MatchProfile.findOne({ user: A }).lean();
  const pc = await MatchProfile.findOne({ user: Cu }).lean();
  check('totalStars kept from the best stars per level', pa.totalStars === 3 && pc.totalStars === 3, JSON.stringify([pa.totalStars, pc.totalStars]));
  const { clear } = await import('../helpers/ttlCache.js'); clear('match:');
  r = await get(`/leaderboard?userId=${Bu}`);
  check('leaderboard sorted by stars', r.body.success && r.body.rows.length >= 3 && r.body.rows.every((x, i, a) => i === 0 || a[i - 1].stars >= x.stars), JSON.stringify(r.body.rows.slice(0, 5)));
  check('rows have rank, name, stars, level', ['rank', 'name', 'stars', 'level'].every(k => k in r.body.rows[0]));
  check('me: rank below players with more stars', r.body.me && r.body.me.stars === 1 && r.body.me.rank > 1, JSON.stringify(r.body.me));
  r = await get(`/leaderboard?userId=${uid()}`);
  check('me null for a player with no stars', r.body.me === null);
}

console.log('\n--- pure rules ---');
check('levelDef mirrors the app', JSON.stringify(R.levelDef(1)) === JSON.stringify({ level: 1, moves: 20, target: 2500, kinds: 5, collect: null })
  && R.levelDef(11).kinds === 6 && R.levelDef(5).moves === 24 && R.levelDef(4).collect.count === 16);
check('points: loss 0, 1-star 20, cap', R.matchPoints({ won: false, stars: 3 }) === 0 && R.matchPoints({ won: true, stars: 1 }) === 20
  && R.matchPoints({ won: true, stars: 3, firstClear: true }, { maxPointsPerGame: 50 }) === 50);

console.log('\n--- disabled ---');
await mongoose.connection.collection('appsettings').insertOne({ key: 'matchSettings', value: { enabled: false } });
(await import('../helpers/matchSettings.js')).clearMatchCache();
r = await post('/start', { user_id: U, level: 1 });
check('disabled: start 403', r.status === 403 && r.body.code === 'MATCH_DISABLED');

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
server.close();
await mongoose.disconnect();
await mongod.stop();
process.exit(fail ? 1 : 0);
