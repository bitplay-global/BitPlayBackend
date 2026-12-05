/**
 * Admin mini-games page (/admin/games) against an in-memory MongoDB: renders
 * with all three games' settings, saves form (string) values as integers
 * through each game's normalizer, out-of-range values fall back to defaults,
 * the enabled switch works, unknown game 404, and the API config reflects a
 * saved price.
 * Run: node tests/admin-games.test.mjs
 */
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import path from 'path';
import { fileURLToPath } from 'url';
import { MongoMemoryServer } from 'mongodb-memory-server';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'admingamestest' });
const { default: gamesAdminRouter } = await import('../routes/admin_games.js');
const { getSnakeSettings } = await import('../helpers/snakeSettings.js');
const { getChaseSettings } = await import('../helpers/chaseSettings.js');
const { getMatchSettings, buildMatchConfig } = await import('../helpers/matchSettings.js');

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.use(express.urlencoded({ extended: true }));
const session = {};
app.use((req, _res, next) => { req.session = session; next(); });
let authed = true;
const requireAuth = (req, res, next) => (authed ? next() : res.redirect('/admin/login'));
app.use('/admin/games', gamesAdminRouter(requireAuth));
const server = await new Promise(res => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
const base = `http://127.0.0.1:${server.address().port}`;

console.error = () => {};
let pass = 0, fail = 0;
const check = (n, c, d = '') => c ? (pass++, console.log(`  PASS  ${n}`)) : (fail++, console.log(`  FAIL  ${n}  ${d}`));
const form = (p, body) => request(base).post(p).type('form').send(body);

console.log('\n--- page ---');
let r = await request(base).get('/admin/games');
check('renders', r.status === 200 && /Bit Snake/.test(r.text) && /Bit Chase/.test(r.text) && /Bit Match/.test(r.text), r.text.slice(0, 300));
check('shows default prices', /name="continuePrice"[^>]*value="100"/.test(r.text) && /name="lifePrice"[^>]*value="100"/.test(r.text) && /name="movesPrice"[^>]*value="100"/.test(r.text));
authed = false;
r = await request(base).get('/admin/games');
check('needs login', r.status === 302 && /login/.test(r.headers.location));
authed = true;

console.log('\n--- save ---');
r = await form('/admin/games/snake/settings', { enabled: 'on', pointsPerFood: '3', bestBonus: '25', maxPointsPerGame: '120', continuePrice: '150' });
check('snake save redirects', r.status === 302 && r.headers.location === '/admin/games');
let s = await getSnakeSettings();
check('snake values stored as numbers', s.enabled === true && s.pointsPerFood === 3 && s.bestBonus === 25 && s.maxPointsPerGame === 120 && s.continuePrice === 150, JSON.stringify(s));
await form('/admin/games/chase/settings', { pointsPerScore: '50', bestBonus: '10', maxPointsPerGame: '90', lifePrice: '250' });
let c = await getChaseSettings();
check('chase saved; unchecked switch disables', c.enabled === false && c.pointsPerScore === 50 && c.lifePrice === 250, JSON.stringify(c));
await form('/admin/games/match/settings', { enabled: 'on', movesPrice: '999999999', maxPointsPerGame: '-5' });
let m = await getMatchSettings();
check('out-of-range values fall back to defaults', m.movesPrice === 100 && m.maxPointsPerGame === 100, JSON.stringify(m));
await form('/admin/games/match/settings', { enabled: 'on', movesPrice: '120', maxPointsPerGame: '80' });
check('app config shows the saved price', (await buildMatchConfig()).movesPrice === 120);
r = await form('/admin/games/tetris/settings', { enabled: 'on' });
check('unknown game 404', r.status === 404);
r = await request(base).get('/admin/games');
check('flash message shown once', /Bit Match settings saved/.test(r.text));
r = await request(base).get('/admin/games');
check('flash cleared', !/settings saved/.test(r.text));

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
server.close();
await mongoose.disconnect();
await mongod.stop();
process.exit(fail ? 1 : 0);
