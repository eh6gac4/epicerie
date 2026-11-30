import { createMcpHandler } from '../lib/mcp.js'
import { SHARED_USER_ID } from '../lib/sharedWorkspace.js'
import { agentAccounts } from '../lib/agentAccounts.js'
import { auth, requireUser } from '../lib/auth.js'
import { Hono } from 'hono'
import { Buffer } from 'node:buffer'
import { categorize, categorizeBatch } from '../lib/categorize.js'
import { extractItemsFromMedia } from '../lib/extractItems.js'

const app = new Hono().basePath('/api')

app.post('/mcp', createMcpHandler({
  listLists, listItems, addItem, updateItem, removeItem,
  listInventory, upsertInventory, adjustInventory, setInventoryThreshold, removeInventoryTarget,
}))

app.route('/auth', auth)
app.use('*', requireUser)
app.route('/accounts', agentAccounts)
app.route('/agent-accounts', agentAccounts)

// GET /api/lists — アクティブ・アーカイブ済み両方を含めて返す（lm.archived_at で判別）
app.get('/lists', async (c) => listLists(c))

async function listLists(c) {
  const userId = c.get('userId')
  const allowedIds = c.get('agent')?.listIds
  const listFilter = allowedIds ? `AND l.id IN (${allowedIds.map(() => '?').join(',')})` : ''
  const { results } = await c.env.DB.prepare(`
    SELECT l.id, l.name, l.share_code, l.created_by, lm.archived_at,
           COUNT(i.id) AS item_count,
           SUM(CASE WHEN i.checked = 1 THEN 1 ELSE 0 END) AS checked_count
    FROM lists l
    JOIN list_members lm ON l.id = lm.list_id
    LEFT JOIN items i ON l.id = i.list_id
    WHERE lm.tg_user_id = ? ${listFilter}
    GROUP BY l.id
    ORDER BY lm.archived_at IS NOT NULL ASC, l.created_at DESC
  `).bind(userId, ...(allowedIds || [])).all()
  return c.json(allowedIds ? results.map(({ share_code, ...list }) => list) : results)
}

// POST /api/lists/:id/archive
app.post('/lists/:id/archive', async (c) => {
  const userId = c.get('userId')
  const listId = c.req.param('id')
  if (!await hasAccess(c.env.DB, listId, userId)) return c.json({ error: 'Not found' }, 404)

  await c.env.DB.prepare('UPDATE list_members SET archived_at = ? WHERE list_id = ? AND tg_user_id = ?')
    .bind(Date.now(), listId, userId).run()

  logUserAction(c, 'ARCHIVE_LIST', listId)
  return c.json({ ok: true })
})

// POST /api/lists/:id/unarchive
app.post('/lists/:id/unarchive', async (c) => {
  const userId = c.get('userId')
  const listId = c.req.param('id')
  if (!await hasAccess(c.env.DB, listId, userId)) return c.json({ error: 'Not found' }, 404)

  await c.env.DB.prepare('UPDATE list_members SET archived_at = NULL WHERE list_id = ? AND tg_user_id = ?')
    .bind(listId, userId).run()

  logUserAction(c, 'UNARCHIVE_LIST', listId)
  return c.json({ ok: true })
})

// DELETE /api/lists/:id/members/me — 自分がリストから抜ける（作成者は不可）
app.delete('/lists/:id/members/me', async (c) => {
  const userId = c.get('userId')
  const listId = c.req.param('id')
  if (!await hasAccess(c.env.DB, listId, userId)) return c.json({ error: 'Not found' }, 404)

  const list = await c.env.DB.prepare('SELECT created_by FROM lists WHERE id = ?').bind(listId).first()
  if (c.get('user')?.shared) return c.json({ error: '共有リストからは退出できません（アーカイブしてください）' }, 403)
  if (list?.created_by === userId) {
    return c.json({ error: '作成者は退出できません（削除してください）' }, 403)
  }

  await c.env.DB.prepare('DELETE FROM list_members WHERE list_id = ? AND tg_user_id = ?')
    .bind(listId, userId).run()

  logUserAction(c, 'LEAVE_LIST', listId)
  return c.json({ ok: true })
})

