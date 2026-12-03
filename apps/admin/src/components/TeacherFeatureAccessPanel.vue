<script setup lang="ts">
/**
 * 教师详情页独立的功能使用权限配置区块：
 * 独立于统计趋势加载，不因登录或图表查询失败阻塞管理员配置，也不在加载失败时展示空勾选项。
 */
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import {
  ApiError,
  api,
  formatTime,
  type FeatureTrialItem,
  type TeacherFeatureAccess,
} from '../lib/api'

const props = defineProps<{
  teacherId: string
  teacherName?: string
  teacherUsername?: string
}>()

const access = ref<TeacherFeatureAccess | null>(null)
const draftKeys = ref<string[]>([])
const loading = ref(false)
const loadError = ref('')
const saving = ref(false)
const saveError = ref('')
const conflictError = ref('')
const saveSuccess = ref('')

const showConfirm = ref(false)
const confirmDialogRef = ref<HTMLDialogElement | null>(null)
const saveButtonRef = ref<HTMLButtonElement | null>(null)
const cancelButtonRef = ref<HTMLButtonElement | null>(null)
let lastFocusEl: HTMLElement | null = null
let requestId = 0

const catalog = computed(() => access.value?.features ?? [])
const draftSet = computed(() => new Set(draftKeys.value))
const savedSet = computed(() => new Set(access.value?.allowedFeatureKeys ?? []))
const trials = computed(() => access.value?.trials ?? [])
const trialMap = computed(() => {
  const map = new Map<string, FeatureTrialItem>()
  for (const item of trials.value) map.set(item.featureKey, item)
  return map
})
const activeTrials = computed(() => trials.value.filter((item) => item.status === 'active'))
const expiredTrials = computed(() => trials.value.filter((item) => item.status === 'expired'))
const isTrialAccount = computed(() => access.value?.source === 'trial')
const primaryTrial = computed(() => activeTrials.value[0] ?? expiredTrials.value[0] ?? null)

function formatRemainingDuration(remainingMs: number): string {
  if (remainingMs <= 0) return '已到期'
  const totalMinutes = Math.floor(remainingMs / 60_000)
  if (totalMinutes < 1) return '不足 1 分钟'
  const days = Math.floor(totalMinutes / (24 * 60))
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`
  if (hours > 0) return minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`
  return `${minutes} 分钟`
}

function trialFeatureNames(items: FeatureTrialItem[]): string {
  const names = items.map(
    (item) => catalog.value.find((f) => f.key === item.featureKey)?.name ?? item.featureKey,
  )
  return names.join('、')
}

const removedFeatures = computed(() =>
  catalog.value.filter((item) => savedSet.value.has(item.key) && !draftSet.value.has(item.key)),
)

const isClearingAll = computed(() => draftKeys.value.length === 0)

const hasUnsavedChanges = computed(() => {
  if (!access.value) return false
  if (draftKeys.value.length !== access.value.allowedFeatureKeys.length) return true
  return draftKeys.value.some((key) => !savedSet.value.has(key))
})

const accountLabel = computed(() => {
  if (props.teacherName && props.teacherUsername) {
    return `${props.teacherName}（${props.teacherUsername}）`
  }
  return props.teacherName || props.teacherUsername || props.teacherId
})

function checkboxId(key: string) {
  return `feature-access-${props.teacherId}-${key}`
}

function normalizeDraft(keys: string[]): string[] {
  const selected = new Set(keys)
  return catalog.value.map((item) => item.key).filter((key) => selected.has(key))
}

async function load() {
  if (!props.teacherId) return
  const id = ++requestId
  loading.value = true
  loadError.value = ''
  saveError.value = ''
  conflictError.value = ''
  saveSuccess.value = ''
  try {
    const res = await api<TeacherFeatureAccess>(
      `teachers/${encodeURIComponent(props.teacherId)}/feature-access`,
    )
    if (id !== requestId) return
    access.value = res
    draftKeys.value = [...res.allowedFeatureKeys]
  } catch (e) {
    if (id !== requestId) return
    loadError.value = (e as Error).message || '加载功能权限失败'
    access.value = null
    draftKeys.value = []
  } finally {
    if (id === requestId) loading.value = false
  }
}

