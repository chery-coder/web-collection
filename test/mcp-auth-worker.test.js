import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

/**
 * MCP 鉴权改造（Worker 端）运行时测试：
 * node:sqlite 应用全部 D1 迁移模拟生产库，worker.fetch 直调。
 * 覆盖阶段0（精确免登录名单/SDK 上报秘钥）与阶段2（mcpk_ 只读秘钥）。
 */

const here = dirname(fileURLToPath(import.meta.url))
const sha256 = (v) => createHash('sha256').update(String(v)).digest('hex')

let DatabaseSync
try { ({ DatabaseSync } = await import('node:sqlite')) } catch { DatabaseSync = null }

const worker = DatabaseSync ? (await import('../cloudflare/worker.js')).default : null
const { signJwt } = await import('../packages/auth-crypto.js')

function makeHarness() {
  const db = new DatabaseSync(':memory:')
  const dir = join(here, '..', 'cloudflare', 'migrations')
  for (const f of readdirSync(dir).sort()) db.exec(readFileSync(join(dir, f), 'utf-8'))
  const now = Date.now()
  // 两个团队各一个应用 + 一个未归属应用，均设采集秘钥
  const insApp = db.prepare(`insert into applications(app_id,name,platform,owner,enabled,sample_rate,replay_sample_rate,collect_key_hash,rules_json,team_id,created_at,updated_at)
    values(?,?,?,?,1,1,1,?,'{}',?,?,?)`)
  insApp.run('shop-pc', 'PC', 'web', 'o', sha256('eys_pc'), 'team-a', now, now)
  insApp.run('shop-h5', 'H5', 'web', 'o', sha256('eys_h5'), 'team-a', now, now)
  insApp.run('other-app', 'Other', 'web', 'o', sha256('eys_other'), 'team-b', now, now)
  // 事件：含 userId/userPhone/ip 验证 L2 裁剪
  const insEvent = db.prepare(`insert into events(id,ts,type,app_id,release_name,user_id,user_name,user_phone,session_id,url,path,name,message,props_json)
    values(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  insEvent.run('e1', now, 'error', 'shop-pc', '1.0.0', 'user-123', '张三', '13812345678', 's1', 'https://x/', '/', 'TypeError', 'boom', '{}')
  insEvent.run('e2', now, 'error', 'other-app', '1.0.0', 'user-999', '李四', '13912345678', 's2', 'https://y/', '/', 'TypeError', 'bam', '{}')
  // 告警渠道：绑定 shop-pc / 绑定 other-app / 全局
  const insCh = db.prepare(`insert into alert_channels(name,type,enabled,config_json,secret_ciphertext,app_ids_json,levels_json,metrics_json,created_at,updated_at)
    values(?,?,1,?,null,?,'[]','[]',?,?)`)
  insCh.run('pc-feishu', 'feishu', JSON.stringify({ recipients: 'a@x.com', method: 'POST' }), JSON.stringify(['shop-pc']), now, now)
  insCh.run('other-feishu', 'feishu', JSON.stringify({ recipients: 'b@x.com' }), JSON.stringify(['other-app']), now, now)
  insCh.run('global-email', 'email', JSON.stringify({ recipients: 'ops@x.com' }), JSON.stringify([]), now, now)
  // 账号：team-a owner + team-b owner，会话有效
  db.prepare(`insert into users(id,email,name,password_hash,status,created_at,updated_at) values('u-a','a@x.com','A','x','active',?,?)`).run(now, now)
  db.prepare(`insert into users(id,email,name,password_hash,status,created_at,updated_at) values('u-b','b@x.com','B','x','active',?,?)`).run(now, now)
  db.prepare(`insert into teams(id,name,slug,created_by,created_at,updated_at) values('team-a','A','a','u-a',?,?)`).run(now, now)
  db.prepare(`insert into teams(id,name,slug,created_by,created_at,updated_at) values('team-b','B','b','u-b',?,?)`).run(now, now)
  db.prepare(`insert into team_members(team_id,user_id,role,access_level,status,created_at,updated_at) values('team-a','u-a','owner','L4','active',?,?)`).run(now, now)
  db.prepare(`insert into team_members(team_id,user_id,role,access_level,status,created_at,updated_at) values('team-b','u-b','owner','L4','active',?,?)`).run(now, now)
  db.prepare(`insert into sessions(id,user_id,token_hash,expires_at,created_at) values('sid-a','u-a','h',?,?)`).run(now + 86400000, now)
  db.prepare(`insert into sessions(id,user_id,token_hash,expires_at,created_at) values('sid-b','u-b','h',?,?)`).run(now + 86400000, now)

  const env = {
    ACCOUNTS_ENABLED: '1',
    ACCOUNTS_JWT_SECRET: 'test-secret',
    ADMIN_API_KEY: 'admin-key-1',
    TESTING: '1',
    DB: {
      prepare(sql) {
        const stmt = () => db.prepare(sql)
        return {
          bind(...args) {
            return {
              run: async () => { const r = stmt().run(...args); return { meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } } },
              first: async () => stmt().get(...args) ?? null,
              all: async () => ({ results: stmt().all(...args) })
            }
          },
          run: async () => { const r = stmt().run(); return { meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } } },
          first: async () => stmt().get() ?? null,
          all: async () => ({ results: stmt().all() })
        }
      }
    },
    ASSETS: { fetch: async () => new Response('asset') }
  }
  const ctx = { waitUntil(p) { this.pending = Promise.resolve(p).catch(() => {}) } }
  async function call(method, path, { headers = {}, body } = {}) {
    const res = await worker.fetch(new Request(`https://example.com${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    }), env, ctx)
    if (ctx.pending) await ctx.pending
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text, headers: res.headers }
  }
  const jwtA = signJwt({ sub: 'u-a', sid: 'sid-a' }, 'test-secret', 3600)
  const jwtB = signJwt({ sub: 'u-b', sid: 'sid-b' }, 'test-secret', 3600)
  return { db, env, call, jwtA, jwtB, now }
}

