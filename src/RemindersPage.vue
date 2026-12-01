<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { ElAlert, ElButton, ElCheckbox, ElCheckboxGroup, ElConfigProvider, ElDatePicker, ElEmpty, ElForm, ElFormItem, ElInput, ElOption, ElPopconfirm, ElSelect, ElTimePicker } from 'element-plus'
import zhTw from 'element-plus/es/locale/lang/zh-tw'
import 'element-plus/es/components/alert/style/css'
import 'element-plus/es/components/button/style/css'
import 'element-plus/es/components/checkbox/style/css'
import 'element-plus/es/components/date-picker/style/css'
import 'element-plus/es/components/empty/style/css'
import 'element-plus/es/components/form/style/css'
import 'element-plus/es/components/form-item/style/css'
import 'element-plus/es/components/input/style/css'
import 'element-plus/es/components/popconfirm/style/css'
import 'element-plus/es/components/select/style/css'
import 'element-plus/es/components/time-picker/style/css'
import { remindersPage } from '../shared/pages.ts'
import { nextReminderAt, pushSubscriptionId, weekdays, type Frequency, type Reminder, type ReminderInput } from '../shared/reminders.ts'
import { ApiError, request } from './request'

const remindersPath = '/api/reminders'
const subscriptionsPath = '/api/push-subscriptions'
const frequencyLabels: Record<Frequency, string> = { once: '指定日期', daily: '每天', weekly: '每週' }
type ReminderDraft = Omit<ReminderInput, 'audience'> & { recipients: string[] }
const taipeiDate = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', dateStyle: 'long' })
const taipeiTime = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

function emptyReminder(recipient = ''): ReminderDraft {
  return { message: '', recipients: recipient ? [recipient] : [], frequency: 'once', date: null, time: '', days: [] }
}

const newDraft = ref(emptyReminder())
const editDraft = ref<{ id: string; input: ReminderDraft }>()
const input = computed(() => editDraft.value?.input ?? newDraft.value)
const accounts = ref<string[]>([])
const currentUsername = ref('')
const messageField = ref<InstanceType<typeof ElInput>>()
const heading = ref<HTMLElement>()
const records = ref<Reminder[]>([])
const loading = ref(false)
const loaded = ref(false)
const saving = ref(false)
const busy = computed(() => loading.value || saving.value)
const pushBusy = ref(false)
const notice = ref('')
const error = ref('')
const pushNotice = ref('')
const pushError = ref('')
const publicKey = ref<string | null>()
const currentDevice = ref<string>()
const browserSupportsPush = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
const canSave = computed(() => {
  const { message, recipients, time, frequency, date, days } = input.value
  return !busy.value && recipients.length > 0 && !!message.trim() && time.length === 5 &&
    (frequency !== 'once' || !!date) && (frequency !== 'weekly' || days.length > 0)
})
const orderedRecords = computed(() => [...records.value].sort((first, second) =>
  (first.nextAt ?? Infinity) - (second.nextAt ?? Infinity)))

function errorText(cause: unknown) {
  return cause instanceof ApiError ? cause.message : '目前無法完成操作，請稍後再試。'
}

async function loadReminders() {
  if (busy.value) return
  loading.value = true
  error.value = ''
  notice.value = ''
  try {
    const [remindersResponse, recipientsResponse] = await Promise.all([
      request(remindersPath), request(remindersPath + '/recipients'),
    ])
    const recipients = await recipientsResponse.json() as { accounts: string[]; current: string }
    accounts.value = recipients.accounts
    currentUsername.value = recipients.current
    if (!newDraft.value.recipients.length) newDraft.value.recipients = [recipients.current]
    records.value = await remindersResponse.json()
    loaded.value = true
  } catch (cause) {
    error.value = errorText(cause)
  } finally {
    loading.value = false
  }
}

