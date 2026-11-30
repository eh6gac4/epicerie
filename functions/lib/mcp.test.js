// @vitest-environment node
import { DatabaseSync } from 'node:sqlite'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { beforeEach, afterEach, describe, it, expect } from 'vitest'
import { onRequest } from '../api/[[route]].js'

let sqlite, env
function d1(db) {
  return {
    prepare(sql) {
      const stmt = db.prepare(sql)
      let args = []
      return {
        bind(...values) { args = values; return this },
        async first() { return stmt.get(...args) || null },
        async all() { return { results: stmt.all(...args) } },
        async run() { const result = stmt.run(...args); return { meta: { changes: result.changes } } },
      }
    },
    async batch(statements) { return Promise.all(statements.map(stmt => stmt.run())) },
  }
}

async function request(message, authorization = `Bearer ${env.MCP_TOKEN}`) {
  const background = []
  const response = await onRequest({
    request: new Request('https://shop.example/api/mcp', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(authorization ? { Authorization: authorization } : {}) },
      body: typeof message === 'string' ? message : JSON.stringify(message),
    }), env, waitUntil(promise) { background.push(promise) },
  })
  await Promise.all(background)
  return response
}
const rpc = (method, params) => ({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) })
async function call(name, args = {}) {
  const response = await request(rpc('tools/call', { name, arguments: args }))
  expect(response.status).toBe(200)
  const { result } = await response.json()
  return { ...result, value: JSON.parse(result.content[0].text) }
}
beforeEach(() => {
  sqlite = new DatabaseSync(':memory:')
  sqlite.exec(readFileSync(new URL('../../schema.sql', import.meta.url), 'utf8'))
  sqlite.exec(`INSERT INTO lists VALUES ('mine','Groceries','AAAAAA',101,1),('foreign','Private','BBBBBB',202,2);
    INSERT INTO list_members(list_id,tg_user_id,joined_at) VALUES ('mine',101,1),('foreign',202,1);
    INSERT INTO items(id,list_id,name,checked,added_by,created_at,updated_at,quantity,category)
    VALUES ('milk','mine','Milk',0,101,1,1,'2','その他'),('bread','mine','Bread',1,101,2,2,NULL,'その他'),('secret','foreign','Secret',0,202,1,1,NULL,'その他');`)
  env = { DB: d1(sqlite), MCP_TOKEN: randomBytes(32).toString('hex'), MCP_USER_ID: '101' }
})
afterEach(() => sqlite.close())