test('阶段0：严格模式匿名遍历 /api/ 路由，只有公开名单非 401', { skip: !DatabaseSync && 'node:sqlite 不可用' }, async () => {
  const { call } = makeHarness()
  const protectedRoutes = [
    ['GET', '/api/events'], ['GET', '/api/logs'], ['GET', '/api/summary'], ['GET', '/api/issues'],
    ['GET', '/api/replays'], ['GET', '/api/traces'], ['GET', '/api/alerts'], ['GET', '/api/alert-channels'],
    ['GET', '/api/analytics/sessions'], ['GET', '/api/analytics/paths'], ['GET', '/api/analytics/click-paths'],
    ['GET', '/api/analytics/heatmap'], ['GET', '/api/analytics/live'], ['GET', '/api/applications'],
    ['GET', '/api/settings'], ['PUT', '/api/settings'], ['GET', '/api/collect-config'],
    ['PUT', '/api/collect-config'], ['GET', '/api/collect-config/history'], ['POST', '/api/collect-config/rollback'],
    ['DELETE', '/api/applications/shop-pc'], ['POST', '/api/applications/shop-pc/collect-key'],
    ['GET', '/api/monitoring/sdk?appId=shop-pc'], ['GET', '/api/sdk-size'], ['GET', '/api/monitoring/ingestion'],
    ['GET', '/api/me'], ['GET', '/api/dashboards'], ['POST', '/api/maintenance/cleanup'],
    ['GET', '/api/mcp-keys'], ['POST', '/api/mcp-keys'], ['DELETE', '/api/mcp-keys/x']
  ]
  for (const [method, path] of protectedRoutes) {
    const r = await call(method, path, { body: method === 'GET' ? undefined : {} })
    assert.equal(r.status, 401, `${method} ${path} 应 401，实际 ${r.status}`)
  }
  // 公开名单
  assert.equal((await call('GET', '/api/capabilities')).status, 200)
  assert.equal((await call('GET', '/api/brand')).status, 200)
  // 品牌写仍需鉴权（精确匹配后 PUT 不再被 /api/brand 前缀豁免）
  assert.equal((await call('PUT', '/api/brand', { body: {} })).status, 401)
})