// POST /api/lists
app.post('/lists', async (c) => {
  const userId = c.get('userId')
  const { name } = await c.req.json()
  if (!name?.trim()) return c.json({ error: 'Name required' }, 400)

  const id = crypto.randomUUID()
  const shareCode = generateShareCode()
  const now = Date.now()

  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO lists (id, name, share_code, created_by, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(id, name.trim(), shareCode, userId, now),
    c.env.DB.prepare('INSERT INTO list_members (list_id, tg_user_id, joined_at) VALUES (?, ?, ?)')
      .bind(id, userId, now),
  ])

  logUserAction(c, 'CREATE_LIST', id, null, { name: name.trim() })
  return c.json({ id, name: name.trim(), share_code: shareCode, created_by: userId })
})

// POST /api/lists/join
app.post('/lists/join', async (c) => {
  const userId = c.get('userId')
  const { shareCode } = await c.req.json()
  if (!shareCode) return c.json({ error: 'Share code required' }, 400)

  const list = await c.env.DB.prepare('SELECT id, name FROM lists WHERE share_code = ?')
    .bind(shareCode.toUpperCase()).first()
  if (!list) return c.json({ error: 'List not found' }, 404)

  const exists = await c.env.DB.prepare('SELECT 1 FROM list_members WHERE list_id = ? AND tg_user_id = ?')
    .bind(list.id, userId).first()
  if (!exists) {
    await c.env.DB.prepare('INSERT INTO list_members (list_id, tg_user_id, joined_at) VALUES (?, ?, ?)')
      .bind(list.id, userId, Date.now()).run()
  }

  logUserAction(c, 'JOIN_LIST', list.id)
  return c.json({ id: list.id, name: list.name })
})

// GET /api/lists/:id
app.get('/lists/:id', async (c) => {
  const userId = c.get('userId')
  const listId = c.req.param('id')
  if (!await hasAccess(c.env.DB, listId, userId)) return c.json({ error: 'Not found' }, 404)

  const list = await c.env.DB.prepare('SELECT id, name, share_code, created_by FROM lists WHERE id = ?')
    .bind(listId).first()
  if (c.get('agent')) { const { share_code, ...visible } = list; return c.json(visible) }
  return c.json(list)
})

// PATCH /api/lists/:id
app.patch('/lists/:id', async (c) => {
  const userId = c.get('userId')
  const listId = c.req.param('id')
  if (!await hasAccess(c.env.DB, listId, userId)) return c.json({ error: 'Not found' }, 404)

  const { name } = await c.req.json()
  const trimmed = name?.trim()
  if (!trimmed) return c.json({ error: 'Name required' }, 400)

  await c.env.DB.prepare('UPDATE lists SET name = ? WHERE id = ?').bind(trimmed, listId).run()

  logUserAction(c, 'UPDATE_LIST', listId, null, { name: trimmed })
  return c.json({ ok: true, name: trimmed })
})

// DELETE /api/lists/:id
app.delete('/lists/:id', async (c) => {
  const userId = c.get('userId')
  const listId = c.req.param('id')
  const list = await c.env.DB.prepare('SELECT created_by FROM lists WHERE id = ?').bind(listId).first()
  if (!list || (list.created_by !== userId && !(userId === SHARED_USER_ID && await hasAccess(c.env.DB, listId, userId)))) return c.json({ error: 'Forbidden' }, 403)

  // items/list_members は FK CASCADE で自動削除されるが、R2 上の添付ファイル実体は消えないので
  // 先にキーを集めておき、DB 削除と並行して消す
  const { results: attachments } = await c.env.DB.prepare(
    'SELECT a.file_key FROM item_attachments a JOIN items i ON a.item_id = i.id WHERE i.list_id = ?'
  ).bind(listId).all()

  await Promise.all([
    attachments.length > 0 ? c.env.BUCKET.delete(attachments.map((a) => a.file_key)) : null,
    c.env.DB.prepare('DELETE FROM lists WHERE id = ?').bind(listId).run(),
  ])

  logUserAction(c, 'DELETE_LIST', listId)
  return c.json({ ok: true })
})

