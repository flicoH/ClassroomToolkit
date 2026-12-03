import { SetMetadata } from '@nestjs/common';
import type { FeatureKey } from './feature-access.catalog';
import type { FeatureAccessRequirement } from './feature-access.types';

export const FEATURE_ACCESS_REQUIREMENT = 'featureAccessRequirement';
export const TEACHER_INFRA_ROUTE = 'teacherInfraRoute';

/** 声明控制器或路由要求当前教师具备指定业务功能权限。 */
export const RequireFeature = (feature: FeatureKey) =>
  SetMetadata<string, FeatureAccessRequirement>(FEATURE_ACCESS_REQUIREMENT, {
    features: [feature],
    mode: 'all',
  });

/** 声明共享只读接口要求当前教师至少具备列出的任一业务功能权限。 */
export const RequireAnyFeature = (...features: FeatureKey[]) =>
  SetMetadata<string, FeatureAccessRequirement>(FEATURE_ACCESS_REQUIREMENT, {
    features,
    mode: 'any',
  });

/**
 * 显式声明认证基础设施路由（登录态查询、自身权限、退出登录或按请求体校验的共用入口）。
 * 未加该标记且未声明业务功能归属的教师路由将被守卫默认拒绝。
 */
export const TeacherInfraRoute = () => SetMetadata(TEACHER_INFRA_ROUTE, true);
