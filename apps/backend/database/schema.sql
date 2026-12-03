-- ClassroomToolkit database schema
-- MySQL 8.x compatible.

CREATE DATABASE IF NOT EXISTS classroom_toolkit
  DEFAULT CHARACTER SET utf8mb4
  DEFAULT COLLATE utf8mb4_0900_ai_ci;

USE classroom_toolkit;

-- ==============================================================================================
-- 教师登录注册模块：teacher-auth
-- ==============================================================================================

CREATE TABLE IF NOT EXISTS teacher_auth_teachers (
  id VARCHAR(64) PRIMARY KEY COMMENT '教师ID',
  username VARCHAR(64) NOT NULL UNIQUE COMMENT '登录用户名',
  name VARCHAR(64) NOT NULL COMMENT '教师显示名称',
  email VARCHAR(128) NOT NULL COMMENT '邮箱',
  avatar VARCHAR(512) NOT NULL DEFAULT '' COMMENT '头像地址',
  password_hash VARCHAR(256) NOT NULL COMMENT '加盐后的密码哈希',
  password_salt VARCHAR(64) NOT NULL COMMENT '密码盐',
  status VARCHAR(20) NOT NULL DEFAULT 'active' COMMENT '账号状态：active正常 locked锁定',
  locked_at DATETIME NULL COMMENT '锁定时间',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间'
) ENGINE=InnoDB COMMENT='教师账号表';

CREATE TABLE IF NOT EXISTS teacher_auth_sessions (
  id VARCHAR(64) PRIMARY KEY COMMENT '会话ID',
  teacher_id VARCHAR(64) NOT NULL COMMENT '教师ID',
  token_hash VARCHAR(128) NOT NULL UNIQUE COMMENT '登录令牌摘要',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '登录时间',
  expires_at DATETIME NOT NULL COMMENT '过期时间',
  CONSTRAINT fk_teacher_auth_sessions_teacher
    FOREIGN KEY (teacher_id) REFERENCES teacher_auth_teachers(id)
    ON DELETE CASCADE
) ENGINE=InnoDB COMMENT='教师登录会话表';

-- ==============================================================================================
-- 学生管理模块：students
-- ==============================================================================================

CREATE TABLE IF NOT EXISTS student_classrooms (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id VARCHAR(64) PRIMARY KEY COMMENT '班级ID',
  name VARCHAR(64) NOT NULL COMMENT '班级名称',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间'
) ENGINE=InnoDB COMMENT='班级表';

CREATE TABLE IF NOT EXISTS student_groups (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id VARCHAR(64) PRIMARY KEY COMMENT '分组ID',
  classroom_id VARCHAR(64) NOT NULL COMMENT '班级ID',
  name VARCHAR(64) NOT NULL COMMENT '分组名称',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  UNIQUE KEY uk_student_groups_classroom_name (classroom_id, name),
  CONSTRAINT fk_student_groups_classroom
    FOREIGN KEY (classroom_id) REFERENCES student_classrooms(id)
    ON DELETE CASCADE
) ENGINE=InnoDB COMMENT='班级分组表';

CREATE TABLE IF NOT EXISTS student_students (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id VARCHAR(64) PRIMARY KEY COMMENT '学生ID',
  classroom_id VARCHAR(64) NOT NULL COMMENT '班级ID',
  name VARCHAR(64) NOT NULL COMMENT '学生姓名',
  student_no VARCHAR(64) NOT NULL COMMENT '学号',
  gender ENUM('男', '女', '') NOT NULL DEFAULT '' COMMENT '性别',
  group_name VARCHAR(64) NULL COMMENT '分组名称',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  UNIQUE KEY uk_student_students_classroom_no (classroom_id, student_no),
  KEY idx_student_students_classroom (classroom_id),
  CONSTRAINT fk_student_students_classroom
    FOREIGN KEY (classroom_id) REFERENCES student_classrooms(id)
    ON DELETE CASCADE
) ENGINE=InnoDB COMMENT='学生表';

-- ==============================================================================================
-- 任务统计模块：task-stats
-- ==============================================================================================

