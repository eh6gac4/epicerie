import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import ListView from './ListView.vue'

// Mock vue-router
vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { id: 'test-list' }, query: {} }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() })
}))

// Mock API
vi.mock('../composables/useApi.js', () => ({
  api: {
    getList: vi.fn().mockImplementation(() => Promise.resolve({ id: 'test-list', name: 'テストリスト', share_code: 'ABC' })),
    updateList: vi.fn().mockResolvedValue({ ok: true, name: 'テストリスト' }),
    deleteList: vi.fn().mockResolvedValue({ ok: true }),
    archiveList: vi.fn().mockResolvedValue({ ok: true }),
    unarchiveList: vi.fn().mockResolvedValue({ ok: true }),
    leaveList: vi.fn().mockResolvedValue({ ok: true }),
    getItems: vi.fn().mockResolvedValue([]),
    addItem: vi.fn().mockResolvedValue({ id: '1', name: 'にんじん', category: '野菜' }),
    updateItem: vi.fn().mockResolvedValue({ ok: true }),
    deleteItem: vi.fn().mockResolvedValue({ ok: true }),
    getItemAttachments: vi.fn().mockResolvedValue([]),
    getFavorites: vi.fn().mockResolvedValue([]),
    getHistory: vi.fn().mockResolvedValue([]),
    getLogs: vi.fn().mockResolvedValue([]),
    listInfo: vi.fn().mockResolvedValue({ name: 'Test List', unlisted: false })
  }
}))

// Mock Telegram
vi.mock('../composables/useTelegram.js', () => ({
  getWebApp: () => ({
    initDataUnsafe: { user: { id: 999999 } },
    HapticFeedback: {
      impactOccurred: vi.fn(),
      selectionChanged: vi.fn(),
      notificationOccurred: vi.fn()
    },
    MainButton: { show: vi.fn(), hide: vi.fn(), onClick: vi.fn(), offClick: vi.fn(), showProgress: vi.fn(), hideProgress: vi.fn() }
  }),
  getMyUserId: () => 999999,
  confirmAsync: vi.fn().mockResolvedValue(true)
}))

describe('ListView.vue - Suggest Panel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('adds item when tapping a suggest item via touch events without moving', async () => {
    const wrapper = mount(ListView)
    await new Promise(resolve => setTimeout(resolve, 10))
    
    const input = wrapper.find('.add-input')
    await input.trigger('focus')
    await input.setValue('にん')
    await wrapper.vm.$nextTick()
    
    const panel = wrapper.find('.suggest-panel')
    expect(panel.exists()).toBe(true)
    
    const suggestItems = wrapper.findAll('.suggest-item')
    expect(suggestItems.length).toBeGreaterThan(0)
    
    const firstItem = suggestItems[0]
    
    await firstItem.trigger('touchstart', {
      touches: [{ clientY: 100 }]
    })
    
    const { api } = await import('../composables/useApi.js')
    
    await firstItem.trigger('touchend')
    await new Promise(resolve => setTimeout(resolve, 10))
    
    expect(api.addItem).toHaveBeenCalled()
    expect(api.addItem.mock.calls[0][1].name).toBeDefined()
  })

  it('does NOT add item when swiping/scrolling (touch moved)', async () => {
    const wrapper = mount(ListView)
    await new Promise(resolve => setTimeout(resolve, 10))
    
    const input = wrapper.find('.add-input')
    await input.trigger('focus')
    await input.setValue('にん')
    await wrapper.vm.$nextTick()
    
    const suggestItems = wrapper.findAll('.suggest-item')
    expect(suggestItems.length).toBeGreaterThan(0)
    const firstItem = suggestItems[0]
    
    await firstItem.trigger('touchstart', {
      touches: [{ clientY: 100 }]
    })
    
    await firstItem.trigger('touchmove', {
      touches: [{ clientY: 120 }]
    })
    
    const { api } = await import('../composables/useApi.js')
    api.addItem.mockClear()
    
    await firstItem.trigger('touchend')
    await new Promise(resolve => setTimeout(resolve, 10))
    
    expect(api.addItem).not.toHaveBeenCalled()
  })
})

