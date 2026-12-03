import { AdminModule } from './admin/admin.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { join } from 'node:path';
import { migrationFiles } from './database/migration-files';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import './common/load-env';
import { CountdownModule } from './countdown/countdown.module';
import { GachaMachineModule } from './gacha-machine/gacha-machine.module';
import { PetPointsModule } from './pet-points/pet-points.module';
import { RandomPickerModule } from './random-picker/random-picker.module';
import { SeatingChartModule } from './seating-chart/seating-chart.module';
import { StickyNotesModule } from './sticky-notes/sticky-notes.module';
import { StudentsModule } from './students/students.module';
import { TaskStatsModule } from './task-stats/task-stats.module';
import { AuthModule } from './auth/auth.module';
import { FeatureAccessModule } from './feature-access/feature-access.module';
import { FeedbackModule } from './feedback/feedback.module';
import { SemesterReportsModule } from './semester-reports/semester-reports.module';
import { SubjectReportsModule } from './subject-reports/subject-reports.module';

@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: 'mysql',
      host: process.env.MYSQL_HOST ?? '127.0.0.1',
      port: Number(process.env.MYSQL_PORT ?? 3306),
      username: process.env.MYSQL_USER ?? 'root',
      password: process.env.MYSQL_PASSWORD ?? '',
      database: process.env.MYSQL_DATABASE ?? 'classroom_toolkit',
      autoLoadEntities: true,
      synchronize: process.env.TYPEORM_SYNCHRONIZE === 'true',
      migrations: migrationFiles(join(__dirname, 'database/migrations'), [
        __filename.endsWith('.ts') ? 'ts' : 'js',
      ]),
      migrationsRun: process.env.TYPEORM_MIGRATIONS_RUN === 'true',
      charset: 'utf8mb4',
    }),
    AnalyticsModule,
    FeatureAccessModule,
    AdminModule,
    AuthModule,
    FeedbackModule,
    StudentsModule,
    TaskStatsModule,
    SeatingChartModule,
    RandomPickerModule,
    CountdownModule,
    StickyNotesModule,
    PetPointsModule,
    GachaMachineModule,
    SemesterReportsModule,
    SubjectReportsModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
