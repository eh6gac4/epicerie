<template>
  <main class="inventory-view">
    <header class="header">
      <h1>在庫</h1>
      <button class="primary-btn" type="button" :disabled="loading || busy" @click="openForm()">
        在庫を追加
      </button>
    </header>

    <p v-if="loading" role="status">読み込み中…</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="!loading && !error && !items.length" class="empty">在庫がありません</p>

    <section v-for="group in groups" :key="group.location" class="storage">
      <h2>{{ group.location }}</h2>
      <ul class="stock-list">
        <li v-for="{ item, expiry } in group.rows" :key="item.id" class="stock-row">
          <div class="stock-details">
            <div class="stock-name">
              <strong>{{ item.name }}</strong>
              <span v-if="item.threshold !== null && item.quantity <= item.threshold" class="replenish">要補充</span>
            </div>
            <div v-if="item.threshold !== null" class="stock-meta">補充基準 {{ item.threshold }}{{ item.unit }}</div>
            <div v-if="item.expires_on" class="stock-meta" :class="{ 'expiry-warning': expiry }">
              賞味期限 <time :datetime="item.expires_on">{{ item.expires_on }}</time>
              <span v-if="expiry">（{{ expiry }}）</span>
            </div>
          </div>

          <div class="stock-actions">
            <div class="quantity-control">
              <button type="button" :aria-label="item.name + 'の数量を減らす'" :disabled="busy || item.quantity === 0" @click="adjust(item.id, -1)">−</button>
              <span class="quantity">{{ item.quantity }}{{ item.unit }}</span>
              <button type="button" :aria-label="item.name + 'の数量を増やす'" :disabled="busy" @click="adjust(item.id, 1)">＋</button>
            </div>
            <button class="edit-btn" type="button" :aria-label="item.name + 'を編集'" :disabled="busy" @click="openForm(item)">編集</button>
          </div>
        </li>
      </ul>
    </section>

    <dialog ref="sheet" class="sheet" aria-labelledby="inventory-form-title" @cancel="cancelForm">
      <form class="inventory-form" @submit.prevent="save">
        <h2 id="inventory-form-title">{{ editingId ? form.name + 'を編集' : '在庫を追加' }}</h2>
        <p v-if="formError" role="alert">{{ formError }}</p>
        <fieldset :disabled="busy">
          <label v-if="!editingId">名前 <input v-model.trim="form.name" required /></label>
          <div class="form-row">
            <label>数量 <input v-model.number="form.quantity" type="number" min="0" step="any" required /></label>
            <label>単位 <input v-model.trim="form.unit" placeholder="個、袋など" /></label>
          </div>
          <label>保管場所
            <select v-model="form.location">
              <option v-for="location in locations" :key="location">{{ location }}</option>
            </select>
          </label>
          <div class="form-row">
            <label>補充基準（任意） <input v-model.number="form.threshold" type="number" min="0" step="any" /></label>
            <label>賞味期限（任意） <input v-model="form.expires_on" type="date" /></label>
          </div>
          <label>補充先リスト（任意）
            <select v-model="form.shopping_list_id">
              <option value="">自動選択</option>
              <option v-if="form.shopping_list_id && !lists.some(list => list.id === form.shopping_list_id)" :value="form.shopping_list_id">
                利用できないリスト
              </option>
              <option v-for="list in lists" :key="list.id" :value="list.id">{{ list.name }}</option>
            </select>
          </label>
          <div class="form-actions">
            <button v-if="editingId" class="danger-btn" type="button" @click="remove">削除</button>
            <button type="button" @click="sheet.close()">キャンセル</button>
            <button class="primary-btn" type="submit">{{ editingId ? '保存' : '追加' }}</button>
          </div>
        </fieldset>
      </form>
    </dialog>
  </main>
</template>

<script setup>
import { computed, nextTick, onMounted, ref } from 'vue'
import { api, settlePendingWrites } from '../composables/useApi.js'
import { confirmAsync } from '../composables/useTelegram.js'

const locations = ['冷蔵', '冷凍', '常温']
const emptyForm = () => ({
  name: '', quantity: 0, unit: '', location: '冷蔵', threshold: '', expires_on: '', shopping_list_id: '',
})
const items = ref([])
const lists = ref([])
const loading = ref(true)
const busy = ref(false)
const error = ref('')
const formError = ref('')
const sheet = ref(null)
const form = ref(emptyForm())
const editingId = ref(null)

const groups = computed(() => {
  const now = new Date()
  const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(value => String(value).padStart(2, '0')).join('-')
  const rows = [...items.value]
    .sort((a, b) => a.name.localeCompare(b.name, 'ja'))
    .map(item => ({ item, expiry: expiryLabel(item.expires_on, today) }))
  return locations.map(location => ({ location, rows: rows.filter(({ item }) => item.location === location) }))
    .filter(group => group.rows.length)
})

function expiryLabel(date, today) {
  if (!date) return ''
  if (date < today) return '期限切れ'
  // Count calendar days in UTC so the user's local time and daylight saving time do not affect the interval.
  const days = (Date.parse(date) - Date.parse(today)) / 86400000
  return days <= 3 ? `あと${days}日` : ''
}

