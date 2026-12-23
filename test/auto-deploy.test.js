const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path'),
  http = require('node:http')
const { spawn, execFileSync } = require('node:child_process')

const script = path.resolve(__dirname, '../deploy/auto-deploy.sh')
// 假的线上程序：和真服务一样从 REVISION 读版本；LIVE 只在“正式启动”时有，用来模拟试启动通过、上线后异常
const serverJs = (extra = '') => `
const fs = require('fs'), http = require('http'), path = require('path')
${extra}
const version = fs.readFileSync(path.join(__dirname, 'REVISION'), 'utf8').trim()
http.createServer((q, r) => r.end(JSON.stringify({ ok: true, version }))).listen(process.env.PORT, '127.0.0.1')
`
const freePort = () =>
  new Promise((resolve) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-deploy-'))
  fs.chmodSync(dir, 0o755) // 以 root 跑测试时更新器会切换到 nobody，目录要能进入
  const repo = path.join(dir, 'repo'),
    app = path.join(dir, 'app'),
    bin = path.join(dir, 'bin')
  for (const d of [repo, bin, path.join(app, 'data'), path.join(app, 'node_modules')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(app, 'data/sync.db'), 'user data')
  fs.writeFileSync(path.join(app, 'node_modules/old'), 'old')
  fs.writeFileSync(path.join(app, 'server.js'), serverJs())
  fs.writeFileSync(path.join(app, 'REVISION'), 'old\n')
  const port = await freePort(),
    smokePort = await freePort()
  fs.writeFileSync(
    path.join(bin, 'systemctl'),
    `#!/usr/bin/env bash
echo "$*" >> ${dir}/systemctl.log
[ ! -f ${dir}/pid ] || kill "$(cat ${dir}/pid)" 2>/dev/null
PORT=${port} LIVE=1 node ${app}/server.js >/dev/null 2>&1 &
echo $! > ${dir}/pid
`,
    { mode: 0o755 },
  )
  const git = (...a) =>
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  let checks = [{ status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } }]
  const api = http.createServer((q, r) => r.end(JSON.stringify({ check_runs: checks })))
  await new Promise((r) => api.listen(0, '127.0.0.1', r))
  t.after(() => {
    api.close()
    try {
      process.kill(Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8')))
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const log = path.join(dir, 'systemctl.log')
  return {
    app,
    read: (f) => fs.readFileSync(path.join(app, f), 'utf8'),
    restarts: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []),
    setChecks: (c) => (checks = c),
    commit(server) {
      const pkg = { name: 'x', version: '1.0.0' }
      const files = {
        'server.js': server,
        'extra.js': '// new module',
        'package.json': JSON.stringify(pkg),
        'package-lock.json': JSON.stringify({ ...pkg, lockfileVersion: 3, requires: true, packages: { '': pkg } }),
      }
      for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(repo, f), c)
      git('add', '-A')
      git('commit', '-q', '-m', 'x')
      return git('rev-parse', 'HEAD')
    },
    run: () =>
      new Promise((resolve) => {
        let out = ''
        const p = spawn('bash', [script], {
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            REPO_URL: repo,
            API_URL: `http://127.0.0.1:${api.address().port}`,
            NO_PROXY: '127.0.0.1',
            no_proxy: '127.0.0.1',
            APP_DIR: app,
            STATE_DIR: path.join(dir, 'state'),
            PORT: String(port),
            SMOKE_PORT: String(smokePort),
            HEALTH_TRIES: '4',
          },
        })
        p.stdout.on('data', (d) => (out += d))
        p.stderr.on('data', (d) => (out += d))
        p.on('exit', (code) => resolve({ code, out }))
      }),
  }
}

test('deploys a tested commit once, restarts only the sync service and leaves data alone', async (t) => {
  const s = await setup(t)
  const sha = s.commit(serverJs())
  const r = await s.run()
  assert.equal(r.code, 0, r.out)
  assert.equal(s.read('REVISION').trim(), sha)
  assert.equal(s.read('extra.js'), '// new module')
  assert.equal(s.read('data/sync.db'), 'user data')
  assert.equal((await s.run()).code, 0)
  assert.deepEqual(s.restarts(), ['restart my-ielts-sync'])
})

test('waits while CI is pending, missing or failed', async (t) => {
  const s = await setup(t)
  s.commit(serverJs())
  const app = { slug: 'github-actions' }
  for (const c of [
    [],
    [{ status: 'in_progress', conclusion: null, app }],
    [{ status: 'completed', conclusion: 'failure', app }],
    [{ status: 'completed', conclusion: 'success', app: { slug: 'other' } }],
  ]) {
    s.setChecks(c)
    const r = await s.run()
    assert.equal(r.code, 0, r.out)
    assert.equal(s.read('REVISION').trim(), 'old')
  }
  assert.deepEqual(s.restarts(), [])
})

test('a version that cannot start never reaches the live directory and is not retried', async (t) => {
  const s = await setup(t)
  s.commit(serverJs('throw new Error("boom")'))
  const r = await s.run()
  assert.equal(r.code, 1)
  assert.match(r.out, /boom/)
  assert.equal(s.read('REVISION').trim(), 'old')
  assert.deepEqual(s.restarts(), [])
  assert.equal((await s.run()).code, 0)
})

test('rolls back files, dependencies and revision when the live service fails', async (t) => {
  const s = await setup(t)
  s.commit(serverJs('if (process.env.LIVE) process.exit(1)'))
  const r = await s.run()
  assert.equal(r.code, 1)
  assert.match(r.out, /已换回旧版本，服务正常/)
  assert.equal(s.read('REVISION').trim(), 'old')
  assert.equal(s.read('server.js'), serverJs())
  assert.equal(s.read('node_modules/old'), 'old')
  assert.equal(fs.existsSync(path.join(s.app, 'extra.js')), false)
})
