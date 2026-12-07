/**
 * Play Points for Game Zone mini-games (helpers/playPoints.js,
 * routes/api_routes/games.js, trading-claim with currency 'points',
 * game-engagement score, GAME_GH_CUTOFF), against an in-memory MongoDB.
 * Verifies: per-claim and per-day caps, the budget day never goes back,
 * concurrent claims never overspend, the streak bonus pays once per day in
 * points (also under concurrency), unlabelled daily rewards still pay GH/s,
 * labelled games pay GH/s unless GAME_GH_CUTOFF=true, trading pays points or
 * GH/s by flag, the weekly board mixes GH/s and points fairly, bad input 400.
 * Run: node tests/game-points.test.mjs
 */
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

const mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
await mongoose.connect(mongod.getUri(), { dbName: 'gamepointstest' });
const Profile = (await import('../models/RunnerProfile.js')).default;
const Log = (await import('../models/GameRewardLog.js')).default;
const Bonus = (await import('../models/BonusGrant.js')).default;
const PtsBonus = (await import('../models/PlayPointsBonus.js')).default;
const Mining = (await import('../models/UserMiningDetails.js')).default;
await Promise.all([Profile.syncIndexes(), Log.syncIndexes(), Bonus.syncIndexes(), PtsBonus.syncIndexes()]);
const P = await import('../helpers/playPoints.js');
const G = await import('../helpers/rewardGrants.js');
const { default: gamesRouter } = await import('../routes/api_routes/games.js');
const { default: miningRouter } = await import('../routes/api_routes/user-mining-handles.js');
const app = express(); app.use(express.json());
app.use('/api/games', gamesRouter); app.use('/api/user_mining', miningRouter);
const server = await new Promise(res => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
const base = `http://127.0.0.1:${server.address().port}`;

// Silence route logging; keep PASS/FAIL lines.
const quiet = () => {}; console.warn = quiet; const log = console.log;
console.log = (...a) => { if (typeof a[0] === 'string' && /^( {2}(PASS|FAIL)|\n---|\n===)/.test(a[0])) log(...a); };

let pass = 0, fail = 0;
const check = (n, c, d = '') => c ? (pass++, console.log(`  PASS  ${n}`)) : (fail++, console.log(`  FAIL  ${n}  ${d}`));
const uid = () => new mongoose.Types.ObjectId().toString();
const claim = body => request(base).post('/api/games/claim').send({ offset: 0, ...body });
const DAY_MS = 864e5;
const utc = (n = 0) => new Date(Date.now() + n * DAY_MS).toISOString().slice(0, 10);
const pts = async u => (await Profile.findOne({ user: u }).lean())?.points || 0;

console.log('\n--- pure rules ---');
check('constants', P.POINTS_PER_GH === 10 && P.MAX_POINTS_PER_CLAIM === 100 && P.maxGamePointsPerDay() === 5000
  && JSON.stringify(P.GAME_STREAK_BONUS_POINTS) === '{"3":100,"5":200,"7":300}');
let d = P.decidePoints(250, null, '2026-12-01');
check('per-claim cap', d.granted === 100 && /largest/.test(d.reason), JSON.stringify(d));
d = P.decidePoints(80, { gamePointsDay: '2026-12-01', gamePointsToday: 4950 }, '2026-12-01');
check('per-day cap', d.granted === 50 && /daily/.test(d.reason), JSON.stringify(d));
d = P.decidePoints(80, { gamePointsDay: '2026-12-02', gamePointsToday: 5000 }, '2026-12-01');
check('day never goes back', d.granted === 0 && d.day === '2026-12-02', JSON.stringify(d));
d = P.decidePoints(80, { gamePointsDay: '2026-11-30', gamePointsToday: 5000 }, '2026-12-01');
check('new day reopens budget', d.granted === 80 && d.used === 0 && d.day === '2026-12-01');
check('fractions floored', P.decidePoints(12.9, null, '2026-12-01').granted === 12);
process.env.MAX_GAME_POINTS_PER_DAY = '250';
check('env daily cap', P.maxGamePointsPerDay() === 250);
delete process.env.MAX_GAME_POINTS_PER_DAY;
const gameBody = { user_id: 'x', hashpower: 5, offset: 0, game: 'Lucky Dice' };
check('cutoff on: labelled game grants 0', (() => { const g = G.decideGrant(gameBody, null, { today: '2026-12-01', ghCutoff: true }); return g.kind === 'game' && g.granted === 0 && g.reason === G.GAME_GH_CUTOFF_REASON && !g.set.gameGhToday; })());
check('cutoff on: unlabelled daily reward still pays', G.decideGrant({ ...gameBody, game: undefined }, null, { today: '2026-12-01', ghCutoff: true }).granted === 5);
check('cutoff off: labelled game pays', G.decideGrant(gameBody, null, { today: '2026-12-01', ghCutoff: false }).granted === 5);

console.log('\n--- POST /api/games/claim: input ---');
const U = uid();
const bads = await Promise.all([
  claim({ user_id: U, points: 10 }),
  claim({ user_id: U, game: '   ', points: 10 }),
  claim({ user_id: U, game: 'x'.repeat(41), points: 10 }),
  claim({ user_id: U, game: 'Dice', points: -1 }),
  claim({ user_id: U, game: 'Dice', points: '10' }),
  claim({ user_id: U, game: 'Dice' }),
  claim({ user_id: 'nope', game: 'Dice', points: 10 }),
]);
check('bad input is 400', bads.every(r => r.status === 400 && r.body.success === false), bads.map(r => r.status).join());
check('nothing credited on bad input', !(await Profile.exists({ user: U })));

console.log('\n--- caps ---');
let r = await claim({ user_id: U, game: 'Lucky Dice', points: 250 });
check('capped per claim, response shape', r.status === 200 && r.body.success && r.body.granted === 100 && r.body.balance === 100
  && typeof r.body.reason === 'string' && r.body.streak_bonus === null, JSON.stringify(r.body));
let prof = await Profile.findOne({ user: U }).lean();
check('profile upserted, lifetime bumped, budget recorded', prof.points === 100 && prof.lifetimePoints === 100 && prof.gamePointsToday === 100
  && prof.owned.join() === 'char_bit,trail_none', JSON.stringify(prof));
const row = await Log.findOne({ user: U }).lean();
check('log row has points, gh 0, game', row.points === 100 && row.gh === 0 && row.game === 'Lucky Dice' && row.source === 'game', JSON.stringify(row));
r = await claim({ user_id: U, game: 'Lucky Dice', points: 40 });
check('normal claim, reason null', r.body.granted === 40 && r.body.balance === 140 && r.body.reason === null, JSON.stringify(r.body));
r = await claim({ user_id: U, game: 'Lucky Dice', points: 0 });
check('zero points: 0 granted, no log', r.body.granted === 0 && (await Log.countDocuments({ user: U })) === 2);

process.env.MAX_GAME_POINTS_PER_DAY = '250';
const V = uid();
const many = await Promise.all(Array.from({ length: 10 }, () => claim({ user_id: V, game: 'Slots', points: 60 })));
const total = many.reduce((s, x) => s + (x.body.granted || 0), 0);
check('concurrent claims never exceed the daily cap', total === 250 && (await pts(V)) === 250, `${total} ${await pts(V)} ${many.map(x => x.status).join()}`);
r = await claim({ user_id: V, game: 'Slots', points: 10 });
check('cap reached: 0 with reason', r.body.granted === 0 && /daily/.test(r.body.reason) && r.body.balance === 250, JSON.stringify(r.body));

console.log('\n--- day never goes back ---');
const W = uid();
await Profile.create({ user: W, gamePointsDay: utc(1), gamePointsToday: 250 });
r = await claim({ user_id: W, game: 'Slots', points: 50 }); // offset 0 -> today UTC, earlier than stored
prof = await Profile.findOne({ user: W }).lean();
check('earlier day counts against the later recorded day', r.body.granted === 0 && prof.gamePointsDay === utc(1), JSON.stringify(r.body));
await Profile.updateOne({ user: W }, { $set: { gamePointsDay: utc(-1) } });
r = await claim({ user_id: W, game: 'Slots', points: 50 });
prof = await Profile.findOne({ user: W }).lean();
check('a later day reopens the budget', r.body.granted === 50 && prof.gamePointsDay === utc(0) && prof.gamePointsToday === 50, JSON.stringify(prof));
delete process.env.MAX_GAME_POINTS_PER_DAY;

console.log('\n--- streak bonus ---');
const S = uid();
await Log.create([{ user: S, gh: 5, day: utc(-2), game: 'Dice' }, { user: S, gh: 0, points: 30, day: utc(-1), game: 'Dice' }]);
const conc = await Promise.all(Array.from({ length: 6 }, () => claim({ user_id: S, game: 'Dice', points: 10 })));
const bonuses = conc.map(x => x.body.streak_bonus).filter(Boolean);
check('day 3 pays 100 points exactly once under concurrency', bonuses.length === 1 && bonuses[0].points === 100 && bonuses[0].streakDays === 3, JSON.stringify(conc.map(x => x.body)));
check('balance = wins + one bonus', (await pts(S)) === 160 && (await PtsBonus.countDocuments({ user: S })) === 1, String(await pts(S)));
check('no GH/s bonus for a points claim', !(await Bonus.exists({ key: `gamestreak:${S}:${utc(0)}` })));
r = await claim({ user_id: S, game: 'Dice', points: 10 });
check('later claim same day: no bonus', r.body.streak_bonus === null && r.body.balance === 170);
const T = uid();
await Log.create([{ user: T, gh: 5, day: utc(-2) }, { user: T, gh: 5, day: utc(-1) }]);
await Bonus.create({ key: `gamestreak:${T}:${utc(0)}`, user: new mongoose.Types.ObjectId(T), hashpower: 10, starts_at: new Date(), expires_at: new Date(Date.now() + DAY_MS), active: true });
r = await claim({ user_id: T, game: 'Dice', points: 10 });
check('GH/s bonus already paid today: no points bonus', r.body.granted === 10 && r.body.streak_bonus === null, JSON.stringify(r.body));
const N = uid();
r = await claim({ user_id: N, game: 'Dice', points: 10 });
check('day 1: no bonus', r.body.streak_bonus === null);

const L = uid();
const realCreate = Log.create.bind(Log);
Log.create = async () => { throw new Error('log down'); };
r = await claim({ user_id: L, game: 'Dice', points: 30 });
Log.create = realCreate;
check('logging failure after the credit: still 200 and credited', r.status === 200 && r.body.granted === 30 && (await pts(L)) === 30, JSON.stringify(r.body));

console.log('\n--- POST /api/user_mining (old apps) ---');
const M = uid();
const mine = body => request(base).post('/api/user_mining').send({ user_id: M, offset: 0, ...body });
const claimed = async () => (await Mining.findOne({ user: M }).lean()).claimedHashpower;
r = await mine({ hashpower: 10 });
check('unlabelled daily reward pays GH/s', r.body.grant?.kind === 'game' && r.body.grant.granted === 10 && (await claimed()) === 10, JSON.stringify(r.body.grant));
r = await mine({ hashpower: 5, game: 'Lucky Dice' });
check('labelled game, cutoff off: GH/s as before', r.body.grant.granted === 5 && (await claimed()) === 15 && (await Log.exists({ user: M, gh: 5 })), JSON.stringify(r.body.grant));
process.env.GAME_GH_CUTOFF = 'true';
r = await mine({ hashpower: 5, game: 'Lucky Dice' });
check('labelled game, cutoff on: 0 with update reason', r.body.success && r.body.grant.granted === 0 && r.body.grant.reason === 'games now pay Play Points — please update the app' && (await claimed()) === 15, JSON.stringify(r.body.grant));
r = await mine({ hashpower: 10 });
check('cutoff on: unlabelled daily reward still pays', r.body.grant.granted === 10 && (await claimed()) === 25);
check('cutoff on: no game log for the refused win', (await Log.countDocuments({ user: M })) === 1);
delete process.env.GAME_GH_CUTOFF;

console.log('\n--- trading-claim ---');
const X = uid();
await Mining.collection.insertOne({ user: X, hashpower: 0, claimedHashpower: 0, purchasedHashpower: 0, offset: 0, rewarded_ads_watched: 0, random_ads_watched: 0 });
const trade = (id, won = true) => request(base).post('/api/user_mining/trading-history').send({ user_id: X, trade: {
  tradeId: id, won, miningGh: 5, direction: 'up', earnedAt: Date.now(), entryPrice: 1, exitPrice: won ? 2 : 0.5 } });
await trade('t1'); await trade('t2'); await trade('t3', false); await trade('t4');
const tclaim = body => request(base).post('/api/user_mining/trading-claim').send({ user_id: X, offset: 0, ...body });
const [c1, c2] = await Promise.all([tclaim({ tradeId: 't1', currency: 'points' }), tclaim({ tradeId: 't1', currency: 'points' })]);
const paidOnce = [c1.body, c2.body].filter(b => b.reward > 0);
check('points claim: 5 GH x 10 = 50 points, once under concurrency', paidOnce.length === 1 && paidOnce[0].reward === 50 && paidOnce[0].currency === 'points'
  && paidOnce[0].balance === 50 && 'game_streak_bonus' in paidOnce[0] && (await pts(X)) === 50, JSON.stringify([c1.body, c2.body]));
let md = await Mining.findOne({ user: X }).lean();
check('points claim leaves GH/s untouched', (md.stockGameBonus || 0) === 0 && !md.gameGhToday);
check('points claim logged as BTC Trading', !!(await Log.exists({ user: X, game: 'BTC Trading', source: 'trading', points: 50, gh: 0 })));
r = await tclaim({ tradeId: 't1', currency: 'points' });
check('repeat points claim: already claimed, balance', r.body.success && r.body.reward === 0 && r.body.balance === 50 && r.body.currency === 'points', JSON.stringify(r.body));
r = await tclaim({ tradeId: 't3', currency: 'points' });
check('lost trade: 0 points', r.body.reward === 0 && r.body.currency === 'points' && (await pts(X)) === 50);
r = await tclaim({ tradeId: 't2' });
md = await Mining.findOne({ user: X }).lean();
check('legacy claim (no flag): GH/s as before', r.body.success && r.body.reward === 5 && r.body.stockGameBonus === 5 && md.stockGameBonus === 5 && !('currency' in r.body), JSON.stringify(r.body));
r = await tclaim({ tradeId: 'missing', currency: 'points' });
check('unknown trade 404', r.status === 404);

console.log('\n--- claim_id: retries credit once ---');
delete process.env.MAX_GAME_POINTS_PER_DAY;
const CID = uid();
r = await claim({ user_id: CID, game: 'Lucky Dice', points: 30, claim_id: 'abc12345' });
check('first claim with id credits', r.body.granted === 30 && r.body.balance === 30 && !r.body.duplicate, JSON.stringify(r.body));
r = await claim({ user_id: CID, game: 'Lucky Dice', points: 30, claim_id: 'abc12345' });
check('retry with same id: same result, no second credit', r.body.success && r.body.granted === 30 && r.body.duplicate === true
  && r.body.balance === 30 && (await pts(CID)) === 30, JSON.stringify(r.body));
const same = await Promise.all(Array.from({ length: 6 }, () => claim({ user_id: CID, game: 'Lucky Dice', points: 20, claim_id: 'race-0001' })));
check('concurrent retries of one id credit once', (await pts(CID)) === 50 && same.every(x => x.status === 200), `${await pts(CID)}`);
r = await claim({ user_id: CID, game: 'Lucky Dice', points: 10, claim_id: 'other-0001' });
check('a new id credits again', r.body.granted === 10 && (await pts(CID)) === 60);
r = await claim({ user_id: CID, game: 'Lucky Dice', points: 10, claim_id: 'bad id!' });
check('malformed claim_id is 400', r.status === 400);
r = await claim({ user_id: CID, game: 'Lucky Dice', points: 10 });
check('claim without id still works', r.body.granted === 10 && (await pts(CID)) === 70);

console.log('\n--- game-engagement score ---');
await Log.deleteMany({});
const A = uid(), B = uid(), C = uid();
await Log.create([
  { user: A, gh: 20, day: utc(0), game: 'Dice' },                 // 200 (old build)
  { user: B, gh: 0, points: 150, day: utc(0), game: 'Dice' },      // 150
  { user: B, gh: 6, day: utc(0), game: 'Dice' },                   // +60 = 210
  { user: C, gh: 0, points: 90, day: utc(-1), game: 'Dice' },      // 90
  { user: C, gh: 0, points: 10, day: utc(0), game: 'Dice' },       // 100
]);
r = await request(base).get(`/api/user_mining/game-engagement/${C}`);
const rows = r.body.leaderboard?.rows || [];
check('board ranked by points + GH x 10', rows.map(x => x.points).join() === '210,200,100', JSON.stringify(rows));
check('rows keep gh, wins, name, isMe', rows[0].gh === 6 && rows[0].wins === 2 && rows[2].isMe && typeof rows[0].name === 'string' && !('userId' in rows[0]));
check('me has points and rank, keeps gh', r.body.me.points === 100 && r.body.me.rank === 3 && r.body.me.gh === 0, JSON.stringify(r.body.me));
check('streak keeps GH fields, adds nextBonusPoints', r.body.streak.streakDays === 2 && r.body.streak.nextBonusDay === 3 && r.body.streak.nextBonusPoints === 100
  && r.body.streak.nextBonusGh === 10, JSON.stringify(r.body.streak));
const none = await request(base).get(`/api/user_mining/game-engagement/${uid()}`);
check('no wins: points 0, rank null', none.body.me.points === 0 && none.body.me.rank === null, JSON.stringify(none.body.me));

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
server.close();
await mongoose.disconnect(); await mongod.stop(); process.exit(fail ? 1 : 0);