describe('MCP Streamable HTTP', () => {
  it('requires a bearer token', async () => {
    for (const token of [null, `Bearer ${randomBytes(32).toString('hex')}`, `Basic ${env.MCP_TOKEN}`]) {
      const response = await request(rpc('initialize'), token)
      expect(response.status).toBe(401)
      expect((await response.json()).error.code).toBe(-32001)
    }
  })
  it('returns 503 when the token is unconfigured', async () => {
    delete env.MCP_TOKEN
    expect((await request(rpc('initialize'), null)).status).toBe(503)
  })
  it.each([undefined, '', 'invalid', '1.5', '0', '-1', '9007199254740992'])('rejects invalid MCP_USER_ID %s', async value => {
    env.MCP_USER_ID = value
    expect((await request(rpc('initialize'))).status).toBe(503)
  })
  it('initializes without a session', async () => {
    const response = await request(rpc('initialize'))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(response.headers.get('mcp-session-id')).toBeNull()
    expect(await response.json()).toEqual({ jsonrpc: '2.0', id: 1, result: {
      protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'epicerie-mcp', version: '1.0.0' },
    } })
  })
  it('pings and lists all tool schemas', async () => {
    expect(await (await request(rpc('ping'))).json()).toEqual({ jsonrpc: '2.0', id: 1, result: {} })
    const { result } = await (await request(rpc('tools/list'))).json()
    expect(result.tools.map(tool => tool.name)).toEqual([
      'list_lists', 'list_items', 'add_item', 'set_purchased', 'set_auto_order', 'remove_item',
      'list_inventory', 'add_inventory_item', 'adjust_inventory', 'set_inventory_threshold', 'remove_inventory_item',
    ])
    expect(result.tools.every(tool => tool.inputSchema.type === 'object')).toBe(true)
  })
  it('acknowledges notifications without executing tools', async () => {
    for (const message of [{ jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', method: 'tools/call', params: { name: 'remove_item', arguments: { item_id: 'milk' } } }]) {
      const response = await request(message)
      expect(response.status).toBe(202)
      expect(await response.text()).toBe('')
    }
    expect(sqlite.prepare("SELECT id FROM items WHERE id='milk'").get()).toBeTruthy()
  })
  it('returns JSON-RPC errors for malformed requests and unknown methods', async () => {
    for (const [message, code] of [['{', -32700], [[], -32600], [{ method: 'ping' }, -32600], [rpc('unknown'), -32601]]) {
      expect((await (await request(message)).json()).error.code).toBe(code)
    }
  })
  it('lists only accessible lists with counts', async () => {
    const result = await call('list_lists')
    expect(result.isError).toBe(false)
    expect(result.value).toEqual([{ id: 'mine', name: 'Groceries', item_count: 2, checked_count: 1 }])
  })
  it('defaults to unpurchased items and preserves model fields', async () => {
    const result = await call('list_items', { list_id: 'mine' })
    expect(result.value).toHaveLength(1)
    expect(result.value[0]).toMatchObject({ id: 'milk', checked: false, auto_order: false, quantity: '2', category: 'その他' })
    expect((await call('list_items', { list_id: 'mine', include_purchased: true })).value).toHaveLength(2)
  })
  it('adds, updates, and removes through the API handlers', async () => {
    const created = await call('add_item', { list_id: 'mine', name: ' にんじん ', quantity: '3' })
    expect(created.isError).toBe(false)
    expect(created.value).toMatchObject({ name: 'にんじん', quantity: '3', category: '野菜・果物', added_by: 101, checked: false, auto_order: false })
    const item_id = created.value.id
    for (const purchased of [true, false]) {
      expect((await call('set_purchased', { item_id, purchased })).isError).toBe(false)
      expect(sqlite.prepare('SELECT checked FROM items WHERE id=?').get(item_id).checked).toBe(Number(purchased))
    }
    expect((await call('remove_item', { item_id })).value).toEqual({ ok: true })
    expect(sqlite.prepare('SELECT id FROM items WHERE id=?').get(item_id)).toBeUndefined()
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM user_logs WHERE tg_user_id=101').get().count).toBe(4)
  })
  it('creates opted-in items and toggles automatic ordering in storage and list results', async () => {
    const created = await call('add_item', { list_id: 'mine', name: 'にんじん', auto_order: true })
    expect(created.isError).toBe(false)
    expect(created.value.auto_order).toBe(true)
    const item_id = created.value.id
    for (const auto_order of [false, true]) {
      expect((await call('set_auto_order', { item_id, auto_order })).isError).toBe(false)
      expect(sqlite.prepare('SELECT auto_order FROM items WHERE id=?').get(item_id).auto_order).toBe(Number(auto_order))
      const listed = await call('list_items', { list_id: 'mine' })
      expect(listed.value.find(item => item.id === item_id).auto_order).toBe(auto_order)
    }
  })
  it('migrates existing items to automatic ordering OFF', () => {
    const legacy = new DatabaseSync(':memory:')
    try {
      legacy.exec("CREATE TABLE items (id TEXT PRIMARY KEY); INSERT INTO items VALUES ('legacy');")
      legacy.exec(readFileSync(new URL('../../migrate_auto_order.sql', import.meta.url), 'utf8'))
      expect(legacy.prepare('SELECT auto_order FROM items').get().auto_order).toBe(0)
    } finally { legacy.close() }
  })
  it.each([
    ['set_auto_order', { item_id: 'secret', auto_order: true }],
    ['set_auto_order', { item_id: 'missing', auto_order: true }],
    ['list_items', { list_id: 'foreign' }], ['add_item', { list_id: 'foreign', name: 'Intrusion' }],
    ['set_purchased', { item_id: 'secret', purchased: true }], ['remove_item', { item_id: 'secret' }],
    ['remove_item', { item_id: 'missing' }],
  ])('rejects unauthorized or missing targets for %s', async (name, args) => {
    const result = await call(name, args)
    expect(result.isError).toBe(true)
    expect(result.value.error).toBeTruthy()
    expect(sqlite.prepare("SELECT checked FROM items WHERE id='secret'").get().checked).toBe(0)
  })
  it.each([
    ['set_auto_order', { item_id: 'milk' }],
    ['set_auto_order', { auto_order: true }],
    ['set_auto_order', { item_id: 'milk', auto_order: 'false' }],
    ['add_item', { list_id: 'mine', name: 'Milk', auto_order: 1 }],
    ['unknown', {}], ['add_item', { list_id: 'mine', name: ' ' }],
    ['set_purchased', { item_id: 'milk', purchased: 'false' }], ['list_items', { list_id: 'mine', include_purchased: 1 }],
    ['list_lists', { user_id: 202 }], ['add_item', { list_id: 'mine', name: 'Milk', quantity: {} }],
  ])('returns a tool error for invalid arguments to %s', async (name, args) => {
    expect((await call(name, args)).isError).toBe(true)
  })
  it('requires shared enrollment and uses the shared data user', async () => {
    env.SHARED_DATA_MODE = 'true'
    expect((await request(rpc('initialize'))).status).toBe(401)
    sqlite.exec(`INSERT INTO shared_telegram_users(tg_user_id) VALUES (101);
      UPDATE list_members SET tg_user_id=0 WHERE list_id='mine';`)
    expect((await call('list_lists')).value.map(list => list.id)).toEqual(['mine'])
    const result = await call('add_item', { list_id: 'mine', name: 'にんじん' })
    expect(result.value.added_by).toBe(0)
    const log = sqlite.prepare("SELECT tg_user_id,details FROM user_logs WHERE action='CREATE_ITEM'").get()
    expect(log.tg_user_id).toBe(0)
    expect(JSON.parse(log.details).actor.id).toBe(101)
  })
  it('does not authorize other API routes with the MCP token', async () => {
    const response = await onRequest({ request: new Request('https://shop.example/api/lists', {
      headers: { Authorization: `Bearer ${env.MCP_TOKEN}` },
    }), env, waitUntil() {} })
    expect(response.status).toBe(401)
  })
})