function toggleKey(key: string) {
  saveSuccess.value = ''
  const next = new Set(draftKeys.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  draftKeys.value = normalizeDraft([...next])
}

function selectAll() {
  saveSuccess.value = ''
  draftKeys.value = catalog.value.map((item) => item.key)
}

function clearAll() {
  saveSuccess.value = ''
  draftKeys.value = []
}

function resetDraft() {
  if (!access.value) return
  draftKeys.value = [...access.value.allowedFeatureKeys]
  saveError.value = ''
  conflictError.value = ''
  saveSuccess.value = ''
}

function openConfirmModal() {
  lastFocusEl = (document.activeElement as HTMLElement | null) ?? saveButtonRef.value
  showConfirm.value = true
  void nextTick(() => {
    const dialog = confirmDialogRef.value
    if (dialog) {
      if (typeof dialog.showModal === 'function') {
        if (!dialog.open) dialog.showModal()
      } else {
        dialog.setAttribute('open', '')
      }
    }
    cancelButtonRef.value?.focus()
  })
}

function closeConfirmModal() {
  if (saving.value) return
  forceCloseConfirmModal()
}

function forceCloseConfirmModal() {
  const dialog = confirmDialogRef.value
  if (dialog) {
    if (typeof dialog.close === 'function' && dialog.open) {
      dialog.close()
    } else {
      dialog.removeAttribute('open')
    }
  }
  showConfirm.value = false
  const target = lastFocusEl && lastFocusEl.isConnected ? lastFocusEl : saveButtonRef.value
  target?.focus()
}

function onDialogCancel(event: Event) {
  event.preventDefault()
  closeConfirmModal()
}

function onDialogBackdropClick(event: MouseEvent) {
  if (event.target === confirmDialogRef.value) {
    closeConfirmModal()
  }
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && showConfirm.value) {
    closeConfirmModal()
  }
}

function requestSave() {
  if (!access.value || saving.value || loading.value) return
  saveError.value = ''
  conflictError.value = ''
  saveSuccess.value = ''
  if (removedFeatures.value.length > 0 || isClearingAll.value) {
    openConfirmModal()
    return
  }
  void submitSave()
}

async function submitSave() {
  if (!access.value || saving.value) return
  saving.value = true
  saveError.value = ''
  conflictError.value = ''
  saveSuccess.value = ''
  const payload = {
    allowedFeatureKeys: normalizeDraft(draftKeys.value),
    expectedVersion: access.value.version,
  }
  try {
    const wasTrial = access.value.source === 'trial'
    const updated = await api<TeacherFeatureAccess>(
      `teachers/${encodeURIComponent(props.teacherId)}/feature-access`,
      {},
      payload,
    )
    access.value = updated
    draftKeys.value = [...updated.allowedFeatureKeys]
    saveSuccess.value = wasTrial
      ? '功能权限已保存，已转为管理员显式配置（不再 14 天自动到期）'
      : '功能权限已保存'
    if (showConfirm.value) forceCloseConfirmModal()
  } catch (e) {
    const err = e as Error
    if (err instanceof ApiError && err.status === 409) {
      conflictError.value =
        err.message || '该教师的功能权限已被其他管理员更新，请重新加载最新配置核对后再保存'
    } else {
      saveError.value = err.message || '保存功能权限失败，请稍后重试或重新加载核对'
    }
    if (showConfirm.value) forceCloseConfirmModal()
  } finally {
    saving.value = false
  }
}

watch(
  () => props.teacherId,
  () => {
    void load()
  },
)

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  void load()
})

onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <section
    class="panel feature-access-panel"
    aria-labelledby="feature-access-heading"
  >
    <div class="section-heading">
      <div>
        <h2 id="feature-access-heading">
          功能使用权限
        </h2>
        <p class="muted panel-subtitle">
          当前教师：{{ accountLabel }}；勾选的功能允许使用，未勾选项进入时提示联系系统管理员。
        </p>
      </div>
      <span
        v-if="access"
        :class="[
          'status-badge',
          access.source === 'explicit'
            ? 'status-explicit'
            : access.source === 'trial'
              ? activeTrials.length
                ? 'status-trial'
                : 'status-trial-expired'
              : 'status-legacy',
        ]"
      >
        {{
          access.source === 'explicit'
            ? '显式配置'
            : access.source === 'trial'
              ? activeTrials.length
                ? '14 天试用中'
                : '试用已到期'
              : '历史默认'
        }}
      </span>
    </div>

    <p
      v-if="loading"
      role="status"
      class="muted"
    >
      正在加载功能权限…
    </p>

    <div
      v-else-if="loadError"
      class="error feature-load-error"
      role="alert"
    >
      <span>{{ loadError }}</span>
      <button
        type="button"
        class="small"
        @click="load"
      >
        重试
      </button>
    </div>

    <template v-else-if="access">
      <div class="summary-strip color-summary feature-summary">
        <div>
          <span>已开通功能</span>
          <strong>{{ draftKeys.length }} / {{ catalog.length }}</strong>
        </div>
        <div>
          <span>生效策略</span>
          <strong>{{
            access.source === 'legacy'
              ? '沿用历史默认'
              : access.source === 'trial'
                ? activeTrials.length
                  ? '新账号 14 天试用'
                  : '14 天试用已到期'
                : '按显式配置生效'
          }}</strong>
        </div>
        <div>
          <span>{{ isTrialAccount && primaryTrial ? '试用到期时间' : '最近更新' }}</span>
          <strong class="summary-time">{{
            isTrialAccount && primaryTrial
              ? `${formatTime(primaryTrial.expiresAt)}${activeTrials.length ? `（剩余 ${formatRemainingDuration(primaryTrial.remainingMs)}）` : '（已到期）'}`
              : access.updatedAt
                ? formatTime(access.updatedAt)
                : '尚未单独保存'
          }}</strong>
        </div>
      </div>

      <p
        v-if="access.source === 'legacy'"
        class="legacy-notice"
        role="status"
      >
        当前沿用历史默认权限，保存后按勾选项生效
      </p>

      <p
        v-else-if="access.source === 'trial' && activeTrials.length"
        class="trial-notice"
        role="status"
      >
        当前为新账号 14 天默认授权：基础功能长期可用，{{ trialFeatureNames(activeTrials) }}剩余
        <strong>{{ formatRemainingDuration(activeTrials[0]!.remainingMs) }}</strong>（到期时间：{{
          formatTime(activeTrials[0]!.expiresAt)
        }}），到期后将自动关闭；点击「保存权限」后整体转为管理员显式配置，不再自动到期。
      </p>

      <p
        v-else-if="access.source === 'trial' && expiredTrials.length"
        class="trial-expired-notice"
        role="status"
      >
        该新账号的 {{ trialFeatureNames(expiredTrials) }} 14 天试用已于
        <strong>{{ formatTime(expiredTrials[0]!.expiresAt) }}</strong>
        到期并自动关闭；如需继续使用，请勾选对应功能并点击「保存权限」转为正式授权。
      </p>

      <form
        class="feature-form"
        @submit.prevent="requestSave"
      >
        <fieldset class="feature-fieldset">
          <legend class="visually-hidden">
            勾选该教师可使用的业务功能
          </legend>
          <div class="feature-grid">
            <label
              v-for="item in catalog"
              :key="item.key"
              :for="checkboxId(item.key)"
              :class="[
                'feature-item',
                draftSet.has(item.key) ? 'checked' : '',
                trialMap.get(item.key)?.status === 'expired' ? 'trial-expired-item' : '',
              ]"
            >
              <input
                :id="checkboxId(item.key)"
                type="checkbox"
                :value="item.key"
                :checked="draftSet.has(item.key)"
                :disabled="saving"
                @change="toggleKey(item.key)"
              >
              <span class="feature-meta">
                <span class="feature-name">{{ item.name }}</span>
                <small
                  v-if="trialMap.get(item.key)?.status === 'active'"
                  class="feature-trial-tag active"
                >
                  试用剩余 {{ formatRemainingDuration(trialMap.get(item.key)!.remainingMs) }} ·
                  {{ formatTime(trialMap.get(item.key)!.expiresAt) }} 到期
                </small>
                <small
                  v-else-if="trialMap.get(item.key)?.status === 'expired'"
                  class="feature-trial-tag expired"
                >
                  14 天试用已到期（{{ formatTime(trialMap.get(item.key)!.expiresAt) }}）
                </small>
              </span>
            </label>
          </div>
        </fieldset>

        <div class="feature-actions">
          <div class="feature-actions-primary">
            <button
              ref="saveButtonRef"
              type="submit"
              class="primary"
              :disabled="saving || loading"
            >
              {{ saving ? '正在保存…' : '保存权限' }}
            </button>
            <button
              type="button"
              class="secondary"
              :disabled="saving || loading || !hasUnsavedChanges"
              @click="resetDraft"
            >
              还原修改
            </button>
          </div>
          <div class="feature-actions-bulk">
            <button
              type="button"
              class="secondary small"
              :disabled="saving || loading || draftKeys.length === catalog.length"
              @click="selectAll"
            >
              全选
            </button>
            <button
              type="button"
              class="secondary small"
              :disabled="saving || loading || draftKeys.length === 0"
              @click="clearAll"
            >
              清空选择
            </button>
          </div>
        </div>
      </form>

      <div
        v-if="saveSuccess"
        class="success-banner feature-feedback"
        role="status"
        aria-live="polite"
      >
        <span>{{ saveSuccess }}</span>
        <button
          type="button"
          class="secondary small"
          aria-label="关闭提示"
          @click="saveSuccess = ''"
        >
          ✕
        </button>
      </div>

      <div
        v-if="conflictError"
        class="conflict-banner feature-feedback"
        role="alert"
      >
        <span>{{ conflictError }}</span>
        <button
          type="button"
          class="small"
          @click="load"
        >
          重新加载最新配置
        </button>
      </div>

      <div
        v-if="saveError"
        class="error feature-feedback"
        role="alert"
      >
        <span>{{ saveError }}</span>
        <button
          type="button"
          class="small"
          @click="load"
        >
          重新加载核对
        </button>
      </div>
    </template>

    <dialog
      v-if="showConfirm"
      ref="confirmDialogRef"
      class="native-confirm-dialog"
      aria-labelledby="feature-access-confirm-title"
      @cancel="onDialogCancel"
      @click="onDialogBackdropClick"
    >
      <div class="confirm-dialog-inner">
        <div class="dialog-heading">
          <div>
            <p class="eyebrow warning-eyebrow">
              FEATURE ACCESS
            </p>
            <h2 id="feature-access-confirm-title">
              {{ isClearingAll ? '确认停用全部业务功能' : '确认减少已开通功能' }}
            </h2>
          </div>
          <button
            type="button"
            aria-label="关闭弹窗"
            :disabled="saving"
            @click="closeConfirmModal"
          >
            ✕
          </button>
        </div>
        <div class="dialog-body">
          <p v-if="isClearingAll">
            <strong class="warning-text">该账号将无法使用任何业务功能</strong>，但仍可登录、退出账号及关闭受限窗口。
          </p>
          <p v-if="removedFeatures.length">
            保存后将为 <strong>{{ accountLabel }}</strong> 停用以下功能：
          </p>
          <ul
            v-if="removedFeatures.length"
            class="removed-feature-list"
          >
            <li
              v-for="item in removedFeatures"
              :key="item.key"
            >
              {{ item.name }}
            </li>
          </ul>
          <p class="muted confirm-hint">
            未授权功能不会删除已有历史数据；后续可随时重新勾选恢复使用。
          </p>
        </div>
        <div class="dialog-footer">
          <button
            ref="cancelButtonRef"
            type="button"
            class="secondary"
            autofocus
            :disabled="saving"
            @click="closeConfirmModal"
          >
            取消
          </button>
          <button
            type="button"
            class="warning-btn"
            :disabled="saving"
            @click="submitSave"
          >
            {{ saving ? '正在保存…' : '确认保存' }}
          </button>
        </div>
      </div>
    </dialog>
  </section>
