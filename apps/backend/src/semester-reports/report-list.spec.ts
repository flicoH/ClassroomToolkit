import { SemesterReportsService } from './semester-reports.service';

describe('report list metadata query', () => {
  function setup(rawSnapshots: unknown[]) {
    const entities = rawSnapshots.map((_, index) => ({
      id: `report-${index}`,
      status: 'draft',
      studentName: '学生',
      updatedAt: new Date('2026-10-11T08:09:10Z'),
    }));
    const idsQuery = {
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      offset: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getQuery: jest
        .fn()
        .mockReturnValue(
          'SELECT id, created_at FROM semester_reports LIMIT 9007199254740991',
        ),
      getParameters: jest.fn().mockReturnValue({ teacherId: 'teacher' }),
      take: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([...entities].reverse()),
    };
    const sortedQuery = {
      select: jest.fn().mockReturnThis(),
      from: jest.fn().mockReturnThis(),
      setParameters: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      offset: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([...entities].reverse()),
    };
    const query = {
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getRawAndEntities: jest.fn().mockResolvedValue({
        entities,
        raw: rawSnapshots.map((summary_snapshot) => ({ summary_snapshot })),
      }),
    };
    // Sorting complete JSON rows reproduces the database failure after uploading photos.
    let metadataRead = false;
    const reports = {
      manager: { createQueryBuilder: jest.fn().mockReturnValue(sortedQuery) },
      find: jest.fn().mockRejectedValue(new Error('ER_OUT_OF_SORTMEMORY')),
      createQueryBuilder: jest.fn(() => {
        if (!metadataRead) {
          metadataRead = true;
          return idsQuery;
        }
        return query;
      }),
    };
    const shares = { findOne: jest.fn().mockResolvedValue(null) };
    const service = new SemesterReportsService(
      ...([
        {},
        {},
        {},
        reports,
        shares,
        {},
        {},
        {},
        { teacherId: 'teacher' },
      ] as unknown as ConstructorParameters<typeof SemesterReportsService>),
    );
    return { service, reports, query, idsQuery, shares, sortedQuery };
  }
  it('lists summaries without selecting photos, course page text or content for sorting', async () => {
    const { service, reports, query, idsQuery, shares } = setup([
      JSON.stringify({
        reportVersion: 'v2',
        subjectName: '英语、数学',
        courseSelections: [{ subjectId: 'math', courseScope: 'Unit1' }],
        generationMode: 'template',
      }),
      {
        reportVersion: 'v2',
        subjectName: '英语',
        courseSubjectIds: ['english', 'english', null],
      },
      null,
    ]);
    const result = await service.listReports();
    expect(result.map((row) => row.id)).toEqual([
      'report-2',
      'report-1',
      'report-0',
    ]);
    result.reverse();
    expect(result).toHaveLength(3);
    expect(result[0]).toMatchObject({
      updatedAt: new Date('2026-10-11T08:09:10Z'),
      reportVersion: 'v2',
      subjectName: '英语、数学',
      courseSelections: [{ subjectId: 'math', courseScope: 'Unit1' }],
      generationMode: 'template',
      content: null,
      share: null,
    });
    expect(result[1].courseSelections).toEqual([
      { subjectId: 'english', courseScope: '' },
    ]);
    expect(result[2]).toMatchObject({
      reportVersion: 'v1',
      courseSelections: [],
      content: null,
    });
    expect(result.every((report) => !('snapshot' in report))).toBe(true);
    expect(reports.find).not.toHaveBeenCalled();
    expect(query.select.mock.calls[0][0]).toContain('report.updatedAt');
    expect(result.every((report) => report.updatedAt instanceof Date)).toBe(
      true,
    );
    expect(query.select.mock.calls[0][0]).not.toContain('report.snapshot');
    expect(query.select.mock.calls[0][0]).not.toContain('report.content');
    const projection = query.addSelect.mock.calls[0][0];
    expect(projection).toContain('$.courseDocuments[*].subjectId');
    expect(projection).not.toMatch(/classroomPhoto|\.pages/);
    expect(query.where).toHaveBeenCalledWith('report.teacherId = :teacherId', {
      teacherId: 'teacher',
    });
    expect(query.andWhere).toHaveBeenCalledWith('report.status != :deleted', {
      deleted: 'deleted',
    });
    expect(idsQuery.select).toHaveBeenCalledWith(['report.id']);
    expect(idsQuery.where).toHaveBeenCalledWith(
      'report.teacherId = :teacherId',
      { teacherId: 'teacher' },
    );
    expect(idsQuery.andWhere).toHaveBeenCalledWith(
      'report.status != :deleted',
      { deleted: 'deleted' },
    );
    expect(idsQuery.orderBy).toHaveBeenCalledWith('report.createdAt', 'DESC');
    expect(idsQuery.take).toHaveBeenCalledWith(200);
    expect(query.orderBy).not.toHaveBeenCalled();
    expect(query.andWhere).toHaveBeenCalledWith('report.id IN (:...ids)', {
      ids: ['report-2', 'report-1', 'report-0'],
    });
    expect(shares.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          teacherId: 'teacher',
          reportId: 'report-0',
        }),
      }),
    );
  });
  it('returns an empty owned list and propagates actual database failures', async () => {
    const { service, reports, query, idsQuery, shares } = setup([]);
    await expect(service.listReports()).resolves.toEqual([]);
    expect(shares.findOne).not.toHaveBeenCalled();
    reports.createQueryBuilder.mockReturnValue(idsQuery);
    expect(query.getRawAndEntities).not.toHaveBeenCalled();
    idsQuery.getMany.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(service.listReports()).rejects.toThrow('database unavailable');
  });
  it('searches all owned reports before pagination and keeps input as literal parameters', async () => {
    const { service, idsQuery, sortedQuery } = setup([]);
    await service.listReports({
      q: ' 小明_% ',
      status: 'draft',
      period: 'week',
      version: 'v2',
      page: '2',
    });
    expect(idsQuery.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('report.studentName LIKE :search'),
      { search: '%小明!_!%%' },
    );
    expect(idsQuery.andWhere).toHaveBeenCalledWith('report.status = :status', {
      status: 'draft',
    });
    expect(idsQuery.andWhere).toHaveBeenCalledWith(
      'report.periodType = :period',
      { period: 'week' },
    );
    expect(idsQuery.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('$.reportVersion'),
      { version: 'v2' },
    );
    expect(sortedQuery.offset).toHaveBeenCalledWith(200);
    expect(sortedQuery.addOrderBy).toHaveBeenCalledWith(
      'matched_reports.id',
      'DESC',
    );
    expect(idsQuery.where).toHaveBeenCalledWith(
      'report.teacherId = :teacherId',
      { teacherId: 'teacher' },
    );
  });
  it.each([{ version: 'v2' }, { q: '阅读' }, { version: 'v1', q: '学生' }])(
    'materializes only matching IDs before sorting large photo snapshots (%j)',
    async (filters) => {
      const { service, idsQuery, sortedQuery } = setup([]);
      await service.listReports(filters);
      expect(idsQuery.select).toHaveBeenCalledWith('report.id', 'id');
      expect(idsQuery.addSelect).toHaveBeenCalledWith(
        'report.createdAt',
        'created_at',
      );
      expect(idsQuery.limit).toHaveBeenCalledWith(Number.MAX_SAFE_INTEGER);
      expect(sortedQuery.from).toHaveBeenCalledWith(
        '(SELECT id, created_at FROM semester_reports LIMIT 9007199254740991)',
        'matched_reports',
      );
      expect(sortedQuery.setParameters).toHaveBeenCalledWith({
        teacherId: 'teacher',
      });
      expect(sortedQuery.limit).toHaveBeenCalledWith(200);
      expect(sortedQuery.offset).toHaveBeenCalledWith(0);
      expect(idsQuery.orderBy).not.toHaveBeenCalled();
      expect(idsQuery.take).not.toHaveBeenCalled();
      expect(idsQuery.skip).not.toHaveBeenCalled();
    },
  );
  it.each([
    { startDate: '2026-10-18' },
    { endDate: '2026-10-18' },
    { startDate: '2026-10-18', endDate: '2026-10-18', version: 'v2' },
  ])(
    'filters overlapping report dates with inclusive Shanghai days before pagination (%j)',
    async (filters) => {
      const { service, idsQuery } = setup([]);
      await service.listReports(filters);
      if (filters.startDate)
        expect(idsQuery.andWhere).toHaveBeenCalledWith(
          'report.periodEnd > :startDate',
          { startDate: new Date('2026-10-17T16:00:00.000Z') },
        );
      if (filters.endDate)
        expect(idsQuery.andWhere).toHaveBeenCalledWith(
          'report.periodStart < :endDate',
          { endDate: new Date('2026-10-18T16:00:00.000Z') },
        );
      expect(idsQuery.where).toHaveBeenCalledWith(
        'report.teacherId = :teacherId',
        { teacherId: 'teacher' },
      );
    },
  );
  it.each([
    { page: '0' },
    { page: '1.5' },
    { page: 'oops' },
    { page: '999999999999999999999' },
    { status: 'deleted' },
    { period: 'day' },
    { version: 'v3' },
    { q: ['student'] },
    { q: 'x'.repeat(101) },
    { startDate: '2026-02-30' },
    { endDate: '2026-13-01' },
    { startDate: '2026-10-18T00:00:00Z' },
    { startDate: ['2026-10-18'] },
    { endDate: ['2026-10-18'] },
    { startDate: '2026-10-19', endDate: '2026-10-18' },
  ])('rejects invalid report filters %j', async (filters) => {
    const { service, reports } = setup([]);
    await expect(service.listReports(filters)).rejects.toThrow();
    expect(reports.createQueryBuilder).not.toHaveBeenCalled();
  });
  it('gracefully handles share decryption errors without crashing the report list', async () => {
    const { service, shares } = setup([
      { reportVersion: 'v2', subjectName: '英语' },
    ]);
    const previousKey = process.env.REPORT_SHARE_ENCRYPTION_KEY;
    const previousBase = process.env.REPORT_PUBLIC_BASE_URL;
    try {
      process.env.REPORT_SHARE_ENCRYPTION_KEY = Buffer.alloc(32, 1).toString(
        'base64',
      );
      process.env.REPORT_PUBLIC_BASE_URL = 'https://reports.school.test';
      // Simulate an unauthenticatable/corrupted share ciphertext from a different key
      shares.findOne.mockResolvedValueOnce({
        id: 'share-corrupt',
        tokenCiphertext: Buffer.concat([
          Buffer.alloc(12, 0),
          Buffer.alloc(16, 0),
          Buffer.from('cipher-with-different-key'),
        ]).toString('base64'),
        expiresAt: null,
        revokedAt: null,
      });
      const result = await service.listReports();
      expect(result).toHaveLength(1);
      expect(result[0].share).toBeNull();
    } finally {
      if (previousKey !== undefined)
        process.env.REPORT_SHARE_ENCRYPTION_KEY = previousKey;
      else delete process.env.REPORT_SHARE_ENCRYPTION_KEY;
      if (previousBase !== undefined)
        process.env.REPORT_PUBLIC_BASE_URL = previousBase;
      else delete process.env.REPORT_PUBLIC_BASE_URL;
    }
  });

  it('extracts stageCustomName correctly for scheduled tasks even if stored in snapshot', async () => {
    const query = {
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([
        {
          id: 'report-1',
          status: 'scheduled',
          studentId: 'stu-1',
          studentName: '学生甲',
          className: '一班',
          periodStart: new Date('2026-10-01T00:00:00+08:00'),
          periodEnd: new Date('2026-10-31T00:00:00+08:00'),
          createdAt: new Date('2026-10-01T10:00:00Z'),
          scheduledTask: JSON.stringify({
            id: 'task-100',
            name: '10月汇总任务',
            classId: 'all',
            executeAt: '2026-10-30T12:00:00.000Z',
            repeatType: 'none',
            selectedStudents: [
              {
                requestedId: 'profile-stu-1',
                studentId: 'teacher-1:pet-stu-1',
                name: '创建时学生甲',
              },
            ],
          }),
          snapshotStageCustomName: '10月份',
        },
      ]),
    };
    const reports = {
      createQueryBuilder: jest.fn().mockReturnValue(query),
    };
    const service = new SemesterReportsService(
      {} as never,
      {} as never,
      {} as never,
      reports as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { teacherId: 'teacher-1' } as never,
    );
    const tasks = await service.listScheduledTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0].id).toBe('task-100');
    expect(tasks[0].name).toBe('10月汇总任务');
    expect(tasks[0].stageCustomName).toBe('10月份');
    expect(tasks[0].studentIds).toEqual(['profile-stu-1']);
    expect(tasks[0].studentNames).toBe('创建时学生甲');
    expect(tasks[0]).toMatchObject({
      totalCount: 1,
      completedCount: 0,
      processingCount: 0,
      failedCount: 0,
      progressPercent: 0,
    });
    expect(query.andWhere).toHaveBeenCalledWith(
      "JSON_EXTRACT(report.snapshot, '$.scheduledTask') IS NOT NULL",
    );
    // Sorting JSON-backed report rows can make MySQL carry multi-megabyte
    // snapshots into filesort and fail with ER_OUT_OF_SORTMEMORY.
    expect(query.orderBy).not.toHaveBeenCalled();
  });

  it('keeps legacy scheduled tasks that only have scheduledTask identity', async () => {
    const query = {
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([
        {
          id: 'legacy-report',
          status: 'scheduled',
          studentId: 'legacy-student',
          studentName: '历史学生',
          className: '历史班级',
          periodStart: '2026-09-01 00:00:00',
          periodEnd: '2026-10-01 00:00:00',
          createdAt: '2026-09-01 08:00:00',
          scheduledTask: JSON.stringify({
            taskId: 'legacy-task',
            name: '历史阶段汇总',
            executeAt: '2026-10-01T12:00:00.000Z',
            selectedStudents: [
              'legacy-request-id',
              null,
              { studentId: 'legacy-storage-id', name: '历史学生乙' },
            ],
          }),
        },
      ]),
    };
    const service = new SemesterReportsService(
      {} as never,
      {} as never,
      {} as never,
      { createQueryBuilder: jest.fn().mockReturnValue(query) } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { teacherId: 'teacher-1' } as never,
    );

    await expect(service.listScheduledTasks()).resolves.toEqual([
      expect.objectContaining({
        id: 'legacy-task',
        name: '历史阶段汇总',
        status: 'pending',
        studentIds: ['legacy-request-id', 'legacy-storage-id'],
      }),
    ]);
  });

  it('does not disguise a scheduled task query failure as an empty queue', async () => {
    const databaseError = new Error('database unavailable');
    const query = {
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockRejectedValue(databaseError),
    };
    const service = new SemesterReportsService(
      {} as never,
      {} as never,
      {} as never,
      { createQueryBuilder: jest.fn().mockReturnValue(query) } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { teacherId: 'teacher-1' } as never,
    );

    await expect(service.listScheduledTasks()).rejects.toBe(databaseError);
  });

  it('tolerates string dates, missing fields and malformed scheduledTask without throwing 500 error', async () => {
    const query = {
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([
        {
          id: 'report-raw-1',
          status: 'draft',
          studentId: 'stu-1',
          studentName: '学生甲',
          className: '一班',
          periodStart: '2026-10-01 00:00:00', // string format from mysql driver
          periodEnd: '2026-10-31 00:00:00', // string format from mysql driver
          createdAt: '2026-10-01 10:00:00',
          scheduledTask: {
            id: 'task-raw-1',
            name: '阶段测试',
            executeAt: '2026-10-30T12:00:00.000Z',
          },
        },
        {
          id: 'report-raw-2',
          status: 'scheduled',
          studentId: 'stu-2',
          studentName: '学生乙',
          className: '一班',
          periodStart: null,
          periodEnd: null,
          createdAt: null,
          scheduledTask: 'invalid json text',
        },
      ]),
    };
    const reports = {
      createQueryBuilder: jest.fn().mockReturnValue(query),
    };
    const service = new SemesterReportsService(
      {} as never,
      {} as never,
      {} as never,
      reports as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { teacherId: 'teacher-1' } as never,
    );
    const tasks = await service.listScheduledTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0].id).toBe('task-raw-1');
    expect(tasks[0].startDate).toBe('2026-10-01');
    expect(tasks[0].endDate).toBe('2026-10-30');
  });

  function growthSourceQuery(
    entities: Array<{ id: string; periodStart: Date; periodEnd: Date }>,
    growth: unknown,
  ) {
    const query = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      andWhereInIds: jest.fn().mockReturnThis(),
      clone: jest.fn().mockReturnValue({
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        getQuery: jest.fn().mockReturnValue('SELECT id, period_start'),
        getParameters: jest.fn().mockReturnValue({}),
      }),
      getRawAndEntities: jest.fn().mockResolvedValue({
        entities,
        raw: entities.map(() => ({ growth_sources: growth })),
      }),
    };
    const sorted = {
      select: jest.fn().mockReturnThis(),
      from: jest.fn().mockReturnThis(),
      setParameters: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getRawMany: jest
        .fn()
        .mockResolvedValue(entities.map(({ id }) => ({ id }))),
    };
    return { query, sorted };
  }

  it('collects stage four-dimension sources from existing report text without score data', async () => {
    const { query, sorted } = growthSourceQuery(
      [
        {
          id: 'weekly-1',
          periodStart: new Date('2026-10-01T00:00:00+08:00'),
          periodEnd: new Date('2026-10-08T00:00:00+08:00'),
        },
      ],
      JSON.stringify({
        content: { learningReadiness: '能够主动准备学习用品。', score: 99 },
        teacher: {
          learningReadiness: '旧文字',
          communicationCooperation: '能够倾听同伴表达。',
        },
      }),
    );
    const service = new SemesterReportsService(
      {} as never,
      {} as never,
      {} as never,
      {
        manager: { createQueryBuilder: jest.fn().mockReturnValue(sorted) },
        createQueryBuilder: jest.fn().mockReturnValue(query),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { teacherId: 'teacher-1' } as never,
    );
    const internals = service as unknown as {
      stageGrowthAssessmentSources(
        student: Record<string, unknown>,
        start: Date,
        end: Date,
      ): Promise<Array<Record<string, unknown>>>;
    };

    const sources = await internals.stageGrowthAssessmentSources(
      { id: 'student-1' },
      new Date('2026-10-01T00:00:00+08:00'),
      new Date('2026-11-01T00:00:00+08:00'),
    );

    expect(sources).toEqual([
      expect.objectContaining({
        reportId: 'weekly-1',
        growthAssessment: expect.objectContaining({
          learningReadiness: '能够主动准备学习用品。',
          communicationCooperation: '能够倾听同伴表达。',
        }),
      }),
    ]);
    expect(JSON.stringify(sources)).not.toContain('99');
    expect(sorted.limit).toHaveBeenCalledWith(40);
    expect(query.andWhereInIds).toHaveBeenCalledWith(['weekly-1']);
  });

  it('restricts stage reports to only read weekly reports and semester reports to only read stage summaries', async () => {
    const stage = growthSourceQuery(
      [
        {
          id: 'weekly-only',
          periodStart: new Date('2026-10-01T00:00:00+08:00'),
          periodEnd: new Date('2026-10-08T00:00:00+08:00'),
        },
      ],
      { content: { learningReadiness: '周报评价良好' } },
    );
    const term = growthSourceQuery(
      [
        {
          id: 'stage-summary-1',
          periodStart: new Date('2026-10-01T00:00:00+08:00'),
          periodEnd: new Date('2026-10-31T00:00:00+08:00'),
        },
      ],
      { content: { learningReadiness: '阶段汇总评价良好' } },
    );

    let active = stage;
    const reports = {
      manager: { createQueryBuilder: jest.fn(() => active.sorted) },
      createQueryBuilder: jest.fn(() => active.query),
    };
    const service = new SemesterReportsService(
      {} as never,
      {} as never,
      {} as never,
      reports as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { teacherId: 'teacher-1' } as never,
    );
    const internals = service as unknown as {
      stageGrowthAssessmentSources(
        student: Record<string, unknown>,
        start: Date,
        end: Date,
        targetKind?: 'stage' | 'term',
      ): Promise<Array<Record<string, unknown>>>;
    };

    // 1. 阶段报告：只读取周报 (targetKind = 'stage')
    const stageSources = await internals.stageGrowthAssessmentSources(
      { id: 'student-1' },
      new Date('2026-10-01T00:00:00+08:00'),
      new Date('2026-11-01T00:00:00+08:00'),
      'stage',
    );
    expect(stageSources).toHaveLength(1);
    expect(stageSources[0].reportId).toBe('weekly-only');
    expect(stage.query.andWhere).toHaveBeenCalledWith(
      'sourceReport.period_type = :periodType',
      { periodType: 'week' },
    );
    expect(stage.query.andWhere).toHaveBeenCalledWith(
      "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(sourceReport.snapshot, '$.reportKind')), '') != 'stage'",
    );

    // 2. 学期报告：只读取阶段汇总报告 (targetKind = 'term')
    active = term;
    const termSources = await internals.stageGrowthAssessmentSources(
      { id: 'student-1' },
      new Date('2026-09-01T00:00:00+08:00'),
      new Date('2027-01-31T00:00:00+08:00'),
      'term',
    );
    expect(termSources).toHaveLength(1);
    expect(termSources[0].reportId).toBe('stage-summary-1');
    expect(term.query.andWhere).toHaveBeenCalledWith(
      "(JSON_UNQUOTE(JSON_EXTRACT(sourceReport.snapshot, '$.reportKind')) = 'stage' OR JSON_UNQUOTE(JSON_EXTRACT(sourceReport.snapshot, '$.scheduledTask')) IS NOT NULL)",
    );
  });

  it('resolves a stage report name and photo from the same selected student profile', async () => {
    const selectedProfile = {
      id: 'profile-1',
      teacherId: 'teacher-1',
      name: '正确学生',
      photo: 'data:image/jpeg;base64,correct',
    };
    const studentProfiles = {
      findOne: jest.fn(async ({ where }) =>
        where.id === 'profile-1' ? selectedProfile : null,
      ),
    };
    const service = new SemesterReportsService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { teacherId: 'teacher-1' } as never,
      studentProfiles as never,
    );
    const internals = service as unknown as {
      stageStudentProfile(
        requestedId: string,
        student: Record<string, unknown>,
      ): Promise<typeof selectedProfile | null>;
    };

    const profile = await internals.stageStudentProfile('profile-1', {
      id: 'teacher-1:legacy-pet-row',
      logicalId: 'different-profile',
      name: '错误旧姓名',
    });

    expect(profile).toEqual(selectedProfile);
    expect(profile?.name).toBe('正确学生');
    expect(profile?.photo).toBe('data:image/jpeg;base64,correct');
  });
});
