import { timingSafeEqual } from 'node:crypto'
import { dataUser } from './sharedWorkspace.js'

const idSchema = { type: 'string', minLength: 1 }
const inventoryTarget = { item_id: idSchema, name: idSchema }
const thresholdSchema = { type: ['number', 'null'], minimum: 0 }
const tool = (name, description, properties, required = []) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
})
const tools = [
  tool('list_lists', 'List accessible shopping lists and item counts.', {}),
  tool('list_items', 'List items. The checked field indicates purchased state.', {
    list_id: idSchema, include_purchased: { type: 'boolean', default: false },
  }, ['list_id']),
  tool('add_item', 'Add an item with automatic category assignment.', {
    list_id: idSchema, name: { type: 'string', minLength: 1 }, quantity: { type: ['string', 'number', 'null'] },
    auto_order: { type: 'boolean', default: false },
  }, ['list_id', 'name']),
  tool('set_purchased', 'Set the purchased state of an item.', {
    item_id: idSchema, purchased: { type: 'boolean' },
  }, ['item_id', 'purchased']),
  tool('set_auto_order', 'Set whether an item is included in automatic ordering.', {
    item_id: idSchema, auto_order: { type: 'boolean' },
  }, ['item_id', 'auto_order']),
  tool('remove_item', 'Delete an item.', { item_id: idSchema }, ['item_id']),
  tool('list_inventory', 'List your inventory by storage location and name.', {}),
  tool('add_inventory_item', 'Add stock to an inventory item or create it.', {
    name: idSchema,
    quantity: { type: 'number', minimum: 0 },
    unit: { type: 'string' },
    location: { type: 'string', enum: ['冷蔵', '冷凍', '常温'] },
    threshold: thresholdSchema,
    expires_on: { type: ['string', 'null'], format: 'date' },
    shopping_list_id: { type: ['string', 'null'] },
  }, ['name']),
  tool('adjust_inventory', 'Adjust stock by a nonzero delta. Provide an item ID or name.', {
    ...inventoryTarget, delta: { type: 'number' },
  }, ['delta']),
  tool('set_inventory_threshold', 'Set or clear the replenishment threshold. Provide an item ID or name.', {
    ...inventoryTarget, threshold: thresholdSchema,
  }, ['threshold']),
  tool('remove_inventory_item', 'Delete an inventory item by ID or name.', inventoryTarget),
]
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const error = (c, id, code, message, status = 200) => c.json({ jsonrpc: '2.0', id, error: { code, message } }, status)
const toolResult = (value, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], isError })

// Hash both values to fixed-size buffers before constant-time comparison.
async function validToken(actual, expected) {
  const hash = value => crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  const [a, b] = await Promise.all([hash(actual), hash(expected)])
  return timingSafeEqual(new Uint8Array(a), new Uint8Array(b))
}
function validateArguments(definition, args) {
  if (!object(args)) return false
  const { properties, required } = definition.inputSchema
  if (required.some(key => !(key in args))) return false
  return Object.entries(args).every(([key, value]) => {
    const schema = properties[key]
    if (!schema) return false
    const types = [].concat(schema.type)
    if (!types.includes(value === null ? 'null' : typeof value)) return false
    if (typeof value === 'number' && !Number.isFinite(value)) return false
    return !schema.minLength || (typeof value === 'string' && value.trim().length >= schema.minLength)
  })
}

export function createMcpHandler(handlers) {
  return async c => {
    c.header('Cache-Control', 'no-store')
    if (!c.env.MCP_TOKEN) return error(c, null, -32000, 'MCP is not configured', 503)
    const authorization = c.req.header('Authorization') || ''
    const match = /^Bearer (\S+)$/i.exec(authorization)
    if (!await validToken(match?.[1] || '', c.env.MCP_TOKEN) || !match) {
      c.header('WWW-Authenticate', 'Bearer')
      return error(c, null, -32001, 'Unauthorized', 401)
    }
    const userId = Number(c.env.MCP_USER_ID)
    if (!Number.isSafeInteger(userId) || userId <= 0) return error(c, null, -32000, 'MCP user is not configured', 503)
    const user = await dataUser(c, { id: userId, name: 'MCP', provider: 'telegram' })
    if (!user) return error(c, null, -32001, 'Unauthorized', 401)
    c.set('user', user)
    c.set('userId', user.id)

    let message
    try { message = await c.req.json() } catch { return error(c, null, -32700, 'Parse error', 400) }
    if (!object(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
        ('id' in message && message.id !== null && typeof message.id !== 'string' && typeof message.id !== 'number') ||
        ('params' in message && !object(message.params) && !Array.isArray(message.params))) {
      return error(c, null, -32600, 'Invalid Request', 400)
    }
    // Notifications never invoke tools or produce JSON-RPC responses.
    if (!('id' in message)) return c.body(null, 202)
    const { id, method, params } = message
    let result
    switch (method) {
      case 'initialize':
        result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'epicerie-mcp', version: '1.0.0' } }
        break
      case 'ping': result = {}; break
      case 'tools/list': result = { tools }; break
      case 'tools/call': {
        const definition = tools.find(tool => tool.name === params?.name)
        const args = params?.arguments ?? {}
        if (!definition || !validateArguments(definition, args)) {
          result = toolResult({ error: definition ? 'Invalid tool arguments' : 'Unknown tool' }, true)
          break
        }
        try {
          let response
          switch (definition.name) {
            case 'list_lists': response = await handlers.listLists(c); break
            case 'list_items': response = await handlers.listItems(c, args.list_id); break
            case 'add_item': response = await handlers.addItem(c, args.list_id, { name: args.name, quantity: args.quantity, auto_order: args.auto_order }); break
            case 'set_purchased': response = await handlers.updateItem(c, args.item_id, { checked: args.purchased }); break
            case 'set_auto_order': response = await handlers.updateItem(c, args.item_id, { auto_order: args.auto_order }); break
            case 'remove_item': response = await handlers.removeItem(c, args.item_id); break
            case 'list_inventory': response = await handlers.listInventory(c); break
            case 'add_inventory_item': response = await handlers.upsertInventory(c, args); break
            case 'adjust_inventory': response = await handlers.adjustInventory(c, args); break
            case 'set_inventory_threshold': response = await handlers.setInventoryThreshold(c, args); break
            case 'remove_inventory_item': response = await handlers.removeInventoryTarget(c, args); break
          }
          let value = await response.json()
          if (response.ok && definition.name === 'list_lists') {
            value = value.map(({ id, name, item_count, checked_count }) => ({ id, name, item_count, checked_count }))
          }
          if (response.ok && definition.name === 'list_items' && !args.include_purchased) value = value.filter(item => !item.checked)
          result = toolResult(value, !response.ok)
        } catch {
          result = toolResult({ error: 'Tool execution failed' }, true)
        }
        break
      }
      default: return error(c, id, -32601, 'Method not found')
    }
    // A reused API handler may have set a 4xx response on the Hono context.
    return c.json({ jsonrpc: '2.0', id, result }, 200)
  }
}