CREATE TABLE IF NOT EXISTS task_stats_tasks (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id VARCHAR(64) PRIMARY KEY COMMENT '任务ID',
  title VARCHAR(128) NOT NULL COMMENT '任务名称',
  class_name VARCHAR(64) NOT NULL COMMENT '班级名称快照',
  task_type ENUM('status', 'score') NOT NULL COMMENT '任务类型',
  status_count INT NOT NULL DEFAULT 3 COMMENT '状态数量',
  items JSON NULL,
  created_at DATE NOT NULL COMMENT '创建日期',
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间'
) ENGINE=InnoDB COMMENT='任务统计任务表';

CREATE TABLE IF NOT EXISTS task_stats_students (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id VARCHAR(64) PRIMARY KEY COMMENT '任务学生记录ID',
  task_id VARCHAR(64) NOT NULL COMMENT '任务ID',
  student_id VARCHAR(64) NOT NULL COMMENT '学生ID快照',
  name VARCHAR(64) NOT NULL COMMENT '学生姓名快照',
  student_no VARCHAR(64) NOT NULL COMMENT '学号快照',
  status ENUM('未完成', '已完成', '需订正') NOT NULL DEFAULT '未完成' COMMENT '完成状态',
  checked_item_ids JSON NULL,
  needs_correction TINYINT(1) NULL,
  score DECIMAL(6,2) NULL COMMENT '分数型任务得分',
  CONSTRAINT fk_task_stats_students_task
    FOREIGN KEY (task_id) REFERENCES task_stats_tasks(id)
    ON DELETE CASCADE
) ENGINE=InnoDB COMMENT='任务统计学生状态表';

-- ==============================================================================================
-- 座位表模块：seating-chart
-- ==============================================================================================

CREATE TABLE IF NOT EXISTS seating_chart_charts (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id VARCHAR(64) PRIMARY KEY COMMENT '座位表ID',
  class_name VARCHAR(64) NOT NULL COMMENT '班级名称',
  rows_count INT NOT NULL COMMENT '行数',
  cols_count INT NOT NULL COMMENT '列数',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间'
) ENGINE=InnoDB COMMENT='座位表主表';

CREATE TABLE IF NOT EXISTS seating_chart_students (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id VARCHAR(64) PRIMARY KEY COMMENT '座位表学生ID',
  chart_id VARCHAR(64) NOT NULL COMMENT '座位表ID',
  name VARCHAR(64) NOT NULL COMMENT '学生姓名',
  student_no VARCHAR(64) NOT NULL COMMENT '学号',
  CONSTRAINT fk_seating_chart_students_chart
    FOREIGN KEY (chart_id) REFERENCES seating_chart_charts(id)
    ON DELETE CASCADE
) ENGINE=InnoDB COMMENT='座位表学生快照表';

CREATE TABLE IF NOT EXISTS seating_chart_seats (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id VARCHAR(64) PRIMARY KEY COMMENT '座位ID',
  chart_id VARCHAR(64) NOT NULL COMMENT '座位表ID',
  row_index INT NOT NULL COMMENT '行索引，从0开始',
  col_index INT NOT NULL COMMENT '列索引，从0开始',
  student_id VARCHAR(64) NULL COMMENT '已安排学生ID',
  UNIQUE KEY uk_seating_chart_seat_position (chart_id, row_index, col_index),
  CONSTRAINT fk_seating_chart_seats_chart
    FOREIGN KEY (chart_id) REFERENCES seating_chart_charts(id)
    ON DELETE CASCADE
) ENGINE=InnoDB COMMENT='座位格表';

-- ==============================================================================================
-- 随机点名模块：random-picker
-- ==============================================================================================

CREATE TABLE IF NOT EXISTS random_picker_classes (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id VARCHAR(64) PRIMARY KEY COMMENT '点名班级ID',
  name VARCHAR(64) NOT NULL COMMENT '班级名称'
) ENGINE=InnoDB COMMENT='随机点名班级表';

CREATE TABLE IF NOT EXISTS random_picker_students (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id VARCHAR(64) PRIMARY KEY COMMENT '点名学生ID',
  class_id VARCHAR(64) NOT NULL COMMENT '点名班级ID',
  name VARCHAR(64) NOT NULL COMMENT '学生姓名',
  student_no VARCHAR(64) NOT NULL COMMENT '学号',
  CONSTRAINT fk_random_picker_students_class
    FOREIGN KEY (class_id) REFERENCES random_picker_classes(id)
    ON DELETE CASCADE
) ENGINE=InnoDB COMMENT='随机点名学生表';

