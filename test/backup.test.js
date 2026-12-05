const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path'),
  zlib = require('node:zlib')
const { DatabaseSync } = require('node:sqlite')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ielts-backup-'))
const dataDir = path.join(dir, 'data'),
  backupDir = path.join(dir, 'backups')
process.env.DATA_DIR = dataDir
process.env.JWT_SECRET = 'local-test-secret'
const { app, db } = require('../server')
const { runBackup, listBackups } = require('../backup')
let server, base
before(async () => {
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  base = 'http://127.0.0.1:' + server.address().port
  await fetch(base + '/api/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'test-pass' }),
  })
})
after(() => {
  server.close()
  fs.rmSync(dir, { recursive: true, force: true })
})
const env = { BACKUP_KEEP_DAILY: '3', BACKUP_KEEP_WEEKLY: '2' }

test('health reports db ok and no backup before the first run', async () => {
  const body = await (await fetch(base + '/api/health')).json()
  assert.equal(body.ok, true)
  assert.equal(body.db, true)
  assert.equal(body.backup, null)
})

test('backup is a consistent, compressed copy of the live database', async () => {
  const r = await runBackup({ dataDir, backupDir, env, now: new Date('2026-12-02T19:30:00Z') })
  assert.equal(r.users, 1)
  assert.match(path.basename(r.file), /^sync-2026-12-02_193000Z\.db\.gz$/)
  assert.equal(fs.statSync(r.file).mode & 0o777, 0o600)
  const restored = path.join(dir, 'restored.db')
  fs.writeFileSync(restored, zlib.gunzipSync(fs.readFileSync(r.file)))
  const copy = new DatabaseSync(restored, { readOnly: true })
  assert.equal(copy.prepare('SELECT username FROM users').get().username, 'alice')
  copy.close()
  // 首份备份同时生成周备份
  assert.ok(r.weekly)
  assert.equal(listBackups(path.join(backupDir, 'weekly')).length, 1)
})

test('health exposes backup age after a run', async () => {
  const body = await (await fetch(base + '/api/health')).json()
  assert.equal(body.backup.at, '2026-12-02T19:30:00.000Z')
  assert.ok(body.backup.ageHours > 0)
})

test('retention keeps the newest daily and weekly copies', async () => {
  for (let d = 3; d <= 14; d++)
    await runBackup({ dataDir, backupDir, env, now: new Date(`2026-12-${String(d).padStart(2, '0')}T19:30:00Z`) })
  const daily = listBackups(path.join(backupDir, 'daily'))
  assert.deepEqual(daily, [
    'sync-2026-12-12_193000Z.db.gz',
    'sync-2026-12-13_193000Z.db.gz',
    'sync-2026-12-14_193000Z.db.gz',
  ])
  // 12-06 与 12-13 是周日；只留最新 2 份周备份
  assert.deepEqual(listBackups(path.join(backupDir, 'weekly')), [
    'sync-2026-12-06_193000Z.db.gz',
    'sync-2026-12-13_193000Z.db.gz',
  ])
  // 不会留下临时文件
  assert.deepEqual(fs.readdirSync(backupDir).sort(), ['daily', 'weekly'])
})

test('off-site copy uses rclone with the configured remote', async () => {
  const calls = []
  await runBackup({
    dataDir,
    backupDir,
    env: { ...env, BACKUP_RCLONE_REMOTE: 'r2:ielts/' },
    now: new Date('2026-12-20T19:30:00Z'),
    rclone: (args) => calls.push(args),
  })
  assert.deepEqual(calls[0], ['copyto', path.join(backupDir, 'daily', 'sync-2026-12-20_193000Z.db.gz'), 'r2:ielts/daily/sync-2026-12-20_193000Z.db.gz'])
  assert.equal(calls[1][0], 'copyto')
  assert.match(calls[1][2], /^r2:ielts\/weekly\//)
  assert.deepEqual(calls[2], ['delete', '--min-age', '60d', 'r2:ielts/daily'])
})

test('a failed off-site copy fails the run and does not mark a successful backup', async () => {
  const before = fs.readFileSync(path.join(dataDir, '.last-backup'), 'utf8')
  await assert.rejects(
    runBackup({
      dataDir,
      backupDir,
      env: { ...env, BACKUP_RCLONE_REMOTE: 'r2:ielts' },
      now: new Date('2026-12-21T19:30:00Z'),
      rclone: () => { throw new Error('network down') },
    }),
    /network down/,
  )
  assert.equal(fs.readFileSync(path.join(dataDir, '.last-backup'), 'utf8'), before)
})

test('missing database is an error, not an empty backup', async () => {
  await assert.rejects(runBackup({ dataDir: path.join(dir, 'nope'), backupDir, env }), /找不到数据库/)
})

test('install.sh deploys backup.js and enables the backup timer', () => {
  const install = fs.readFileSync(path.resolve(__dirname, '../deploy/install.sh'), 'utf8')
  const copy = install.split('\n').find((l) => l.startsWith('cp "$SRC_DIR/server.js"'))
  assert.ok(copy.includes('"$SRC_DIR/backup.js"'))
  assert.ok(install.includes('systemctl enable --now my-ielts-sync-backup.timer'))
  const timer = fs.readFileSync(path.resolve(__dirname, '../deploy/my-ielts-sync-backup.timer'), 'utf8')
  assert.match(timer, /Persistent=true/)
})
