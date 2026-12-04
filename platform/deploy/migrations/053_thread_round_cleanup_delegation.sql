-- Thread 结果在关闭会话写入器后先持久保存，再撤销计量授权；恢复不重跑模型。
ALTER TABLE thread_rounds ADD COLUMN IF NOT EXISTS outcome_state TEXT NOT NULL DEFAULT '' CHECK (outcome_state IN ('','completed','failed','cancelled'));
ALTER TABLE thread_rounds ADD COLUMN IF NOT EXISTS outcome_summary TEXT NOT NULL DEFAULT '' CHECK (char_length(outcome_summary)<=16000);
ALTER TABLE thread_rounds ADD COLUMN IF NOT EXISTS cleanup_pending BOOLEAN NOT NULL DEFAULT false;
-- 邮箱只传递不透明计量授权；预算根和当前身份由计量服务在接收时解析。
ALTER TABLE thread_commands ADD COLUMN IF NOT EXISTS metering_delegation TEXT NOT NULL DEFAULT '';
ALTER TABLE thread_commands ADD COLUMN IF NOT EXISTS meter_session_ref TEXT NOT NULL DEFAULT '';