describe('ListView.vue - Item row tap', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('toggles checked state when tapping the checkbox only', async () => {
    const { api } = await import('../composables/useApi.js')
    api.getItems.mockResolvedValue([
      { id: 1, name: 'にんじん', checked: 0, category: '野菜・果物' }
    ])

    const wrapper = mount(ListView)
    await new Promise(resolve => setTimeout(resolve, 10))
    await wrapper.vm.$nextTick()

    const checkboxTap = wrapper.find('.checkbox-tap')
    expect(checkboxTap.exists()).toBe(true)
    expect(checkboxTap.element.tagName).toBe('BUTTON')
    expect(checkboxTap.attributes('aria-pressed')).toBe('false')

    await checkboxTap.trigger('click')
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(api.updateItem).toHaveBeenCalledWith(1, { checked: true })
    expect(wrapper.find('.item--celebrating').exists()).toBe(true)
    expect(wrapper.find('.checkbox-tap').attributes('aria-pressed')).toBe('true')
    expect(document.querySelector('.sheet')).toBeNull()
  })

  it('opens the edit sheet when tapping outside the checkbox', async () => {
    const { api } = await import('../composables/useApi.js')
    api.getItems.mockResolvedValue([
      { id: 1, name: 'にんじん', checked: 0, category: '野菜・果物' }
    ])

    const wrapper = mount(ListView)
    await new Promise(resolve => setTimeout(resolve, 10))
    await wrapper.vm.$nextTick()

    const itemBody = wrapper.find('.item-body')
    expect(itemBody.exists()).toBe(true)

    await itemBody.trigger('click')
    await new Promise(resolve => setTimeout(resolve, 10))
    await wrapper.vm.$nextTick()

    expect(document.querySelector('.sheet')).not.toBeNull()
    expect(api.updateItem).not.toHaveBeenCalled()
  })
})

describe('ListView.vue - List rename', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Previous tests may leave teleported sheets mounted in document.body.
    document.body.querySelectorAll('.overlay').forEach(el => el.remove())
  })

  it('shows the fetched list name in the header', async () => {
    const wrapper = mount(ListView)
    await new Promise(resolve => setTimeout(resolve, 10))
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.header-title').text()).toBe('テストリスト')
  })

  it('opens the rename sheet with the current name when tapping the header title', async () => {
    const wrapper = mount(ListView)
    await new Promise(resolve => setTimeout(resolve, 10))
    await wrapper.vm.$nextTick()

    await wrapper.find('.header-title').trigger('click')
    await wrapper.vm.$nextTick()

    const sheetInput = document.querySelector('.sheet .sheet-input')
    expect(sheetInput).not.toBeNull()
    expect(sheetInput.value).toBe('テストリスト')

    wrapper.unmount()
  })

  it('saves the new name optimistically and calls api.updateList', async () => {
    const { api } = await import('../composables/useApi.js')

    const wrapper = mount(ListView)
    await new Promise(resolve => setTimeout(resolve, 10))
    await wrapper.vm.$nextTick()

    await wrapper.find('.header-title').trigger('click')
    await wrapper.vm.$nextTick()

    const sheetInput = document.querySelector('.sheet .sheet-input')
    sheetInput.value = '新しい名前'
    sheetInput.dispatchEvent(new Event('input'))
    await wrapper.vm.$nextTick()

    document.querySelector('.sheet .sheet-btn').click()
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.header-title').text()).toBe('新しい名前')
    expect(api.updateList).toHaveBeenCalledWith('test-list', '新しい名前')

    await new Promise(resolve => setTimeout(resolve, 10))
    wrapper.unmount()
  })

  it('rolls back the name if the save fails', async () => {
    const { api } = await import('../composables/useApi.js')
    api.updateList.mockRejectedValue(new Error('保存に失敗しました'))

    const wrapper = mount(ListView)
    await new Promise(resolve => setTimeout(resolve, 10))
    await wrapper.vm.$nextTick()

    await wrapper.find('.header-title').trigger('click')
    await wrapper.vm.$nextTick()

    const sheetInput = document.querySelector('.sheet .sheet-input')
    sheetInput.value = '新しい名前'
    sheetInput.dispatchEvent(new Event('input'))
    await wrapper.vm.$nextTick()

    document.querySelector('.sheet .sheet-btn').click()
    await wrapper.vm.$nextTick()
    await new Promise(resolve => setTimeout(resolve, 10))
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.header-title').text()).toBe('テストリスト')

    wrapper.unmount()
  })
})

