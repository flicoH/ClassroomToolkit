import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ADMIN_ACCESS } from '../admin/auth/admin-access';
import { IS_PUBLIC_ROUTE } from '../auth/public.decorator';
import type { AuthenticatedRequest } from '../auth/teacher-auth.guard';
import {
  EMAIL_BINDING_REQUIRED_CODE,
  EMAIL_BINDING_REQUIRED_MESSAGE,
} from '../teacher-auth/teacher-auth.service';
import {
  FEATURE_ACCESS_REQUIREMENT,
  TEACHER_INFRA_ROUTE,
} from './feature-access.decorator';
import { FeatureAccessService } from './feature-access.service';
import type { FeatureAccessRequirement } from './feature-access.types';

/**
 * 全局教师功能授权守卫，在 TeacherAuthGuard 认证成功之后、拦截器（含文件上传解析）之前执行。
 * 任何缺少功能归属声明且非基础设施/公开/管理域的教师业务路由默认拒绝，避免漏配放行。
 */
@Injectable()
export class FeatureAccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly featureAccessService: FeatureAccessService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];

    if (this.reflector.getAllAndOverride<boolean>(ADMIN_ACCESS, targets)) {
      return true;
    }
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_ROUTE, targets)) {
      return true;
    }
    if (
      this.reflector.getAllAndOverride<boolean>(TEACHER_INFRA_ROUTE, targets)
    ) {
      return true;
    }

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const teacherId = request.teacher?.id;
    if (!teacherId) {
      throw new UnauthorizedException('未登录');
    }

    // 历史未绑定真实邮箱的教师在完成邮箱验证码绑定前，禁止访问任何业务功能接口（基础设施路由已提前放行）。
    if (request.teacher?.emailBindingRequired) {
      throw new ForbiddenException({
        statusCode: 403,
        code: EMAIL_BINDING_REQUIRED_CODE,
        message: EMAIL_BINDING_REQUIRED_MESSAGE,
      });
    }

    const requirement =
      this.reflector.getAllAndOverride<FeatureAccessRequirement>(
        FEATURE_ACCESS_REQUIREMENT,
        targets,
      );
    if (!requirement || !requirement.features.length) {
      throw this.featureAccessService.createDeniedException('unknown');
    }

    await this.featureAccessService.assertFeatureAccess(
      teacherId,
      requirement.features,
      requirement.mode,
    );
    return true;
  }
}
