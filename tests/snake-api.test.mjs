/**
 * Bit Snake API end to end against an in-memory MongoDB: config and profile
 * defaults, start (locked maze), end (points, cap, best bonus, maze unlock,
 * idempotent, every plausibility rejection), continue once, shop (insufficient,
 * already owned, concurrent buys never overspend), equip, leaderboard periods
 * and name privacy, the shared daily Play Points budget and the 'Bit Snake'
 * game log.
 * Run: node tests/snake-api.test.mjs
 */
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'snaketest' });
const Profile = (await import('../models/RunnerProfile.js')).default;
const SnakeProfile = (await import('../models/SnakeProfile.js')).default;
const Session = (await import('../models/SnakeSession.js')).default;
const Score = (await import('../models/SnakeScore.js')).default;
const Log = (await import('../models/GameRewardLog.js')).default;
const PtsBonus = (await import('../models/PlayPointsBonus.js')).default;
await Promise.all([Profile.syncIndexes(), SnakeProfile.syncIndexes(), Score.syncIndexes(), Log.syncIndexes(), PtsBonus.syncIndexes()]);
const R = await import('../helpers/snakeRules.js');
const { isoWeek, utcDay } = await import('../helpers/runnerRules.js');
const { default: router } = await import('../routes/api_routes/snake.js');
const { default: gamesRouter } = await import('../routes/api_routes/games.js');
const app = express(); app.use(express.json());
app.use('/api/snake', router); app.use('/api/games', gamesRouter);
const server = await new Promise(res => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
const base = `http://127.0.0.1:${server.address().port}`;

const quiet = () => {}; console.warn = quiet; console.error = quiet;
const log = console.log;
console.log = (...a) => { if (typeof a[0] === 'string' && /^( {2}(PASS|FAIL)|\n---|\n===)/.test(a[0])) log(...a); };

let pass = 0, fail = 0;
const check = (n, c, d = '') => c ? (pass++, console.log(`  PASS  ${n}`)) : (fail++, console.log(`  FAIL  ${n}  ${d}`));
const uid = () => new mongoose.Types.ObjectId().toString();
const post = (p, body) => request(base).post(`/api/snake${p}`).send(body);
const get = p => request(base).get(`/api/snake${p}`);
const pts = async u => (await Profile.findOne({ user: u }).lean())?.points || 0;
const setPts = (u, points) => Profile.updateOne({ user: u }, { $set: { points } }, { upsert: true });
// The server measures elapsed time from startedAt; age the session instead of waiting.
const age = (id, sec) => Session.updateOne({ _id: id }, { $set: { startedAt: new Date(Date.now() - sec * 1000) } });
const start = async (u, mode = 'classic', maze, sec = 600) => {
  const r = await post('/start', { user_id: u, mode, ...(maze ? { maze } : {}) });
  if (r.body.session_id) await age(r.body.session_id, sec);
  return r;
};
// A plausible game with `food` and `bonus`, at the highest allowed speed.
const game = (food, bonus = 0, extra = {}) => {
  const speedLevel = Math.max(1, Math.min(10, 1 + Math.floor(food / 5)));
  return { score: (food + bonus * 5) * speedLevel, food, bonus, length: 3 + food + bonus * 2, durationMs: 120000, speedLevel, continued: false, ...extra };
};
const end = (u, sid, g) => post('/end', { user_id: u, session_id: sid, offset: 0, ...g });
const play = async (u, g, mode = 'classic', maze) => {
  const s = await start(u, mode, maze);
  return { s, r: await end(u, s.body.session_id, g) };
};

console.log('\n--- config and profile ---');
let r = await get('/config');
const c = r.body.config;
check('config defaults', r.body.success && c.enabled === true && c.pointsPerFood === 2 && c.bestBonus === 20 && c.maxPointsPerGame === 150
  && c.modes.join() === 'classic,maze,wrap' && c.continuePrice === 100 && c.maxBoughtContinues === 2
  && c.upgrades.map(u => u.id).join() === 'snake_free_continue', JSON.stringify(r.body));
check('config catalog', JSON.stringify(c.mazes) === JSON.stringify([
  { id: 'box', name: 'Box', unlockScore: 0, price: 0 }, { id: 'tunnels', name: 'Tunnels', unlockScore: 30, price: 800 },
  { id: 'cross', name: 'Cross', unlockScore: 40, price: 1500 }, { id: 'spiral', name: 'Spiral', unlockScore: 50, price: 2500 },
  { id: 'rooms', name: 'Rooms', unlockScore: 60, price: 4000 }])
  && c.skins.map(s => `${s.id}:${s.price}`).join() === 'snake_skin_classic:0,snake_skin_neon:1500,snake_skin_gold:4000,snake_skin_rainbow:9000'
  && c.themes.map(s => `${s.id}:${s.price}`).join() === 'snake_theme_bitplay:0,snake_theme_lcd:0,snake_theme_midnight:1000,snake_theme_sunset:2500', JSON.stringify(c));

const U = uid();
r = await get(`/profile/${U}`);
const p0 = r.body.profile;
check('profile defaults', r.body.success && p0.points === 0 && p0.gamesPlayed === 0
  && JSON.stringify(p0.best) === '{"classic":0,"wrap":0,"maze":{"box":0,"tunnels":0,"cross":0,"spiral":0,"rooms":0}}'
  && p0.owned.join() === 'snake_skin_classic,snake_theme_bitplay,snake_theme_lcd' && p0.equipped.skin === 'snake_skin_classic' && p0.equipped.theme === 'snake_theme_bitplay'
  && p0.unlockedMazes.join() === 'box', JSON.stringify(r.body));
check('wallet created on RunnerProfile', !!(await Profile.exists({ user: U })));
await setPts(U, 321);
r = await get(`/profile/${U}`);
check('points read from the shared wallet', r.body.profile.points === 321);
r = await get('/profile/not-an-id');
check('bad user id 400', r.status === 400);

console.log('\n--- start ---');
r = await post('/start', { user_id: U, mode: 'classic' });
check('start shape', r.body.success && /^[0-9a-f]{24}$/.test(r.body.session_id) && Number.isInteger(r.body.seed) && r.body.seed >= 0 && r.body.seed < 2 ** 31
  && !Number.isNaN(Date.parse(r.body.startedAt)), JSON.stringify(r.body));
r = await post('/start', { user_id: U, mode: 'snake' });
check('unknown mode 400', r.status === 400);
r = await post('/start', { user_id: U, mode: 'maze', maze: 'nowhere' });
check('unknown maze 400', r.status === 400);
r = await post('/start', { user_id: U, mode: 'maze', maze: 'tunnels' });
check('locked maze 403', r.status === 403 && r.body.code === 'MAZE_LOCKED', JSON.stringify(r.body));
r = await post('/start', { user_id: U, mode: 'maze' });
let s = await Session.findById(r.body.session_id).lean();
check('maze defaults to box', r.body.success && s.mode === 'maze' && s.maze === 'box');
r = await post('/start', { user_id: U, mode: 'wrap', maze: 'tunnels' });
s = await Session.findById(r.body.session_id).lean();
check('maze ignored outside maze mode', r.body.success && s.maze === '');

console.log('\n--- end: points, best bonus, cap ---');
const A = uid();
let { r: e1, s: s1 } = await play(A, game(10, 1)); // score 15*3 = 45; points 2*15 + 20 = 50
check('first game: points + best bonus', e1.status === 200 && e1.body.success && e1.body.granted === 50 && e1.body.balance === 50
  && e1.body.best === 45 && e1.body.isBest === true && e1.body.reason === null && JSON.stringify(e1.body.unlocked) === '[]', JSON.stringify(e1.body));
let logRow = await Log.findOne({ user: A }).lean();
check('logged as game Bit Snake', logRow?.game === 'Bit Snake' && logRow.points === 50 && logRow.gh === 0 && logRow.source === 'game', JSON.stringify(logRow));
let { r: e2 } = await play(A, game(5)); // score 10, not best -> 10 points
check('lower score: no best bonus', e2.body.granted === 10 && e2.body.isBest === false && e2.body.best === 45 && e2.body.balance === 60, JSON.stringify(e2.body));
let { r: e3 } = await play(A, game(15, 0, { score: 45 }), 'classic'); // score 45: equal, not a new best
check('equal score is not a new best', e3.body.isBest === false && e3.body.granted === 30, JSON.stringify(e3.body));
let { r: e4 } = await play(A, game(80, 10)); // 2*130 + 20 = 280 -> 150
check('capped at 150 per game', e4.body.granted === 150 && e4.body.asked === 150 && e4.body.isBest === true && e4.body.best === 1300 && e4.body.balance === 240, JSON.stringify(e4.body));
let { r: e5 } = await play(A, game(2), 'wrap');
check('best is per mode (wrap first game gets bonus)', e5.body.isBest === true && e5.body.granted === 24 && e5.body.best === 2, JSON.stringify(e5.body));
let sp = await SnakeProfile.findOne({ user: A }).lean();
check('profile bests and gamesPlayed', sp.best.classic === 1300 && sp.best.wrap === 2 && sp.gamesPlayed === 5, JSON.stringify(sp));
check('one score row per plausible game', (await Score.countDocuments({ user: A })) === 5);
check('points logged per game', (await Log.countDocuments({ user: A, game: 'Bit Snake' })) === 5);

console.log('\n--- end: idempotent ---');
let again = await end(A, s1.body.session_id, game(80, 10));
check('repeat end returns the first result', again.status === 200 && again.body.granted === 50 && again.body.best === 45 && again.body.duplicate === true, JSON.stringify(again.body));
check('no second credit or log', (await pts(A)) === 264 && (await Log.countDocuments({ user: A })) === 5, String(await pts(A)));
const B = uid();
const sb = await start(B);
const par = await Promise.all(Array.from({ length: 5 }, () => end(B, sb.body.session_id, game(10))));
check('concurrent ends credit once', par.every(x => x.status === 200 && x.body.granted === 40) && (await pts(B)) === 40
  && (await Log.countDocuments({ user: B })) === 1, JSON.stringify(par.map(x => [x.status, x.body.granted])));
r = await end(B, uid(), game(1));
check('unknown session 404', r.status === 404);
r = await post('/end', { user_id: B, session_id: 'x' });
check('bad session id 400', r.status === 400);
const other = await start(uid());
r = await end(B, other.body.session_id, game(1));
check("another user's session 404", r.status === 404);
const old = await start(B, 'classic', undefined, 2 * 3600 + 10);
r = await end(B, old.body.session_id, game(1));
check('expired session 410', r.status === 410 && r.body.code === 'SESSION_EXPIRED');

console.log('\n--- end: plausibility rejections ---');
const C = uid();
const reject = async (name, g, sec = 600, mode = 'classic') => {
  const st = await start(C, mode, undefined, sec);
  const x = await end(C, st.body.session_id, g);
  const sess = await Session.findById(st.body.session_id).lean();
  check(`rejected: ${name}`, x.status === 200 && x.body.success && x.body.granted === 0 && typeof x.body.reason === 'string'
    && x.body.isBest === false && sess.flagged === true && sess.flagReason === x.body.reason, JSON.stringify(x.body));
  return x;
};
await reject('non-integer value', game(10, 0, { food: 10.5 }));
await reject('negative value', game(10, 0, { bonus: -1 }));
await reject('string value', game(10, 0, { score: '45' }));
await reject('missing value', (({ length, ...g }) => g)(game(10)));
await reject('duration longer than session', game(10, 0, { durationMs: 70000 }), 60);
await reject('negative duration', game(10, 0, { durationMs: -1 }));
await reject('food too fast', game(10, 1, { durationMs: 11 * 140 - 1 }));
await reject('too many bonus bugs', game(6, 4)); // 4 > 6/3 + 1
await reject('snake too long', game(10, 1, { length: 3 + 10 + 2 + 2 + 1 }));
await reject('speed level above food/5', game(10, 0, { speedLevel: 4, score: 10 }));
await reject('speed level above 10', game(100, 0, { speedLevel: 11, score: 100 }));
await reject('score too high', game(10, 1, { score: 15 * 3 + 1 }));
check('accepted at the limits', R.checkSnakeGame({ score: 45, food: 10, bonus: 1, length: 3 + 10 + 2 + 2, durationMs: 11 * 140, speedLevel: 3 }, 11 * 140).ok
  && R.checkSnakeGame({ score: 0, food: 0, bonus: 0, length: 3, durationMs: 5000, speedLevel: 0 }, 0).ok);
sp = await SnakeProfile.findOne({ user: C }).lean();
check('rejected games: no best, no points, no score rows, no log', sp.best.classic === 0 && (await pts(C)) === 0
  && !(await Score.exists({ user: C })) && !(await Log.exists({ user: C })) && sp.gamesPlayed === 12, JSON.stringify(sp));

console.log('\n--- stages (6 bits or 90 s each) ---');
{
  const base = { score: 0, food: 0, bonus: 0, length: 3, durationMs: 200000, speedLevel: 3, stages: 2 };
  check('time-only stages accepted (0 bits, 200 s, 2 stages)', R.checkSnakeGame(base, 200000).ok);
  check('more stages than bits + time rejected', /too many stages/.test(R.checkSnakeGame({ ...base, stages: 3, speedLevel: 4 }, 200000).reason || ''));
  check('speed above stages + 1 rejected', /speed level/.test(R.checkSnakeGame({ ...base, speedLevel: 4 }, 200000).reason || ''));
  check('negative stages rejected', !R.checkSnakeGame({ ...base, stages: -1 }, 200000).ok);
  check('old apps without stages still accepted', R.checkSnakeGame({ score: 30, food: 10, bonus: 0, length: 13, durationMs: 120000, speedLevel: 3 }, 120000).ok);
  check('stage bonus in points', R.snakePoints({ food: 12, bonus: 0, isBest: false, stages: 2 }) === 24 + 10);
  check('stage bonus still capped', R.snakePoints({ food: 70, bonus: 0, isBest: true, stages: 11 }) === 150);
  const U = uid();
  const x = await play(U, game(12, 0, { stages: 2 }));
  check('API pays the stage bonus', x.r.body.granted === 24 + 20 + 10, JSON.stringify(x.r.body));
  const cfg = (await get('/config')).body.config;
  check('config has stage settings', cfg.stageBonus === 5 && cfg.foodPerStage === 6 && cfg.stageMs === 90000);
}
const stc = await start(C);
await end(C, stc.body.session_id, game(10, 0, { score: 999 }));
r = await end(C, stc.body.session_id, game(10));
check('a rejected game cannot be re-ended as plausible', r.body.granted === 0 && r.body.duplicate === true, JSON.stringify(r.body));

console.log('\n--- maze unlocks ---');
const M = uid();
let x = await play(M, game(10, 0, { score: 29 }), 'maze', 'box');
check('below unlockScore: nothing unlocked', x.r.body.unlocked.length === 0 && x.r.body.best === 29, JSON.stringify(x.r.body));
x = await play(M, game(10), 'maze', 'box');
check('score 30 in box unlocks tunnels', JSON.stringify(x.r.body.unlocked) === '["tunnels"]', JSON.stringify(x.r.body));
x = await play(M, game(10), 'maze', 'box');
check('already unlocked is not reported again', x.r.body.unlocked.length === 0);
r = await get(`/profile/${M}`);
check('profile lists unlocked mazes and maze best', r.body.profile.unlockedMazes.join() === 'box,tunnels' && r.body.profile.best.maze.box === 30, JSON.stringify(r.body.profile));
r = await post('/start', { user_id: M, mode: 'maze', maze: 'cross' });
check('cross still locked', r.status === 403);
x = await play(M, game(13, 0, { score: 39 }), 'maze', 'tunnels');
check('tunnels playable, 39 does not unlock cross', x.s.body.success && x.r.body.unlocked.length === 0);
x = await play(M, game(14, 0, { score: 40 }), 'maze', 'tunnels');
check('40 in tunnels unlocks cross', JSON.stringify(x.r.body.unlocked) === '["cross"]');
x = await play(M, game(60, 0, { score: 60, speedLevel: 1 }), 'classic');
check('classic score never unlocks a maze', x.r.body.unlocked.length === 0);
const MC = uid();
x = await play(MC, game(10, 0, { score: 999 }), 'maze', 'box');
check('implausible maze game does not unlock', x.r.body.unlocked.length === 0 && !(await SnakeProfile.findOne({ user: MC }).lean()).unlockedMazes.includes('tunnels'));

console.log('\n--- continue ---');
const K = uid();
const sk = await start(K);
r = await post('/continue', { user_id: K, session_id: sk.body.session_id });
check('first continue ok', r.status === 200 && r.body.success === true);
r = await post('/continue', { user_id: K, session_id: sk.body.session_id });
check('second continue 409', r.status === 409 && r.body.code === 'CONTINUE_USED');
const sk2 = await start(K);
const cc = await Promise.all(Array.from({ length: 5 }, () => post('/continue', { user_id: K, session_id: sk2.body.session_id })));
check('concurrent continues: exactly one', cc.filter(z => z.status === 200).length === 1 && (await Session.findById(sk2.body.session_id).lean()).continues === 1);
await end(K, sk.body.session_id, game(3, 0, { continued: true }));
check('continued flag stored with the game', (await Session.findById(sk.body.session_id).lean()).game.continued === true);
const sk3 = await start(K);
await end(K, sk3.body.session_id, game(1));
r = await post('/continue', { user_id: K, session_id: sk3.body.session_id });
check('continue after end 409', r.status === 409 && r.body.code === 'SESSION_ENDED');
r = await post('/continue', { user_id: K, session_id: uid() });
check('continue unknown session 404', r.status === 404);

console.log('\n--- continues paid with Play Points, free-continue upgrade ---');
const KP = uid();
const sp1 = await start(KP);
r = await post('/continue', { user_id: KP, session_id: sp1.body.session_id, method: 'points' });
check('paid continue without points 400, no slot taken', r.status === 400 && r.body.code === 'INSUFFICIENT_POINTS'
  && (await Session.findById(sp1.body.session_id).lean()).boughtContinues === 0, JSON.stringify(r.body));
await setPts(KP, 250);
r = await post('/continue', { user_id: KP, session_id: sp1.body.session_id, method: 'points' });
check('paid continue charges 100', r.body.success && r.body.balance === 150 && r.body.price === 100 && (await pts(KP)) === 150, JSON.stringify(r.body));
r = await post('/continue', { user_id: KP, session_id: sp1.body.session_id, method: 'points' });
check('second paid continue ok', r.body.success && r.body.balance === 50);
await setPts(KP, 1000);
r = await post('/continue', { user_id: KP, session_id: sp1.body.session_id, method: 'points' });
check('third paid continue refused, no charge', r.status === 409 && r.body.code === 'NO_CONTINUES_LEFT' && (await pts(KP)) === 1000);
r = await post('/continue', { user_id: KP, session_id: sp1.body.session_id, method: 'ad' });
check('ad continue still available', r.body.success === true);
r = await post('/continue', { user_id: KP, session_id: sp1.body.session_id, method: 'free' });
check('free continue needs the upgrade', r.status === 403 && r.body.code === 'NOT_OWNED');
r = await post('/shop/buy', { user_id: KP, item: 'snake_free_continue' });
check('upgrade needs 5000 points', r.status === 400 && r.body.code === 'INSUFFICIENT_POINTS');
await setPts(KP, 6000);
r = await post('/shop/buy', { user_id: KP, item: 'snake_free_continue' });
check('buy free-continue upgrade', r.body.success && r.body.balance === 1000 && r.body.freeContinue === true, JSON.stringify(r.body));
r = await get(`/profile/${KP}`);
check('profile shows freeContinue', r.body.profile.freeContinue === true);
r = await post('/continue', { user_id: KP, session_id: sp1.body.session_id, method: 'free' });
check('free continue ok, no charge', r.body.success && (await pts(KP)) === 1000);
r = await post('/continue', { user_id: KP, session_id: sp1.body.session_id, method: 'free' });
check('free continue once per game', r.status === 409 && r.body.code === 'CONTINUE_USED');
const sp2 = await start(KP);
r = await post('/continue', { user_id: KP, session_id: sp2.body.session_id, method: 'free' });
check('free continue again next game', r.body.success === true);
r = await post('/continue', { user_id: KP, session_id: sp2.body.session_id, method: 'nope' });
check('bad method 400', r.status === 400 && r.body.code === 'BAD_METHOD');
r = await post('/equip', { user_id: KP, skin: 'snake_free_continue' });
check('upgrade cannot be equipped', r.status === 400);

console.log('\n--- shop and equip ---');
const S = uid();
r = await post('/shop/buy', { user_id: S, item: 'snake_skin_neon' });
check('insufficient points 400', r.status === 400 && r.body.success === false && r.body.message === 'Not enough Play Points', JSON.stringify(r.body));
check('failed buy leaves nothing owned', !(await SnakeProfile.findOne({ user: S }).lean()).owned.includes('snake_skin_neon'));
r = await post('/shop/buy', { user_id: S, item: 'snake_skin_nope' });
check('unknown item 400', r.status === 400 && r.body.code === 'UNKNOWN_ITEM');
r = await post('/shop/buy', { user_id: S, item: 'maze_box' });
check('maze_box is not for sale (unknown)', r.status === 400);
r = await post('/shop/buy', { user_id: S, item: 'snake_skin_classic' });
check('free item already owned 409', r.status === 409);
r = await post('/shop/buy', { user_id: S, item: 'snake_theme_bitplay' });
check('free BitPlay theme already owned 409', r.status === 409);
await setPts(S, 3000);
r = await post('/shop/buy', { user_id: S, item: 'snake_skin_neon' });
check('buy skin', r.body.success && r.body.balance === 1500 && r.body.owned.includes('snake_skin_neon') && r.body.owned.includes('snake_theme_bitplay') && r.body.owned.includes('snake_theme_lcd')
  && r.body.unlockedMazes.join() === 'box', JSON.stringify(r.body));
r = await post('/shop/buy', { user_id: S, item: 'snake_skin_neon' });
check('already owned 409, no charge', r.status === 409 && (await pts(S)) === 1500);
r = await post('/shop/buy', { user_id: S, item: 'maze_tunnels' });
check('buy maze unlock', r.body.success && r.body.balance === 700 && r.body.unlockedMazes.join() === 'box,tunnels', JSON.stringify(r.body));
r = await post('/shop/buy', { user_id: S, item: 'maze_tunnels' });
check('maze already unlocked 409', r.status === 409);
r = await post('/start', { user_id: S, mode: 'maze', maze: 'tunnels' });
check('bought maze playable', r.body.success === true);
r = await post('/shop/buy', { user_id: M, item: 'maze_tunnels' });
check('maze unlocked by score cannot be bought', r.status === 409);
const lifetime = (await Profile.findOne({ user: S }).lean()).lifetimePoints || 0;
check('spending does not touch lifetimePoints', lifetime === 0);

const Q = uid();
await setPts(Q, 2600);
const buys = await Promise.all([
  ...Array.from({ length: 4 }, () => post('/shop/buy', { user_id: Q, item: 'snake_skin_neon' })),
  ...Array.from({ length: 3 }, () => post('/shop/buy', { user_id: Q, item: 'snake_theme_midnight' })),
  ...Array.from({ length: 3 }, () => post('/shop/buy', { user_id: Q, item: 'snake_theme_sunset' })),
  ...Array.from({ length: 3 }, () => post('/shop/buy', { user_id: Q, item: 'maze_spiral' })),
]);
const qp = await SnakeProfile.findOne({ user: Q }).lean();
const price = { snake_skin_neon: 1500, snake_theme_midnight: 1000, snake_theme_sunset: 2500, maze_spiral: 2500 };
const spent = qp.owned.reduce((t, id) => t + price[id], 0) + (qp.unlockedMazes.includes('spiral') ? 2500 : 0);
check('concurrent buys never overspend', (await pts(Q)) >= 0 && (await pts(Q)) === 2600 - spent && spent <= 2600
  && buys.filter(b => b.status === 200).length === qp.owned.length + (qp.unlockedMazes.includes('spiral') ? 1 : 0),
`${await pts(Q)} ${spent} ${JSON.stringify(qp.owned)} ${buys.map(b => b.status).join()}`);
check('no duplicates in owned', new Set(qp.owned).size === qp.owned.length);

r = await post('/equip', { user_id: S, skin: 'snake_skin_neon' });
check('equip owned skin', r.body.success && r.body.equipped.skin === 'snake_skin_neon' && r.body.equipped.theme === 'snake_theme_bitplay', JSON.stringify(r.body));
r = await post('/equip', { user_id: S, theme: 'snake_theme_midnight' });
check('equip unowned theme 403', r.status === 403);
r = await post('/equip', { user_id: S, skin: 'snake_skin_gold', theme: 'snake_theme_lcd' });
check('one unowned item refuses the whole equip', r.status === 403 && (await SnakeProfile.findOne({ user: S }).lean()).equipped.skin === 'snake_skin_neon');
r = await post('/equip', { user_id: S, skin: 'snake_theme_lcd' });
check('theme id in skin slot 400', r.status === 400);
r = await post('/equip', { user_id: S });
check('nothing to equip 400', r.status === 400);
r = await post('/equip', { user_id: S, skin: 'snake_skin_classic', theme: 'snake_theme_lcd' });
check('free items always equippable', r.body.success && r.body.equipped.skin === 'snake_skin_classic' && r.body.equipped.theme === 'snake_theme_lcd');
r = await post('/equip', { user_id: S, theme: 'snake_theme_bitplay' });
check('free BitPlay theme equippable', r.body.success && r.body.equipped.theme === 'snake_theme_bitplay', JSON.stringify(r.body));
r = await get(`/profile/${S}`);
check('profile shows owned and equipped', r.body.profile.owned.includes('snake_skin_neon') && r.body.profile.equipped.skin === 'snake_skin_classic' && r.body.profile.points === 700);

console.log('\n--- leaderboard ---');
await Score.deleteMany({});
const users = mongoose.connection.collection('users');
const L1 = uid(), L2 = uid(), L3 = uid(), L4 = uid();
await users.insertMany([
  { _id: new mongoose.Types.ObjectId(L1), name: 'Jane Doe', email: 'jane@example.com' },
  { _id: new mongoose.Types.ObjectId(L2), name: 'bob@example.com', email: 'bob@example.com' },
  { _id: new mongoose.Types.ObjectId(L3), name: 'Sachin Kumar Mishra', email: 's@example.com' },
]);
await play(L1, game(10, 0, { score: 20, speedLevel: 2 }));
await play(L1, game(10, 0, { score: 30, speedLevel: 3 }));
await play(L2, game(10, 0, { score: 25, speedLevel: 3 }));
await play(L3, game(5, 0, { score: 7, speedLevel: 2 }), 'wrap');
await play(L3, game(14, 0, { score: 40 }), 'maze', 'box');
const now = new Date();
const thisWeekEarlier = (() => { // a day earlier this ISO week, if there is one
  const d = new Date(now); d.setUTCDate(d.getUTCDate() - 1);
  return isoWeek(d) === isoWeek(now) ? utcDay(d) : null;
})();
await Score.create([
  { user: L4, name: 'Old Timer', mode: 'classic', maze: '', score: 500, day: '2020-01-01', week: '2020-W01', at: new Date('2020-01-01') },
  { user: L2, name: 'Player x', mode: 'classic', maze: '', score: 90, day: thisWeekEarlier || '2019-01-01', week: isoWeek(now), at: new Date(now - 1000) },
]);
r = await get(`/leaderboard?mode=classic&period=daily&userId=${L2}`);
check('daily: best per user, ranked', r.body.success && r.body.rows.length === 2 && r.body.rows[0].score === 30 && r.body.rows[0].rank === 1
  && r.body.rows[1].score === 25 && r.body.me?.rank === 2 && r.body.me.score === 25, JSON.stringify(r.body));
check('names are "First L." / Player xxxx, never email or id', r.body.rows[0].name === 'Jane D.' && r.body.rows[1].name === `Player ${L2.slice(-4)}`
  && !/@|example/.test(JSON.stringify(r.body.rows)) && !JSON.stringify(r.body.rows).includes(L1) && !JSON.stringify(r.body.rows).includes(L2)
  && Object.keys(r.body.rows[0]).sort().join() === 'name,rank,score', JSON.stringify(r.body.rows));
r = await get(`/leaderboard?mode=classic&period=weekly&userId=${L2}`);
check('weekly includes earlier days of this week', r.body.rows[0].score === 90 && r.body.rows.length === 2 && r.body.me.rank === 1 && r.body.me.score === 90, JSON.stringify(r.body));
r = await get(`/leaderboard?mode=classic&period=all&userId=${L1}`);
check('all-time', r.body.rows.map(z => z.score).join() === '500,90,30' && r.body.me.rank === 3 && r.body.rows[0].name === 'Old Timer', JSON.stringify(r.body));
r = await get('/leaderboard?mode=maze&maze=box&period=daily');
check('maze board per maze, three-word name -> first + last initial', r.body.rows.length === 1 && r.body.rows[0].score === 40 && r.body.rows[0].name === 'Sachin M.' && r.body.me === null, JSON.stringify(r.body));
r = await get('/leaderboard?mode=maze&maze=tunnels&period=daily');
check('empty maze board', r.body.rows.length === 0);
r = await get(`/leaderboard?mode=wrap&userId=${L4}`);
check('wrap board, me null without a score', r.body.rows.length === 1 && r.body.rows[0].score === 7 && r.body.me === null);

console.log('\n--- daily Play Points budget ---');
process.env.MAX_GAME_POINTS_PER_DAY = '100';
const D = uid();
const g1 = await request(base).post('/api/games/claim').send({ user_id: D, game: 'Lucky Dice', points: 70, offset: 0 });
x = await play(D, game(20)); // asks 2*20 + 20 = 60, only 30 left
check('budget shared with other games: partial grant with reason', g1.body.granted === 70 && x.r.body.granted === 30 && x.r.body.asked === 60
  && x.r.body.reason === 'daily Play Points limit reached' && x.r.body.balance === 100, JSON.stringify(x.r.body));
x = await play(D, game(20));
check('budget exhausted: 0 granted, best still counted', x.r.body.granted === 0 && /daily/.test(x.r.body.reason) && x.r.body.best === 100
  && (await Score.countDocuments({ user: D })) === 2, JSON.stringify(x.r.body));
check('only granted points are logged', (await Log.find({ user: D, game: 'Bit Snake' }).lean()).map(z => z.points).join() === '30');
delete process.env.MAX_GAME_POINTS_PER_DAY;
check('per-claim cap of other games unchanged', (await import('../helpers/playPoints.js')).decidePoints(250, null, '2026-12-01').granted === 100);
check('snake cap honoured above the generic per-claim cap', (await import('../helpers/playPoints.js')).decidePoints(150, null, '2026-12-01', 150).granted === 150);

console.log('\n--- streak bonus via recordGamePoints ---');
const T = uid();
await Log.create([{ user: T, gh: 0, points: 10, day: utcDay(new Date(Date.now() - 2 * 864e5)), game: 'Dice' }, { user: T, gh: 0, points: 10, day: utcDay(new Date(Date.now() - 864e5)), game: 'Dice' }]);
x = await play(T, game(5));
check('day-3 game streak bonus paid and included in balance', x.r.body.streak_bonus?.points === 100 && x.r.body.balance === x.r.body.granted + 100 && (await pts(T)) === x.r.body.balance, JSON.stringify(x.r.body));

console.log('\n--- disabled ---');
await mongoose.connection.collection('appsettings').insertOne({ key: 'snakeSettings', value: { enabled: false } });
(await import('../helpers/snakeSettings.js')).clearSnakeCache();
r = await post('/start', { user_id: U, mode: 'classic' });
check('disabled: start 403', r.status === 403 && r.body.code === 'SNAKE_DISABLED');
r = await get('/config');
check('disabled shown in config', r.body.config.enabled === false);

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
server.close();
await mongoose.disconnect();
await mongod.stop();
process.exit(fail ? 1 : 0);