describe('ListView.vue - Edit sheet quantity controls', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.querySelectorAll('.overlay').forEach(el => el.remove())
  })

  it('increments and decrements the quantity input via ± buttons', async () => {
    const { api } = await import('../composables/useApi.js')
    api.getItems.mockResolvedValue([
      { id: 1, name: 'にんじん', checked: 0, category: '野菜・果物', quantity: '2' }
    ])

    const wrapper = mount(ListView)
    await new Promise(resolve => setTimeout(resolve, 10))
    await wrapper.vm.$nextTick()

    await wrapper.find('.item-body').trigger('click')
    await wrapper.vm.$nextTick()

    const qtyInput = document.querySelector('.qty-ctrl-sheet .qty-input')
    const [minusBtn, plusBtn] = document.querySelectorAll('.qty-ctrl-sheet .qty-btn')
    expect(qtyInput.value).toBe('2')

    plusBtn.click()
    await wrapper.vm.$nextTick()
    expect(qtyInput.value).toBe('3')

    minusBtn.click()
    await wrapper.vm.$nextTick()
    minusBtn.click()
    await wrapper.vm.$nextTick()
    expect(qtyInput.value).toBe('1')

    // does not go below 1
    minusBtn.click()
    await wrapper.vm.$nextTick()
    expect(qtyInput.value).toBe('1')

    wrapper.unmount()
  })

  it('saves the updated quantity when tapping 保存する', async () => {
    const { api } = await import('../composables/useApi.js')
    api.getItems.mockResolvedValue([
      { id: 1, name: 'にんじん', checked: 0, category: '野菜・果物', quantity: '2' }
    ])

    const wrapper = mount(ListView)
    await new Promise(resolve => setTimeout(resolve, 10))
    await wrapper.vm.$nextTick()

    await wrapper.find('.item-body').trigger('click')
    await wrapper.vm.$nextTick()

    const plusBtn = document.querySelectorAll('.qty-ctrl-sheet .qty-btn')[1]
    plusBtn.click()
    await wrapper.vm.$nextTick()

    const saveBtn = Array.from(document.querySelectorAll('.sheet .sheet-btn'))
      .find(btn => btn.textContent === '保存する')
    saveBtn.click()
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(api.updateItem).toHaveBeenCalledWith(1, expect.objectContaining({ quantity: '3' }))

    wrapper.unmount()
  })
})

describe('ListView.vue - List menu', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.querySelectorAll('.overlay').forEach(el => el.remove())
  })

  it('archives the list from the ⋯ menu', async () => {
    const { api } = await import('../composables/useApi.js')

    const wrapper = mount(ListView)
    await new Promise(resolve => setTimeout(resolve, 10))
    await wrapper.vm.$nextTick()

    await wrapper.find('.menu-btn').trigger('click')
    await wrapper.vm.$nextTick()

    const archiveBtn = Array.from(document.querySelectorAll('.sheet .sheet-btn'))
      .find(btn => btn.textContent === 'アーカイブする')
    expect(archiveBtn).toBeTruthy()

    archiveBtn.click()
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(api.archiveList).toHaveBeenCalledWith('test-list')

    wrapper.unmount()
  })
})

describe('ListView.vue - Agent browser permissions', () => {
  it('hides writes and human controls for a read-only agent', async () => {
    const { api } = await import('../composables/useApi.js')
    api.getFavorites.mockClear()
    const wrapper = mount(ListView, { global: { provide: { currentUser: { value: { provider: 'agent', permission: 'read' } } } } })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(wrapper.find('.add-input').exists()).toBe(false)
    expect(wrapper.find('.menu-btn').exists()).toBe(false)
    expect(wrapper.find('.share-btn').exists()).toBe(false)
    expect(wrapper.find('.fav-list-btn').exists()).toBe(false)
    expect(api.getFavorites).not.toHaveBeenCalled()
    wrapper.unmount()
  })
  it('opens item details without allowing a read-only agent to edit or check items', async () => {
    const { api } = await import('../composables/useApi.js')
    api.updateItem.mockClear()
    api.getItems.mockResolvedValueOnce([{ id: 'item-a', name: 'Milk', quantity: '2', category: 'その他', checked: false }])
    const wrapper = mount(ListView, { global: { stubs: { teleport: true }, provide: { currentUser: { value: { provider: 'agent', permission: 'read' } } } } })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(wrapper.find('.auto-btn').element.disabled).toBe(true)
    await wrapper.find('.auto-btn').trigger('click')
    await wrapper.find('.checkbox-tap').trigger('click')
    expect(api.updateItem).not.toHaveBeenCalled()
    await wrapper.find('.item').trigger('click')
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(wrapper.find('.sheet-input').element.disabled).toBe(true)
    expect(wrapper.find('.auto-order-field input').element.disabled).toBe(true)
    expect(wrapper.findAll('button').map(button => button.text())).not.toContain('保存する')
    expect(wrapper.findAll('button').map(button => button.text())).not.toContain('削除する')
    wrapper.unmount()
  })
  it('retains item entry but hides list management and uploads for an agent with write access', async () => {
    const wrapper = mount(ListView, { global: { provide: { currentUser: { value: { provider: 'agent', permission: 'items:write' } } } } })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(wrapper.find('.add-input').exists()).toBe(true)
    expect(wrapper.find('.menu-btn').exists()).toBe(false)
    expect(wrapper.find('.upload-btn').exists()).toBe(false)
    wrapper.unmount()
  })
})


