CREATE TABLE IF NOT EXISTS blocked_media (
  file_unique_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT '',
  source_user TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