test('阶段0：严格模式 SDK 上报/链路/自监控带采集秘钥成功，匿名/错钥拒绝', { skip: !DatabaseSync && 'node:sqlite 不可用' }, async () => {
  const { call } = makeHarness()
  const key = { 'x-app-key': 'eys_pc' }
  // collect
  assert.equal((await call('POST', '/api/collect', { headers: key, body: { events: [{ appId: 'shop-pc', type: 'track', name: 'pageview', ts: Date.now() }] } })).status, 200)
  assert.equal((await call('POST', '/api/collect', { headers: { 'x-app-key': 'wrong' }, body: { events: [{ appId: 'shop-pc', type: 'track', ts: Date.now() }] } })).status, 401)
  // spans
  const span = [{ traceId: 't1', spanId: 's1', serviceName: 'web', operationName: 'GET /', startTs: Date.now(), duration: 5 }]
  assert.equal((await call('POST', '/api/spans', { headers: key, body: span })).status, 200)
  assert.equal((await call('POST', '/api/spans', { body: span })).status, 401)
  assert.equal((await call('POST', '/api/spans', { headers: { 'x-app-key': 'wrong' }, body: span })).status, 401)
  // 自监控上报
  assert.equal((await call('POST', '/api/monitoring/sdk?appId=shop-pc', { headers: key, body: { sdkVersion: '1', sent: 1 } })).status, 200)
  assert.equal((await call('POST', '/api/monitoring/sdk?appId=shop-pc', { headers: { 'x-app-key': 'wrong' }, body: {} })).status, 401)
  // diagnostics 轮询
  assert.equal((await call('GET', '/api/diagnostics?appId=shop-pc', { headers: key })).status, 200)
  assert.equal((await call('GET', '/api/diagnostics?appId=shop-pc')).status, 401)
})

