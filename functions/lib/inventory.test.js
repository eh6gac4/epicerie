// @vitest-environment node
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { beforeEach, afterEach, describe, it, expect } from 'vitest'
import { onRequest } from '../api/[[route]].js'
import { signSession } from './telegramAuth.js'

let sqlite, env, session
function d1(db) {
  return {
    prepare(sql) {
      const stmt = db.prepare(sql)
      let args = []
      return {
        bind(...values) { args = values; return this },
        async first() { return stmt.get(...args) ?? null },
        async all() { return { results: stmt.all(...args) } },
        async run() { return { meta: { changes: stmt.run(...args).changes } } },
      }
    },
  }
}

async function request(path, method, body, auth) {
  const background = []
  const response = await onRequest({
    request: new Request('https://shop.example/api/' + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...auth },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
    waitUntil(promise) { background.push(promise) },
  })
  await Promise.all(background)
  return { status: response.status, body: await response.json() }
}

async function call(name, args = {}) {
  const response = await request('mcp', 'POST', {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  }, { Authorization: 'Bearer ' + env.MCP_TOKEN })
  expect(response.status).toBe(200)
  const { result } = response.body
  return { isError: result.isError, value: JSON.parse(result.content[0].text) }
}

function rest(method = 'GET', suffix = '', body) {
  return request('inventory' + suffix, method, body, { 'X-Session-Token': session })
}

beforeEach(async () => {
  sqlite = new DatabaseSync(':memory:')
  sqlite.exec(readFileSync(new URL('../../schema.sql', import.meta.url), 'utf8'))
  sqlite.exec(`INSERT INTO lists VALUES ('new','New','AAAAAA',101,9),
    ('foreign','Private','BBBBBB',202,1),('old','Old','CCCCCC',101,2);
    INSERT INTO list_members(list_id,tg_user_id,joined_at) VALUES ('new',101,1),('old',101,2),('foreign',202,1);`)
  env = {
    DB: d1(sqlite), MCP_TOKEN: 'inventory-test-token', MCP_USER_ID: '101',
    TELEGRAM_BOT_TOKEN: 'inventory-test-telegram-secret',
  }
  session = (await signSession(101, env.TELEGRAM_BOT_TOKEN)).token
})
afterEach(() => sqlite.close())