describe('ListView.vue - Shared household management', () => {
  it('allows shared members to manage original lists without offering a leave action', async () => {
    const wrapper = mount(ListView, { global: { stubs: { teleport: true }, provide: { currentUser: { value: { provider: 'telegram', shared: true } } } } })
    await new Promise(resolve => setTimeout(resolve, 10))
    await wrapper.find('.menu-btn').trigger('click')
    const actions = wrapper.findAll('.sheet-btn').map(button => button.text())
    expect(actions).toContain('削除する')
    expect(actions).not.toContain('リストから抜ける')
    wrapper.unmount()
  })
})


describe('ListView.vue - Family password account', () => {
  it('offers ordinary list and item operations for a family member', async () => {
    const wrapper = mount(ListView, { global: { stubs: { teleport: true }, provide: { currentUser: { value: { provider: 'family', shared: true } } } } })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(wrapper.find('.add-input').exists()).toBe(true)
    expect(wrapper.find('.fav-list-btn').exists()).toBe(true)
    expect(wrapper.find('.upload-btn').exists()).toBe(true)
    await wrapper.find('.menu-btn').trigger('click')
    expect(wrapper.findAll('.sheet-btn').map(button => button.text())).toContain('削除する')
    wrapper.unmount()
  })
})


describe('ListView.vue - Bulk text addition', () => {
  let wrapper
  const names = ['ステーキ肉', 'ポテト', '蒟蒻ゼリー', 'きのこのマリネ', 'カッペリーニ', 'さっぱりしたおかず系']

  beforeEach(async () => {
    const { api } = await import('../composables/useApi.js')
    vi.clearAllMocks()
    api.addItem.mockImplementation(async (_id, item) => ({ id: crypto.randomUUID(), ...item }))
    wrapper = mount(ListView)
    await flushPromises()
  })

  afterEach(() => wrapper.unmount())

  async function paste(text) {
    const preventDefault = vi.fn()
    await wrapper.find('.add-input').trigger('paste', {
      clipboardData: { getData: () => text }, preventDefault
    })
    return preventDefault
  }

  it('previews the six requested items and creates each only after confirmation', async () => {
    const { api } = await import('../composables/useApi.js')
    await paste('買ってきてほしいもの\r\n' + names.join('\r\n'))
    expect(document.querySelector('#bulk-text').value).toBe(names.join('\n'))
    expect(api.addItem).not.toHaveBeenCalled()
    document.querySelector('[role="dialog"] .sheet-btn').click()
    await flushPromises()
    expect(api.addItem.mock.calls.map(([, item]) => item.name)).toEqual(names)
    expect(document.querySelector('#bulk-text')).toBeNull()
  })

  it('supports editing pasted lines, skips blanks and list markers, and rejects long names', async () => {
    const { api } = await import('../composables/useApi.js')
    await wrapper.find('.bulk-open-btn').trigger('click')
    const textarea = document.querySelector('#bulk-text')
    textarea.value = 'あ'.repeat(101)
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
    await wrapper.vm.$nextTick()
    expect(document.querySelector('[role="dialog"] .sheet-btn').disabled).toBe(true)
    textarea.value = '買ってきてほしいもの：\n ・ 牛乳 \n\n1. 卵\n- パン'
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
    await wrapper.vm.$nextTick()
    expect(document.querySelector('[role="dialog"] .sheet-btn').textContent).toContain('3件')
    document.querySelector('[role="dialog"] .sheet-btn').click()
    await flushPromises()
    expect(api.addItem.mock.calls.map(([, item]) => item.name)).toEqual(['牛乳', '卵', 'パン'])
  })

  it('retains only unsaved lines after failure and prevents duplicate submissions', async () => {
    const { api } = await import('../composables/useApi.js')
    api.addItem.mockResolvedValueOnce({ id: 'first', name: names[0] })
      .mockRejectedValueOnce(new Error('通信エラー'))
    await paste(names.join('\n'))
    const button = document.querySelector('[role="dialog"] .sheet-btn')
    button.click()
    button.click()
    await flushPromises()
    expect(api.addItem).toHaveBeenCalledTimes(2)
    expect(document.querySelector('#bulk-text').value).toBe(names.slice(1).join('\n'))
    expect(wrapper.find('.add-input').element.value).toBe('')
    document.querySelector('[role="dialog"] .sheet-btn').click()
    await flushPromises()
    expect(api.addItem.mock.calls.map(([, item]) => item.name)).toEqual([names[0], names[1], ...names.slice(1)])
  })

  it('keeps single-line paste and IME confirmation on the existing single-item path', async () => {
    const { api } = await import('../composables/useApi.js')
    await paste('牛乳')
    expect(document.querySelector('#bulk-text')).toBeNull()
    await wrapper.find('.add-input').setValue('牛乳')
    await wrapper.find('.add-input').trigger('keydown', { key: 'Enter', isComposing: true })
    expect(api.addItem).not.toHaveBeenCalled()
    await wrapper.find('.add-btn').trigger('click')
    await flushPromises()
    expect(api.addItem).toHaveBeenCalledWith('test-list', expect.objectContaining({ name: '牛乳' }))
  })
})


