import { AddTeacherEmailBindCodes20261203030000 } from './migrations/20261203030000-add-teacher-email-bind-codes';

describe('AddTeacherEmailBindCodes20261203030000', () => {
  it('creates teacher_email_bind_codes empty table idempotently without modifying existing teacher rows', async () => {
    const migration = new AddTeacherEmailBindCodes20261203030000();
    const queries: string[] = [];
    let tableExists = false;

    const queryRunner = {
      hasTable: jest.fn(async (name: string) =>
        name === 'teacher_email_bind_codes' ? tableExists : false,
      ),
      query: jest.fn(async (sql: string) => {
        queries.push(sql);
        if (sql.includes('CREATE TABLE `teacher_email_bind_codes`')) {
          tableExists = true;
        }
      }),
    };

    await migration.up(queryRunner as never);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('CREATE TABLE `teacher_email_bind_codes`');
    expect(queries[0]).toContain('`code_hash` VARCHAR(128)');
    expect(queries[0]).toContain('fk_teacher_email_bind_codes_teacher');
    expect(queries[0]).not.toMatch(/^\s*(INSERT|UPDATE|DELETE)\b/im);

    // 重复执行幂等
    await migration.up(queryRunner as never);
    expect(queries).toHaveLength(1);

    // 回滚保留表结构
    await migration.down();
    expect(queries).toHaveLength(1);
  });
});
