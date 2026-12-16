/** Refund script for the 2026-12-16 shop price cut. Run: node tests/shop-price-cut.test.mjs */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'refundtest' });
const db = mongoose.connection.db;
const S = await import('../scripts/refund-shop-price-cut.js');
const Runner = await import('../helpers/runnerRules.js'), Match = await import('../helpers/matchRules.js');
const Snake = await import('../helpers/snakeRules.js'), Chase = await import('../helpers/chaseRules.js');
const Profile = (await import('../models/RunnerProfile.js')).default;
let pass = 0, fail = 0;
const check = (n, c, d = '') => c ? (pass++, console.log(`  PASS  ${n}`)) : (fail++, console.log(`  FAIL  ${n}  ${d}`));

const live = Object.fromEntries([...Runner.SHOP.characters, ...Runner.SHOP.trails, ...Match.THEMES, ...Snake.SKINS, ...Snake.THEMES, ...Snake.UPGRADES,
  ...Chase.SKINS, ...Chase.THEMES, ...Chase.UPGRADES].filter(i => i.price > 0).map(i => [i.id, i.price]));
check('script covers every permanent item at its live price', JSON.stringify(Object.entries(live).sort()) === JSON.stringify(Object.entries(S.PRICES).map(([k, v]) => [k, v[1]]).sort()), JSON.stringify(live));
check('chase maze prices match', Chase.MAZES.filter(m => m.price).every(m => S.CHASE_MAZES[m.id][2] === m.price));
check('every price went down', [...Object.values(S.PRICES), ...Object.values(S.CHASE_MAZES).map(m => m.slice(1))].every(([o, n]) => n < o));

await Profile.create([{ user: 'a', points: 910, lifetimePoints: 5260, owned: ['char_bit', 'trail_none', 'trail_spark'] }, { user: 'b', points: 5, owned: ['char_bit'] }, { user: 'c', points: 0 }, { user: 'd', points: 7 }]);
await db.collection('chaseprofiles').insertMany([
  { user: 'a', owned: ['chase_skin_gold'], unlockedMazes: ['grid'], bestLevel: { grid: 0 } },
  { user: 'b', owned: [], unlockedMazes: ['grid', 'circuit'], bestLevel: { grid: 2 } }, // bought
  { user: 'c', owned: [], unlockedMazes: ['grid', 'circuit'], bestLevel: { grid: 3 } }, // earned
]);
await db.collection('snakeprofiles').insertOne({ user: 'd', owned: [], unlockedMazes: ['box', 'tunnels'] });
const plan = await S.buildPlan(db);
check('plan', JSON.stringify(plan.map(p => [p.user, p.points]).sort()) === '[["a",2650],["b",800]]', JSON.stringify(plan));
const runs = await Promise.all([S.applyPlan(db, plan), S.applyPlan(db, plan), S.applyPlan(db, plan)]);
const again = await S.applyPlan(db, plan);
const a = await Profile.findOne({ user: 'a' }).lean(), b = await Profile.findOne({ user: 'b' }).lean();
check('paid once even when run 4 times', a.points === 3560 && b.points === 805 && runs.reduce((t, r) => t + r.credited, 0) === 2 && again.already === 2, JSON.stringify([a.points, b.points, runs, again]));
check('lifetime points unchanged', a.lifetimePoints === 5260);
check('missing wallet is reported, not created', (await S.applyPlan(db, [{ user: 'zz', points: 5, items: [] }])).missing === 1 && !(await Profile.findOne({ user: 'zz' })));
console.log(`\n=== ${pass} passed, ${fail} failed ===`);
await mongoose.disconnect(); await mongod.stop(); process.exit(fail ? 1 : 0);
