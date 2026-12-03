import { BlockedIpEntity } from './entities/blocked-ip.entity';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TeacherFeatureAccessEntity } from '../feature-access/entities/teacher-feature-access.entity';
import { TeacherEmailBindCodeEntity } from './entities/teacher-email-bind-code.entity';
import { TeacherPasswordResetCodeEntity } from './entities/teacher-password-reset-code.entity';
import { TeacherSessionEntity } from './entities/teacher-session.entity';
import { TeacherEntity } from './entities/teacher.entity';
import { SmtpMailerService } from './smtp-mailer';
import { TeacherAuthController } from './teacher-auth.controller';
import { TeacherAuthDatabase } from './teacher-auth.database';
import { TeacherAuthService } from './teacher-auth.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      TeacherEntity,
      TeacherSessionEntity,
      BlockedIpEntity,
      TeacherFeatureAccessEntity,
      TeacherPasswordResetCodeEntity,
      TeacherEmailBindCodeEntity,
    ]),
  ],
  controllers: [TeacherAuthController],
  providers: [TeacherAuthDatabase, SmtpMailerService, TeacherAuthService],
  exports: [TeacherAuthService],
})
export class TeacherAuthModule {}