CREATE TABLE IF NOT EXISTS random_picker_histories (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id VARCHAR(64) PRIMARY KEY COMMENT '点名历史ID',
  class_id VARCHAR(64) NOT NULL COMMENT '班级ID',
  selected_count INT NOT NULL COMMENT '抽取人数',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '抽取时间'
) ENGINE=InnoDB COMMENT='随机点名历史表';

CREATE TABLE IF NOT EXISTS random_picker_history_students (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT '自增ID',
  history_id VARCHAR(64) NOT NULL COMMENT '点名历史ID',
  student_id VARCHAR(64) NOT NULL COMMENT '学生ID',
  name VARCHAR(64) NOT NULL COMMENT '学生姓名快照',
  student_no VARCHAR(64) NOT NULL COMMENT '学号快照',
  CONSTRAINT fk_random_picker_history_students_history
    FOREIGN KEY (history_id) REFERENCES random_picker_histories(id)
    ON DELETE CASCADE
) ENGINE=InnoDB COMMENT='随机点名历史学生表';

-- ==============================================================================================
-- 倒计时模块：countdown
-- ==============================================================================================

CREATE TABLE IF NOT EXISTS countdown_states (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id VARCHAR(64) PRIMARY KEY COMMENT '倒计时状态ID',
  total_seconds INT NOT NULL COMMENT '总秒数',
  remaining_seconds INT NOT NULL COMMENT '剩余秒数',
  is_running BOOLEAN NOT NULL DEFAULT FALSE COMMENT '是否运行中',
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间'
) ENGINE=InnoDB COMMENT='倒计时状态表';

-- ==============================================================================================
-- 便签模块：sticky-notes
-- ==============================================================================================

CREATE TABLE IF NOT EXISTS sticky_notes_notes (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id VARCHAR(64) PRIMARY KEY COMMENT '便签ID',
  title VARCHAR(128) NOT NULL COMMENT '标题',
  content TEXT NOT NULL COMMENT '内容',
  color ENUM('yellow', 'blue', 'green', 'pink', 'purple') NOT NULL COMMENT '颜色',
  pinned BOOLEAN NOT NULL DEFAULT FALSE COMMENT '是否置顶',
  updated_at VARCHAR(16) NOT NULL COMMENT '前端展示用更新时间，例如 09:10',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间'
) ENGINE=InnoDB COMMENT='便签表';

-- ==============================================================================================
-- 意见反馈模块：feedback
-- ==============================================================================================