// GET /api/lists/:id/items
app.get('/lists/:id/items', async (c) => listItems(c, c.req.param('id')))

async function listItems(c, listId) {
  const userId = c.get('userId')
  if (!await hasAccess(c.env.DB, listId, userId)) return c.json({ error: 'Not found' }, 404)

  const { results } = await c.env.DB.prepare(
    `SELECT i.id, i.list_id, i.name, i.checked, i.auto_order, i.added_by, i.created_at, i.category, i.quantity, i.unit, i.note,
            (SELECT COUNT(*) FROM item_attachments a WHERE a.item_id = i.id) AS attachment_count
     FROM items i 
     WHERE i.list_id = ? 
     ORDER BY i.created_at ASC`
  ).bind(listId).all()
  return c.json(results.map(r => ({ ...r, checked: !!r.checked, auto_order: !!r.auto_order })))
}

// POST /api/lists/:id/items
app.post('/lists/:id/items', async (c) => addItem(c, c.req.param('id')))

async function addItem(c, listId, body) {
  const userId = c.get('userId')
  if (!await hasAccess(c.env.DB, listId, userId)) return c.json({ error: 'Not found' }, 404)

  const { name, category, quantity, unit, note, auto_order = false } = body ?? await c.req.json()
  if (!name?.trim()) return c.json({ error: 'Name required' }, 400)

  const id = crypto.randomUUID()
  const now = Date.now()
  // category が「その他」または未指定の場合、自動分類を行う
  const cat = (category != null && category !== 'その他') ? category : await categorize(name.trim(), c.env)
  const qty = quantity ?? null
  const u = unit || ''
  const n = note || ''

  await c.env.DB.prepare(
    'INSERT INTO items (id, list_id, name, checked, added_by, created_at, updated_at, category, quantity, unit, note, auto_order) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(id, listId, name.trim(), userId, now, now, cat, qty, u, n, auto_order ? 1 : 0).run()

  logUserAction(c, 'CREATE_ITEM', listId, id, { name: name.trim() })
  return c.json({ id, list_id: listId, name: name.trim(), checked: false, auto_order: !!auto_order, added_by: userId, category: cat, quantity: qty, unit: u, note: n, created_at: now })
}

// POST /api/lists/:id/upload
app.post('/lists/:id/upload', async (c) => {
  const userId = c.get('userId')
  const listId = c.req.param('id')
  if (!await hasAccess(c.env.DB, listId, userId)) return c.json({ error: 'Not found' }, 404)

  const body = await c.req.parseBody()
  const file = body['file']
  if (!file || typeof file === 'string') return c.json({ error: 'No file uploaded' }, 400)

  const buffer = await file.arrayBuffer()
  const base64Data = Buffer.from(buffer).toString('base64')

  try {
    const itemsData = await extractItemsFromMedia(file.type, base64Data, c.env)
    const now = Date.now()
    const results = []

    for (const item of itemsData) {
      if (!item.name || !item.name.trim()) continue

      const cat = await categorize(item.name.trim(), c.env)
      const id = crypto.randomUUID()
      const qty = item.quantity ? String(item.quantity) : null
      const u = item.unit || ''
      const n = item.note || ''

      await c.env.DB.prepare(
        'INSERT INTO items (id, list_id, name, checked, added_by, created_at, updated_at, category, quantity, unit, note, auto_order) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, 0)'
      ).bind(id, listId, item.name.trim(), userId, now, now, cat, qty, u, n).run()

      results.push({ id, list_id: listId, name: item.name.trim(), checked: false, auto_order: false, added_by: userId, category: cat, quantity: qty, unit: u, note: n, created_at: now })
    }

    logUserAction(c, 'CREATE_ITEM_BATCH', listId, null, { count: results.length })
    return c.json({ items: results })
  } catch (e) {
    return c.json({ error: e.message }, 500)
  }
})

// PATCH /api/items/:id
app.patch('/items/:id', async (c) => updateItem(c, c.req.param('id')))

async function updateItem(c, itemId, body) {
  const userId = c.get('userId')
  const item = await c.env.DB.prepare('SELECT list_id, name FROM items WHERE id = ?').bind(itemId).first()
  if (!item) return c.json({ error: 'Not found' }, 404)
  if (!await hasAccess(c.env.DB, item.list_id, userId)) return c.json({ error: 'Forbidden' }, 403)

  body ??= await c.req.json()
  const sets = []
  const vals = []
  let updatedCategory = undefined

  if ('auto_order' in body) { sets.push('auto_order = ?'); vals.push(body.auto_order ? 1 : 0) }
  if ('checked' in body) { sets.push('checked = ?'); vals.push(body.checked ? 1 : 0) }
  if ('name' in body && body.name?.trim()) { sets.push('name = ?'); vals.push(body.name.trim()) }
  if ('category' in body) {
    let newCat = body.category || 'その他'
    if (newCat === 'その他') {
      const targetName = body.name?.trim() || item.name
      newCat = await categorize(targetName, c.env)
    }
    updatedCategory = newCat
    sets.push('category = ?'); vals.push(newCat)
  }
  if ('quantity' in body) { sets.push('quantity = ?'); vals.push(body.quantity ?? null) }
  if ('unit' in body) { sets.push('unit = ?'); vals.push(body.unit || '') }
  if ('note' in body) { sets.push('note = ?'); vals.push(body.note || '') }
  if (sets.length === 0) return c.json({ error: 'No updates' }, 400)

  sets.push('updated_at = ?')
  vals.push(Date.now(), itemId)
  await c.env.DB.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id = ?`).bind(...vals).run()
  
  logUserAction(c, 'UPDATE_ITEM', item.list_id, itemId, body)
  const responseObj = { ok: true }
  if (updatedCategory !== undefined) responseObj.category = updatedCategory
  return c.json(responseObj)
}

// DELETE /api/items/:id
app.delete('/items/:id', async (c) => removeItem(c, c.req.param('id')))

async function removeItem(c, itemId) {
  const userId = c.get('userId')
  const item = await c.env.DB.prepare('SELECT list_id FROM items WHERE id = ?').bind(itemId).first()
  if (!item) return c.json({ error: 'Not found' }, 404)
  if (!await hasAccess(c.env.DB, item.list_id, userId)) return c.json({ error: 'Forbidden' }, 403)
  await c.env.DB.prepare('DELETE FROM items WHERE id = ?').bind(itemId).run()
  logUserAction(c, 'DELETE_ITEM', item.list_id, itemId)
  return c.json({ ok: true })
}

app.get('/inventory', listInventory)
app.post('/inventory', async (c) => upsertInventory(c, await readInventoryBody(c)))
app.patch('/inventory/:id', async (c) => updateInventory(c, c.req.param('id'), await readInventoryBody(c)))
app.post('/inventory/:id/adjust', async (c) => {
  const body = await readInventoryBody(c)
  return adjustInventory(c, { item_id: c.req.param('id'), delta: body?.delta })
})
app.delete('/inventory/:id', (c) => removeInventory(c, c.req.param('id')))

const inventoryFields = ['name', 'quantity', 'unit', 'location', 'threshold', 'expires_on', 'shopping_list_id']
const inventoryLocations = ['冷蔵', '冷凍', '常温']

async function readInventoryBody(c) {
  try {
    const body = await c.req.json()
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null
  } catch {
    return null
  }
}

function inventoryValidationError(body) {
  if (!body) return 'Invalid request body'
  if ('name' in body && (typeof body.name !== 'string' || !body.name.trim())) return 'Name required'
  if ('quantity' in body && (!Number.isFinite(body.quantity) || body.quantity < 0)) return 'Invalid quantity'
  if ('unit' in body && typeof body.unit !== 'string') return 'Invalid unit'
  if ('location' in body && !inventoryLocations.includes(body.location)) return 'Invalid location'
  if ('threshold' in body && body.threshold !== null && (!Number.isFinite(body.threshold) || body.threshold < 0)) {
    return 'Invalid threshold'
  }
  if ('expires_on' in body && body.expires_on !== null) {
    const date = body.expires_on
    const timestamp = Date.parse(typeof date === 'string' ? date + 'T00:00:00Z' : '')
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)
        || !Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== date) {
      return 'Invalid expiration date'
    }
  }
  if ('shopping_list_id' in body && body.shopping_list_id !== null &&
      (typeof body.shopping_list_id !== 'string' || !body.shopping_list_id.trim())) {
    return 'Invalid shopping list ID'
  }
}

async function listInventory(c) {
  const { results } = await c.env.DB.prepare('SELECT * FROM inventory_items WHERE user_id = ? ORDER BY location, name')
    .bind(c.get('userId')).all()
  return c.json(results)
}

async function upsertInventory(c, body) {
  const error = inventoryValidationError(body && Object.fromEntries(
    Object.entries(body).filter(([field, value]) => field === 'name' || value !== null),
  ))
  if (error) return c.json({ error }, 400)
  if (!body.name) return c.json({ error: 'Name required' }, 400)

  const { name, quantity = 0, unit, location, threshold, expires_on, shopping_list_id } = body
  const now = Date.now()
  const item = await c.env.DB.prepare(
    'INSERT INTO inventory_items (id, user_id, name, quantity, unit, location, threshold, expires_on, shopping_list_id, created_at, updated_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
    'ON CONFLICT(user_id, name) DO UPDATE SET quantity = inventory_items.quantity + excluded.quantity, ' +
    'unit = COALESCE(?, inventory_items.unit), location = COALESCE(?, inventory_items.location), ' +
    'threshold = COALESCE(excluded.threshold, inventory_items.threshold), ' +
    'expires_on = COALESCE(excluded.expires_on, inventory_items.expires_on), ' +
    'shopping_list_id = COALESCE(excluded.shopping_list_id, inventory_items.shopping_list_id), ' +
    'updated_at = excluded.updated_at ' +
    'WHERE inventory_items.quantity + excluded.quantity <= ? RETURNING *'
  ).bind(crypto.randomUUID(), c.get('userId'), name.trim(), quantity ?? 0, unit ?? '', location ?? '冷蔵',
    threshold ?? null, expires_on ?? null, shopping_list_id ?? null, now, now,
    unit ?? null, location ?? null, Number.MAX_VALUE).first()
  if (!item) return c.json({ error: 'Invalid quantity' }, 400)
  await maybeReplenish(c, item)
  return c.json(item)
}

function inventoryTarget({ item_id, name }) {
  if (typeof item_id === 'string' && item_id.trim()) return { column: 'id', value: item_id }
  if (typeof name === 'string' && name.trim()) return { column: 'name', value: name.trim() }
  return null
}

function findInventory(c, target) {
  return c.env.DB.prepare('SELECT id FROM inventory_items WHERE user_id = ? AND ' + target.column + ' = ?')
    .bind(c.get('userId'), target.value).first()
}

async function adjustInventory(c, { item_id, name, delta }) {
  const target = inventoryTarget({ item_id, name })
  if (!target) return c.json({ error: 'Item ID or name required' }, 400)
  if (!Number.isFinite(delta) || delta === 0) return c.json({ error: 'Invalid delta' }, 400)

  const item = await c.env.DB.prepare(
    'UPDATE inventory_items SET quantity = MAX(0, quantity + ?), updated_at = ? ' +
    'WHERE user_id = ? AND ' + target.column + ' = ? AND quantity + ? <= ? RETURNING *'
  ).bind(delta, Date.now(), c.get('userId'), target.value, delta, Number.MAX_VALUE).first()
  if (!item) {
    if (await findInventory(c, target)) return c.json({ error: 'Invalid quantity' }, 400)
    return c.json({ error: 'Not found' }, 404)
  }
  return c.json({ ...item, ...await maybeReplenish(c, item) })
}

async function updateInventory(c, id, body) {
  const error = inventoryValidationError(body)
  if (error) return c.json({ error }, 400)
  const fields = inventoryFields.filter(field => field in body)
  if (!fields.length) return c.json({ error: 'No updates' }, 400)

  const values = fields.map(field => field === 'name' ? body.name.trim() : body[field])
  const sets = fields.map(field => field + ' = ?')
  let item
  try {
    item = await c.env.DB.prepare(
      'UPDATE inventory_items SET ' + sets.join(', ') + ', updated_at = ? WHERE id = ? AND user_id = ? RETURNING *'
    ).bind(...values, Date.now(), id, c.get('userId')).first()
  } catch (error) {
    if (!String(error).includes('UNIQUE constraint failed: inventory_items.user_id, inventory_items.name')) throw error
    return c.json({ error: 'Inventory name already exists' }, 409)
  }
  if (!item) return c.json({ error: 'Not found' }, 404)
  await maybeReplenish(c, item)
  return c.json(item)
}

async function removeInventory(c, id) {
  const { meta } = await c.env.DB.prepare('DELETE FROM inventory_items WHERE id = ? AND user_id = ?')
    .bind(id, c.get('userId')).run()
  return meta.changes ? c.json({ ok: true }) : c.json({ error: 'Not found' }, 404)
}

async function setInventoryThreshold(c, args) {
  const target = inventoryTarget(args)
  if (!target) return c.json({ error: 'Item ID or name required' }, 400)
  const item = await findInventory(c, target)
  if (!item) return c.json({ error: 'Not found' }, 404)
  return updateInventory(c, item.id, { threshold: args.threshold })
}

async function removeInventoryTarget(c, args) {
  const target = inventoryTarget(args)
  if (!target) return c.json({ error: 'Item ID or name required' }, 400)
  const item = await findInventory(c, target)
  if (!item) return c.json({ error: 'Not found' }, 404)
  return removeInventory(c, item.id)
}

async function maybeReplenish(c, item) {
  const result = { replenished: false, shopping_list_id: null }
  if (item.threshold === null || item.quantity > item.threshold) return result

  const db = c.env.DB
  const userId = c.get('userId')
  let listId = item.shopping_list_id
  if (!listId || !await hasAccess(db, listId, userId)) {
    const list = await db.prepare(
      'SELECT l.id FROM lists l JOIN list_members lm ON l.id = lm.list_id ' +
      'WHERE lm.tg_user_id = ? ORDER BY l.created_at, l.id LIMIT 1'
    ).bind(userId).first()
    listId = list?.id
  }
  if (!listId) return result
  result.shopping_list_id = listId

  const pendingItem = 'SELECT 1 FROM items WHERE list_id = ? AND name = ? AND checked = 0'
  if (await db.prepare(pendingItem).bind(listId, item.name).first()) return result
  const category = await categorize(item.name, c.env)
  const id = crypto.randomUUID()
  const now = Date.now()
  // Keep the duplicate check in the INSERT so concurrent adjustments cannot add the same pending item.
  const { meta } = await db.prepare(
    'INSERT INTO items (id, list_id, name, checked, added_by, created_at, updated_at, category, quantity, unit, note, auto_order) ' +
    'SELECT ?, ?, ?, 0, ?, ?, ?, ?, NULL, ?, \'\', 0 ' +
    'WHERE EXISTS (SELECT 1 FROM lists l JOIN list_members lm ON lm.list_id = l.id WHERE l.id = ? AND lm.tg_user_id = ?) ' +
    'AND NOT EXISTS (' + pendingItem + ')'
  ).bind(id, listId, item.name, userId, now, now, category, item.unit, listId, userId, listId, item.name).run()
  if (meta.changes) {
    result.replenished = true
    logUserAction(c, 'CREATE_ITEM', listId, id, { name: item.name })
  }
  return result
}

// POST /api/lists/:id/recategorize — 'その他' アイテムを一括再分類
app.post('/lists/:id/recategorize', async (c) => {
  const userId = c.get('userId')
  const listId = c.req.param('id')
  if (!await hasAccess(c.env.DB, listId, userId)) return c.json({ error: 'Not found' }, 404)

  const { results } = await c.env.DB.prepare(
    "SELECT id, name FROM items WHERE list_id = ? AND category = 'その他'"
  ).bind(listId).all()

  if (results.length === 0) return c.json({ updated: 0 })

  const names = results.map(r => r.name)
  const categories = await categorizeBatch(names, c.env)

  const now = Date.now()
  const updates = results
    .map((r, i) => ({ id: r.id, category: categories[i] }))
    .filter(u => u.category !== 'その他')

  if (updates.length > 0) {
    await c.env.DB.batch(
      updates.map(u =>
        c.env.DB.prepare('UPDATE items SET category = ?, updated_at = ? WHERE id = ?')
          .bind(u.category, now, u.id)
      )
    )
  }

  logUserAction(c, 'RECATEGORIZE_ITEMS', listId, null, { count: updates.length })
  return c.json({ updated: updates.length })
})

// GET /api/favorites
app.get('/favorites', async (c) => {
  const userId = c.get('userId')
  const { results } = await c.env.DB.prepare(
    'SELECT id, name, category, created_at FROM favorites WHERE tg_user_id = ? ORDER BY created_at DESC'
  ).bind(userId).all()
  return c.json(results)
})

// POST /api/favorites
app.post('/favorites', async (c) => {
  const userId = c.get('userId')
  const { name, category } = await c.req.json()
  if (!name?.trim()) return c.json({ error: 'Name required' }, 400)

  const cat = (category != null && category !== 'その他') ? category : await categorize(name.trim(), c.env)

  const existing = await c.env.DB.prepare(
    'SELECT id, category FROM favorites WHERE tg_user_id = ? AND name = ?'
  ).bind(userId, name.trim()).first()
  
  if (existing) {
    if (existing.category === 'その他' && cat !== 'その他') {
      await c.env.DB.prepare('UPDATE favorites SET category = ? WHERE id = ?').bind(cat, existing.id).run()
      logUserAction(c, 'UPDATE_FAVORITE', null, existing.id, { category: cat })
    }
    return c.json({ id: existing.id, name: name.trim(), category: cat })
  }

  const id = crypto.randomUUID()
  const now = Date.now()
  await c.env.DB.prepare(
    'INSERT INTO favorites (id, tg_user_id, name, category, created_at) VALUES (?, ?, ?, ?, ?)'
  ).bind(id, userId, name.trim(), cat, now).run()
  logUserAction(c, 'CREATE_FAVORITE', null, id, { name: name.trim() })
  return c.json({ id, name: name.trim(), category: cat, created_at: now })
})

// DELETE /api/favorites/:id
app.delete('/favorites/:id', async (c) => {
  const userId = c.get('userId')
  const favId = c.req.param('id')
  await c.env.DB.prepare('DELETE FROM favorites WHERE id = ? AND tg_user_id = ?').bind(favId, userId).run()
  logUserAction(c, 'DELETE_FAVORITE', null, favId)
  return c.json({ ok: true })
})

// Helpers

async function hasAccess(db, listId, userId) {
  const row = await db.prepare('SELECT 1 FROM list_members WHERE list_id = ? AND tg_user_id = ?')
    .bind(listId, userId).first()
  return !!row
}

function generateShareCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  return Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join('')
}

// GET /api/items/:id/attachments
app.get('/items/:id/attachments', async (c) => {
  const userId = c.get('userId')
  const itemId = c.req.param('id')
  
  const item = await c.env.DB.prepare('SELECT list_id FROM items WHERE id = ?').bind(itemId).first()
  if (!item) return c.json({ error: 'Not found' }, 404)
  if (!await hasAccess(c.env.DB, item.list_id, userId)) return c.json({ error: 'Forbidden' }, 403)

  const { results } = await c.env.DB.prepare(
    'SELECT id, file_name, file_type, created_at FROM item_attachments WHERE item_id = ? ORDER BY created_at ASC'
  ).bind(itemId).all()
  
  return c.json(results)
})

// POST /api/items/:id/attachments
app.post('/items/:id/attachments', async (c) => {
  const userId = c.get('userId')
  const itemId = c.req.param('id')
  
  const item = await c.env.DB.prepare('SELECT list_id FROM items WHERE id = ?').bind(itemId).first()
  if (!item) return c.json({ error: 'Not found' }, 404)
  if (!await hasAccess(c.env.DB, item.list_id, userId)) return c.json({ error: 'Forbidden' }, 403)

  const body = await c.req.parseBody()
  const file = body['file']
  if (!file || typeof file === 'string') return c.json({ error: 'No file uploaded' }, 400)

  const ext = file.name.split('.').pop()
  const id = crypto.randomUUID()
  const fileKey = `attachments/${itemId}/${id}.${ext}`
  
  await c.env.BUCKET.put(fileKey, await file.arrayBuffer(), {
    httpMetadata: { contentType: file.type }
  })

  const now = Date.now()
  await c.env.DB.prepare(
    'INSERT INTO item_attachments (id, item_id, file_name, file_type, file_key, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(id, itemId, file.name, file.type, fileKey, now).run()

  logUserAction(c, 'CREATE_ATTACHMENT', item.list_id, itemId, { file_name: file.name, file_type: file.type })
  return c.json({ id, item_id: itemId, file_name: file.name, file_type: file.type, created_at: now })
})

// GET /api/attachments/:id/download
app.get('/attachments/:id/download', async (c) => {
  const userId = c.get('userId')
  const attachmentId = c.req.param('id')
  
  const attachment = await c.env.DB.prepare(
    'SELECT a.file_key, i.list_id FROM item_attachments a JOIN items i ON a.item_id = i.id WHERE a.id = ?'
  ).bind(attachmentId).first()
  if (!attachment) return c.json({ error: 'Not found' }, 404)
  if (!await hasAccess(c.env.DB, attachment.list_id, userId)) return c.json({ error: 'Forbidden' }, 403)

  const object = await c.env.BUCKET.get(attachment.file_key)
  if (!object) return c.json({ error: 'File not found in storage' }, 404)

  const headers = new Headers()
  object.writeHttpMetadata(headers)
  headers.set('etag', object.httpEtag)

  return new Response(object.body, { headers })
})

// DELETE /api/attachments/:id
app.delete('/attachments/:id', async (c) => {
  const userId = c.get('userId')
  const attachmentId = c.req.param('id')
  
  const attachment = await c.env.DB.prepare(
    'SELECT a.file_key, a.item_id, i.list_id FROM item_attachments a JOIN items i ON a.item_id = i.id WHERE a.id = ?'
  ).bind(attachmentId).first()
  if (!attachment) return c.json({ error: 'Not found' }, 404)
  if (!await hasAccess(c.env.DB, attachment.list_id, userId)) return c.json({ error: 'Forbidden' }, 403)

  await c.env.BUCKET.delete(attachment.file_key)
  await c.env.DB.prepare('DELETE FROM item_attachments WHERE id = ?').bind(attachmentId).run()
  
  logUserAction(c, 'DELETE_ATTACHMENT', attachment.list_id, attachment.item_id, { file_key: attachment.file_key })
  return c.json({ ok: true })
})
async function logUserAction(c, action, listId = null, itemId = null, details = null) {
  try {
    const userId = c.get('userId')
    const id = crypto.randomUUID()
    const now = Date.now()
    if (details) { details = { ...details }; delete details.actor; delete details.agent }
    const actor = c.get('user')
    if (actor?.shared && !c.get('agent')) details = { ...details, actor: { provider: actor.provider, id: actor.accountId, name: actor.name } }
    const agent = c.get('agent')
    if (agent) details = { ...details, agent: { id: agent.id, name: agent.name } }
    const stmt = c.env.DB.prepare(
      'INSERT INTO user_logs (id, tg_user_id, action, list_id, item_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(id, userId, action, listId, itemId, details ? JSON.stringify(details) : null, now)
    
    if (c.executionCtx && c.executionCtx.waitUntil) {
      c.executionCtx.waitUntil(stmt.run())
    } else {
      await stmt.run()
    }
  } catch (e) {
    console.error('Failed to log action:', e)
  }
}

export const onRequest = (ctx) => app.fetch(ctx.request, ctx.env, ctx)
