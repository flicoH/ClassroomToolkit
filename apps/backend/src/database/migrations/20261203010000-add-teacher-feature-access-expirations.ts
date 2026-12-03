import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 为教师功能权限表增加可空 JSON 列 feature_expirations，用于记录新注册账号的限时试用到期时间。
 * 仅增量加列，不回填存量教师或历史已配置记录；管理员显式保存后置为 NULL 转为长期配置。
 */
export class AddTeacherFeatureAccessExpirations20261203010000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    if (
      (await queryRunner.hasTable('teacher_feature_access')) &&
      !(await queryRunner.hasColumn(
        'teacher_feature_access',
        'feature_expirations',
      ))
    ) {
      await queryRunner.query(
        `ALTER TABLE \`teacher_feature_access\`
          ADD COLUMN \`feature_expirations\` JSON NULL COMMENT '限时试用功能到期时间映射，管理员显式保存后清空为NULL'
          AFTER \`feature_keys\``,
      );
    }
  }

  async down(): Promise<void> {
    // 回滚时保留列与试用截止时间，避免误删列导致已到期试用静默恢复为长期有效。
  }
}
