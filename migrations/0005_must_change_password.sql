-- Bắt buộc đổi mật khẩu khi còn dùng mật khẩu ban đầu.
ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0;

-- SQL không kiểm tra được mã băm PBKDF2 nên không biết ai còn dùng mật khẩu ban đầu.
-- Đăng xuất tất cả: ở lần đăng nhập lại, server bật cờ cho người nào dùng mật khẩu ban đầu.
DELETE FROM sessions;
