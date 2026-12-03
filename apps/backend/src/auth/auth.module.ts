import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { FeatureAccessGuard } from '../feature-access/feature-access.guard';
import { FeatureAccessModule } from '../feature-access/feature-access.module';
import { TeacherAuthModule } from '../teacher-auth/teacher-auth.module';
import { TeacherAuthGuard } from './teacher-auth.guard';
import { TeacherContext } from './teacher-context';

@Global()
@Module({
  imports: [FeatureAccessModule, TeacherAuthModule],
  providers: [
    TeacherContext,
    { provide: APP_GUARD, useClass: TeacherAuthGuard },
    // 功能授权紧随教师认证之后、拦截器之前执行，确保未授权请求不进入文件解析或业务逻辑。
    { provide: APP_GUARD, useClass: FeatureAccessGuard },
  ],
  exports: [TeacherContext],
})
export class AuthModule {}
