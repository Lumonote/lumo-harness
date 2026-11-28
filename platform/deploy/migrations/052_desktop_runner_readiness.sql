-- 设备在线不代表本机任务运行器可接单；旧客户端缺少此证明时保持不可调度。
ALTER TABLE governance_device_connections
  ADD COLUMN IF NOT EXISTS task_runner_ready BOOLEAN NOT NULL DEFAULT false;