describe('inventory MCP and REST', () => {
  it('migrates an existing database and can be applied again', () => {
    const legacy = new DatabaseSync(':memory:')
    try {
      legacy.exec("CREATE TABLE items (id TEXT PRIMARY KEY); INSERT INTO items VALUES ('legacy');")
      const migration = readFileSync(new URL('../../migrate_inventory.sql', import.meta.url), 'utf8')
      legacy.exec(migration)
      legacy.exec("INSERT INTO inventory_items (id,user_id,name,created_at,updated_at) VALUES ('stock',101,'Milk',1,1)")
      legacy.exec(migration)
      expect(legacy.prepare('SELECT id FROM items').get().id).toBe('legacy')
      expect(legacy.prepare('SELECT quantity, unit, location FROM inventory_items').get())
        .toEqual({ quantity: 0, unit: '', location: '冷蔵' })
    } finally {
      legacy.close()
    }
  })

  it('adds stock by trimmed name and preserves unspecified or null fields', async () => {
    const first = await call('add_inventory_item', {
      name: ' 牛乳 ', quantity: 1.5, unit: '本', location: '冷凍', threshold: 0.5,
      expires_on: '2026-12-01', shopping_list_id: 'new',
    })
    expect(first.isError).toBe(false)
    expect(first.value).toMatchObject({ name: '牛乳', quantity: 1.5, user_id: 101 })
    const second = await call('add_inventory_item', {
      name: '牛乳', quantity: 2, unit: '袋', threshold: null, expires_on: null, shopping_list_id: null,
    })
    expect(second.isError).toBe(false)
    expect(second.value).toMatchObject({
      id: first.value.id, quantity: 3.5, unit: '袋', location: '冷凍', threshold: 0.5,
      expires_on: '2026-12-01', shopping_list_id: 'new',
    })
    expect((await call('list_inventory')).value).toEqual([second.value])
  })

  it('replenishes pack rice on the oldest accessible list and clamps stock at zero', async () => {
    const { value: item } = await call('add_inventory_item', { name: 'パックごはん', quantity: 10, threshold: 3, unit: '袋' })
    const adjusted = await call('adjust_inventory', { item_id: item.id, name: 'other', delta: -8 })
    expect(adjusted.isError).toBe(false)
    expect(adjusted.value).toMatchObject({ quantity: 2, replenished: true, shopping_list_id: 'old' })

    const repeated = await call('adjust_inventory', { name: ' パックごはん ', delta: -1 })
    expect(repeated.value).toMatchObject({ quantity: 1, replenished: false, shopping_list_id: 'old' })
    expect((await call('adjust_inventory', { item_id: item.id, delta: -100 })).value.quantity).toBe(0)
    const rows = sqlite.prepare('SELECT list_id, name, checked, added_by, quantity, unit, auto_order, category FROM items').all()
    expect(rows).toEqual([{
      list_id: 'old', name: 'パックごはん', checked: 0, added_by: 101,
      quantity: null, unit: '袋', auto_order: 0, category: expect.any(String),
    }])
  })

  it('uses an accessible preferred list and replenishes once across concurrent adjustments', async () => {
    const { value: item } = await call('add_inventory_item', {
      name: 'にんじん', quantity: 3, threshold: 2, shopping_list_id: 'new',
    })
    sqlite.exec(`INSERT INTO items(id,list_id,name,checked,added_by,created_at,updated_at)
      VALUES ('purchased','new','にんじん',1,101,1,1)`)
    const results = await Promise.all([
      call('adjust_inventory', { item_id: item.id, delta: -1 }),
      call('adjust_inventory', { item_id: item.id, delta: -1 }),
    ])
    expect(results.every(result => !result.isError && result.value.shopping_list_id === 'new')).toBe(true)
    expect(results.filter(result => result.value.replenished)).toHaveLength(1)
    expect((await call('list_inventory')).value[0].quantity).toBe(1)
    expect(sqlite.prepare('SELECT list_id, category FROM items WHERE checked = 0').all())
      .toEqual([{ list_id: 'new', category: '野菜・果物' }])
  })

  it('sets and clears the threshold and falls back if the preferred list is inaccessible', async () => {
    const { value: item } = await call('add_inventory_item', { name: '豆腐', shopping_list_id: 'foreign' })
    expect(item.quantity).toBe(0)
    const changed = await call('set_inventory_threshold', { name: '豆腐', threshold: 1 })
    expect(changed.isError).toBe(false)
    expect(changed.value).toMatchObject({ id: item.id, threshold: 1, shopping_list_id: 'foreign' })
    expect(sqlite.prepare('SELECT list_id FROM items').all()).toEqual([{ list_id: 'old' }])
    expect((await call('set_inventory_threshold', { item_id: item.id, threshold: null })).value.threshold).toBeNull()
    expect((await call('adjust_inventory', { item_id: item.id, delta: 1 })).value)
      .toMatchObject({ replenished: false, shopping_list_id: null })
  })

  it('returns no replenishment destination when the user has no accessible lists', async () => {
    sqlite.exec('DELETE FROM list_members WHERE tg_user_id = 101')
    await call('add_inventory_item', { name: '卵', threshold: 2, shopping_list_id: 'foreign' })
    expect((await call('adjust_inventory', { name: '卵', delta: -1 })).value)
      .toMatchObject({ quantity: 0, replenished: false, shopping_list_id: null })
    expect(sqlite.prepare('SELECT id FROM items').all()).toEqual([])
  })

  it('isolates users and removes a matching item by name', async () => {
    env.MCP_USER_ID = '202'
    const { value: foreign } = await call('add_inventory_item', { name: 'Foreign' })
    env.MCP_USER_ID = '101'
    await call('add_inventory_item', { name: 'My item' })
    expect((await call('list_inventory')).value.map(item => item.name)).toEqual(['My item'])
    for (const [name, data] of [
      ['adjust_inventory', { delta: 1 }], ['set_inventory_threshold', { threshold: 1 }], ['remove_inventory_item', {}],
    ]) {
      expect(await call(name, { item_id: foreign.id, ...data }))
        .toEqual({ isError: true, value: { error: 'Not found' } })
    }
    expect((await rest('PATCH', '/' + foreign.id, { quantity: 4 })).status).toBe(404)
    expect((await rest('DELETE', '/' + foreign.id)).status).toBe(404)
    expect(await call('remove_inventory_item', { name: ' My item ' })).toEqual({ isError: false, value: { ok: true } })
    expect((await call('list_inventory')).value).toEqual([])
  })

  it('uses the shared data user in both REST and MCP', async () => {
    env.SHARED_DATA_MODE = 'true'
    sqlite.exec('INSERT INTO shared_telegram_users VALUES (101), (202)')
    const created = await rest('POST', '', { name: '共用' })
    expect(created.body.user_id).toBe(0)
    env.MCP_USER_ID = '202'
    expect((await call('list_inventory')).value).toEqual([created.body])
  })

  it.each([
    ['adjust_inventory', { name: 'Milk' }],
    ['adjust_inventory', { delta: 1 }],
    ['adjust_inventory', { name: 'Milk', delta: 0 }],
    ['adjust_inventory', { name: 'Missing', delta: 1 }],
    ['add_inventory_item', { name: 'Milk', location: '戸棚' }],
    ['add_inventory_item', { name: 'Milk', expires_on: '2026/12/01' }],
    ['add_inventory_item', { name: 'Milk', threshold: -1 }],
    ['set_inventory_threshold', { name: 'Milk' }],
    ['remove_inventory_item', {}],
  ])('returns a tool error for %s with %j', async (name, args) => {
    expect((await call(name, args)).isError).toBe(true)
  })

  it('authenticates REST, sorts stock, and supports partial updates and deletion', async () => {
    expect((await request('inventory', 'GET')).status).toBe(401)
    const added = await rest('POST', '', { name: 'Milk', quantity: 7, location: '冷蔵', unit: '本' })
    expect(added.status).toBe(200)
    await rest('POST', '', { name: 'Beans', location: '冷凍' })
    await rest('POST', '', { name: 'Juice', location: '冷蔵' })
    expect((await rest()).body.map(item => item.name)).toEqual(['Beans', 'Juice', 'Milk'])
    const path = '/' + added.body.id
    const updated = await rest('PATCH', path, {
      name: ' 牛乳 ', quantity: 1.5, location: '常温', threshold: 2, expires_on: '2026-12-01', shopping_list_id: 'new',
    })
    expect(updated.body).toMatchObject({
      name: '牛乳', quantity: 1.5, unit: '本', location: '常温', threshold: 2, expires_on: '2026-12-01', shopping_list_id: 'new',
    })
    expect(sqlite.prepare('SELECT list_id, name FROM items').all()).toEqual([{ list_id: 'new', name: '牛乳' }])
    const cleared = await rest('PATCH', path, { expires_on: null, threshold: null, shopping_list_id: null })
    expect(cleared.body).toMatchObject({ expires_on: null, threshold: null, shopping_list_id: null, quantity: 1.5 })
    expect((await rest('POST', path + '/adjust', { delta: -1 })).body.quantity).toBe(0.5)
    for (const body of [{ quantity: -1 }, { location: '戸棚' }, { threshold: '1' }, { expires_on: '2026-02-30' }]) {
      expect((await rest('PATCH', path, body)).status).toBe(400)
    }
    expect((await rest('PATCH', path, { name: 'Beans' })).status).toBe(409)
    expect((await rest('DELETE', path)).body).toEqual({ ok: true })
    expect((await rest('POST', path + '/adjust', { delta: -1 })).status).toBe(404)
  })
})
