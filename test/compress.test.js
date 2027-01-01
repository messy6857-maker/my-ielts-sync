const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'),
  http = require('http'),
  os = require('os'),
  path = require('path'),
  zlib = require('zlib')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ielts-sync-gzip-'))
process.env.DATA_DIR = dir
process.env.JWT_SECRET = 'local-test-secret'
const { app, db } = require('../server')
let server, port, token
// 用 http 而不是 fetch：fetch 会自动解压，看不到真实传输的内容
function raw(route, { method = 'GET', body, encoding } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      port,
      host: '127.0.0.1',
      path: route,
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-IELTS-Compact': '1',
        'X-IELTS-Deletes': '1',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(encoding ? { 'Accept-Encoding': encoding } : {}),
      },
    }, (res) => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end(body ? JSON.stringify(body) : undefined)
  })
}
before(async () => {
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  port = server.address().port
  token = JSON.parse((await raw('/api/register', { method: 'POST', body: { username: 'zip', password: 'test-pass' } })).body).token
  const data = {}
  for (let i = 0; i < 200; i++) {
    const id = [...`word${i}`].map(c => c.charCodeAt(0).toString(16).padStart(4, '0')).join('')
    data[`myielts_u_zip_progress_v1__entry_${id}`] = JSON.stringify({ __ielts: 2, stamp: [1000 + i, 'w'], value: '中文' })
  }
  assert.equal((await raw('/api/sync', { method: 'PUT', body: { protocolVersion: 2, data } })).status, 200)
})
after(async () => {
  await new Promise(resolve => server.close(resolve))
  db.close()
  fs.rmSync(dir, { recursive: true, force: true })
})
test('large sync replies are gzipped and carry the same data', async () => {
  const plain = await raw('/api/sync')
  const zipped = await raw('/api/sync', { encoding: 'gzip, deflate, br' })
  assert.equal(plain.headers['content-encoding'], undefined)
  assert.equal(zipped.headers['content-encoding'], 'gzip')
  assert.match(zipped.headers['content-type'], /application\/json/)
  assert.match(zipped.headers.vary, /Accept-Encoding/i)
  assert.equal(Number(zipped.headers['content-length']), zipped.body.length)
  assert.ok(zipped.body.length < plain.body.length / 4)
  assert.deepEqual(JSON.parse(zlib.gunzipSync(zipped.body)), JSON.parse(plain.body))
  assert.equal(Object.keys(JSON.parse(plain.body).data).length, 200)
})
test('small replies and clients that refuse gzip get plain JSON', async () => {
  const health = await raw('/api/health', { encoding: 'gzip' })
  assert.equal(health.headers['content-encoding'], undefined)
  assert.equal(JSON.parse(health.body).ok, true)
  assert.equal((await raw('/api/sync', { encoding: 'gzip;q=0' })).headers['content-encoding'], undefined)
})
