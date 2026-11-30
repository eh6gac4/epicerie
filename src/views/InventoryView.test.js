import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { api } from '../composables/useApi.js'
import InventoryView from './InventoryView.vue'

vi.mock('../composables/useApi.js', () => ({
  api: {
    getInventory: vi.fn(), getLists: vi.fn(), adjustInventoryItem: vi.fn(),
    addInventoryItem: vi.fn(), updateInventoryItem: vi.fn(), deleteInventoryItem: vi.fn(),
  },
  settlePendingWrites: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../composables/useTelegram.js', () => ({ confirmAsync: vi.fn().mockResolvedValue(true) }))

const milk = {
  id: 'milk', name: '牛乳', location: '冷蔵', unit: '本', quantity: 2,
  threshold: 2, expires_on: '2026-12-03', shopping_list_id: null,
}
let wrapper
beforeEach(() => {
  vi.clearAllMocks()
  vi.setSystemTime(new Date(2026, 10, 30, 12))
  api.getLists.mockResolvedValue([])
  api.getInventory.mockResolvedValue([
    milk,
    { ...milk, id: 'rice', name: 'パックごはん', location: '常温', quantity: 0, expires_on: '2026-11-29' },
    { ...milk, id: 'peas', name: 'グリーンピース', location: '冷凍', threshold: null, expires_on: '2026-12-04' },
  ])
})
afterEach(() => {
  wrapper?.unmount()
  vi.useRealTimers()
})

async function render() {
  wrapper = mount(InventoryView)
  await flushPromises()
  const dialog = wrapper.get('dialog').element
  dialog.showModal = () => { dialog.open = true }
  dialog.close = () => { dialog.open = false }
}

describe('InventoryView', () => {
  it('groups inventory by storage location and shows quantity and threshold', async () => {
    await render()
    expect(wrapper.findAll('section h2').map(heading => heading.text())).toEqual(['冷蔵', '冷凍', '常温'])
    expect(wrapper.find('section').text()).toContain('牛乳')
    expect(wrapper.find('.quantity').text()).toBe('2本')
    expect(wrapper.find('section').text()).toContain('補充基準 2本')
    expect(wrapper.find('.replenish').text()).toBe('要補充')
    expect(wrapper.get('[aria-label="パックごはんの数量を減らす"]').attributes('disabled')).toBeDefined()
  })

  it('sends a positive adjustment and updates the row from the response', async () => {
    api.adjustInventoryItem.mockResolvedValue({ ...milk, quantity: 3, replenished: false })
    await render()
    await wrapper.get('[aria-label="牛乳の数量を増やす"]').trigger('click')
    await flushPromises()
    expect(api.adjustInventoryItem).toHaveBeenCalledWith('milk', 1)
    expect(wrapper.find('.quantity').text()).toBe('3本')
    expect(wrapper.find('section').find('.replenish').exists()).toBe(false)
  })

  it('warns for expiry within three calendar days and already expired stock', async () => {
    await render()
    const warnings = wrapper.findAll('.expiry-warning').map(warning => warning.text())
    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toContain('2026-12-03')
    expect(warnings[0]).toContain('あと3日')
    expect(warnings[1]).toContain('期限切れ')
    expect(wrapper.find('[datetime="2026-12-04"]').element.parentElement.classList.contains('expiry-warning')).toBe(false)
  })

  it('adds stock, edits optional fields, and deletes stock from the sheet', async () => {
    api.getLists.mockResolvedValue([{ id: 'new', name: '週末の買い物' }])
    const added = { ...milk, id: 'cheese', name: 'チーズ', quantity: 1, threshold: null, expires_on: null, shopping_list_id: 'new' }
    api.addInventoryItem.mockResolvedValue(added)
    api.updateInventoryItem.mockResolvedValue({ ...added, quantity: 2.5, shopping_list_id: null })
    api.deleteInventoryItem.mockResolvedValue({ ok: true })
    await render()

    await wrapper.get('.header button').trigger('click')
    let sheet = wrapper.get('dialog[open]')
    await sheet.get('input[required]:not([type])').setValue('チーズ')
    await sheet.findAll('select')[1].setValue('new')
    await sheet.get('input[type="number"]').setValue('1')
    await sheet.get('form').trigger('submit')
    await flushPromises()
    expect(api.addInventoryItem).toHaveBeenCalledWith(expect.objectContaining({
      name: 'チーズ', quantity: 1, shopping_list_id: 'new',
    }))

    await wrapper.get('[aria-label="チーズを編集"]').trigger('click')
    sheet = wrapper.get('dialog[open]')
    expect(sheet.find('input[required]:not([type])').exists()).toBe(false)
    await sheet.get('input[type="number"]').setValue('2.5')
    await sheet.findAll('select')[1].setValue('')
    await sheet.get('form').trigger('submit')
    await flushPromises()
    expect(api.updateInventoryItem).toHaveBeenCalledWith('cheese', expect.objectContaining({
      quantity: 2.5, shopping_list_id: null,
    }))

    await wrapper.get('[aria-label="チーズを編集"]').trigger('click')
    await wrapper.get('dialog[open] .danger-btn').trigger('click')
    await flushPromises()
    expect(api.deleteInventoryItem).toHaveBeenCalledWith('cheese')
    expect(wrapper.find('[aria-label="チーズを編集"]').exists()).toBe(false)
  })
})
