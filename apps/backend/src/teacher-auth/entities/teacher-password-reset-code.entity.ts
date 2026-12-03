import { Column, Entity, PrimaryColumn } from 'typeorm';

/** 教师忘记密码 6 位验证码记录，仅存 SHA-256 哈希，有效期 10 分钟且单次消费。 */
@Entity('teacher_password_reset_codes')
export class TeacherPasswordResetCodeEntity {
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
