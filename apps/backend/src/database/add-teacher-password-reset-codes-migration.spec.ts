/// <reference types="jest" />
import type { QueryRunner } from 'typeorm';
import { AddTeacherPasswordResetCodes20261203020000 } from './migrations/20261203020000-add-teacher-password-reset-codes';

describe('AddTeacherPasswordResetCodes20261203020000', () => {
  it('creates teacher_password_reset_codes table idempotently without modifying existing data', async () => {
    const migration = new AddTeacherPasswordResetCodes20261203020000();
    const hasTable = jest.fn().mockResolvedValue(false);
    const query = jest.fn().mockResolvedValue(undefined);
    const runner = { hasTable, query } as unknown as QueryRunner;

    await migration.up(runner);
    expect(hasTable).toHaveBeenCalledWith('teacher_password_reset_codes');
    expect(query).toHaveBeenCalledTimes(1);
    const sql = String(query.mock.calls[0]?.[0] ?? '');
    expect(sql).toContain('CREATE TABLE `teacher_password_reset_codes`');
    expect(sql).toContain('`code_hash` VARCHAR(128) NOT NULL');
    expect(sql).toContain('`expires_at` DATETIME NOT NULL');
    expect(sql).not.toMatch(/INSERT\s+INTO/i);
    expect(sql).not.toMatch(/UPDATE\s+/i);

    hasTable.mockResolvedValue(true);
    await migration.up(runner);
    await migration.down();
    expect(query).toHaveBeenCalledTimes(1);
  });
});
