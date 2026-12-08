/**
 * Spin history (POST /api/user_mining/spin-history and /claim) against an
 * in-memory MongoDB. Verifies the atomic rewrite: old mining records missing
 * required ad-counter fields still save, concurrent spins all land (no
 * VersionError), a spinId is stored once, newest first, capped at 150,
 * claiming works on old records, bad input is refused.
 * Run: node tests/spin-history.test.mjs
 */
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'spintest' });
const Mining = (await import('../models/UserMiningDetails.js')).default;
const { default: router } = await import('../routes/api_routes/user-mining-handles.js');
const app = express();
app.use(express.json());
app.use('/api/user_mining', router);
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
console.error = () => {};

let pass = 0, fail = 0;
const check = (n, c, d = '') => c ? (pass++, console.log(`  PASS  ${n}`)) : (fail++, console.log(`  FAIL  ${n}  ${d}`));
const post = (p, b) => request(base).post(`/api/user_mining${p}`).send(b);
const hist = async u => (await Mining.findOne({ user: u }).lean()).spinHistory;

// An old record like the ones failing in production: no random_ads_watched / rewarded_ads_watched.
const U = String(new mongoose.Types.ObjectId());
await Mining.collection.insertOne({ user: U, hashpower: 0, spinHistory: [] });

console.log('\n--- save ---');
let r = await post('/spin-history', { user_id: U, item: { spinId: 's1', ts: 1000, sliceKey: 'gh5', label: '5 GH/s', gh: 5 } });
check('old record without ad counters saves (was 500)', r.status === 200 && r.body.history.length === 1, JSON.stringify(r.body));
r = await post('/spin-history', { user_id: U, item: { spinId: 's1', ts: 2000, label: 'again' } });
check('same spinId stored once', r.status === 200 && (await hist(U)).length === 1);
const many = await Promise.all(Array.from({ length: 10 }, (_, i) => post('/spin-history', { user_id: U, item: { spinId: `c${i}`, ts: 3000 + i } })));
check('10 concurrent spins: all 200 (was VersionError 500)', many.every(x => x.status === 200), many.map(x => x.status).join());
check('10 concurrent spins: all stored', (await hist(U)).length === 11);
await post('/spin-history', { user_id: U, item: { spinId: 'newest', ts: 9999 } });
check('newest first', (await hist(U))[0].spinId === 'newest');
for (let i = 0; i < 150; i++) await Mining.updateOne({ user: U }, { $push: { spinHistory: { $each: [{ spinId: `f${i}`, ts: i, sliceKey: 'x', label: 'x' }], $position: 0, $slice: 150 } } });
r = await post('/spin-history', { user_id: U, item: { spinId: 'cap', ts: 1 } });
check('capped at 150, response 100', (await hist(U)).length === 150 && r.body.history.length === 100);
r = await post('/spin-history', { user_id: U, item: { spinId: 'odd', status: 'hacked', label: 'x'.repeat(500) } });
const odd = (await hist(U)).find(e => e.spinId === 'odd');
check('bad status falls back, long label trimmed', odd.status === 'won_pending' && odd.label.length === 60);
r = await post('/spin-history', { user_id: U, item: { spinId: { $gt: '' } } });
check('object spinId refused', r.status === 400);
r = await post('/spin-history', { user_id: String(new mongoose.Types.ObjectId()), item: { spinId: 'z' } });
check('no mining record: 404', r.status === 404);

console.log('\n--- claim ---');
r = await post('/spin-history/claim', { user_id: U, spinId: 'cap' });
check('claim on old record works (was 500)', r.status === 200 && (await hist(U)).find(e => e.spinId === 'cap').status === 'claimed');
r = await post('/spin-history/claim', { user_id: U, spinId: 'nope' });
check('unknown spin: 404', r.status === 404 && /Spin history/.test(r.body.message));
r = await post('/spin-history/claim', { user_id: String(new mongoose.Types.ObjectId()), spinId: 'cap' });
check('unknown user: 404', r.status === 404 && /Mining details/.test(r.body.message));
r = await post('/spin-history/claim', { user_id: U, spinId: { $ne: 'x' } });
check('object spinId refused', r.status === 400);
const doc = await Mining.findOne({ user: U }).lean();
check('ad counters still untouched (no defaults forced in)', doc.random_ads_watched === undefined);

console.log('\n--- trading history (same fix) ---');
{
  const T = String(new mongoose.Types.ObjectId());
  await Mining.collection.insertOne({ user: T, hashpower: 0, tradingHistory: [] });
  const trade = i => ({ tradeId: `t${i}`, earnedAt: 1000 + i, entryPrice: 100, exitPrice: 101, direction: 'up', won: true, miningGh: 999 });
  const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => post('/trading-history', { user_id: T, trade: trade(i) })));
  check('8 concurrent trades on an old record: all 200', rs.every(x => x.status === 200), rs.map(x => x.status).join());
  const th = (await Mining.findOne({ user: T }).lean()).tradingHistory;
  check('all 8 stored, reward capped at 10', th.length === 8 && th.every(t => t.miningGh === 10), JSON.stringify(th[0]));
  let x = await post('/trading-history', { user_id: T, trade: { tradeId: 'bad', earnedAt: 1, direction: 'sideways', won: false } });
  check('invalid trade still refused, nothing stored', x.status === 500 && (await Mining.findOne({ user: T }).lean()).tradingHistory.length === 8, String(x.status));
  x = await post('/trading-history', { user_id: String(new mongoose.Types.ObjectId()), trade: trade(1) });
  check('no mining record: 404', x.status === 404);
}

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
server.close();
await mongoose.disconnect();
await mongod.stop();
process.exit(fail ? 1 : 0);
