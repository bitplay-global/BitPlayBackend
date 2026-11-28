/**
 * Bit Runner claim rules (helpers/runnerRules.js). Pure unit test, no database.
 * Run: node tests/runner-rules.test.mjs
 */
import * as R from '../helpers/runnerRules.js';

let pass = 0, fail = 0;
const check = (n, c, d = '') => c ? (pass++, console.log(`  PASS  ${n}`)) : (fail++, console.log(`  FAIL  ${n}  ${d}`));
const S = R.normalizeSettings({});
const T0 = new Date('2026-11-29T10:00:00Z');
const sec = s => new Date(T0.getTime() + s * 1000);
const session = (extra = {}) => ({ startedAt: T0, stageClaims: [], used: [], ended: false, ...extra });

console.log('settings');
check('defaults match the spec', JSON.stringify(S) === JSON.stringify({
  enabled: true, coinPoints: 1, boxPoints: 10, stagePoints: [20, 20, 20, 20, 20, 50], maxCoinsPerStage: 90,
  maxBoxesPerStage: 3, stageMinSeconds: 50, finalMinSeconds: 50, streakBonusPerDay: 0.1, streakBonusMax: 0.5,
}), JSON.stringify(S));
{
  const n = R.normalizeSettings({ coinPoints: '-5', boxPoints: 'abc', stagePoints: [1, 2], streakBonusMax: 9, enabled: 'false' });
  check('values clamped / defaulted', n.coinPoints === 0 && n.boxPoints === 10 && n.stagePoints.join() === '1,2,20,20,20,50' && n.streakBonusMax === 1 && n.enabled === false, JSON.stringify(n));
}

console.log('stage claim timing and order');
{
  let r = R.checkStageClaim(session(), 1, sec(50), S);
  check('stage 1 after 50s is ok', r.ok && r.stage === 1, JSON.stringify(r));
  r = R.checkStageClaim(session(), 1, sec(49), S);
  check('stage 1 after 49s is too fast', !r.ok && r.code === 'STAGE_TOO_FAST' && r.status === 409, JSON.stringify(r));
  r = R.checkStageClaim(session({ used: ['headstart'] }), 1, sec(30), S);
  check('headstart shortens stage 1 by 20s', r.ok, JSON.stringify(r));
  r = R.checkStageClaim(session({ used: ['headstart'] }), 1, sec(29), S);
  check('headstart: 29s still too fast', !r.ok && r.code === 'STAGE_TOO_FAST', JSON.stringify(r));
  const one = session({ used: ['headstart'], stageClaims: [{ stage: 1, at: sec(60), points: 30 }] });
  r = R.checkStageClaim(one, 2, sec(60 + 35), S);
  check('headstart does not shorten stage 2', !r.ok && r.code === 'STAGE_TOO_FAST', JSON.stringify(r));
  r = R.checkStageClaim(one, 2, sec(110), S);
  check('stage 2 timed from the stage 1 claim', r.ok && r.prevAt.getTime() === sec(60).getTime(), JSON.stringify(r));
  r = R.checkStageClaim(one, 3, sec(500), S);
  check('skipping a stage is refused', !r.ok && r.code === 'STAGE_OUT_OF_ORDER', JSON.stringify(r));
  r = R.checkStageClaim(one, 1, sec(500), S);
  check('repeat claim returns the original (idempotent)', !r.ok && r.duplicate && r.duplicate.points === 30, JSON.stringify(r));
  r = R.checkStageClaim({ ...one, ended: true }, 1, sec(500), S);
  check('repeat claim after end still returns the original', r.duplicate && r.duplicate.points === 30);
  r = R.checkStageClaim({ ...one, ended: true }, 2, sec(500), S);
  check('new claim after end refused', !r.ok && r.code === 'SESSION_ENDED', JSON.stringify(r));
  r = R.checkStageClaim(session(), 0, sec(100), S);
  check('stage 0 refused', !r.ok && r.code === 'BAD_STAGE');
  r = R.checkStageClaim(session(), 7, sec(100), S);
  check('stage 7 refused', !r.ok && r.code === 'BAD_STAGE');
  r = R.checkStageClaim(session(), '1', sec(100), S);
  check('numeric string stage accepted', r.ok);
  r = R.checkStageClaim(session(), 1.5, sec(100), S);
  check('fractional stage refused', !r.ok && r.code === 'BAD_STAGE');
  r = R.checkStageClaim(null, 1, sec(100), S);
  check('missing session is 404', !r.ok && r.status === 404);
  r = R.checkStageClaim(session(), 1, sec(7 * 3600), S);
  check('stale session expired', !r.ok && r.code === 'SESSION_EXPIRED');
  const five = session({ stageClaims: [1, 2, 3, 4, 5].map(s => ({ stage: s, at: sec(s * 60) })) });
  const S2 = R.normalizeSettings({ finalMinSeconds: 70 });
  r = R.checkStageClaim(five, 6, sec(300 + 60), S2);
  check('final stage uses finalMinSeconds', !r.ok && r.code === 'STAGE_TOO_FAST', JSON.stringify(r));
  r = R.checkStageClaim(five, 6, sec(300 + 70), S2);
  check('final stage ok after finalMinSeconds', r.ok);
}