async function loadPush() {
  if (!browserSupportsPush) return
  const response = await request(subscriptionsPath)
  const { publicKey: key, devices } = await response.json() as { publicKey: string | null, devices: string[] }
  const registration = await navigator.serviceWorker.getRegistration()
  const subscription = await registration?.pushManager.getSubscription()
  const deviceId = subscription && hasKey(subscription, key) && await pushSubscriptionId(subscription.endpoint)
  currentDevice.value = deviceId && devices.includes(deviceId) ? deviceId : undefined
  publicKey.value = key
}

function hasKey(subscription: PushSubscription, key: string | null) {
  const existing = subscription.options.applicationServerKey
  return existing !== null &&
    btoa(String.fromCharCode(...new Uint8Array(existing))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '') === key
}

onMounted(() => {
  void loadReminders()
  void loadPush().catch((cause: unknown) => { pushError.value = errorText(cause) })
})

async function changePush(action: 'enable' | 'disable' | 'test') {
  pushBusy.value = true
  pushNotice.value = ''
  pushError.value = ''
  try {
    if (action === 'enable') {
      if (!publicKey.value) return
      const permission = await Notification.requestPermission()
      if (permission !== 'granted') {
        pushError.value = '請在裝置的通知設定允許海獺盒子接收推播。'
        return
      }
      const registration = await navigator.serviceWorker.register('/service-worker.js')
      if (!registration.active) await navigator.serviceWorker.ready
      let subscription = await registration.pushManager.getSubscription()
      if (subscription && !hasKey(subscription, publicKey.value)) {
        await subscription.unsubscribe()
        subscription = null
      }
      subscription ??= await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: publicKey.value,
      })
      const deviceId = await pushSubscriptionId(subscription.endpoint)
      await request(subscriptionsPath + '/' + deviceId, 'PUT', subscription.toJSON())
      currentDevice.value = deviceId
      pushNotice.value = '這台裝置已啟用推播。'
    } else if (currentDevice.value) {
      const path = subscriptionsPath + '/' + currentDevice.value
      if (action === 'test') {
        await request(path + '/test-notifications', 'POST')
        pushNotice.value = '已送出測試推播。'
      } else {
        await request(path, 'DELETE')
        currentDevice.value = undefined
        pushNotice.value = '這台裝置已停用推播。'
      }
    }
  } catch (cause) {
    pushError.value = errorText(cause)
    if (action === 'test') await loadPush().catch(() => {})
  } finally {
    pushBusy.value = false
  }
}

async function closeEdit() {
  editDraft.value = undefined
  await nextTick()
  heading.value?.focus()
}

async function edit(reminder: Reminder) {
  editDraft.value = {
    id: reminder.id,
    input: {
      message: reminder.message,
      recipients: accounts.value.filter((account) => reminder.recipient === null || account === reminder.recipient),
      frequency: reminder.frequency, date: reminder.date, time: reminder.time, days: [...reminder.days],
    },
  }
  notice.value = ''
  error.value = ''
  await nextTick()
  messageField.value?.focus()
}

async function save() {
  if (!canSave.value) return
  saving.value = true
  notice.value = ''
  error.value = ''
  try {
    const editing = editDraft.value
    const { recipients, ...schedule } = input.value
    const target = recipients.length === 1 ? { audience: 'self', recipient: recipients[0] } : { audience: 'family' }
    const response = await request(editing ? remindersPath + '/' + editing.id : remindersPath,
      editing ? 'PATCH' : 'POST', { ...schedule, ...target })
    const reminder: Reminder = await response.json()
    records.value = [...records.value.filter((record) => record.id !== reminder.id), reminder]
    notice.value = editing ? '已更新提醒。' : '已新增提醒。'
    if (editing) await closeEdit()
    else newDraft.value = emptyReminder(currentUsername.value)
  } catch (cause) {
    error.value = errorText(cause)
  } finally {
    saving.value = false
  }
}