CREATE TABLE IF NOT EXISTS teacher_feedback (
  id VARCHAR(64) PRIMARY KEY COMMENT '意见ID',
  teacher_id VARCHAR(64) NOT NULL COMMENT '提交教师ID',
  content TEXT NOT NULL COMMENT '意见内容',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT '提交时间',
  INDEX idx_teacher_feedback_created (created_at),
  INDEX idx_teacher_feedback_teacher (teacher_id, created_at),
  CONSTRAINT fk_teacher_feedback_teacher
    FOREIGN KEY (teacher_id) REFERENCES teacher_auth_teachers(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='教师意见反馈表';

-- ==============================================================================================
-- 宠物积分模块：pet-points
-- ==============================================================================================

CREATE TABLE IF NOT EXISTS pet_points_students (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id VARCHAR(64) PRIMARY KEY COMMENT '积分学生ID',
  name VARCHAR(64) NOT NULL COMMENT '学生姓名',
  student_no VARCHAR(64) NOT NULL COMMENT '学号',
  class_id VARCHAR(64) NOT NULL DEFAULT 'grade-1' COMMENT '班级ID',
  class_name VARCHAR(64) NOT NULL DEFAULT '一年级' COMMENT '班级名称',
  group_name VARCHAR(64) NOT NULL COMMENT '分组',
  score INT NOT NULL DEFAULT 0 COMMENT '当前积分',
  max_score INT NOT NULL DEFAULT 30 COMMENT '最高成长积分',
  trophies INT NOT NULL DEFAULT 0 COMMENT '奖杯数',
  level_num INT NOT NULL DEFAULT 1 COMMENT '等级',
  stage VARCHAR(32) NOT NULL DEFAULT '初始形态' COMMENT '成长阶段',
  pet_id VARCHAR(64) NULL COMMENT '绑定宠物ID',
  pet_name VARCHAR(64) NULL COMMENT '宠物昵称',
  pet_progress INT NOT NULL DEFAULT 0 COMMENT '宠物成长值',
  pet_hatched BOOLEAN NOT NULL DEFAULT FALSE COMMENT '是否孵化',
  absent BOOLEAN NOT NULL DEFAULT FALSE COMMENT '是否缺勤',
  completed_pets INT NOT NULL DEFAULT 0 COMMENT '已完成宠物数量'
) ENGINE=InnoDB COMMENT='宠物积分学生表';

CREATE TABLE IF NOT EXISTS pet_points_settings (
  teacher_id VARCHAR(64) PRIMARY KEY,
  max_level INT NOT NULL DEFAULT 10,
  final_energy INT NOT NULL DEFAULT 200
) ENGINE=InnoDB COMMENT='教师宠物等级设置';

CREATE TABLE IF NOT EXISTS pet_points_rubrics (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id VARCHAR(64) PRIMARY KEY COMMENT '评价指标ID',
  category ENUM('课堂表现', '作业情况', '品德修养', '纪律常规') NOT NULL COMMENT '评价分类',
  label VARCHAR(64) NOT NULL COMMENT '指标名称',
  score INT NOT NULL COMMENT '分值',
  enabled BOOLEAN NOT NULL DEFAULT TRUE COMMENT '是否启用',
  deleted_at DATETIME(6) NULL COMMENT '删除时间'
) ENGINE=InnoDB COMMENT='宠物积分评价指标表';

CREATE TABLE IF NOT EXISTS pet_points_rewards (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id VARCHAR(64) PRIMARY KEY COMMENT '奖品ID',
  name VARCHAR(64) NOT NULL COMMENT '奖品名称',
  cost INT NOT NULL COMMENT '兑换积分',
  stock INT NOT NULL COMMENT '库存',
  enabled BOOLEAN NOT NULL DEFAULT TRUE COMMENT '是否启用'
) ENGINE=InnoDB COMMENT='宠物积分奖品表';

CREATE TABLE IF NOT EXISTS pet_points_evaluation_records (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id VARCHAR(64) PRIMARY KEY COMMENT '评价记录ID',
  student_id VARCHAR(64) NOT NULL COMMENT '学生ID',
  category VARCHAR(32) NOT NULL COMMENT '评价分类',
  label VARCHAR(64) NOT NULL COMMENT '评价名称',
  delta_score INT NOT NULL COMMENT '积分变化',
  subject_id VARCHAR(64) NULL COMMENT '预留学科积分扩展；当前积分为综合表现',
  pet_delta INT NULL COMMENT '宠物成长变化',
  note VARCHAR(255) NOT NULL DEFAULT '' COMMENT '备注',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  CONSTRAINT fk_pet_points_records_student
    FOREIGN KEY (student_id) REFERENCES pet_points_students(id)
    ON DELETE CASCADE
) ENGINE=InnoDB COMMENT='宠物积分评价记录表';

CREATE TABLE IF NOT EXISTS pet_points_redemptions (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id VARCHAR(64) PRIMARY KEY COMMENT '兑换记录ID',
  student_id VARCHAR(64) NOT NULL COMMENT '学生ID',
  reward_name VARCHAR(64) NOT NULL COMMENT '奖品名称快照',
  quantity INT NULL COMMENT '兑换数量，旧记录为空时按一件读取',
  cost INT NOT NULL COMMENT '消耗积分',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '兑换时间',
  CONSTRAINT fk_pet_points_redemptions_student
    FOREIGN KEY (student_id) REFERENCES pet_points_students(id)
    ON DELETE CASCADE
) ENGINE=InnoDB COMMENT='宠物积分兑换记录表';

-- ==============================================================================================
-- 扭蛋机模块：gacha-machine
-- ==============================================================================================

CREATE TABLE IF NOT EXISTS gacha_machine_rewards (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id VARCHAR(64) PRIMARY KEY COMMENT '扭蛋奖励ID',
  name VARCHAR(80) NOT NULL COMMENT '奖励名称',
  description TEXT NOT NULL COMMENT '奖励说明',
  rarity ENUM('普通', '稀有', '史诗', '传说') NOT NULL DEFAULT '普通' COMMENT '稀有度',
  weight INT NOT NULL DEFAULT 10 COMMENT '抽取权重',
  stock INT NOT NULL DEFAULT 0 COMMENT '库存',
  enabled BOOLEAN NOT NULL DEFAULT TRUE COMMENT '是否启用',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间'
) ENGINE=InnoDB COMMENT='扭蛋机奖励表';

CREATE TABLE IF NOT EXISTS gacha_machine_draw_records (
  teacher_id VARCHAR(64) NOT NULL COMMENT '数据所属教师ID',
  id VARCHAR(64) PRIMARY KEY COMMENT '扭蛋记录ID',
  reward_id VARCHAR(64) NOT NULL COMMENT '奖励ID快照',
  reward_name VARCHAR(80) NOT NULL COMMENT '奖励名称快照',
  rarity ENUM('普通', '稀有', '史诗', '传说') NOT NULL DEFAULT '普通' COMMENT '稀有度快照',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '抽取时间'
) ENGINE=InnoDB COMMENT='扭蛋机抽取记录表';

CREATE TABLE IF NOT EXISTS semester_report_terms (
  id VARCHAR(64) PRIMARY KEY, teacher_id VARCHAR(64) NOT NULL,
  name VARCHAR(100) NOT NULL, start_date DATE NOT NULL, end_date DATE NOT NULL,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  INDEX idx_sr_terms_teacher (teacher_id, start_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='学期报告学期';

CREATE TABLE IF NOT EXISTS semester_report_subjects (
  id VARCHAR(64) PRIMARY KEY, teacher_id VARCHAR(64) NOT NULL,
  term_id VARCHAR(64) NULL,
  name VARCHAR(100) NOT NULL, enabled BOOLEAN NOT NULL DEFAULT TRUE,
  performance_config JSON NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  INDEX idx_sr_subjects_teacher (teacher_id, enabled),
  INDEX idx_sr_subjects_term (teacher_id, term_id, enabled)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='学期报告学科';

CREATE TABLE IF NOT EXISTS semester_report_documents (
  id VARCHAR(64) PRIMARY KEY, teacher_id VARCHAR(64) NOT NULL,
  term_id VARCHAR(64) NOT NULL, subject_id VARCHAR(64) NOT NULL,
  class_id VARCHAR(64) NOT NULL DEFAULT '*', file_name VARCHAR(255) NOT NULL,
  file_hash CHAR(64) NOT NULL, storage_path VARCHAR(500) NULL, content_text LONGTEXT NULL, source_pages JSON NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'uploaded', error_message VARCHAR(500) NULL,
  confirmed_units JSON NULL, created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  INDEX idx_sr_docs_scope (teacher_id, term_id, subject_id, class_id, status),
  INDEX idx_sr_docs_hash (teacher_id, file_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='学期报告课程 PDF';

CREATE TABLE IF NOT EXISTS semester_reports (
  id VARCHAR(64) PRIMARY KEY, teacher_id VARCHAR(64) NOT NULL,
  term_id VARCHAR(64) NOT NULL, subject_id VARCHAR(64) NOT NULL, student_id VARCHAR(64) NOT NULL,
  student_name VARCHAR(100) NOT NULL, class_name VARCHAR(100) NOT NULL,
  period_type VARCHAR(16) NOT NULL, period_start DATETIME NOT NULL, period_end DATETIME NOT NULL,
  score_scope VARCHAR(16) NOT NULL DEFAULT 'overall', snapshot JSON NULL, content JSON NULL, ai_response JSON NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'queued', keywords TEXT NULL, teacher_observation TEXT NULL, course_scope TEXT NULL,
  error_message VARCHAR(500) NULL, published_at DATETIME NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  INDEX idx_sr_reports_teacher_period (teacher_id, period_start, period_type),
  INDEX idx_sr_reports_student (teacher_id, student_id, subject_id, period_start),
  INDEX idx_sr_reports_status (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='学期报告及生成任务';

CREATE TABLE IF NOT EXISTS semester_report_token_calls (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  report_id VARCHAR(64) NOT NULL,
  teacher_id VARCHAR(64) NOT NULL,
  student_id VARCHAR(64) NOT NULL,
  provider VARCHAR(32) NOT NULL DEFAULT 'kimi',
  model VARCHAR(64) NOT NULL,
  called_at DATETIME(6) NOT NULL,
  responded_at DATETIME(6) NULL,
  prompt_tokens INT NULL,
  completion_tokens INT NULL,
  total_tokens INT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'in_progress',
  response_id VARCHAR(128) NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  INDEX idx_srtc_called_at (called_at),
  INDEX idx_srtc_report_called (report_id, called_at),
  INDEX idx_srtc_student_called (student_id, called_at),
  INDEX idx_srtc_teacher (teacher_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='学期报告大模型调用流水及Token用量';

CREATE TABLE IF NOT EXISTS admin_report_ai_settings (
  id VARCHAR(32) PRIMARY KEY, base_url VARCHAR(500) NOT NULL, model VARCHAR(100) NOT NULL,
  api_key_ciphertext TEXT NOT NULL,
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='管理员维护的报告 AI 服务配置';

CREATE TABLE IF NOT EXISTS admin_report_ai_teacher_permissions (
  teacher_id VARCHAR(64) PRIMARY KEY COMMENT '教师ID',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '授权时间',
  CONSTRAINT fk_admin_report_ai_teacher
    FOREIGN KEY (teacher_id) REFERENCES teacher_auth_teachers(id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='AI 报告权限配置教师表';

CREATE TABLE IF NOT EXISTS semester_report_shares (
  id VARCHAR(64) PRIMARY KEY, teacher_id VARCHAR(64) NOT NULL, report_id VARCHAR(64) NOT NULL,
  token_hash CHAR(64) NOT NULL UNIQUE, token_ciphertext TEXT NOT NULL,
  expires_at DATETIME NULL, revoked_at DATETIME NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  INDEX idx_sr_share_report (teacher_id, report_id, revoked_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='免登录家长报告链接';

CREATE TABLE IF NOT EXISTS semester_report_events (
  id VARCHAR(64) PRIMARY KEY, teacher_id VARCHAR(64) NOT NULL,
  report_id VARCHAR(64) NULL, document_id VARCHAR(64) NULL,
  action VARCHAR(40) NOT NULL, details JSON NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  INDEX idx_sr_events_report (teacher_id, report_id, created_at),
  INDEX idx_sr_events_doc (teacher_id, document_id, created_at),
  INDEX idx_sr_events_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='学期报告流程记录';

CREATE TABLE IF NOT EXISTS subject_reports (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  teacher_id VARCHAR(64) NOT NULL,
  term_id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  student_id VARCHAR(64) NOT NULL,
  student_name VARCHAR(100) NOT NULL,
  class_name VARCHAR(100) NOT NULL,
  period_type VARCHAR(16) NOT NULL,
  period_start DATETIME NOT NULL,
  period_end DATETIME NOT NULL,
  score_scope VARCHAR(16) NOT NULL DEFAULT 'overall',
  snapshot JSON NULL,
  content JSON NULL,
  ai_response JSON NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'queued',
  keywords TEXT NULL,
  teacher_observation TEXT NULL,
  course_scope TEXT NULL,
  error_message VARCHAR(500) NULL,
  published_at DATETIME NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  INDEX idx_sub_reports_teacher_period (teacher_id, period_start, period_type),
  INDEX idx_sub_reports_student (teacher_id, student_id, subject_id, period_start),
  INDEX idx_sub_reports_status (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='学科报告及生成任务';

CREATE TABLE IF NOT EXISTS subject_report_shares (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  teacher_id VARCHAR(64) NOT NULL,
  report_id VARCHAR(64) NOT NULL,
  token_hash CHAR(64) NOT NULL UNIQUE,
  token_ciphertext TEXT NOT NULL,
  expires_at DATETIME NULL,
  revoked_at DATETIME NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  INDEX idx_sub_share_report (teacher_id, report_id, revoked_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='免登录家长学科报告链接';

CREATE TABLE IF NOT EXISTS subject_report_events (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  teacher_id VARCHAR(64) NOT NULL,
  report_id VARCHAR(64) NULL,
  document_id VARCHAR(64) NULL,
  action VARCHAR(40) NOT NULL,
  details JSON NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  INDEX idx_sub_events_report (teacher_id, report_id, created_at),
  INDEX idx_sub_events_doc (teacher_id, document_id, created_at),
  INDEX idx_sub_events_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='学科报告流程记录';

CREATE TABLE IF NOT EXISTS subject_report_token_calls (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  report_id VARCHAR(64) NOT NULL,
  teacher_id VARCHAR(64) NOT NULL,
  student_id VARCHAR(64) NOT NULL,
  provider VARCHAR(32) NOT NULL DEFAULT 'kimi',
  model VARCHAR(64) NOT NULL,
  called_at DATETIME(6) NOT NULL,
  responded_at DATETIME(6) NULL,
  prompt_tokens INT NULL,
  completion_tokens INT NULL,
  total_tokens INT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'in_progress',
  response_id VARCHAR(128) NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  INDEX idx_srtc_sub_called_at (called_at),
  INDEX idx_srtc_sub_report_called (report_id, called_at),
  INDEX idx_srtc_sub_student_called (student_id, called_at),
  INDEX idx_srtc_sub_teacher (teacher_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='学科报告大模型调用流水及Token用量';

CREATE TABLE IF NOT EXISTS subject_report_subjects (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  teacher_id VARCHAR(64) NOT NULL,
  term_id VARCHAR(64) NULL,
  name VARCHAR(100) NOT NULL,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  performance_config JSON NULL,
  course_content_titles JSON NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  INDEX idx_srs_teacher (teacher_id, enabled, name),
  INDEX idx_srs_term (teacher_id, term_id, enabled)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='学科报告专用学科配置';

CREATE TABLE IF NOT EXISTS teacher_feature_access (
  teacher_id VARCHAR(64) NOT NULL PRIMARY KEY COMMENT '教师ID',
  feature_keys JSON NOT NULL COMMENT '已授权功能标识数组，空数组表示全部禁用',
  feature_expirations JSON NULL COMMENT '限时试用功能到期时间映射，管理员显式保存后清空为NULL',
  version INT UNSIGNED NOT NULL DEFAULT 1 COMMENT '乐观锁版本号',
  updated_by VARCHAR(64) NULL COMMENT '最近配置的管理员ID，注册初始化为NULL',
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '最近写入时间',
  CONSTRAINT fk_teacher_feature_access_teacher
    FOREIGN KEY (teacher_id) REFERENCES teacher_auth_teachers (id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='教师账号功能使用权限配置表';

CREATE TABLE IF NOT EXISTS teacher_password_reset_codes (
  id VARCHAR(64) NOT NULL PRIMARY KEY COMMENT '验证码记录ID',
  teacher_id VARCHAR(64) NOT NULL COMMENT '教师ID',
  email VARCHAR(128) NOT NULL COMMENT '规范化小写邮箱',
  code_hash VARCHAR(128) NOT NULL COMMENT '6位验证码SHA-256摘要',
  attempts INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '错误尝试次数',
  expires_at DATETIME NOT NULL COMMENT '过期时间',
  used_at DATETIME NULL COMMENT '已使用时间',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  INDEX idx_teacher_reset_email_created (email, created_at),
  INDEX idx_teacher_reset_teacher_created (teacher_id, created_at),
  CONSTRAINT fk_teacher_reset_codes_teacher
    FOREIGN KEY (teacher_id) REFERENCES teacher_auth_teachers (id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='教师忘记密码邮箱验证码表';

CREATE TABLE IF NOT EXISTS teacher_email_bind_codes (
  id VARCHAR(64) NOT NULL PRIMARY KEY COMMENT '绑定验证码记录ID',
  teacher_id VARCHAR(64) NOT NULL COMMENT '教师ID',
  email VARCHAR(128) NOT NULL COMMENT '待绑定规范化小写邮箱',
  code_hash VARCHAR(128) NOT NULL COMMENT '6位验证码SHA-256摘要',
  attempts INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '错误尝试次数',
  expires_at DATETIME NOT NULL COMMENT '过期时间',
  used_at DATETIME NULL COMMENT '已使用时间',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  INDEX idx_teacher_email_bind_teacher_created (teacher_id, created_at),
  INDEX idx_teacher_email_bind_email_created (email, created_at),
  CONSTRAINT fk_teacher_email_bind_codes_teacher
    FOREIGN KEY (teacher_id) REFERENCES teacher_auth_teachers (id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='教师绑定邮箱验证码表';
