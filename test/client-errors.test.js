const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ielts-errors-'))
process.env.DATA_DIR = dir
process.env.JWT_SECRET = 'local-test-secret'
process.env.CRON_TOKEN = 'cron-x'
process.env.ADMIN_TOKEN = 'admin-x'
const { app, db, errorLog } = require('../server')
const { normalizeEvent, cleanPage, fingerprint } = require('../error-log')
let server, base
before(async () => {
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  base = 'http://127.0.0.1:' + server.address().port
})
after(async () => {
  await new Promise((resolve) => server.close(resolve))
  db.close()
  errorLog.db.close()
  fs.rmSync(dir, { recursive: true, force: true })
})
const post = (events, type = 'text/plain') =>
  fetch(base + '/api/client-errors', {
    method: 'POST',
    headers: { 'Content-Type': type },
    body: JSON.stringify({ events }),
  })
const admin = (p, opts = {}, token = 'admin-x') =>
  fetch(base + '/api/admin/' + p, {
    ...opts,
    headers: { 'X-Admin-Token': token, 'Content-Type': 'application/json' },
  })

test('strips query strings and personal data from reported pages and messages', () => {
  assert.equal(cleanPage('https://messyey.com/ielts/#/study/learn?deck=x&token=abc'), '/study/learn')
  assert.equal(cleanPage('https://messyey.com/ielts/index.html?u=1'), '/ielts/index.html')
  const ev = normalizeEvent({ type: 'error', message: 'bad user a.b@c.com token eyJa.eyJb.sig', page: '#/x?y=1' })
  assert.match(ev.message, /<email>/)
  assert.match(ev.message, /<jwt>/)
  assert.equal(ev.page, '/x')
  assert.equal(normalizeEvent({ type: 'server', message: 'x' }), null)
  assert.equal(normalizeEvent({ type: 'nope', message: 'x' }), null)
  assert.equal(normalizeEvent({ type: 'error', message: '   ' }), null)
})

test('fingerprint ignores build hashes, numbers and line numbers', () => {
  const a = fingerprint('error', 'Item 12 missing', 'at foo (https://x/assets/index-AbCd1234.js:10:5)')
  const b = fingerprint('error', 'Item 99 missing', 'at foo (https://x/assets/index-ZzYy9876.js:88:1)')
  assert.equal(a, b)
  assert.notEqual(a, fingerprint('promise', 'Item 12 missing', ''))
})

test('groups repeated client errors and lists them for the admin', async () => {
  const ev = { type: 'error', message: 'x is undefined', stack: 'at f (a.js:1:2)', page: '#/home', release: 'v1', count: 2 }
  assert.equal((await (await post([ev, ev])).json()).accepted, 2)
  // JSON content type works too
  assert.equal((await (await post([ev], 'application/json')).json()).accepted, 1)
  const res = await admin('errors.json')
  const data = await res.json()
  assert.equal(res.status, 200)
  assert.equal(data.errors.length, 1)
  assert.equal(data.errors[0].count, 6)
  assert.equal(data.errors[0].page, '/home')
  assert.equal(data.summary.open, 1)
  assert.equal(data.summary.new24h, 1)
})

test('admin endpoints require the token; health exposes only counts', async () => {
  assert.equal((await admin('errors.json', {}, 'wrong')).status, 401)
  assert.equal((await fetch(base + '/api/admin/errors.json')).status, 401)
  const page = await fetch(base + '/api/admin/errors')
  assert.equal(page.status, 200)
  assert.doesNotMatch(await page.text(), /x is undefined/)
  const health = await (await fetch(base + '/api/health')).json()
  assert.equal(typeof health.errors.open, 'number')
  assert.equal(health.errors.message, undefined)
})

test('resolved errors are hidden and reopen when they happen again', async () => {
  const fp = (await (await admin('errors.json')).json()).errors[0].fingerprint
  const r = await admin('errors/resolve', { method: 'POST', body: JSON.stringify({ fingerprint: fp }) })
  assert.equal((await r.json()).changed, 1)
  assert.equal((await (await admin('errors.json')).json()).errors.length, 0)
  assert.equal((await (await admin('errors.json?all=1')).json()).errors.length, 1)
  await new Promise((r) => setTimeout(r, 5))
  await post([{ type: 'error', message: 'x is undefined', stack: 'at f (a.js:1:2)' }])
  assert.equal((await (await admin('errors.json')).json()).errors.length, 1)
})

test('rejects malformed bodies and caps batch size', async () => {
  const bad = await fetch(base + '/api/client-errors', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{nope' })
  assert.equal(bad.status, 400)
  const many = Array.from({ length: 50 }, (_, i) => ({ type: 'request', message: 'GET /api/x ' + 'abcdefghijklmnopqrstuvwxyz'[i % 26] }))
  assert.equal((await (await post(many)).json()).accepted, 20)
})

test('server-side 500s are recorded as server errors', () => {
  errorLog.recordServerError(new Error('db exploded'), 'GET /api/sync')
  const row = errorLog.list().find((e) => e.type === 'server')
  assert.equal(row.message, 'db exploded')
  assert.equal(row.page, 'GET /api/sync')
})

test('rejects compressed request bodies (the site never sends them)', async () => {
  const zlib = require('node:zlib')
  const body = zlib.gzipSync(JSON.stringify({ events: [{ type: 'error', message: 'zipped' }] }))
  const r = await fetch(base + '/api/client-errors', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' },
    body,
  })
  assert.equal(r.status, 415)
  const j = await fetch(base + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
    body: zlib.gzipSync(JSON.stringify({ username: 'a', password: 'b' })),
  })
  assert.equal(j.status, 415)
})
