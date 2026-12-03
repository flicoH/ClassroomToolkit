/** 固定的功能授权目录；顺序稳定，用于 Admin 展示和入库规范化。 */
export const FEATURE_ACCESS_CATALOG = [
  { key: 'countdown', name: '计时器' },
  { key: 'random-picker', name: '随机点名' },
  { key: 'students', name: '学生管理' },
  { key: 'task-stats', name: '任务统计' },
  { key: 'seating-chart', name: '座位表' },
  { key: 'pet-points', name: '宠物积分' },
  { key: 'gacha-machine', name: '扭蛋机' },
  { key: 'sticky-notes', name: '便签' },
  { key: 'semester-reports', name: '学期报告' },
  { key: 'subject-reports', name: '学科报告' },
  { key: 'feedback', name: '意见反馈' },
] as const;

export type FeatureKey = (typeof FEATURE_ACCESS_CATALOG)[number]['key'];

export interface FeatureCatalogEntry {
  key: FeatureKey;
  name: string;
}

/**
 * 首版上线前未显式配置旧账号的兼容集合，显式冻结为 11 个标识。
 * 不能从实时目录推导，避免后续新增功能自动向旧账号开放。
 */
export const LEGACY_DEFAULT_FEATURE_KEYS: readonly FeatureKey[] = Object.freeze(
  [
    'countdown',
    'random-picker',
    'students',
    'task-stats',
    'seating-chart',
    'pet-points',
    'gacha-machine',
    'sticky-notes',
    'semester-reports',
    'subject-reports',
    'feedback',
  ],
);

/** 新注册教师默认永久开通的 9 项基础功能（显式冻结，后续新增功能不自动开放）。 */
export const NEW_TEACHER_PERMANENT_FEATURE_KEYS: readonly FeatureKey[] =
  Object.freeze([
    'countdown',
    'random-picker',
    'students',
    'task-stats',
    'seating-chart',
    'pet-points',
    'gacha-machine',
    'sticky-notes',
    'feedback',
  ]);

/** 新注册教师默认享有 14 天试用的报告功能，到期自动关闭授权。 */
export const NEW_TEACHER_TRIAL_FEATURE_KEYS: readonly FeatureKey[] =
  Object.freeze(['semester-reports', 'subject-reports']);

export const NEW_TEACHER_TRIAL_DAYS = 14;
export const NEW_TEACHER_TRIAL_DURATION_MS =
  NEW_TEACHER_TRIAL_DAYS * 24 * 60 * 60 * 1000;

export const FEATURE_ACCESS_DENIED_CODE = 'FEATURE_ACCESS_DENIED';
export const FEATURE_ACCESS_DENIED_MESSAGE =
  '该账号暂未开通此功能，请联系系统管理员';
export const TRIAL_EXPIRED_REASON = 'TRIAL_EXPIRED';
export const TRIAL_EXPIRED_MESSAGE =
  '该功能的 14 天试用已到期，请联系系统管理员开通';

/** 生成新注册教师的初始功能列表及 14 天试用截止时间映射。 */
export function buildNewTeacherDefaultAccess(registeredAt: Date): {
  featureKeys: FeatureKey[];
  featureExpirations: Record<string, string>;
} {
  const expiresAt = new Date(
    registeredAt.getTime() + NEW_TEACHER_TRIAL_DURATION_MS,
  ).toISOString();
  const featureExpirations: Record<string, string> = {};
  for (const key of NEW_TEACHER_TRIAL_FEATURE_KEYS) {
    featureExpirations[key] = expiresAt;
  }
  return {
    featureKeys: sortAndDedupeFeatureKeys([
      ...NEW_TEACHER_PERMANENT_FEATURE_KEYS,
      ...NEW_TEACHER_TRIAL_FEATURE_KEYS,
    ]),
    featureExpirations,
  };
}

/** 管理员保存输入数组长度上限，防止畸形超长输入。 */
export const MAX_FEATURE_KEYS_INPUT_LENGTH = 64;

const catalogOrder = new Map<string, number>(
  FEATURE_ACCESS_CATALOG.map((item, index) => [item.key, index]),
);

export function isValidFeatureKey(value: unknown): value is FeatureKey {
  return typeof value === 'string' && catalogOrder.has(value);
}

/** 去重并按固定目录顺序规范化功能标识；调用方需先校验输入合法性。 */
export function sortAndDedupeFeatureKeys(
  keys: readonly FeatureKey[],
): FeatureKey[] {
  const unique = new Set<FeatureKey>(keys);
  return [...unique].sort(
    (a, b) => (catalogOrder.get(a) ?? 0) - (catalogOrder.get(b) ?? 0),
  );
}
