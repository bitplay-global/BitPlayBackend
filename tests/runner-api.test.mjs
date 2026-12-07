/**
 * Bit Runner API end to end against an in-memory MongoDB: config, profile,
 * start (powerups + streak), timed stage claims (idempotent, in order,
 * clamped), double once, revive limits, end (clamped, idempotent), shop
 * guards, equip, leaderboard, billboard events and the agreement rule.
 * Run: node tests/runner-api.test.mjs
 */
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'runnertest' });
const Profile = (await import('../models/RunnerProfile.js')).default;
const Session = (await import('../models/RunnerSession.js')).default;
const Billboard = (await import('../models/RunnerBillboard.js')).default;
const AdEvent = (await import('../models/RunnerAdEvent.js')).default;
const { RunnerAdUnique } = await import('../models/RunnerAdEvent.js');
await Promise.all([Profile.syncIndexes(), AdEvent.syncIndexes(), RunnerAdUnique.syncIndexes()]);
const { clearRunnerCache } = await import('../helpers/runnerSettings.js');
const { default: router } = await import('../routes/api_routes/runner.js');
const app = express(); app.use(express.json()); app.use('/api/runner', router);
const server = await new Promise(res => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
const base = `http://127.0.0.1:${server.address().port}`;

let pass = 0, fail = 0;
const check = (n, c, d = '') => c ? (pass++, console.log(`  PASS  ${n}`)) : (fail++, console.log(`  FAIL  ${n}  ${d}`));
const uid = () => new mongoose.Types.ObjectId().toString();
const post = (p, body) => request(base).post(`/api/runner${p}`).send(body);
const get = p => request(base).get(`/api/runner${p}`);
// Stage timing is on the server clock; age the run instead of waiting.
const age = async (sessionId, sec) => {
  const s = await Session.findById(sessionId).lean();
  await Session.updateOne({ _id: sessionId }, {
    $set: { startedAt: new Date(s.startedAt.getTime() - sec * 1000), stageClaims: s.stageClaims.map(c => ({ ...c, at: new Date(c.at.getTime() - sec * 1000) })) },
  });
};

console.log('\n--- config and profile ---');
const bbLive = await Billboard.create({ brandName: 'Acme', targetUrl: 'https://acme.com', imageUrl: '/uploads/runner/a.png', stage: 2, active: true, agreementOnFile: true });
await Billboard.collection.insertOne({ brandName: 'Sneaky', targetUrl: 'https://s.com', imageUrl: '/uploads/runner/s.png', stage: 3, active: true, agreementOnFile: false, createdAt: new Date() });
let r = await get('/config');
check('config ok', r.body.success && r.body.enabled === true && r.body.stages.length === 6 && r.body.stages[5].durationSec === 75 && r.body.stages[5].points === 50, JSON.stringify(r.body).slice(0, 300));
check('config shop', r.body.shop.characters.length === 4 && r.body.shop.powerups.find(p => p.id === 'revive').max === 20);
check('live billboard served with absolute image', r.body.billboards['2']?.id === String(bbLive._id) && /^http:\/\/127\.0\.0\.1:\d+\/uploads\/runner\/a\.png$/.test(r.body.billboards['2'].imageUrl), JSON.stringify(r.body.billboards['2']));
check('billboard without agreement not served (even if forced active in DB)', r.body.billboards['3'] === null);
check('all six stage keys present', Object.keys(r.body.billboards).join() === '1,2,3,4,5,6');
let bad;
try { await Billboard.create({ brandName: 'X', targetUrl: 'https://x.com', stage: 1, active: true, agreementOnFile: false }); bad = false; } catch (e) { bad = e.name === 'ValidationError'; }
check('model refuses active without agreement', bad);

const U = uid();
r = await get(`/profile/${U}`);
check('profile created lazily', r.body.success && r.body.profile.points === 0 && r.body.profile.owned.join() === 'char_bit,trail_none' && r.body.profile.equipped.character === 'char_bit' && r.body.profile.streak.count === 0, JSON.stringify(r.body));
r = await get('/profile/not-an-id');
check('bad user id 400', r.status === 400);

console.log('\n--- start ---');
await Profile.updateOne({ user: U }, { $set: { 'powerups.headstart': 1, 'powerups.magnet': 0, 'powerups.revive': 1, 'streak.count': 2, 'streak.lastDay': new Date(Date.now() - 86400000).toISOString().slice(0, 10) } });
r = await post('/start', { userId: U, platform: 'android', use: ['headstart', 'magnet', 'revive', 'headstart', 'btc'] });
check('start ok, only owned start-powerups used', r.body.success && r.body.used.join() === 'headstart', JSON.stringify(r.body));
check('powerup decremented', r.body.profile.powerups.headstart === 0 && r.body.profile.powerups.revive === 1);
check('streak advanced to 3 with 20% bonus', r.body.streak.count === 3 && r.body.streak.bonus === 0.2, JSON.stringify(r.body.streak));
const S1 = r.body.sessionId;

console.log('\n--- stage claims ---');
r = await post('/stage', { userId: U, sessionId: S1, stage: 1, coins: 10, boxes: 1 });
check('immediate claim refused (too fast)', r.status === 409 && r.body.code === 'STAGE_TOO_FAST', JSON.stringify(r.body));
await age(S1, 31); // headstart: 30s is enough for stage 1
r = await post('/stage', { userId: U, sessionId: S1, stage: 1, coins: 500, boxes: 9 });
const expect1 = Math.round((90 + 30 + 20) * 1.2);
check('stage 1 credited, clamped', r.body.success && r.body.points === expect1 && r.body.breakdown.coins === 90 && r.body.breakdown.boxes === 3 && r.body.totalPoints === expect1, JSON.stringify(r.body));
r = await post('/stage', { userId: U, sessionId: S1, stage: 1, coins: 0, boxes: 0 });
check('repeat claim returns original, no double credit', r.body.success && r.body.points === expect1 && r.body.totalPoints === expect1, JSON.stringify(r.body));
r = await post('/stage', { userId: U, sessionId: S1, stage: 3, coins: 0, boxes: 0 });
check('skipping a stage refused', r.status === 409 && r.body.code === 'STAGE_OUT_OF_ORDER');
r = await post('/stage', { userId: uid(), sessionId: S1, stage: 2 });
check("someone else's session is not found", r.status === 404);
await age(S1, 51);
const [a, b] = await Promise.all([
  post('/stage', { userId: U, sessionId: S1, stage: 2, coins: 10, boxes: 0 }),
  post('/stage', { userId: U, sessionId: S1, stage: 2, coins: 10, boxes: 0 }),
]);
const p2 = Math.round(30 * 1.2);
let prof = await Profile.findOne({ user: U }).lean();
check('concurrent duplicate claims credit once', a.body.success && b.body.success && prof.points === expect1 + p2, `${prof.points} ${JSON.stringify(a.body)} ${JSON.stringify(b.body)}`);
check('lifetimePoints tracks credits', prof.lifetimePoints === expect1 + p2);

console.log('\n--- double ---');
r = await post('/double', { userId: U, sessionId: S1, stage: 2 });
check('double credits the stage again', r.body.success && r.body.added === p2 && r.body.totalPoints === expect1 + 2 * p2, JSON.stringify(r.body));
r = await post('/double', { userId: U, sessionId: S1, stage: 2 });
check('second double 409', r.status === 409);
r = await post('/double', { userId: U, sessionId: S1, stage: 4 });
check('double of unclaimed stage 409', r.status === 409);

console.log('\n--- revive ---');
r = await post('/revive', { userId: U, sessionId: S1, method: 'item' });
check('item revive consumes one', r.body.success && r.body.powerups.revive === 0, JSON.stringify(r.body));
r = await post('/revive', { userId: U, sessionId: S1, method: 'item' });
check('item revive with none fails', r.status === 400 && r.body.code === 'NO_REVIVE_ITEM');
r = await post('/revive', { userId: U, sessionId: S1, method: 'ad' });
check('ad revive ok (2nd revive)', r.body.success);
r = await post('/revive', { userId: U, sessionId: S1, method: 'ad' });
check('third revive refused', r.status === 409);
const s1doc = await Session.findById(S1).lean();
check('failed item revive gave the slot back', s1doc.revivesUsed === 2 && s1doc.adRevivesUsed === 1, JSON.stringify(s1doc));
{
  const PU = uid();
  r = await post('/start', { userId: PU, platform: 'android', use: [] });
  const PS = r.body.sessionId;
  r = await post('/revive', { userId: PU, sessionId: PS, method: 'points' });
  check('points revive without points 400, slot given back', r.status === 400 && r.body.code === 'INSUFFICIENT_POINTS'
    && (await Session.findById(PS).lean()).revivesUsed === 0, JSON.stringify(r.body));
  await Profile.updateOne({ user: PU }, { $set: { points: 1000 } });
  r = await post('/revive', { userId: PU, sessionId: PS, method: 'points' });
  check('points revive charges the Revive price (400)', r.body.success && r.body.totalPoints === 600, JSON.stringify(r.body));
  r = await post('/revive', { userId: PU, sessionId: PS, method: 'points' });
  check('second points revive ok', r.body.success && r.body.totalPoints === 200);
  r = await post('/revive', { userId: PU, sessionId: PS, method: 'points' });
  check('third revive refused, no charge', r.status === 409 && (await Profile.findOne({ user: PU }).lean()).points === 200);
  r = await post('/start', { userId: PU, platform: 'android', use: [] });
  const PS2 = r.body.sessionId;
  r = await post('/revive', { userId: PU, sessionId: PS2, method: 'points', expect: 1 });
  check('expect 1 with too few points: refused, slot given back', r.status === 400 && r.body.code === 'INSUFFICIENT_POINTS' && (await Session.findById(PS2).lean()).revivesUsed === 0);
  await Profile.updateOne({ user: PU }, { $set: { points: 1000 } });
  r = await post('/revive', { userId: PU, sessionId: PS2, method: 'points', expect: 1 });
  check('expect 1 after a refused try: charged', r.body.success && r.body.totalPoints === 600, JSON.stringify(r.body));
  r = await post('/revive', { userId: PU, sessionId: PS2, method: 'points', expect: 1 });
  check('retry expect 1: done, not charged again', r.body.success && r.body.duplicate === true && r.body.totalPoints === 600, JSON.stringify(r.body));
}

console.log('\n--- end ---');
await mongoose.connection.collection('users').insertOne({ _id: new mongoose.Types.ObjectId(U), name: 'Sachin Mishra', email: 'sachin@example.com' });
r = await post('/end', { userId: U, sessionId: S1, score: 99999999, stageReached: 6, coinsTotal: 100000 });
check('end clamps to stage 3 max score', r.body.success && r.body.isBest && r.body.bestScore === (180 * 40 + 270 * 5 + 2000) && r.body.rank === 1, JSON.stringify(r.body));
r = await post('/end', { userId: U, sessionId: S1, score: 5, stageReached: 1, coinsTotal: 0 });
prof = await Profile.findOne({ user: U }).lean();
check('end is idempotent', r.body.success && prof.totalRuns === 1 && r.body.bestScore === prof.bestScore, JSON.stringify(r.body));
r = await post('/stage', { userId: U, sessionId: S1, stage: 3, coins: 1 });
check('no claims after end', r.status === 409);

const V = uid();
let sv = (await post('/start', { userId: V })).body.sessionId;
r = await post('/end', { userId: V, sessionId: sv, score: 1000, stageReached: 1, coinsTotal: 3 });
check('second player ranks 2nd today', r.body.success && r.body.rank === 2 && r.body.isBest, JSON.stringify(r.body));

console.log('\n--- leaderboard ---');
clearRunnerCache();
r = await get(`/leaderboard?period=daily&userId=${V}`);
check('daily top best per user', r.body.success && r.body.top.length === 2 && r.body.top[0].rank === 1 && r.body.top[1].isMe && r.body.me.rank === 2 && r.body.me.score === 1000, JSON.stringify(r.body));
check('names never empty', r.body.top.every(t => typeof t.name === 'string' && t.name.length > 0));
check('name is first + last initial', r.body.top[0].name === 'Sachin M.', r.body.top[0].name);
check('no user record: Player + last 4 of id', r.body.top[1].name === `Player ${V.slice(-4)}`, r.body.top[1].name);
check('no email or full name anywhere', !JSON.stringify(r.body).includes('@') && !JSON.stringify(r.body).includes('Mishra'));
r = await get(`/leaderboard?period=all&userId=${U}`);
check('all-time from profile bests', r.body.top[0].isMe && r.body.me.rank === 1, JSON.stringify(r.body));
r = await get('/leaderboard?period=weekly');
check('weekly ok, me null without user', r.body.success && r.body.top.length === 2 && r.body.me === null);

console.log('\n--- shop and equip ---');
const W = uid();
await get(`/profile/${W}`);
r = await post('/shop/buy', { userId: W, itemId: 'char_nova' });
check('insufficient points 400', r.status === 400 && r.body.code === 'INSUFFICIENT_POINTS');
await Profile.updateOne({ user: W }, { $set: { points: 2500, 'powerups.shield': 19 } });
r = await post('/shop/buy', { userId: W, itemId: 'char_nova' });
check('buy character', r.body.success && r.body.profile.points === 500 && r.body.profile.owned.includes('char_nova'));
r = await post('/shop/buy', { userId: W, itemId: 'char_nova' });
check('already owned 409, no charge', r.status === 409 && (await Profile.findOne({ user: W }).lean()).points === 500);
r = await post('/shop/buy', { userId: W, itemId: 'shield' });
check('powerup bought to 20', r.body.success && r.body.profile.powerups.shield === 20 && r.body.profile.points === 250);
r = await post('/shop/buy', { userId: W, itemId: 'shield' });
check('max stack 409', r.status === 409 && r.body.code === 'MAX_STACK');
await Profile.updateOne({ user: W }, { $set: { points: 300 } });
const buys = await Promise.all([1, 2, 3].map(() => post('/shop/buy', { userId: W, itemId: 'magnet' })));
prof = await Profile.findOne({ user: W }).lean();
check('concurrent buys never overspend', prof.points === 0 && prof.powerups.magnet === 2 && buys.filter(x => x.body.success).length === 2, JSON.stringify(prof));
r = await post('/shop/buy', { userId: W, itemId: 'gh_boost' });
check('unknown item 400', r.status === 400);
r = await post('/equip', { userId: W, slot: 'character', itemId: 'char_nova' });
check('equip owned', r.body.success && r.body.profile.equipped.character === 'char_nova');
r = await post('/equip', { userId: W, slot: 'character', itemId: 'char_aurum' });
check('equip not owned 403', r.status === 403);
r = await post('/equip', { userId: W, slot: 'trail', itemId: 'char_nova' });
check('equip wrong slot 400', r.status === 400);

console.log('\n--- billboard events ---');
clearRunnerCache();
r = await post('/billboard-events', { userId: U, events: [
  { billboardId: String(bbLive._id), stage: 2, type: 'impression' },
  { billboardId: String(bbLive._id), stage: 2, type: 'impression', count: 2 },
  { billboardId: String(bbLive._id), stage: 2, type: 'click' },
  { billboardId: uid(), stage: 2, type: 'click' },
] });
await post('/billboard-events', { userId: V, events: [{ billboardId: String(bbLive._id), stage: 2, type: 'impression' }] });
await post('/billboard-events', { userId: U, events: [{ billboardId: String(bbLive._id), stage: 2, type: 'impression' }] });
const ev = await AdEvent.find({}).lean();
const un = await RunnerAdUnique.countDocuments({});
check('events aggregated, unknown ignored', r.body.success && ev.length === 1 && ev[0].impressions === 5 && ev[0].clicks === 1, JSON.stringify(ev));
check('unique players tracked', un === 2, String(un));

console.log('\n--- disabled ---');
const AppSettings = (await import('../models/AppSettings.js')).default;
await AppSettings.create({ key: 'runnerSettings', value: { enabled: false } });
clearRunnerCache();
r = await post('/start', { userId: W });
check('start refused when disabled', r.status === 403 && r.body.code === 'RUNNER_DISABLED');
r = await get('/config');
check('config says disabled', r.body.success && r.body.enabled === false);

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
server.close();
await mongoose.disconnect();
await mongod.stop();
process.exit(fail ? 1 : 0);