async function remove(id: string) {
  if (busy.value || editDraft.value) return
  saving.value = true
  notice.value = ''
  error.value = ''
  try {
    await request(remindersPath + '/' + id, 'DELETE')
    records.value = records.value.filter((reminder) => reminder.id !== id)
    notice.value = '已刪除提醒。'
  } catch (cause) {
    error.value = errorText(cause)
  } finally {
    saving.value = false
  }
}

function formatReminderTime(value: number) {
  return taipeiDate.format(value) + ' ' + taipeiTime.format(value)
}

function scheduleLabel(reminder: Reminder) {
  if (reminder.frequency === 'once') {
    const scheduledAt = nextReminderAt(reminder, Number.NEGATIVE_INFINITY)
    return scheduledAt === null ? reminder.time : formatReminderTime(scheduledAt)
  }
  if (reminder.frequency === 'daily') return '每天 ' + reminder.time
  return '每週' + reminder.days.map((day) => weekdays[day]).join('、') + ' ' + reminder.time
}
</script>

<template>
  <main class="page management-page">
    <header class="page-header management-heading">
      <h1 ref="heading" tabindex="-1">{{ remindersPage.label }}</h1>
    </header>

    <ElAlert v-if="error" :title="error" type="error" :closable="false" />

    <ElForm class="panel panel-form reminders-form" label-position="top" :disabled="busy" @submit.prevent="save">
      <h2>{{ editDraft ? '編輯提醒' : '新增提醒' }}</h2>
      <ElFormItem label="提醒內容" for="reminder-message">
        <ElInput id="reminder-message" ref="messageField" v-model="input.message" maxlength="200" />
      </ElFormItem>
      <ElFormItem label="提醒對象" for="reminder-recipients">
        <ElSelect
          id="reminder-recipients"
          v-model="input.recipients"
          multiple
          placeholder="選擇提醒對象"
          :teleported="false"
        >
          <ElOption v-for="account in accounts" :key="account" :label="account" :value="account" />
        </ElSelect>
      </ElFormItem>
      <ElConfigProvider :locale="zhTw">
        <div class="schedule-fields">
          <ElFormItem label="頻率" for="reminder-frequency">
            <ElSelect id="reminder-frequency" v-model="input.frequency" :teleported="false">
              <ElOption v-for="(label, value) in frequencyLabels" :key="value" :label="label" :value="value" />
            </ElSelect>
          </ElFormItem>
          <ElFormItem v-if="input.frequency === 'once'" label="提醒日期" for="reminder-date">
            <ElDatePicker
              id="reminder-date"
              v-model="input.date"
              type="date"
              format="YYYY/MM/DD"
              value-format="YYYY-MM-DD"
              placeholder="選擇日期"
              :clearable="false"
              :editable="false"
            />
          </ElFormItem>
          <ElFormItem label="提醒時間" for="reminder-time">
            <ElTimePicker
              id="reminder-time"
              v-model="input.time"
              format="HH:mm"
              value-format="HH:mm"
              placeholder="選擇時間"
              :clearable="false"
              :editable="false"
            />
          </ElFormItem>
        </div>
      </ElConfigProvider>
      <ElFormItem v-if="input.frequency === 'weekly'" label="星期">
        <ElCheckboxGroup v-model="input.days" class="weekday-options">
          <ElCheckbox v-for="(day, index) in weekdays" :key="day" :value="index">星期{{ day }}</ElCheckbox>
        </ElCheckboxGroup>
      </ElFormItem>
      <div class="actions">
        <ElButton
          type="primary"
          native-type="submit"
          :loading="saving"
          :disabled="!canSave"
        >{{ editDraft ? '儲存' : '新增' }}</ElButton>
        <ElButton v-if="editDraft" :disabled="busy" @click="closeEdit">取消</ElButton>
      </div>
    </ElForm>

    <section aria-labelledby="reminder-list" :aria-busy="busy">
      <div class="page-header management-section-heading">
        <h2 id="reminder-list">提醒清單</h2>
        <ElButton :disabled="busy || !!editDraft" @click="loadReminders">重新整理</ElButton>
      </div>
      <p v-if="notice" role="status">{{ notice }}</p>
      <p v-if="loading && !loaded" role="status">載入中…</p>
      <ElEmpty v-else-if="loaded && !orderedRecords.length" description="目前沒有提醒" />
      <table v-else-if="orderedRecords.length" class="record-table reminders-table" role="table">
        <caption>提醒清單</caption>
        <thead role="rowgroup">
          <tr role="row">
            <th scope="col" role="columnheader">提醒內容</th>
            <th scope="col" role="columnheader">排程</th>
            <th scope="col" role="columnheader">操作</th>
          </tr>
        </thead>
        <tbody role="rowgroup">
          <tr v-for="reminder in orderedRecords" :key="reminder.id" role="row">
            <td class="reminder-message" role="cell">{{ reminder.message }}</td>
            <td class="reminder-schedule" role="cell">
              <p>{{ scheduleLabel(reminder) }}</p>
              <p>提醒對象 {{ reminder.recipient ?? accounts.join('、') }}</p>
              <p v-if="reminder.nextAt !== null && reminder.frequency !== 'once'">下次提醒 {{ formatReminderTime(reminder.nextAt) }}</p>
            </td>
            <td role="cell">
              <div class="actions record-actions">
                <ElButton :disabled="busy || !!editDraft" @click="edit(reminder)">編輯</ElButton>
                <ElPopconfirm
                  title="確定刪除這則提醒？"
                  confirm-button-text="刪除"
                  cancel-button-text="取消"
                  @confirm="remove(reminder.id)"
                >
                  <template #reference>
                    <ElButton type="danger" plain :disabled="busy || !!editDraft">刪除</ElButton>
                  </template>
                </ElPopconfirm>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </section>

    <section class="panel panel-form push-settings" aria-labelledby="push-heading">
      <h2 id="push-heading">推播設定</h2>
      <p v-if="!browserSupportsPush">這個瀏覽器目前無法啟用推播。若使用 iPhone 或 iPad，請先把海獺盒子加入主畫面，再從主畫面開啟。</p>
      <p v-else-if="publicKey === undefined && !pushError" role="status">載入中…</p>
      <p v-else-if="publicKey === null && !pushError">伺服器尚未設定推播。</p>
      <div v-if="browserSupportsPush && publicKey" class="actions">
        <template v-if="currentDevice">
          <ElButton :disabled="pushBusy" @click="changePush('test')">發送測試推播</ElButton>
          <ElButton :disabled="pushBusy" @click="changePush('disable')">停用推播</ElButton>
        </template>
        <ElButton v-else type="primary" :loading="pushBusy" @click="changePush('enable')">啟用推播</ElButton>
      </div>
      <p v-if="pushNotice" role="status">{{ pushNotice }}</p>
      <ElAlert v-if="pushError" :title="pushError" type="error" :closable="false" />
    </section>
  </main>
</template>

<style scoped>
.push-settings { margin-block-start: 1rem; }
.push-settings p, .push-settings .el-alert, .reminder-schedule p { margin: 0; }
.reminders-form, .schedule-fields { grid-template-columns: minmax(0, 1fr); }
.reminders-form :deep(.el-form-item), .reminders-form :deep(.el-form-item__content) { min-width: 0; }
.schedule-fields { display: grid; gap: .75rem; }
@media (min-width: 52rem) {
  .schedule-fields { grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); }
}
.weekday-options { display: flex; flex-wrap: wrap; gap: .25rem 1rem; }
.weekday-options :deep(.el-checkbox) { margin-inline-end: 0; min-height: var(--control-height); }
.reminders-table th:last-child { width: 10rem; }
.reminder-message { white-space: pre-wrap; }
.reminder-schedule p + p { margin-block-start: .25rem; font-size: .875rem; }
</style>
