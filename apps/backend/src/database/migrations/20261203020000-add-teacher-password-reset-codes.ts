import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 新增教师找回密码 6 位验证码存储表（仅存 SHA-256 哈希与有效期，不回填任何存量数据）。
 */
export class AddTeacherPasswordResetCodes20261203020000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('teacher_password_reset_codes'))) {
      await queryRunner.query(
        `CREATE TABLE \`teacher_password_reset_codes\` (
          \`id\` VARCHAR(64) NOT NULL PRIMARY KEY COMMENT '验证码记录ID',
          \`teacher_id\` VARCHAR(64) NOT NULL COMMENT '教师ID',
          \`email\` VARCHAR(128) NOT NULL COMMENT '规范化小写邮箱',
          \`code_hash\` VARCHAR(128) NOT NULL COMMENT '6位验证码SHA-256摘要',
          \`attempts\` INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '错误尝试次数',
          \`expires_at\` DATETIME NOT NULL COMMENT '过期时间',
          \`used_at\` DATETIME NULL COMMENT '已使用时间',
          \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
          INDEX \`idx_teacher_reset_email_created\` (\`email\`, \`created_at\`),
          INDEX \`idx_teacher_reset_teacher_created\` (\`teacher_id\`, \`created_at\`),
          CONSTRAINT \`fk_teacher_reset_codes_teacher\`
            FOREIGN KEY (\`teacher_id\`) REFERENCES \`teacher_auth_teachers\` (\`id\`)
            ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='教师忘记密码邮箱验证码表'`,
      );
    }
  }

  async down(): Promise<void> {
    // 回滚时保留表结构与历史审计记录。
  }
}