test('阶段2：mcpk_ 创建/读取范围/名单/过期吊销/跨团队（Worker）', { skip: !DatabaseSync && 'node:sqlite 不可用' }, async () => {
  const { call, jwtA, jwtB, db } = makeHarness()
  const authA = { authorization: `Bearer ${jwtA}` }
  // 跨团队创建 403（team-a 绑 team-b 的 other-app）
  let r = await call('POST', '/api/mcp-keys', { headers: authA, body: { name: 'bad', appIds: ['other-app'] } })
  assert.equal(r.status, 403)
  // 正常创建：明文只返回一次，库里只有 hash
  r = await call('POST', '/api/mcp-keys', { headers: authA, body: { name: 'workspace', appIds: ['shop-pc', 'shop-h5'] } })
  assert.equal(r.status, 201, r.text)
  const key = r.json.key
  assert.match(key, /^mcpk_/)
  assert.equal(r.json.expiresAt - r.json.createdAt, 90 * 86400000)
  const stored = db.prepare('select key_hash from mcp_keys where id=?').get(r.json.id)
  assert.equal(stored.key_hash, sha256(key))
  const keyId = r.json.id
  const mk = { 'x-mcp-key': key }
  // 范围内 200 + L2 裁剪（userId 哈希、userPhone 打码）
  r = await call('GET', '/api/events?appId=shop-pc', { headers: mk })
  assert.equal(r.status, 200, r.text)
  const item = r.json.items.find(i => i.appId === 'shop-pc')
  assert.ok(item)
  assert.match(String(item.userId), /^[0-9a-f]{8}…$/)
  assert.equal(item.userPhone, '138****5678')
  // 范围外 / 缺 appId / 双 appId 403
  assert.equal((await call('GET', '/api/events?appId=other-app', { headers: mk })).status, 403)
  assert.equal((await call('GET', '/api/events', { headers: mk })).status, 403)
  assert.equal((await call('GET', '/api/events?appId=shop-pc&appId=shop-h5', { headers: mk })).status, 403)
  assert.equal((await call('GET', '/api/events?appId=shop-pc&app_id=other-app', { headers: mk })).status, 403)
  // POST/DELETE/名单外 403
  assert.equal((await call('POST', '/api/events?appId=shop-pc', { headers: mk, body: {} })).status, 403)
  assert.equal((await call('DELETE', '/api/applications/shop-pc', { headers: mk })).status, 403)
  assert.equal((await call('GET', '/api/applications?appId=shop-pc', { headers: mk })).status, 403)
  assert.equal((await call('GET', '/api/settings?appId=shop-pc', { headers: mk })).status, 403)
  // 告警渠道：绑定+全局，全局只给名称和类型
  r = await call('GET', '/api/alert-channels?appId=shop-pc', { headers: mk })
  assert.equal(r.status, 200, r.text)
  assert.deepEqual(r.json.items.map(i => i.name).sort(), ['global-email', 'pc-feishu'])
  const global = r.json.items.find(i => i.name === 'global-email')
  assert.equal(global.config, undefined)
  const bound = r.json.items.find(i => i.name === 'pc-feishu')
  assert.equal(bound.config.recipients, undefined)
  // 列表不返回秘钥；team-b 看不到 team-a 的秘钥
  r = await call('GET', '/api/mcp-keys', { headers: authA })
  assert.equal(r.json.items.length, 1)
  assert.equal(r.json.items[0].key, undefined)
  assert.equal(r.json.items[0].key_hash, undefined)
  r = await call('GET', '/api/mcp-keys', { headers: { authorization: `Bearer ${jwtB}` } })
  assert.equal(r.json.items.length, 0)
  // 过期 401
  db.prepare('update mcp_keys set expires_at=? where id=?').run(Date.now() - 1000, keyId)
  assert.equal((await call('GET', '/api/events?appId=shop-pc', { headers: mk })).status, 401)
  db.prepare('update mcp_keys set expires_at=? where id=?').run(Date.now() + 86400000, keyId)
  assert.equal((await call('GET', '/api/events?appId=shop-pc', { headers: mk })).status, 200)
  // 吊销后立即 401；审计日志有创建/吊销记录
  r = await call('DELETE', `/api/mcp-keys/${keyId}`, { headers: authA })
  assert.equal(r.status, 200)
  assert.equal((await call('GET', '/api/events?appId=shop-pc', { headers: mk })).status, 401)
  const audits = db.prepare("select action from audit_logs where target_type='mcp_key' order by created_at").all()
  assert.deepEqual(audits.map(a => a.action), ['mcp_key_create', 'mcp_key_revoke'])
})

test('阶段2/3：采集秘钥过渡期读单应用范围 + 弃用头（Worker）', { skip: !DatabaseSync && 'node:sqlite 不可用' }, async () => {
  const { call } = makeHarness()
  const ck = { 'x-app-key': 'eys_pc' }
  let r = await call('GET', '/api/events?appId=shop-pc', { headers: ck })
  assert.equal(r.status, 200, r.text)
  assert.match(r.headers.get('x-mcp-deprecation') || '', /mcpk_/)
  assert.equal((await call('GET', '/api/events?appId=other-app', { headers: ck })).status, 403)
  assert.equal((await call('GET', '/api/events', { headers: ck })).status, 403)
  // 错的采集秘钥回落匿名严格门 401
  assert.equal((await call('GET', '/api/events?appId=shop-pc', { headers: { 'x-app-key': 'wrong' } })).status, 401)
})
