/// <reference types="jest" />
import type { QueryRunner } from 'typeorm';
import { AddTeacherFeatureAccess20261203000000 } from './migrations/20261203000000-add-teacher-feature-access';
import { AddTeacherFeatureAccessExpirations20261203010000 } from './migrations/20261203010000-add-teacher-feature-access-expirations';

describe('AddTeacherFeatureAccess20261203000000', () => {
  it('creates an empty teacher_feature_access table idempotently without backfilling existing teachers', async () => {
    const migration = new AddTeacherFeatureAccess20261203000000();
    const hasTable = jest.fn().mockResolvedValue(false);
    const query = jest.fn().mockResolvedValue(undefined);
    const runner = { hasTable, query } as unknown as QueryRunner;

    await migration.up(runner);
    expect(hasTable).toHaveBeenCalledWith('teacher_feature_access');
    expect(query).toHaveBeenCalledTimes(1);
    const sql = String(query.mock.calls[0]?.[0] ?? '');
    expect(sql).toContain('CREATE TABLE `teacher_feature_access`');
    expect(sql).toContain('`teacher_id` VARCHAR(64) NOT NULL PRIMARY KEY');
    expect(sql).toContain('`feature_keys` JSON NOT NULL');
    expect(sql).toContain('`version` INT UNSIGNED NOT NULL');
    expect(sql).toContain('`updated_by` VARCHAR(64) NULL');
    expect(sql).toContain('`updated_at` DATETIME NOT NULL');
    expect(sql).not.toMatch(/INSERT\s+INTO/i);
    expect(sql).not.toMatch(/UPDATE\s+/i);

    hasTable.mockResolvedValue(true);
    await migration.up(runner);
    await migration.down();
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('AddTeacherFeatureAccessExpirations20261203010000', () => {
  it('adds nullable feature_expirations column idempotently without modifying existing data', async () => {
    const migration = new AddTeacherFeatureAccessExpirations20261203010000();
    const hasTable = jest.fn().mockResolvedValue(true);
    const hasColumn = jest.fn().mockResolvedValue(false);
    const query = jest.fn().mockResolvedValue(undefined);
    const runner = { hasTable, hasColumn, query } as unknown as QueryRunner;

    await migration.up(runner);
    expect(hasColumn).toHaveBeenCalledWith(
      'teacher_feature_access',
      'feature_expirations',
    );
    expect(query).toHaveBeenCalledTimes(1);
    const sql = String(query.mock.calls[0]?.[0] ?? '');
    expect(sql).toContain('ALTER TABLE `teacher_feature_access`');
    expect(sql).toContain('ADD COLUMN `feature_expirations` JSON NULL');
    expect(sql).not.toMatch(/INSERT\s+INTO/i);
    expect(sql).not.toMatch(/UPDATE\s+/i);

    hasColumn.mockResolvedValue(true);
    await migration.up(runner);
    await migration.down();
    expect(query).toHaveBeenCalledTimes(1);
  });
});
