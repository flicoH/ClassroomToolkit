import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ClassroomEntity } from '../students/entities/classroom.entity';
import { TeacherEntity } from '../teacher-auth/entities/teacher.entity';
import { TeacherFeatureAccessEntity } from './entities/teacher-feature-access.entity';
import { FeatureAccessDatabase } from './feature-access.database';
import { FeatureAccessGuard } from './feature-access.guard';
import { FeatureAccessService } from './feature-access.service';

/** 全局导出教师功能授权能力，供认证守卫、管理后台、统计上报及异步任务共用。 */
@Global()
@Module({
  imports: [
    TypeOrmModule.forFeature([
      TeacherFeatureAccessEntity,
      TeacherEntity,
      ClassroomEntity,
    ]),
  ],
  providers: [FeatureAccessDatabase, FeatureAccessService, FeatureAccessGuard],
  exports: [FeatureAccessService, FeatureAccessGuard],
})
export class FeatureAccessModule {}
