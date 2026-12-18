/**
 * Support and deletion forms: signed-in users only, stored as plain text, and
 * shown as text in the dashboard. Run: JWT_LIB_DIR=../BitPlayAuth node tests/support-form.test.mjs
 */
import express from 'express';
import session from 'express-session';
import request from 'supertest';
import mongoose from 'mongoose';
import ejs from 'ejs';
import path from 'path';
import { createRequire } from 'module';
import { MongoMemoryServer } from 'mongodb-memory-server';

for (const k of ['SMTP_USER', 'SMTP_PASS', 'BREVO_API_KEY']) process.env[k] = ''; // never send mail
process.env.JWT_SECRET = 'shared-test-secret';
process.env.ENFORCE_API_AUTH = 'true';
const jwt = createRequire(path.resolve(process.env.JWT_LIB_DIR || '../BitPlayAuth', 'package.json'))('jsonwebtoken');
const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: 'support' });
const db = mongoose.connection;
// A fresh user per group, so the 10-tickets-per-15-minutes limit stays out of the way.
const newUser = async () => { const _id = new mongoose.Types.ObjectId(); await db.collection('users').insertOne({ _id, email: `${_id}@x.com`, isActive: true }); return { id: String(_id), token: jwt.sign({ id: String(_id) }, process.env.JWT_SECRET, { expiresIn: '1h' }) }; };

const { default: apiRoutes } = await import('../routes/api.js');
const { plainText, cleanEmail } = await import('../helpers/plainText.js');
const app = express();
app.use(express.json());
app.use(session({ secret: 't', resave: false, saveUninitialized: false }));
app.use('/api', apiRoutes);
const server = await new Promise(res => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
let pass = 0, fail = 0;
const check = (n, c, d = '') => c ? (pass++, console.log(`  PASS  ${n}`)) : (fail++, console.log(`  FAIL  ${n}  ${d}`));
const send = (u, body, url = '/api/help/create') => { const r = request(base).post(url); if (u?.token) r.set('Authorization', `Bearer ${u.token}`); return r.send(body); };
const tickets = db.collection('supporttickets');
const ok = { name: 'Asha', email: 'asha@mail.com', message: 'My miner stopped.\nPlease help' };

console.log('who may send');
let r = await send(null, { ...ok, user: 'x' });
check('made-up user, no login: 401', r.status === 401 && r.body.code === 'AUTH_REQUIRED', r.status);
r = await send(null, ok);
check('no user, no login: 401', r.status === 401, r.status);
const A = await newUser(), B = await newUser();
r = await send(A, { ...ok, user: B.id });
check('as another user: 403', r.status === 403, r.status);
check('nothing stored so far', await tickets.countDocuments() === 0);
r = await send(A, { ...ok, user: A.id, firebase_uid: 'evil', isAdmin: true });
let t = await tickets.findOne({ user: A.id });
check('a normal ticket works', r.status === 201 && t?.message === ok.message && t.name === 'Asha' && t.email === ok.email, r.status);
check('extra fields are ignored', t && t.firebase_uid === undefined && t.isAdmin === undefined);
r = await send(A, { ...ok, user: 'someone' });
check('account is taken from the login, not the form', r.status === 201 && r.body.ticket.user === A.id, r.body?.ticket?.user);

console.log('what may be sent');
for (const [n, b] of [['message as object', { message: { $ne: 1 } }], ['message as array', { message: ['a'] }], ['name as number', { name: 5 }], ['blank message', { message: '  \n ' }], ['bad email', { email: 'notanemail' }], ['tag in email', { email: '<x>@x.co' }], ['two addresses', { email: 'a@x.co,b@x.co' }], ['email header injection', { email: 'a@x.co\nBcc: b@x.co' }]]) {
  r = await send(B, { ...ok, ...b }); check(`${n}: 400`, r.status === 400, r.status);
}
const C = await newUser();
r = await send(C, { ...ok, message: 'a'.repeat(3001) }); check('over 3000 characters: 400', r.status === 400, r.status);
r = await send(C, { ...ok, message: 'a'.repeat(3000) }); check('exactly 3000 characters: accepted', r.status === 201, r.status);

console.log('tags the block list does not know are stored harmless');
const D = await newUser();
// All five passed the old filter; each was sent by the attacker.
const sly = ['<a href="jav&#x09;ascript:alert(1)">x</a>', '<source src=/api/x>', '<textarea>x</textarea>', '<title>x</title>', '<noscript>x</noscript>'];
for (const m of sly) { r = await send(D, { ...ok, name: m, message: m }); check(`no tag stored: ${m.slice(0, 22)}`, r.status === 201 && !/[<>]/.test(r.body.ticket.message + r.body.ticket.name), `${r.status} ${r.body?.ticket?.message}`); }
check('normal text is untouched', plainText("O'Brien & sons: 5 > 3?\n€ नमस्ते 👍", { multiline: true }) === "O'Brien & sons: 5 › 3?\n€ नमस्ते 👍");
check('hidden characters removed', plainText('a\u0000b\u202Ec') === 'abc');
check('usual addresses accepted', ['a.b+c@mail.co.uk', "o'neil@x.io"].every(cleanEmail));

console.log('dashboard shows even old raw tickets as text');
const raw = '<img src=zz9 onerror=alert(1)>"\'><script>zz9(1)</script>';
const html = await ejs.renderFile('views/help.ejs', { title: 'x', user: 'Admin', tickets: [{ _id: 'id1', name: raw, email: raw, message: raw }], searchQuery: raw, page: 1, limit: 10 });
check('no live tag in the ticket page', !html.includes('<img src=zz9') && !html.includes('<script>zz9') && !/data-name="[^"]*"[^>]*<script>zz9/.test(html) && html.split('&lt;img src=zz9').length === 7);

console.log('account deletion form');
const E = await newUser(), del = '/api/delete-handles/create';
r = await send(null, { user_id: 'x', reason: 'hi' }, del); check('no login: 401', r.status === 401, r.status);
r = await send(null, { reason: 'hi' }, del); check('no user, no login: 401', r.status === 401, r.status);
r = await send(E, { user_id: E.id, reason: '<source src=x>Other' }, del);
check('own request works, stored as text', r.status === 201 && r.body.request.reason === '‹source src=x›Other' && String(r.body.request.user) === E.id, JSON.stringify(r.body));

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
server.close(); await mongoose.disconnect(); await mongod.stop(); process.exit(fail ? 1 : 0);