describe('ListView.vue - Automatic ordering', () => {
  let wrapper
  beforeEach(async () => {
    vi.clearAllMocks()
    const { api } = await import('../composables/useApi.js')
    api.getItems.mockResolvedValueOnce([{ id: 'auto-item', name: 'Milk', checked: false, auto_order: false, category: 'その他' }])
    wrapper = mount(ListView, { global: { stubs: { teleport: true } } })
    await flushPromises()
  })
  afterEach(() => wrapper.unmount())

  it('toggles from the row without opening the sheet and reverts on failure', async () => {
    const { api } = await import('../composables/useApi.js')
    let rejectUpdate
    api.updateItem.mockImplementationOnce(() => new Promise((resolve, reject) => { rejectUpdate = reject }))
    const button = wrapper.find('.auto-btn')
    expect(button.attributes('aria-pressed')).toBe('false')
    await button.trigger('click')
    expect(api.updateItem).toHaveBeenCalledWith('auto-item', { auto_order: true })
    expect(button.classes()).toContain('is-active')
    expect(wrapper.find('.auto-badge').text()).toBe('ミウ注文')
    expect(wrapper.find('.sheet').exists()).toBe(false)
    rejectUpdate(new Error('自動注文の更新に失敗'))
    await flushPromises()
    expect(button.attributes('aria-pressed')).toBe('false')
    expect(wrapper.find('.auto-badge').exists()).toBe(false)
    expect(wrapper.text()).toContain('自動注文の更新に失敗')
    for (const auto_order of [true, false]) {
      await button.trigger('click')
      await flushPromises()
      expect(api.updateItem).toHaveBeenLastCalledWith('auto-item', { auto_order })
      expect(button.attributes('aria-pressed')).toBe(String(auto_order))
    }
  })

  it('copies the row state into the edit sheet and saves changes', async () => {
    const { api } = await import('../composables/useApi.js')
    await wrapper.find('.auto-btn').trigger('click')
    await flushPromises()
    await wrapper.find('.item').trigger('click')
    await flushPromises()
    const checkbox = wrapper.find('.auto-order-field input')
    expect(checkbox.element.checked).toBe(true)
    await checkbox.setValue(false)
    await wrapper.findAll('.sheet-btn').find(button => button.text() === '保存する').trigger('click')
    await flushPromises()
    expect(api.updateItem).toHaveBeenLastCalledWith('auto-item', expect.objectContaining({ auto_order: false }))
    expect(wrapper.find('.auto-badge').exists()).toBe(false)
  })
})