onMounted(async () => {
  try {
    await settlePendingWrites()
    const [inventory, shoppingLists] = await Promise.all([api.getInventory(), api.getLists()])
    items.value = inventory
    lists.value = shoppingLists
  } catch (e) {
    error.value = e.message
  } finally {
    loading.value = false
  }
})

async function openForm(item) {
  editingId.value = item?.id ?? null
  form.value = item ? {
    name: item.name, quantity: item.quantity, unit: item.unit, location: item.location,
    threshold: item.threshold ?? '', expires_on: item.expires_on ?? '', shopping_list_id: item.shopping_list_id ?? '',
  } : emptyForm()
  formError.value = ''
  await nextTick()
  sheet.value.showModal()
}

function cancelForm(event) {
  if (busy.value) event.preventDefault()
}

async function save() {
  const id = editingId.value
  const { name, quantity, unit, location, threshold, expires_on, shopping_list_id } = form.value
  const data = {
    quantity, unit, location,
    threshold: threshold === '' ? null : threshold,
    expires_on: expires_on || null,
    shopping_list_id: shopping_list_id || null,
  }
  await change(async () => {
    const item = id ? await api.updateInventoryItem(id, data) : await api.addInventoryItem({ name, ...data })
    items.value = [...items.value.filter(row => row.id !== item.id), item]
    sheet.value.close()
  }, formError)
}

async function adjust(id, delta) {
  await change(async () => {
    const { quantity, updated_at } = await api.adjustInventoryItem(id, delta)
    items.value = items.value.map(item => item.id === id ? { ...item, quantity, updated_at } : item)
  }, error)
}

async function remove() {
  await change(async () => {
    const id = editingId.value
    if (!await confirmAsync(`${form.value.name}を在庫から削除しますか？`)) return
    await api.deleteInventoryItem(id)
    items.value = items.value.filter(item => item.id !== id)
    sheet.value.close()
  }, formError)
}

async function change(action, message) {
  if (busy.value) return
  busy.value = true
  message.value = ''
  try {
    await action()
  } catch (e) {
    message.value = e.message
  } finally {
    busy.value = false
  }
}
</script>

<style scoped>
.inventory-view { flex: 1; min-height: 0; overflow-y: auto; width: 100%; max-width: 680px; margin: 0 auto; padding: 16px 20px 28px; }
.header { display: flex; gap: 12px; justify-content: space-between; align-items: center; }
.header h1 { margin: 0; font-size: 24px; }
.empty { color: var(--tg-hint); }
.storage { margin-top: 24px; }
.storage h2 { margin: 0 0 8px; font-size: 15px; }
.stock-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
.stock-row { background: var(--tg-secondary-bg); border-radius: 12px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; padding: 12px; }
.stock-details { min-width: 0; overflow-wrap: anywhere; }
.stock-name, .stock-actions, .quantity-control { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.stock-meta { margin-top: 4px; color: var(--tg-hint); font-size: 13px; }
.expiry-warning { color: #a01c29; background: #fce6e8; border-radius: 4px; padding: 2px 4px; width: fit-content; font-weight: 600; }
.replenish { font-size: 12px; border-radius: 5px; padding: 2px 6px; color: var(--status-text); background: var(--status-bg); }
.quantity { min-width: 2ch; max-width: 100%; overflow-wrap: anywhere; text-align: center; font-variant-numeric: tabular-nums; }
.quantity-control button { width: 36px; height: 36px; border-radius: 8px; background: var(--tg-bg); color: var(--tg-link); font-size: 18px; }
.edit-btn, .form-actions button { min-height: 36px; padding: 0 10px; }
.edit-btn { color: var(--tg-link); }
.primary-btn { min-height: 36px; padding: 0 12px; border-radius: 8px; background: var(--tg-button); color: var(--tg-button-text); font-weight: 600; }
button:disabled { opacity: 0.5; cursor: default; }

.sheet { max-height: 90dvh; width: min(100%, 520px); margin: auto auto 0; border: 0; border-radius: 16px 16px 0 0; background: var(--tg-bg); color: var(--tg-text); padding: 20px 20px max(20px, env(safe-area-inset-bottom)); }
.sheet::backdrop { background: rgb(0 0 0 / 45%); }
.inventory-form h2 { margin: 0 0 12px; font-size: 18px; }
.inventory-form fieldset { border: 0; padding: 0; margin: 0; min-width: 0; display: grid; gap: 12px; }
.inventory-form label { min-width: 0; display: grid; gap: 4px; font-size: 13px; }
.inventory-form input, .inventory-form select { width: 100%; min-width: 0; border: 0; border-radius: 8px; padding: 8px; min-height: 40px; background: var(--tg-secondary-bg); color: var(--tg-text); font: inherit; font-size: 16px; }
.form-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 130px), 1fr)); gap: 12px; }
.form-actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 6px; }
.form-actions .danger-btn { margin-right: auto; color: #a01c29; background: #fce6e8; border-radius: 8px; }
</style>
