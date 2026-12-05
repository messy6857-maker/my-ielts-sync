const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path')
const { spawnSync } = require('node:child_process')
const install = fs.readFileSync(path.resolve(__dirname, '../deploy/install.sh'), 'utf8')
const fn = install.slice(install.indexOf('caddy_serves_domain() {'), install.indexOf('CADDY_WRITE=0'))
// 线上真实结构：主站、API、其他站点共用一个 Caddyfile
const live = `# 域名路由
# api.messyey.com     -> IELTS API
messyey.com, www.messyey.com {
\thandle /api/* {
\t\treverse_proxy 127.0.0.1:3001
\t}
}

api.messyey.com {
\treverse_proxy 127.0.0.1:3001
}

sign.messyey.com {
\treverse_proxy 127.0.0.1:8080
}
`
function serves(content, domain) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'caddy-'))
  const file = path.join(dir, 'Caddyfile')
  fs.writeFileSync(file, content)
  const r = spawnSync('bash', ['-c', `${fn}\ncaddy_serves_domain "$1" "$2"`, 'x', file, domain])
  fs.rmSync(dir, { recursive: true, force: true })
  return r.status === 0
}

test('detects a domain already served by an existing multi-site Caddyfile', () => {
  assert.equal(serves(live, 'api.messyey.com'), true)
  assert.equal(serves(live, 'messyey.com'), true)
  assert.equal(serves(live, 'www.messyey.com'), true)
})

test('does not match subdomains, parents, comments or dots as wildcards', () => {
  assert.equal(serves(live, 'messyey.co'), false)
  assert.equal(serves(live, 'x.api.messyey.com'), false)
  assert.equal(serves('# api.messyey.com\nfoo.com {\n}\n', 'api.messyey.com'), false)
  assert.equal(serves('apiXmessyey.com {\n}\n', 'api.messyey.com'), false)
  assert.equal(serves('https://api.messyey.com:443 {\n}\n', 'api.messyey.com'), true)
})

test('an existing Caddyfile is only overwritten when empty, the package default, or forced', () => {
  const step = install.slice(install.indexOf('CADDY_WRITE=0'), install.indexOf('sleep 3\n', install.indexOf('CADDY_WRITE=0')))
  assert.ok(step.includes('[ ! -s /etc/caddy/Caddyfile ]'))
  assert.ok(step.includes('CADDY_OVERWRITE'))
  assert.ok(step.indexOf('if [ "$CADDY_WRITE" = 1 ]') < step.indexOf('cp "$CADDY_CANDIDATE" /etc/caddy/Caddyfile'))
})
