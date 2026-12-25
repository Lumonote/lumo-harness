-- Review state is independent of Agent edits and repository approval.
-- The immutable comment exists in deployments initialized by session-log.
CREATE TABLE IF NOT EXISTS session_diff_comments (
  realm TEXT NOT NULL, session_ref TEXT NOT NULL, id TEXT NOT NULL,
  author_id TEXT NOT NULL, version_digest TEXT NOT NULL, payload TEXT NOT NULL,
  created_at BIGINT NOT NULL, PRIMARY KEY (realm, session_ref, id)
);
CREATE TABLE IF NOT EXISTS session_diff_comment_changes (
  realm TEXT NOT NULL, session_ref TEXT NOT NULL, comment_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 1000), id TEXT NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY (realm, session_ref, comment_id, revision),
  UNIQUE (realm, session_ref, comment_id, id),
  FOREIGN KEY (realm, session_ref, comment_id) REFERENCES session_diff_comments(realm, session_ref, id)
);
