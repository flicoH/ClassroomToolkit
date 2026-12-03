import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 新增旧教师账号强制绑定邮箱 6 位验证码表（仅创建空表，不修改或回填存量教师数据）。
 */
export class AddTeacherEmailBindCodes20261203030000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('teacher_email_bind_codes'))) {
      await queryRunner.query(
        `CREATE TABLE \`teacher_email_bind_codes\` (
          \`id\` VARCHAR(64) NOT NULL PRIMARY KEY COMMENT '绑定验证码记录ID',
          \`teacher_id\` VARCHAR(64) NOT NULL COMMENT '教师ID',
          \`email\` VARCHAR(128) NOT NULL COMMENT '待绑定规范化小写邮箱',
          \`code_hash\` VARCHAR(128) NOT NULL COMMENT '6位验证码SHA-256摘要',
          \`attempts\` INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '错误尝试次数',
          \`expires_at\` DATETIME NOT NULL COMMENT '过期时间',
          \`used_at\` DATETIME NULL COMMENT '已使用时间',
          \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
          INDEX \`idx_teacher_email_bind_teacher_created\` (\`teacher_id\`, \`created_at\`),
          INDEX \`idx_teacher_email_bind_email_created\` (\`email\`, \`created_at\`),
          CONSTRAINT \`fk_teacher_email_bind_codes_teacher\`
            FOREIGN KEY (\`teacher_id\`) REFERENCES \`teacher_auth_teachers\` (\`id\`)
            ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='教师绑定邮箱验证码表'`,
      );
    }
  }

  async down(): Promise<void> {
    // 回滚时保留表结构与历史审计记录。
  }
}