</template>

<style scoped>
.panel-subtitle {
  font-size: 0.875rem;
  margin-top: 6px;
}
.status-badge {
  display: inline-block;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}
.status-explicit {
  background: #eeecfc;
  color: #3f369a;
}
.status-legacy {
  background: #fef3c7;
  color: #92400e;
}
.status-trial {
  background: #e0f2fe;
  color: #075985;
}
.status-trial-expired {
  background: #ffe4e6;
  color: #be123c;
}
.feature-load-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.feature-summary .summary-time {
  font-size: 1.05rem;
  line-height: 1.5;
}
.legacy-notice {
  margin: 0 0 16px;
  padding: 12px 14px;
  border-radius: 8px;
  background: #fffbeb;
  border: 1px solid #fde68a;
  color: #92400e;
  font-size: 0.875rem;
}
.trial-notice {
  margin: 0 0 16px;
  padding: 12px 14px;
  border-radius: 8px;
  background: #f0f9ff;
  border: 1px solid #bae6fd;
  color: #0c4a6e;
  font-size: 0.875rem;
}
.trial-expired-notice {
  margin: 0 0 16px;
  padding: 12px 14px;
  border-radius: 8px;
  background: #fff1f2;
  border: 1px solid #fecdd3;
  color: #9f1239;
  font-size: 0.875rem;
}
.feature-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.feature-trial-tag {
  font-size: 0.75rem;
  line-height: 1.35;
}
.feature-trial-tag.active {
  color: #0369a1;
}
.feature-trial-tag.expired {
  color: #be123c;
}
.feature-item.trial-expired-item {
  border-color: #fecdd3;
  background: #fff8f8;
}
.feature-form {
  background: #fff;
}
.feature-fieldset {
  border: 0;
  padding: 0;
  margin: 0;
}
.visually-hidden {
  position: absolute;
  clip-path: inset(50%);
  overflow: hidden;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  border: 0;
  white-space: nowrap;
}
.feature-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}
.feature-item {
  display: flex;
  align-items: center;
  gap: 10px;
  min-block-size: 44px;
  padding: 10px 14px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: #fff;
  cursor: pointer;
  transition:
    border-color 0.15s ease,
    background-color 0.15s ease;
}
.feature-item:hover {
  border-color: #b5b0ea;
  background: #fafafe;
}
.feature-item.checked {
  border-color: var(--blue);
  background: #f5f4fe;
}
.feature-item input[type='checkbox'] {
  inline-size: 18px;
  block-size: 18px;
  margin: 0;
  padding: 0;
  flex: none;
  accent-color: var(--blue);
  cursor: pointer;
}
.feature-item input[type='checkbox']:focus-visible {
  outline: 2px solid var(--blue);
  outline-offset: 2px;
}
@supports not (accent-color: #5046b8) {
  .feature-item {
    position: relative;
    padding-left: 38px;
  }
  .feature-item input[type='checkbox'] {
    position: absolute;
    clip-path: inset(50%);
    overflow: hidden;
    width: 1px;
    height: 1px;
  }
  .feature-item .feature-name::before {
    content: '';
    position: absolute;
    left: 12px;
    top: 50%;
    transform: translateY(-50%);
    width: 18px;
    height: 18px;
    border: 2px solid #94a3b8;
    border-radius: 4px;
    background: #fff;
  }
  .feature-item input[type='checkbox']:checked + .feature-meta .feature-name::before {
    background: var(--blue);
    border-color: var(--blue);
  }
  .feature-item input[type='checkbox']:focus-visible + .feature-name::before {
    outline: 2px solid var(--blue);
    outline-offset: 2px;
  }
}
.feature-name {
  font-weight: 500;
  color: #172338;
}
.feature-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 20px;
  padding-top: 16px;
  border-top: 1px solid var(--border);
}
.feature-actions-primary,
.feature-actions-bulk {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}
.feature-feedback {
  margin-top: 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.success-banner {
  padding: 12px 14px;
  border-radius: 8px;
  background: #ecfdf5;
  border: 1px solid #a7f3d0;
  color: #065f46;
  font-size: 0.875rem;
}
.conflict-banner {
  padding: 12px 14px;
  border-radius: 8px;
  background: #fffbeb;
  border: 1px solid #fcd34d;
  color: #92400e;
  font-size: 0.875rem;
}
.small {
  padding: 6px 12px;
  font-size: 0.8125rem;
}
.warning-btn {
  background: #f59e0b;
  color: #ffffff;
  border: 1px solid #d97706;
}
.warning-btn:hover:not(:disabled) {
  background: #d97706;
}
.warning-eyebrow,
.warning-text {
  color: #b45309;
}
.native-confirm-dialog {
  padding: 0;
  border: 0;
  border-radius: 14px;
  background: transparent;
  width: min(540px, calc(100vw - 32px));
  max-height: calc(100vh - 32px);
  overflow: visible;
}
.native-confirm-dialog:modal {
  overscroll-behavior: contain;
}
.native-confirm-dialog::backdrop {
  background: rgba(10, 24, 46, 0.52);
  overflow: hidden;
  overscroll-behavior: contain;
}
.confirm-dialog-inner {
  background: #fff;
  border-radius: 14px;
  padding: 24px;
  box-shadow: 0 24px 70px rgba(9, 28, 58, 0.28);
  max-height: calc(100vh - 32px);
  overflow: auto;
}
.dialog-body {
  margin: 18px 0;
  font-size: 0.875rem;
  line-height: 1.6;
}
.removed-feature-list {
  margin: 10px 0;
  padding-left: 20px;
}
.removed-feature-list li {
  margin: 4px 0;
  font-weight: 600;
  color: #92400e;
}
.confirm-hint {
  font-size: 0.8125rem;
  margin-bottom: 0;
}
.dialog-footer {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
}
@media (max-width: 1100px) {
  .feature-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 700px) {
  .feature-grid {
    grid-template-columns: 1fr;
  }
  .feature-actions {
    flex-direction: column;
    align-items: stretch;
  }
  .feature-actions-primary,
  .feature-actions-bulk {
    justify-content: stretch;
  }
  .feature-actions-primary button,
  .feature-actions-bulk button {
    flex: 1;
  }
}
</style>
