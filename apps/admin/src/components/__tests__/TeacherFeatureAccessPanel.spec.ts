import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import TeacherFeatureAccessPanel from '../TeacherFeatureAccessPanel.vue'
import { ApiError, api, type TeacherFeatureAccess } from '../../lib/api'

vi.mock('../../lib/api', async (original) => ({
  ...(await original<typeof import('../../lib/api')>()),
  api: vi.fn(),
}))

const sampleFeatures = [
  { key: 'countdown', name: '计时器' },
  { key: 'random-picker', name: '随机点名' },
  { key: 'students', name: '学生管理' },
  { key: 'semester-reports', name: '学期报告' },
]

function makeAccess(overrides: Partial<TeacherFeatureAccess> = {}): TeacherFeatureAccess {
  return {
    teacherId: 'teacher-1',
    features: sampleFeatures,
    allowedFeatureKeys: ['countdown', 'random-picker', 'students', 'semester-reports'],
    source: 'legacy',
    version: 0,
    updatedAt: null,
    ...overrides,
  }
}

beforeEach(() => {
  vi.mocked(api).mockReset()
})

describe('TeacherFeatureAccessPanel', () => {
  it('displays legacy default notice and saves added features directly without confirmation modal', async () => {
    vi.mocked(api).mockResolvedValueOnce(
      makeAccess({
        allowedFeatureKeys: ['countdown'],
        source: 'explicit',
        version: 1,
        updatedAt: '2026-12-03T08:00:00.000Z',
      }),
    )

    const wrapper = mount(TeacherFeatureAccessPanel, {
      props: { teacherId: 'teacher-1', teacherName: '张老师', teacherUsername: 'zhang' },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('功能使用权限')
    expect(wrapper.text()).toContain('1 / 4')
    expect(wrapper.text()).not.toContain('当前沿用历史默认权限')

    const checkbox = wrapper.find('input[value="random-picker"]')
    await checkbox.setValue(true)
    expect(wrapper.text()).toContain('2 / 4')

    vi.mocked(api).mockResolvedValueOnce(
      makeAccess({
        allowedFeatureKeys: ['countdown', 'random-picker'],
        source: 'explicit',
        version: 2,
        updatedAt: '2026-12-03T08:05:00.000Z',
      }),
    )

    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(api).toHaveBeenLastCalledWith(
      'teachers/teacher-1/feature-access',
      {},
      { allowedFeatureKeys: ['countdown', 'random-picker'], expectedVersion: 1 },
    )
    expect(wrapper.text()).toContain('功能权限已保存')
    wrapper.unmount()
  })

  it('shows legacy notice and requires confirmation when removing features or clearing all (A2/A6/E2)', async () => {
    vi.mocked(api).mockResolvedValueOnce(makeAccess())
    const wrapper = mount(TeacherFeatureAccessPanel, {
      attachTo: document.body,
      props: { teacherId: 'teacher-1', teacherName: '王老师', teacherUsername: 'wang' },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('当前沿用历史默认权限，保存后按勾选项生效')

    // 取消勾选「随机点名」并点击保存 -> 弹出二次确认并列出停用项
    await wrapper.find('input[value="random-picker"]').setValue(false)
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(wrapper.find('dialog').exists()).toBe(true)
    expect(wrapper.find('dialog').text()).toContain('随机点名')
    expect(api).toHaveBeenCalledTimes(1)

    // 点击取消或按 Escape 不发送写请求，并关闭弹窗
    const cancelBtn = wrapper
      .find('dialog')
      .findAll('button')
      .find((b) => b.text() === '取消')!
    await cancelBtn.trigger('click')
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(api).toHaveBeenCalledTimes(1)

    // 清空选择并提交 -> 提示将无法使用任何业务功能，测试 Esc 关闭
    const clearBtn = wrapper.findAll('button').find((b) => b.text() === '清空选择')!
    await clearBtn.trigger('click')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('dialog').exists()).toBe(true)
    expect(wrapper.find('dialog').text()).toContain('该账号将无法使用任何业务功能')

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(api).toHaveBeenCalledTimes(1)

    // 再次提交并点击确认保存 -> 发送空列表
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    vi.mocked(api).mockResolvedValueOnce(
      makeAccess({
        allowedFeatureKeys: [],
        source: 'explicit',
        version: 1,
        updatedAt: '2026-12-03T08:10:00.000Z',
      }),
    )
    const confirmBtn = wrapper
      .find('dialog')
      .findAll('button')
      .find((b) => b.text() === '确认保存')!
    await confirmBtn.trigger('click')
    await flushPromises()

    expect(api).toHaveBeenLastCalledWith(
      'teachers/teacher-1/feature-access',
      {},
      { allowedFeatureKeys: [], expectedVersion: 0 },
    )
    expect(wrapper.text()).toContain('功能权限已保存')
    expect(wrapper.text()).toContain('0 / 4')
    wrapper.unmount()
  })

  it('preserves unsaved edits on 409 conflict and general failure, and hides checkboxes when initial load fails (A5/A6)', async () => {
    // 1. 首次加载失败 -> 展示重试入口，不展示空复选框防止误保存
    vi.mocked(api).mockRejectedValueOnce(new ApiError('权限服务不可用', 503))
    const wrapper = mount(TeacherFeatureAccessPanel, {
      props: { teacherId: 'teacher-1' },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('权限服务不可用')
    expect(wrapper.findAll('input[type="checkbox"]')).toHaveLength(0)

    // 点击重试加载成功
    vi.mocked(api).mockResolvedValueOnce(
      makeAccess({
        allowedFeatureKeys: ['countdown'],
        source: 'explicit',
        version: 2,
      }),
    )
    await wrapper.find('.feature-load-error button').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('input[type="checkbox"]')).toHaveLength(4)

    // 2. 勾选新功能，保存遇到 409 冲突 -> 保留当前编辑并提供重新加载按钮
    await wrapper.find('input[value="students"]').setValue(true)
    vi.mocked(api).mockRejectedValueOnce(new ApiError('该教师的功能权限已被其他管理员更新', 409))
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(wrapper.text()).toContain('已被其他管理员更新')
    expect((wrapper.find('input[value="students"]').element as HTMLInputElement).checked).toBe(true)
    expect(wrapper.text()).toContain('重新加载最新配置')

    // 3. 普通保存失败 -> 保留编辑并允许再次保存
    vi.mocked(api).mockRejectedValueOnce(new Error('网络超时'))
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(wrapper.text()).toContain('网络超时')
    expect((wrapper.find('input[value="students"]').element as HTMLInputElement).checked).toBe(true)
    wrapper.unmount()
  })

  it('displays active and expired 14-day trial status and converts trial to permanent explicit config on save', async () => {
    const expiresAt = '2026-12-17T08:00:00.000Z'
    vi.mocked(api).mockResolvedValueOnce(
      makeAccess({
        features: [...sampleFeatures, { key: 'subject-reports', name: '学科报告' }],
        allowedFeatureKeys: [
          'countdown',
          'random-picker',
          'students',
          'semester-reports',
          'subject-reports',
        ],
        source: 'trial',
        version: 1,
        updatedAt: '2026-12-03T08:00:00.000Z',
        trials: [
          {
            featureKey: 'semester-reports',
            expiresAt,
            status: 'active',
            remainingMs: (13 * 24 + 5) * 60 * 60 * 1000,
          },
          {
            featureKey: 'subject-reports',
            expiresAt,
            status: 'active',
            remainingMs: (13 * 24 + 5) * 60 * 60 * 1000,
          },
        ],
      }),
    )

    const wrapper = mount(TeacherFeatureAccessPanel, {
      props: { teacherId: 'teacher-trial', teacherName: '新老师', teacherUsername: 'new1' },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('14 天试用中')
    expect(wrapper.text()).toContain('13 天 5 小时')
    expect(wrapper.text()).toContain('学期报告、学科报告')
    expect(wrapper.text()).toContain('点击「保存权限」后整体转为管理员显式配置')

    // 未改动勾选直接保存 -> 转为显式配置并取消自动到期
    vi.mocked(api).mockResolvedValueOnce(
      makeAccess({
        features: [...sampleFeatures, { key: 'subject-reports', name: '学科报告' }],
        allowedFeatureKeys: [
          'countdown',
          'random-picker',
          'students',
          'semester-reports',
          'subject-reports',
        ],
        source: 'explicit',
        version: 2,
        updatedAt: '2026-12-04T08:00:00.000Z',
        trials: [],
      }),
    )
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(wrapper.text()).toContain('已转为管理员显式配置')
    expect(wrapper.text()).toContain('显式配置')
    wrapper.unmount()

    // 已到期的试用账号展示“试用已到期”提示
    vi.mocked(api).mockResolvedValueOnce(
      makeAccess({
        features: [...sampleFeatures, { key: 'subject-reports', name: '学科报告' }],
        allowedFeatureKeys: ['countdown', 'random-picker', 'students'],
        source: 'trial',
        version: 1,
        updatedAt: '2026-12-03T08:00:00.000Z',
        trials: [
          {
            featureKey: 'semester-reports',
            expiresAt,
            status: 'expired',
            remainingMs: 0,
          },
          {
            featureKey: 'subject-reports',
            expiresAt,
            status: 'expired',
            remainingMs: 0,
          },
        ],
      }),
    )
    const expiredWrapper = mount(TeacherFeatureAccessPanel, {
      props: { teacherId: 'teacher-expired', teacherName: '过期老师', teacherUsername: 'exp1' },
    })
    await flushPromises()

    expect(expiredWrapper.text()).toContain('试用已到期')
    expect(expiredWrapper.text()).toContain('14 天试用已到期')
    expect(
      (expiredWrapper.find('input[value="semester-reports"]').element as HTMLInputElement).checked,
    ).toBe(false)
    expiredWrapper.unmount()
  })
})
