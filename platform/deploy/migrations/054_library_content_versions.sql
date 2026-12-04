-- 资料正文版本与历史存储引用，发布和投影在同一 Provider 事务提交。

CREATE TABLE IF NOT EXISTS knowledge_library_versions (
 realm TEXT NOT NULL, doc_id TEXT NOT NULL REFERENCES knowledge_library_files(doc_id) ON DELETE CASCADE,
 revision BIGINT NOT NULL CHECK(revision>0), filename TEXT NOT NULL, mime_type TEXT NOT NULL,
 object_key TEXT NOT NULL, sha256 TEXT NOT NULL, byte_size BIGINT NOT NULL CHECK(byte_size>=0),
 reference_id TEXT NOT NULL, author_user_id TEXT NOT NULL, request_id TEXT,
 expected_revision BIGINT, expected_sha256 TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(realm,doc_id,revision), UNIQUE(realm,doc_id,request_id)
);