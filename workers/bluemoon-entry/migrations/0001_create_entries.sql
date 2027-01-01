-- エントリー投稿のメタデータ。ファイル本体は R2 (file_key) に置く。
-- video_type は旧システムの部門値(legacy entries.json の実測値)を踏襲する。
CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY,
  event_slug TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  description TEXT NOT NULL,
  video_type TEXT NOT NULL CHECK (video_type IN ('online','offline','short','mixed','crafted','live')),
  video_url TEXT,
  publish_consent INTEGER NOT NULL DEFAULT 0,
  -- ファイルアップロード用の一回限りの能力トークン。成功時に無効化する。
  upload_token TEXT,
  file_key TEXT,
  file_name TEXT,
  file_bytes INTEGER,
  file_content_type TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_entries_event ON entries(event_slug);