console.log('points');
{
  let r = R.computeStagePoints({ stage: 1, coins: 50, boxes: 2, bonus: 0 }, S);
  check('50 coins + 2 boxes + 20 = 90', r.points === 90 && r.breakdown.stageBonus === 20, JSON.stringify(r));
  r = R.computeStagePoints({ stage: 6, coins: 9999, boxes: 99, bonus: 0.5 }, S);
  check('caps clamp, not reject: (90+30+50)*1.5 = 255', r.points === 255 && r.breakdown.coins === 90 && r.breakdown.boxes === 3, JSON.stringify(r));
  r = R.computeStagePoints({ stage: 2, coins: -10, boxes: 'x', bonus: 0.1 }, S);
  check('negative / junk counts become 0', r.points === 22 && r.breakdown.coins === 0 && r.breakdown.boxes === 0, JSON.stringify(r));
  r = R.computeStagePoints({ stage: 1, coins: 3.9, boxes: 0, bonus: 0.15 }, S);
  check('rounded result', r.points === Math.round(23 * 1.15), JSON.stringify(r));
}

console.log('streak');
{
  check('bonus day 1 = 0', R.streakBonus(1, S) === 0);
  check('bonus day 2 = 0.1', R.streakBonus(2, S) === 0.1);
  check('bonus day 6 = 0.5', R.streakBonus(6, S) === 0.5);
  check('bonus capped at max', R.streakBonus(40, S) === 0.5);
  let n = R.nextStreak({ count: 3, lastDay: '2026-11-28' }, '2026-11-29');
  check('next day +1', n.count === 4 && n.changed);
  n = R.nextStreak({ count: 3, lastDay: '2026-11-29' }, '2026-11-29');
  check('same day unchanged', n.count === 3 && !n.changed);
  n = R.nextStreak({ count: 9, lastDay: '2026-11-26' }, '2026-11-29');
  check('missed day resets to 1', n.count === 1 && n.lastDay === '2026-11-29');
  n = R.nextStreak({}, '2026-11-29');
  check('first run starts at 1', n.count === 1 && n.changed);
  n = R.nextStreak({ count: 5, lastDay: '2026-11-30' }, '2026-11-29');
  check('stored day ahead is left alone', n.count === 5 && !n.changed);
  n = R.nextStreak({ count: 31, lastDay: '2026-12-31' }, '2027-01-01');
  check('across a year boundary', n.count === 32);
  check('live streak shows 0 after a gap', R.liveStreakCount({ count: 7, lastDay: '2026-11-26' }, '2026-11-29') === 0);
  check('live streak kept yesterday', R.liveStreakCount({ count: 7, lastDay: '2026-11-28' }, '2026-11-29') === 7);
}

console.log('run result plausibility');
{
  check('maxScore stage 1', R.maxScore(1, 0) === 60 * 40 + 2000);
  check('maxScore stage 6 with coins', R.maxScore(6, 100) === 375 * 40 + 500 + 2000);
  let r = R.plausibleRunResult({ score: 1e9, stageReached: 6, coinsTotal: 1e6 }, 0, S);
  check('stage limited to claimed+1, coins and score clamped', r.stageReached === 1 && r.coinsTotal === 90 && r.score === R.maxScore(1, 90), JSON.stringify(r));
  r = R.plausibleRunResult({ score: 5000, stageReached: 3, coinsTotal: 120 }, 2, S);
  check('honest result kept', r.score === 5000 && r.stageReached === 3 && r.coinsTotal === 120, JSON.stringify(r));
  r = R.plausibleRunResult({ score: -5, stageReached: 'x', coinsTotal: null }, 6, S);
  check('junk becomes 0 / stage 1', r.score === 0 && r.stageReached === 1 && r.coinsTotal === 0, JSON.stringify(r));
}

