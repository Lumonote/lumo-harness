-- 协作会话任务关联与审核后的项目记忆；个人记忆同步仍保持独立隔离。
-- 与 governance collaborationRecordsDDL 同文，幂等创建。权限由实时项目、任务、Space 交集验证。

CREATE TABLE IF NOT EXISTS governance_conversation_task_links (
 id TEXT PRIMARY KEY, realm TEXT NOT NULL, created_by TEXT NOT NULL,
 conversation_kind TEXT NOT NULL CHECK(conversation_kind IN ('session','room')),
 conversation_id TEXT NOT NULL, role_id TEXT NOT NULL DEFAULT '',
 task_id TEXT NOT NULL REFERENCES governance_delegation_tasks(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL DEFAULT '', visibility TEXT NOT NULL CHECK(visibility IN ('private','project')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 UNIQUE(realm,created_by,conversation_kind,conversation_id,role_id,task_id)
);
CREATE INDEX IF NOT EXISTS governance_conversation_task_links_personal ON governance_conversation_task_links(realm,created_by,created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS governance_conversation_task_links_project ON governance_conversation_task_links(realm,project_id,visibility,created_at DESC,id DESC);
CREATE TABLE IF NOT EXISTS governance_project_memories (
 id TEXT PRIMARY KEY, realm TEXT NOT NULL, project_id TEXT NOT NULL, space_id TEXT NOT NULL,
 task_id TEXT NOT NULL REFERENCES governance_delegation_tasks(id),
 run_id TEXT NOT NULL REFERENCES governance_task_runs(id), artifact_id TEXT NOT NULL DEFAULT '',
 source_sha256 TEXT NOT NULL CHECK(source_sha256 ~ '^[0-9a-f]{64}$'),
 author TEXT NOT NULL, node_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL, text TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'candidate' CHECK(state IN ('candidate','published','withdrawn','superseded')),
 revision BIGINT NOT NULL DEFAULT 1 CHECK(revision>0), created_by TEXT NOT NULL, reviewed_by TEXT NOT NULL DEFAULT '',
 supersedes_id TEXT NOT NULL DEFAULT '', expires_at TIMESTAMPTZ,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 published_at TIMESTAMPTZ, withdrawn_at TIMESTAMPTZ, withdrawn_by TEXT NOT NULL DEFAULT '', withdraw_reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS governance_project_memories_page ON governance_project_memories(realm,project_id,state,created_at DESC,id DESC);
ALTER TABLE governance_project_memories ADD COLUMN IF NOT EXISTS request_key TEXT NOT NULL DEFAULT '';
ALTER TABLE governance_project_memories ADD COLUMN IF NOT EXISTS request_hash TEXT NOT NULL DEFAULT '';
-- 旧记录没有可证明的 Space 生命周期绑定，保持 NULL 隔离；禁止按当前同名 Space 回填。
ALTER TABLE governance_project_memories ADD COLUMN IF NOT EXISTS space_incarnation UUID;
CREATE UNIQUE INDEX IF NOT EXISTS governance_project_memory_requests ON governance_project_memories(realm,created_by,request_key) WHERE request_key<>'';
