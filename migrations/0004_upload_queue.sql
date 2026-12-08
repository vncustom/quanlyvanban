-- Upload tự động: hàng đợi các file người dùng tải lên qua app (thay cho folder Drive dùng chung).
-- File do app upload lên Drive nên thuộc sở hữu tài khoản Google của app.
CREATE TABLE import_queue (
  file_id TEXT PRIMARY KEY,             -- ID file trên Drive
  file_name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  user_id INTEGER NOT NULL REFERENCES users(id),  -- người upload
  attempts INTEGER NOT NULL DEFAULT 0,  -- >= 2: ngừng tự thử lại, chờ bấm "Thử lại"
  stage TEXT,                           -- processing | validate | download | extract | folder | move | save
  message TEXT,                         -- nội dung lỗi
  doc_id INTEGER,                       -- khác NULL = đã xử lý xong
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_import_queue_pending ON import_queue(doc_id, attempts, created_at);

-- Khoảng cách giữa 2 văn bản vẫn dùng khóa import_interval; bỏ dữ liệu của cách làm cũ.
DELETE FROM settings WHERE key IN ('import_enabled','import_folder','import_user_id','import_last_run','import_last_msg');
DROP TABLE import_errors;
