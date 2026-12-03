import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 新增教师账号功能授权表，仅创建空表与约束，不回填旧教师。
 * 既有未配置旧账号由服务端读取时按冻结兼容集合处理。
 */
export class AddTeacherFeatureAccess20261203000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('teacher_feature_access'))) {
      await queryRunner.query(
        `CREATE TABLE \`teacher_feature_access\` (
          \`teacher_id\` VARCHAR(64) NOT NULL PRIMARY KEY COMMENT '教师ID',
          \`feature_keys\` JSON NOT NULL COMMENT '已授权功能标识数组，空数组表示全部禁用',
          \`version\` INT UNSIGNED NOT NULL DEFAULT 1 COMMENT '乐观锁版本号',
          \`updated_by\` VARCHAR(64) NULL COMMENT '最近配置的管理员ID，注册初始化为NULL',
          \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '最近写入时间',
          CONSTRAINT \`fk_teacher_feature_access_teacher\`
            FOREIGN KEY (\`teacher_id\`) REFERENCES \`teacher_auth_teachers\` (\`id\`)
            ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='教师账号功能使用权限配置表'`,
      );
    }
  }

  async down(): Promise<void> {
    // 回滚时保留授权表与配置数据，避免删表或清空导致禁用账号恢复默认放行。
  }
}
