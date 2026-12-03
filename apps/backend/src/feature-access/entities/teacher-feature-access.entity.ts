import { Column, Entity, PrimaryColumn } from 'typeorm';

/** 教师账号显式功能授权快照；缺失记录仅表示上线前旧账号，不与空数组混淆。 */
@Entity('teacher_feature_access')
export class TeacherFeatureAccessEntity {
  @PrimaryColumn({ name: 'teacher_id', type: 'varchar', length: 64 })
  teacherId!: string;

  @Column({ name: 'feature_keys', type: 'json' })
  featureKeys!: string[];

  @Column({ name: 'feature_expirations', type: 'json', nullable: true })
  featureExpirations!: Record<string, string> | null;

  @Column({ name: 'version', type: 'int', unsigned: true })
  version!: number;

  @Column({ name: 'updated_by', type: 'varchar', length: 64, nullable: true })
  updatedBy!: string | null;

  @Column({ name: 'updated_at', type: 'datetime' })
  updatedAt!: Date;
}
