/**
 * Bit Chase API end to end against an in-memory MongoDB: config and profile
 * defaults, start (locked maze), end (points, cap, best bonus, maze unlock by
 * level, idempotent, every plausibility rejection), extra life once, shop
 * (insufficient, already owned, concurrent buys never overspend), equip,
 * leaderboard periods and name privacy, the shared daily Play Points budget
 * and the 'Bit Chase' game log.
 * Run: node tests/chase-api.test.mjs
 */
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'chasetest' });
const Profile = (await import('../models/RunnerProfile.js')).default;
const ChaseProfile = (await import('../models/ChaseProfile.js')).default;
const Session = (await import('../models/ChaseSession.js')).default;
const Score = (await import('../models/ChaseScore.js')).default;
const Log = (await import('../models/GameRewardLog.js')).default;
const PtsBonus = (await import('../models/PlayPointsBonus.js')).default;
await Promise.all([Profile.syncIndexes(), ChaseProfile.syncIndexes(), Score.syncIndexes(), Log.syncIndexes(), PtsBonus.syncIndexes()]);
const R = await import('../helpers/chaseRules.js');
const { isoWeek, utcDay } = await import('../helpers/runnerRules.js');
const { default: router } = await import('../routes/api_routes/chase.js');
const { default: gamesRouter } = await import('../routes/api_routes/games.js');
const app = express(); app.use(express.json());
app.use('/api/chase', router); app.use('/api/games', gamesRouter);
const server = await new Promise(res => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
const base = `http://127.0.0.1:${server.address().port}`;

const quiet = () => {}; console.warn = quiet; console.error = quiet;
const log = console.log;
console.log = (...a) => { if (typeof a[0] === 'string' && /^( {2}(PASS|FAIL)|\n---|\n===)/.test(a[0])) log(...a); };

let pass = 0, fail = 0;
const check = (n, c, d = '') => c ? (pass++, console.log(`  PASS  ${n}`)) : (fail++, console.log(`  FAIL  ${n}  ${d}`));
const uid = () => new mongoose.Types.ObjectId().toString();
const post = (p, body) => request(base).post(`/api/chase${p}`).send(body);
const get = p => request(base).get(`/api/chase${p}`);
const pts = async u => (await Profile.findOne({ user: u }).lean())?.points || 0;
const setPts = (u, points) => Profile.updateOne({ user: u }, { $set: { points } }, { upsert: true });
// The server measures elapsed time from startedAt; age the session instead of waiting.
const age = (id, sec) => Session.updateOne({ _id: id }, { $set: { startedAt: new Date(Date.now() - sec * 1000) } });
const start = async (u, maze, sec = 600) => {
  const r = await post('/start', { user_id: u, ...(maze ? { maze } : {}) });
  if (r.body.session_id) await age(r.body.session_id, sec);
  return r;
};
// A plausible game: 100 bits, 4 power cores, up to 16 bots (max score 26800 on level 1).
const game = (score, extra = {}) => ({
  score, bits: 100, powers: 4, bots: 16, levelsCleared: 0, level: 1, durationMs: 120000, livesUsed: 3, extraLife: false, ...extra,
});
const end = (u, sid, g) => post('/end', { user_id: u, session_id: sid, offset: 0, ...g });
const play = async (u, g, maze) => {
  const s = await start(u, maze);
  return { s, r: await end(u, s.body.session_id, g) };
};

console.log('\n--- config and profile ---');
let r = await get('/config');
const c = r.body.config;
check('config defaults', r.body.success && c.enabled === true && c.pointsPerScore === 100 && c.bestBonus === 20 && c.maxPointsPerGame === 150
  && Object.keys(c).sort().join() === 'baseLives,bestBonus,enabled,lifePrice,maxBoughtLives,maxPointsPerGame,mazes,pointsPerScore,skins,themes,upgrades'
  && c.baseLives === 3 && c.lifePrice === 100 && c.maxBoughtLives === 2 && c.upgrades.map(u => u.id).join() === 'chase_life_1,chase_life_2', JSON.stringify(r.body));
check('config catalog', JSON.stringify(c.mazes) === JSON.stringify([
  { id: 'grid', name: 'Grid', unlockLevel: 3, price: 0 }, { id: 'circuit', name: 'Circuit', unlockLevel: 3, price: 1000 },
  { id: 'vault', name: 'Vault', unlockLevel: 3, price: 2000 }, { id: 'orbit', name: 'Orbit', unlockLevel: 3, price: 3000 },
  { id: 'core', name: 'Core', unlockLevel: 3, price: 5000 }])
  && c.skins.map(s => `${s.id}:${s.price}`).join() === 'chase_skin_bitplay:0,chase_skin_gold:2000,chase_skin_neon:4000,chase_skin_prism:9000'
  && c.themes.map(s => `${s.id}:${s.price}`).join() === 'chase_theme_bitplay:0,chase_theme_retro:0,chase_theme_matrix:2500,chase_theme_sunset:2500', JSON.stringify(c));

const U = uid();
r = await get(`/profile/${U}`);
const p0 = r.body.profile;
const zeros = '{"grid":0,"circuit":0,"vault":0,"orbit":0,"core":0}';
check('profile defaults', r.body.success && p0.points === 0 && p0.gamesPlayed === 0
  && JSON.stringify(p0.best) === zeros && JSON.stringify(p0.bestLevel) === zeros
  && p0.owned.join() === 'chase_skin_bitplay,chase_theme_bitplay,chase_theme_retro' && p0.equipped.skin === 'chase_skin_bitplay' && p0.equipped.theme === 'chase_theme_bitplay'
  && p0.unlockedMazes.join() === 'grid', JSON.stringify(r.body));
check('wallet created on RunnerProfile', !!(await Profile.exists({ user: U })));
await setPts(U, 321);
r = await get(`/profile/${U}`);
check('points read from the shared wallet', r.body.profile.points === 321);
r = await get('/profile/not-an-id');
check('bad user id 400', r.status === 400);

console.log('\n--- start ---');
r = await post('/start', { user_id: U, maze: 'grid' });
check('start shape', r.body.success && /^[0-9a-f]{24}$/.test(r.body.session_id) && Number.isInteger(r.body.seed) && r.body.seed >= 0 && r.body.seed < 2 ** 31
  && !Number.isNaN(Date.parse(r.body.startedAt)), JSON.stringify(r.body));
r = await post('/start', { user_id: U });
let s = await Session.findById(r.body.session_id).lean();
check('maze defaults to grid', r.body.success && s.maze === 'grid');
r = await post('/start', { user_id: U, maze: 'nowhere' });
check('unknown maze 400', r.status === 400 && r.body.code === 'BAD_MAZE');
for (const m of ['circuit', 'vault', 'orbit', 'core']) {
  r = await post('/start', { user_id: U, maze: m });
  check(`locked maze ${m} 403`, r.status === 403 && r.body.code === 'MAZE_LOCKED', JSON.stringify(r.body));
}
r = await post('/start', { user_id: 'nope', maze: 'grid' });
check('start bad user 400', r.status === 400);

console.log('\n--- end: points, best bonus, cap ---');
const A = uid();
let { r: e1, s: s1 } = await play(A, game(1234)); // 12 + 20
check('first game: floor(score/100) + best bonus', e1.status === 200 && e1.body.success && e1.body.granted === 32 && e1.body.asked === 32 && e1.body.balance === 32
  && e1.body.best === 1234 && e1.body.isBest === true && e1.body.bestLevel === 1 && e1.body.reason === null && JSON.stringify(e1.body.unlocked) === '[]'
  && e1.body.streak_bonus === null, JSON.stringify(e1.body));
check('response keys', Object.keys(e1.body).sort().join() === 'asked,balance,best,bestLevel,granted,isBest,reason,streak_bonus,success,unlocked', Object.keys(e1.body).join());
let logRow = await Log.findOne({ user: A }).lean();
check('logged as game Bit Chase', logRow?.game === 'Bit Chase' && logRow.points === 32 && logRow.gh === 0 && logRow.source === 'game', JSON.stringify(logRow));
let { r: e2 } = await play(A, game(599));
check('lower score: no best bonus, floored', e2.body.granted === 5 && e2.body.isBest === false && e2.body.best === 1234 && e2.body.balance === 37, JSON.stringify(e2.body));
let { r: e3 } = await play(A, game(1234));
check('equal score is not a new best', e3.body.isBest === false && e3.body.granted === 12, JSON.stringify(e3.body));
let { r: e4 } = await play(A, game(26800)); // 268 + 20 -> 150
check('capped at 150 per game', e4.body.granted === 150 && e4.body.asked === 150 && e4.body.isBest === true && e4.body.best === 26800 && e4.body.balance === 199, JSON.stringify(e4.body));
let { r: e5 } = await play(A, game(99));
check('score under 100: 0 points, no log row', e5.body.success && e5.body.granted === 0 && e5.body.asked === 0 && e5.body.reason === null && e5.body.isBest === false && e5.body.balance === 199, JSON.stringify(e5.body));
let cp = await ChaseProfile.findOne({ user: A }).lean();
check('profile best and gamesPlayed', cp.best.grid === 26800 && cp.bestLevel.grid === 1 && cp.gamesPlayed === 5, JSON.stringify(cp));
check('one score row per plausible game', (await Score.countDocuments({ user: A })) === 5);
check('points logged per paying game', (await Log.countDocuments({ user: A, game: 'Bit Chase' })) === 4);

console.log('\n--- end: idempotent ---');
let again = await end(A, s1.body.session_id, game(26800));
check('repeat end returns the first result', again.status === 200 && again.body.granted === 32 && again.body.best === 1234 && again.body.duplicate === true, JSON.stringify(again.body));
check('no second credit or log', (await pts(A)) === 199 && (await Log.countDocuments({ user: A })) === 4, String(await pts(A)));
const B = uid();
const sb = await start(B);
const par = await Promise.all(Array.from({ length: 5 }, () => end(B, sb.body.session_id, game(1000))));
check('concurrent ends credit once', par.every(x => x.status === 200 && x.body.granted === 30) && (await pts(B)) === 30
  && (await Log.countDocuments({ user: B })) === 1, JSON.stringify(par.map(x => [x.status, x.body.granted])));
r = await end(B, uid(), game(100));
check('unknown session 404', r.status === 404 && r.body.code === 'SESSION_NOT_FOUND');
r = await post('/end', { user_id: B, session_id: 'x' });
check('bad session id 400', r.status === 400);
const other = await start(uid());
r = await end(B, other.body.session_id, game(100));
check("another user's session 404", r.status === 404);
const old = await start(B, 'grid', 2 * 3600 + 10);
r = await end(B, old.body.session_id, game(100));
check('expired session 410', r.status === 410 && r.body.code === 'SESSION_EXPIRED');

console.log('\n--- end: plausibility rejections ---');
const C = uid();
let rejects = 0;
const reject = async (name, g, sec = 600) => {
  const st = await start(C, 'grid', sec);
  const x = await end(C, st.body.session_id, g);
  const sess = await Session.findById(st.body.session_id).lean();
  rejects++;
  check(`rejected: ${name}`, x.status === 200 && x.body.success && x.body.granted === 0 && typeof x.body.reason === 'string'
    && x.body.isBest === false && x.body.unlocked.length === 0 && sess.flagged === true && sess.flagReason === x.body.reason, JSON.stringify(x.body));
  return x;
};
await reject('non-integer value', game(1000, { bits: 10.5 }));
await reject('negative value', game(1000, { bots: -1 }));
await reject('string value', game('1000'));
await reject('missing value', (({ livesUsed, ...g }) => g)(game(1000)));
await reject('extraLife not boolean', game(1000, { extraLife: 1 }));
await reject('extra life without a continue', game(1000, { extraLife: true, livesUsed: 4 }));
await reject('duration longer than session', game(1000, { durationMs: 70000 }), 60);
await reject('negative duration', game(1000, { durationMs: -1 }));
await reject('level 0', game(1000, { level: 0, levelsCleared: 0 }));
await reject('level above levelsCleared + 1', game(1000, { level: 3, levelsCleared: 1 }));
await reject('level below levelsCleared', game(1000, { level: 1, levelsCleared: 2 }));
await reject('levels cleared too fast', game(1000, { levelsCleared: 2, level: 3, durationMs: 2 * 20000 - 1 }));
await reject('bits too fast', game(1000, { bits: 91, durationMs: 10000 }));
await reject('too many bits for the levels', game(1000, { bits: 401 }));
await reject('too many power cores', game(1000, { powers: 5, bots: 0 }));
await reject('too many bots for the power cores', game(1000, { powers: 2, bots: 9 }));
await reject('too many lives used', game(1000, { livesUsed: 4 }));
await reject('score too high', game(100 * 10 + 4 * 50 + 16 * 1600 + 1));
await reject('score too high with level clears', game(100 * 10 + 8 * 50 + 32 * 1600 + 500 * 3 + 1, { powers: 8, bots: 32, levelsCleared: 2, level: 3 }));
check('accepted at the limits', R.checkChaseGame({ score: 400 * 10 + 4 * 50 + 16 * 1600, bits: 400, powers: 4, bots: 16, levelsCleared: 0, level: 1, durationMs: 400 * 110, livesUsed: 3 }, 400 * 110).ok
  && R.checkChaseGame({ score: 0, bits: 0, powers: 0, bots: 0, levelsCleared: 0, level: 1, durationMs: 0, livesUsed: 0 }, 0).ok
  && R.checkChaseGame({ score: 800 * 10 + 8 * 50 + 32 * 1600 + 500 * 3, bits: 800, powers: 8, bots: 32, levelsCleared: 2, level: 2, durationMs: 120000, livesUsed: 4, extraLife: true }, 120000, true).ok
  && R.checkChaseGame({ score: 0, bits: 0, powers: 0, bots: 0, levelsCleared: 1, level: 2, durationMs: 20000, livesUsed: 3 }, 15000).ok);
cp = await ChaseProfile.findOne({ user: C }).lean();
check('rejected games: no best, no points, no score rows, no log', cp.best.grid === 0 && cp.bestLevel.grid === 0 && (await pts(C)) === 0
  && !(await Score.exists({ user: C })) && !(await Log.exists({ user: C })) && cp.gamesPlayed === rejects, JSON.stringify(cp));
const stc = await start(C);
await end(C, stc.body.session_id, game(99999));
r = await end(C, stc.body.session_id, game(1000));
check('a rejected game cannot be re-ended as plausible', r.body.granted === 0 && r.body.duplicate === true, JSON.stringify(r.body));

console.log('\n--- maze unlocks by level ---');
const M = uid();
let x = await play(M, game(2000, { levelsCleared: 1, level: 2 }));
check('level 2 in grid: nothing unlocked', x.r.body.unlocked.length === 0 && x.r.body.bestLevel === 2, JSON.stringify(x.r.body));
x = await play(M, game(3000, { levelsCleared: 2, level: 3 }));
check('level 3 in grid unlocks circuit', JSON.stringify(x.r.body.unlocked) === '["circuit"]' && x.r.body.bestLevel === 3, JSON.stringify(x.r.body));
x = await play(M, game(100, { levelsCleared: 3, level: 4 }));
check('already unlocked is not reported again; bestLevel kept', x.r.body.unlocked.length === 0 && x.r.body.bestLevel === 4 && x.r.body.best === 3000, JSON.stringify(x.r.body));
x = await play(M, game(100, { levelsCleared: 0, level: 1 }));
check('bestLevel never goes down', x.r.body.bestLevel === 4);
r = await get(`/profile/${M}`);
check('profile lists unlocked mazes, best and bestLevel', r.body.profile.unlockedMazes.join() === 'grid,circuit' && r.body.profile.best.grid === 3000
  && r.body.profile.bestLevel.grid === 4 && r.body.profile.bestLevel.circuit === 0, JSON.stringify(r.body.profile));
r = await post('/start', { user_id: M, maze: 'vault' });
check('vault still locked', r.status === 403);
x = await play(M, game(500), 'circuit');
check('circuit playable; best is per maze (first circuit game gets the bonus)', x.s.body.success && x.r.body.isBest === true && x.r.body.granted === 25 && x.r.body.best === 500 && x.r.body.unlocked.length === 0, JSON.stringify(x.r.body));
x = await play(M, game(500, { levelsCleared: 3, level: 3 }), 'circuit');
check('game ending exactly on a level-3 clear (level == levelsCleared) unlocks vault', JSON.stringify(x.r.body.unlocked) === '["vault"]', JSON.stringify(x.r.body));
const MC = uid();
x = await play(MC, game(99999, { levelsCleared: 2, level: 3 }));
check('implausible level-3 game does not unlock', x.r.body.unlocked.length === 0 && !(await ChaseProfile.findOne({ user: MC }).lean()).unlockedMazes.includes('circuit'));

console.log('\n--- extra life (continue) ---');
const K = uid();
const sk = await start(K);
r = await post('/continue', { user_id: K, session_id: sk.body.session_id });
check('first continue ok', r.status === 200 && r.body.success === true);
r = await post('/continue', { user_id: K, session_id: sk.body.session_id });
check('second continue 409', r.status === 409 && r.body.code === 'CONTINUE_USED');
const sk2 = await start(K);
const cc = await Promise.all(Array.from({ length: 5 }, () => post('/continue', { user_id: K, session_id: sk2.body.session_id })));
check('concurrent continues: exactly one', cc.filter(z => z.status === 200).length === 1 && (await Session.findById(sk2.body.session_id).lean()).continues === 1);
r = await end(K, sk.body.session_id, game(1000, { extraLife: true, livesUsed: 4 }));
check('4 lives accepted after an extra life', r.body.granted === 30 && r.body.reason === null, JSON.stringify(r.body));
check('extraLife stored with the game', (await Session.findById(sk.body.session_id).lean()).game.extraLife === true);
r = await end(K, sk2.body.session_id, game(1000, { extraLife: true, livesUsed: 5 }));
check('5 lives rejected even with an extra life', r.body.granted === 0 && /lives/.test(r.body.reason), JSON.stringify(r.body));
const sk3 = await start(K);
await end(K, sk3.body.session_id, game(100));
r = await post('/continue', { user_id: K, session_id: sk3.body.session_id });
check('continue after end 409', r.status === 409 && r.body.code === 'SESSION_ENDED');
r = await post('/continue', { user_id: K, session_id: uid() });
check('continue unknown session 404', r.status === 404);
r = await post('/continue', { user_id: K });
check('continue without session 400', r.status === 400);

console.log('\n--- extra lives paid with Play Points ---');
const LP = uid();
const sl = await start(LP);
check('start returns 3 lives by default', sl.body.lives === 3, JSON.stringify(sl.body));
r = await post('/continue', { user_id: LP, session_id: sl.body.session_id, method: 'points' });
check('paid life without points 400, no slot taken', r.status === 400 && r.body.code === 'INSUFFICIENT_POINTS'
  && (await Session.findById(sl.body.session_id).lean()).boughtLives === 0, JSON.stringify(r.body));
await setPts(LP, 250);
r = await post('/continue', { user_id: LP, session_id: sl.body.session_id, method: 'points' });
check('paid life charges 100', r.body.success && r.body.balance === 150 && r.body.price === 100 && r.body.boughtLives === 1 && (await pts(LP)) === 150, JSON.stringify(r.body));
r = await post('/continue', { user_id: LP, session_id: sl.body.session_id, method: 'points' });
check('second paid life ok', r.body.success && r.body.balance === 50);
await setPts(LP, 1000);
r = await post('/continue', { user_id: LP, session_id: sl.body.session_id, method: 'points' });
check('third paid life refused, no charge', r.status === 409 && r.body.code === 'NO_LIVES_LEFT' && (await pts(LP)) === 1000, JSON.stringify(r.body));
r = await post('/continue', { user_id: LP, session_id: sl.body.session_id, method: 'ad' });
check('ad life still available after paid lives', r.body.success === true);
r = await end(LP, sl.body.session_id, game(1000, { extraLife: true, livesUsed: 6 }));
check('3 + 2 paid + 1 ad = 6 lives accepted', r.body.granted > 0 && r.body.reason === null, JSON.stringify(r.body));
const sl2 = await start(LP);
await post('/continue', { user_id: LP, session_id: sl2.body.session_id, method: 'points' });
r = await end(LP, sl2.body.session_id, game(1000, { livesUsed: 5 }));
check('5 lives with only 1 paid life rejected', r.body.granted === 0 && /lives/.test(r.body.reason), JSON.stringify(r.body));
const sl3 = await start(LP);
await setPts(LP, 100);
const pc = await Promise.all(Array.from({ length: 4 }, () => post('/continue', { user_id: LP, session_id: sl3.body.session_id, method: 'points' })));
check('concurrent paid lives never overspend', pc.filter(z => z.status === 200).length === 1 && (await pts(LP)) === 0
  && (await Session.findById(sl3.body.session_id).lean()).boughtLives === 1);
r = await post('/continue', { user_id: LP, session_id: sl3.body.session_id, method: 'gold' });
check('bad method 400', r.status === 400 && r.body.code === 'BAD_METHOD');

{
  const ID = uid();
  const si = await start(ID);
  await setPts(ID, 1000);
  r = await post('/continue', { user_id: ID, session_id: si.body.session_id, method: 'points', expect: 1 });
  check('expect 1: charged once', r.body.success && r.body.balance === 900 && !r.body.duplicate);
  r = await post('/continue', { user_id: ID, session_id: si.body.session_id, method: 'points', expect: 1 });
  check('retry with expect 1: answered as done, not charged again', r.body.success && r.body.duplicate === true && r.body.balance === 900 && (await pts(ID)) === 900, JSON.stringify(r.body));
  r = await post('/continue', { user_id: ID, session_id: si.body.session_id, method: 'points', expect: 2 });
  check('expect 2: second life charged', r.body.success && r.body.balance === 800 && !r.body.duplicate);
  r = await post('/continue', { user_id: ID, session_id: si.body.session_id, method: 'points', expect: 3 });
  check('expect 3 over the limit: refused, no charge', r.status === 409 && (await pts(ID)) === 800);
  const s2 = await start(ID);
  r = await post('/continue', { user_id: ID, session_id: s2.body.session_id, method: 'points', expect: 2 });
  check('expect 2 when 0 bought: refused (out of order)', r.status === 409 && (await pts(ID)) === 800);
}

console.log('\n--- life upgrades ---');
const UP = uid();
await start(UP);
await setPts(UP, 20000);
r = await post('/shop/buy', { user_id: UP, item: 'chase_life_2' });
check('second upgrade needs the first', r.status === 409 && r.body.code === 'NEEDS_PREVIOUS' && (await pts(UP)) === 20000, JSON.stringify(r.body));
r = await post('/shop/buy', { user_id: UP, item: 'chase_life_1' });
check('buy +1 life', r.body.success && r.body.balance === 17000 && r.body.lives === 4, JSON.stringify(r.body));
r = await post('/shop/buy', { user_id: UP, item: 'chase_life_1' });
check('upgrade owned once', r.status === 409 && r.body.code === 'ALREADY_OWNED');
r = await post('/shop/buy', { user_id: UP, item: 'chase_life_2' });
check('buy second +1 life', r.body.success && r.body.balance === 9000 && r.body.lives === 5, JSON.stringify(r.body));
r = await get(`/profile/${UP}`);
check('profile shows 5 lives', r.body.profile.lives === 5);
const su = await start(UP);
check('start returns 5 lives', su.body.lives === 5 && (await Session.findById(su.body.session_id).lean()).lives === 5);
r = await end(UP, su.body.session_id, game(1000, { livesUsed: 5 }));
check('5 lives accepted with upgrades', r.body.granted > 0 && r.body.reason === null, JSON.stringify(r.body));
r = await post('/equip', { user_id: UP, skin: 'chase_life_1' });
check('upgrade cannot be equipped', r.status === 400);

console.log('\n--- shop and equip ---');
const S = uid();
r = await post('/shop/buy', { user_id: S, item: 'chase_skin_gold' });
check('insufficient points 400', r.status === 400 && r.body.success === false && r.body.code === 'INSUFFICIENT_POINTS' && r.body.message === 'Not enough Play Points', JSON.stringify(r.body));
check('failed buy leaves nothing owned', !(await ChaseProfile.findOne({ user: S }).lean()).owned.includes('chase_skin_gold'));
r = await post('/shop/buy', { user_id: S, item: 'chase_skin_nope' });
check('unknown item 400', r.status === 400 && r.body.code === 'UNKNOWN_ITEM');
r = await post('/shop/buy', { user_id: S, item: 'snake_skin_neon' });
check('snake item unknown here', r.status === 400 && r.body.code === 'UNKNOWN_ITEM');
r = await post('/shop/buy', { user_id: S, item: 'maze_grid' });
check('maze_grid is not for sale (unknown)', r.status === 400);
r = await post('/shop/buy', { user_id: S, item: 'chase_skin_bitplay' });
check('free skin already owned 409', r.status === 409 && r.body.code === 'ALREADY_OWNED');
r = await post('/shop/buy', { user_id: S, item: 'chase_theme_retro' });
check('free retro theme already owned 409', r.status === 409);
await setPts(S, 5000);
r = await post('/shop/buy', { user_id: S, item: 'chase_skin_gold' });
check('buy skin', r.body.success && r.body.balance === 3000 && r.body.owned.includes('chase_skin_gold') && r.body.owned.includes('chase_theme_bitplay')
  && r.body.unlockedMazes.join() === 'grid', JSON.stringify(r.body));
r = await post('/shop/buy', { user_id: S, item: 'chase_skin_gold' });
check('already owned 409, no charge', r.status === 409 && r.body.code === 'ALREADY_OWNED' && (await pts(S)) === 3000);
r = await post('/shop/buy', { user_id: S, item: 'maze_vault' });
check('buy maze unlock (any maze, out of order)', r.body.success && r.body.balance === 1000 && r.body.unlockedMazes.join() === 'grid,vault', JSON.stringify(r.body));
r = await post('/shop/buy', { user_id: S, item: 'maze_vault' });
check('maze already unlocked 409', r.status === 409);
r = await post('/start', { user_id: S, maze: 'vault' });
check('bought maze playable', r.body.success === true);
r = await post('/shop/buy', { user_id: M, item: 'maze_circuit' });
check('maze unlocked by level cannot be bought', r.status === 409);
check('spending does not touch lifetimePoints', ((await Profile.findOne({ user: S }).lean()).lifetimePoints || 0) === 0);

const Q = uid();
await setPts(Q, 6000);
const buys = await Promise.all([
  ...Array.from({ length: 4 }, () => post('/shop/buy', { user_id: Q, item: 'chase_skin_neon' })),
  ...Array.from({ length: 3 }, () => post('/shop/buy', { user_id: Q, item: 'chase_theme_matrix' })),
  ...Array.from({ length: 3 }, () => post('/shop/buy', { user_id: Q, item: 'chase_theme_sunset' })),
  ...Array.from({ length: 3 }, () => post('/shop/buy', { user_id: Q, item: 'maze_orbit' })),
]);
const qp = await ChaseProfile.findOne({ user: Q }).lean();
const price = { chase_skin_neon: 4000, chase_theme_matrix: 2500, chase_theme_sunset: 2500 };
const spent = qp.owned.reduce((t, id) => t + price[id], 0) + (qp.unlockedMazes.includes('orbit') ? 3000 : 0);
check('concurrent buys never overspend', (await pts(Q)) >= 0 && (await pts(Q)) === 6000 - spent && spent <= 6000
  && buys.filter(b => b.status === 200).length === qp.owned.length + (qp.unlockedMazes.includes('orbit') ? 1 : 0),
`${await pts(Q)} ${spent} ${JSON.stringify(qp.owned)} ${buys.map(b => b.status).join()}`);
check('no duplicates in owned', new Set(qp.owned).size === qp.owned.length && new Set(qp.unlockedMazes).size === qp.unlockedMazes.length);

r = await post('/equip', { user_id: S, skin: 'chase_skin_gold' });
check('equip owned skin', r.body.success && r.body.equipped.skin === 'chase_skin_gold' && r.body.equipped.theme === 'chase_theme_bitplay', JSON.stringify(r.body));
r = await post('/equip', { user_id: S, theme: 'chase_theme_matrix' });
check('equip unowned theme 403', r.status === 403 && r.body.code === 'NOT_OWNED');
r = await post('/equip', { user_id: S, skin: 'chase_skin_prism', theme: 'chase_theme_retro' });
check('one unowned item refuses the whole equip', r.status === 403 && (await ChaseProfile.findOne({ user: S }).lean()).equipped.skin === 'chase_skin_gold');
r = await post('/equip', { user_id: S, skin: 'chase_theme_retro' });
check('theme id in skin slot 400', r.status === 400);
r = await post('/equip', { user_id: S, skin: 'maze_vault' });
check('maze id in skin slot 400', r.status === 400);
r = await post('/equip', { user_id: S });
check('nothing to equip 400', r.status === 400);
r = await post('/equip', { user_id: S, skin: 'chase_skin_bitplay', theme: 'chase_theme_retro' });
check('free items always equippable', r.body.success && r.body.equipped.skin === 'chase_skin_bitplay' && r.body.equipped.theme === 'chase_theme_retro');
r = await get(`/profile/${S}`);
check('profile shows owned and equipped', r.body.profile.owned.includes('chase_skin_gold') && r.body.profile.equipped.theme === 'chase_theme_retro' && r.body.profile.points === 1000
  && r.body.profile.unlockedMazes.join() === 'grid,vault', JSON.stringify(r.body.profile));

console.log('\n--- leaderboard ---');
await Score.deleteMany({});
const users = mongoose.connection.collection('users');
const L1 = uid(), L2 = uid(), L3 = uid(), L4 = uid();
await users.insertMany([
  { _id: new mongoose.Types.ObjectId(L1), name: 'Jane Doe', email: 'jane@example.com' },
  { _id: new mongoose.Types.ObjectId(L2), name: 'bob@example.com', email: 'bob@example.com' },
  { _id: new mongoose.Types.ObjectId(L3), name: 'Sachin Kumar Mishra', email: 's@example.com' },
]);
await play(L1, game(2000));
await play(L1, game(3000, { levelsCleared: 1, level: 2 }));
await play(L2, game(2500));
await play(L3, game(4000, { levelsCleared: 2, level: 3 }));
await play(L3, game(700), 'circuit');
const now = new Date();
const thisWeekEarlier = (() => { // a day earlier this ISO week, if there is one
  const d = new Date(now); d.setUTCDate(d.getUTCDate() - 1);
  return isoWeek(d) === isoWeek(now) ? utcDay(d) : null;
})();
await Score.create([
  { user: L4, name: 'Old Timer', maze: 'grid', score: 50000, level: 9, day: '2020-01-01', week: '2020-W01', at: new Date('2020-01-01') },
  { user: L2, name: 'Player x', maze: 'grid', score: 9000, level: 5, day: thisWeekEarlier || '2019-01-01', week: isoWeek(now), at: new Date(now - 1000) },
]);
r = await get(`/leaderboard?maze=grid&period=daily&userId=${L2}`);
check('daily: best per user, ranked, with level', r.body.success && r.body.rows.length === 3 && r.body.rows[0].score === 4000 && r.body.rows[0].level === 3 && r.body.rows[0].rank === 1
  && r.body.rows[1].score === 3000 && r.body.rows[1].level === 2 && r.body.rows[2].score === 2500 && r.body.me?.rank === 3 && r.body.me.score === 2500 && r.body.me.level === 1, JSON.stringify(r.body));
check('names are "First L." / Player xxxx, never email or id', r.body.rows[0].name === 'Sachin M.' && r.body.rows[1].name === 'Jane D.' && r.body.rows[2].name === `Player ${L2.slice(-4)}`
  && !/@|example/.test(JSON.stringify(r.body)) && ![L1, L2, L3].some(id => JSON.stringify(r.body).includes(id))
  && Object.keys(r.body.rows[0]).sort().join() === 'level,name,rank,score', JSON.stringify(r.body.rows));
r = await get(`/leaderboard?maze=grid&period=weekly&userId=${L2}`);
check('weekly includes earlier days of this week', r.body.rows[0].score === 9000 && r.body.rows[0].level === 5 && r.body.rows.length === 3 && r.body.me.rank === 1 && r.body.me.score === 9000, JSON.stringify(r.body));
r = await get(`/leaderboard?maze=grid&period=all&userId=${L1}`);
check('all-time', r.body.rows.map(z => z.score).join() === '50000,9000,4000,3000' && r.body.me.rank === 4 && r.body.rows[0].name === 'Old Timer', JSON.stringify(r.body));
r = await get('/leaderboard?maze=circuit&period=daily');
check('board per maze, me null without userId', r.body.rows.length === 1 && r.body.rows[0].score === 700 && r.body.me === null, JSON.stringify(r.body));
r = await get('/leaderboard?maze=core&period=weekly');
check('empty maze board', r.body.rows.length === 0);
r = await get(`/leaderboard?maze=bogus&period=bogus&userId=${L4}`);
check('defaults to grid daily; me null without a score in period', r.body.rows.length === 3 && r.body.me === null, JSON.stringify(r.body));

console.log('\n--- daily Play Points budget ---');
process.env.MAX_GAME_POINTS_PER_DAY = '100';
const D = uid();
const g1 = await request(base).post('/api/games/claim').send({ user_id: D, game: 'Lucky Dice', points: 70, offset: 0 });
x = await play(D, game(4000)); // asks 40 + 20 = 60, only 30 left
check('budget shared with other games: partial grant with reason', g1.body.granted === 70 && x.r.body.granted === 30 && x.r.body.asked === 60
  && x.r.body.reason === 'daily Play Points limit reached' && x.r.body.balance === 100, JSON.stringify(x.r.body));
x = await play(D, game(5000));
check('budget exhausted: 0 granted, best still counted', x.r.body.granted === 0 && /daily/.test(x.r.body.reason) && x.r.body.best === 5000
  && (await Score.countDocuments({ user: D })) === 2, JSON.stringify(x.r.body));
check('only granted points are logged', (await Log.find({ user: D, game: 'Bit Chase' }).lean()).map(z => z.points).join() === '30');
delete process.env.MAX_GAME_POINTS_PER_DAY;

console.log('\n--- streak bonus via recordGamePoints ---');
const T = uid();
await Log.create([{ user: T, gh: 0, points: 10, day: utcDay(new Date(Date.now() - 2 * 864e5)), game: 'Dice' }, { user: T, gh: 0, points: 10, day: utcDay(new Date(Date.now() - 864e5)), game: 'Dice' }]);
x = await play(T, game(500));
check('day-3 game streak bonus paid and included in balance', x.r.body.streak_bonus?.points > 0 && x.r.body.balance === x.r.body.granted + x.r.body.streak_bonus.points
  && (await pts(T)) === x.r.body.balance, JSON.stringify(x.r.body));

console.log('\n--- pure rules ---');
check('chasePoints floor, bonus, cap', R.chasePoints({ score: 199, isBest: false }) === 1 && R.chasePoints({ score: 199, isBest: true }) === 21
  && R.chasePoints({ score: 14000, isBest: false }) === 140 && R.chasePoints({ score: 14000, isBest: true }) === 150);
check('settings normalize', JSON.stringify(R.normalizeChaseSettings({ pointsPerScore: 0, bestBonus: -1, maxPointsPerGame: 'x', enabled: 'no' })) === JSON.stringify(R.DEFAULT_SETTINGS));

console.log('\n--- disabled ---');
await mongoose.connection.collection('appsettings').insertOne({ key: 'chaseSettings', value: { enabled: false } });
(await import('../helpers/chaseSettings.js')).clearChaseCache();
r = await post('/start', { user_id: U, maze: 'grid' });
check('disabled: start 403', r.status === 403 && r.body.code === 'CHASE_DISABLED');
r = await get('/config');
check('disabled shown in config', r.body.config.enabled === false);

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
server.close();
await mongoose.disconnect();
await mongod.stop();
process.exit(fail ? 1 : 0);
