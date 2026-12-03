import { Column, Entity, PrimaryColumn } from 'typeorm';

/** 旧教师账号强制绑定邮箱 6 位验证码记录，与找回密码验证码物理隔离。 */
@Entity('teacher_email_bind_codes')
export class TeacherEmailBindCodeEntity {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  id!: string;

  @Column({ name: 'teacher_id', type: 'varchar', length: 64 })
  teacherId!: string;

  @Column({ type: 'varchar', length: 128 })
  email!: string;

  @Column({ name: 'code_hash', type: 'varchar', length: 128 })
  codeHash!: string;

  @Column({ type: 'int', unsigned: true, default: 0 })
  attempts!: number;

  @Column({ name: 'expires_at', type: 'datetime' })
  expiresAt!: Date;

  @Column({ name: 'used_at', type: 'datetime', nullable: true })
  usedAt!: Date | null;

  @Column({ name: 'created_at', type: 'datetime' })
  createdAt!: Date;
}