console.log('shop catalog');
{
  check('char_nova costs 2000', R.findShopItem('char_nova')?.item.price === 2000 && R.findShopItem('char_nova').kind === 'character');
  check('revive is a powerup, max 20', R.findShopItem('revive')?.kind === 'powerup' && R.findShopItem('revive').item.max === 20);
  check('unknown item null', R.findShopItem('btc') === null && R.findShopItem({}) === null);
  check('revive cannot be used at start', !R.START_POWERUPS.includes('revive'));
}

console.log('billboard events');
{
  const a = 'a'.repeat(24), b = 'b'.repeat(24);
  const known = new Set([a, b]);
  let rows = R.normalizeBillboardEvents([
    { billboardId: a, stage: 1, type: 'impression' },
    { billboardId: a, stage: 1, type: 'impression', count: 3 },
    { billboardId: a, stage: 1, type: 'click' },
    { billboardId: 'c'.repeat(24), stage: 1, type: 'click' },
    { billboardId: b, stage: 9, type: 'click' },
    { billboardId: b, stage: 2, type: 'view' },
    { billboardId: b, stage: 2, type: 'impression', count: 1e6 },
    { billboardId: { $ne: 1 }, stage: 2, type: 'impression' },
  ], known);
  const ra = rows.find(r => r.billboardId === a), rb = rows.find(r => r.billboardId === b);
  check('merged per billboard/stage', rows.length === 2 && ra.impressions === 4 && ra.clicks === 1, JSON.stringify(rows));
  check('count clamped', rb.impressions === R.MAX_EVENT_COUNT, JSON.stringify(rb));
  rows = R.normalizeBillboardEvents(Array.from({ length: 80 }, () => ({ billboardId: a, stage: 1, type: 'impression' })), known);
  check('only the first 50 events count', rows[0].impressions === 50, JSON.stringify(rows));
  check('non-array -> []', R.normalizeBillboardEvents('x', known).length === 0);
}

console.log('billboard serving');
{
  const now = new Date('2026-11-29T12:00:00Z');
  const base = { _id: '1', stage: 2, active: true, agreementOnFile: true, imageUrl: '/uploads/runner/a.png', createdAt: new Date('2026-11-01') };
  check('live billboard served', R.isBillboardLive(base, now));
  check('no agreement -> never served', !R.isBillboardLive({ ...base, agreementOnFile: false }, now));
  check('inactive -> not served', !R.isBillboardLive({ ...base, active: false }, now));
  check('before start -> not served', !R.isBillboardLive({ ...base, startDate: new Date('2026-12-01') }, now));
  check('after end -> not served', !R.isBillboardLive({ ...base, endDate: new Date('2026-11-28T23:59:59Z') }, now));
  const picked = R.pickBillboards([base, { ...base, _id: '2', createdAt: new Date('2026-11-20') }, { ...base, _id: '3', stage: 4, agreementOnFile: false }], now);
  check('newest live per stage, others null', picked['2']._id === '2' && picked['4'] === null && picked['1'] === null && Object.keys(picked).length === 6, JSON.stringify(picked));
  check('validate: active without agreement', R.validateBillboard({ brandName: 'X', targetUrl: 'https://x.com', stage: 1, active: true, agreementOnFile: false, imageUrl: '/a' }).some(e => /agreement/i.test(e)));
  check('validate: javascript: target refused', R.validateBillboard({ brandName: 'X', targetUrl: 'javascript:alert(1)', stage: 1 }).length > 0);
  check('validate: good one passes', R.validateBillboard({ brandName: 'X', targetUrl: 'https://x.com', stage: 3, active: true, agreementOnFile: true, imageUrl: '/a' }).length === 0);
}

console.log('day keys');
check('isoWeek mid-year', R.isoWeek(new Date('2026-11-29T12:00:00Z')) === '2026-W48', R.isoWeek(new Date('2026-11-29T12:00:00Z')));
check('isoWeek year boundary (2027-01-01 is 2026-W53)', R.isoWeek(new Date('2027-01-01T00:00:00Z')) === '2026-W53', R.isoWeek(new Date('2027-01-01T00:00:00Z')));
check('utcDay', R.utcDay(new Date('2026-11-29T23:59:59Z')) === '2026-11-29');

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
