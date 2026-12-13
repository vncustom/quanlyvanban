# CLAUDE.md – Quản lý văn bản

App web nội bộ quản lý văn bản đến/đi của một đơn vị: đăng nhập để tra cứu và đọc, người có quyền ghi thì upload. Quy mô dự kiến ~100 người/ngày, ~30 văn bản/ngày, chạy trên free tier của Cloudflare.

Tài liệu chi tiết (đọc khi cần, đừng chép lại vào đây):
- `README.md`: chức năng, phân quyền, bảng API.
- `docs/system-architecture.md`: kiến trúc, mô hình dữ liệu, luồng xử lý, lý do thiết kế.
- `docs/van-hanh.md`: triển khai, backup, secret, xử lý sự cố.

Khi tài liệu và code khác nhau thì **tin code** (xem "Tài liệu đang lệch code").

## Công nghệ

- Frontend: React 18 + Vite + TypeScript, SPA, không dùng thư viện UI, router hay state.
- Backend: một Cloudflare Worker dùng Hono, phục vụ cả `/api/*` lẫn file tĩnh trong `dist/`.
- Dữ liệu: D1 (SQLite) chỉ giữ metadata; file nằm trên Google Drive (OAuth refresh token).
- AI: Gemini `gemini-flash-lite-latest`, dự phòng `gemma-4-31b-it`, gọi qua Worker riêng `gemini-proxy`.

## Lệnh

```powershell
npm run dev                # build frontend rồi wrangler dev, http://127.0.0.1:8787
npx tsc --noEmit           # kiểm tra kiểu: bước kiểm tra tự động duy nhất, dự án chưa có test/lint
npm run db:migrate:local   # áp dụng migration vào D1 local
npm run seed               # CSV -> seed_users.sql; nạp bằng seed:local / seed:remote
npx wrangler dev --test-scheduled   # thử cron, gọi /cdn-cgi/handler/scheduled
```

Lệnh tác động tới **bản thật**, chỉ chạy khi được yêu cầu: `npm run deploy`, `deploy:proxy`, `db:migrate:remote`, `seed:remote`, mọi lệnh `wrangler ... --remote` và `wrangler secret`.

- `npm run dev` không tự build lại frontend: sửa `web/` xong phải chạy lại.
- `npm run dev:web` (Vite) proxy `/api` sang cổng 8787 và đổi Host, nên request ghi (kể cả đăng nhập) nhiều khả năng bị middleware CSRF trả 403. Suy ra từ code, chưa chạy thử.
- Local cần `.dev.vars` với `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `GEMINI_API_KEY`. Thiếu tệp này thì Drive và AI không chạy.
- Máy phát triển là Windows + PowerShell. Lệnh `git` không có trong PATH (12/2026); dùng bản kèm GitHub Desktop: `$env:LOCALAPPDATA\GitHubDesktop\app-<phiên bản>\resources\app\git\cmd\git.exe`.

## Cấu trúc

```
src/worker/            Worker chính
  index.ts             Mọi route /api/*, middleware (CSRF, auth, needWrite, needAdmin), canEdit, audit, entry fetch + scheduled
  drive.ts             Google Drive: token, tìm/tạo thư mục, upload, tải, chuyển, thùng rác
  ai.ts                Prompt, model, extractWithAi (dùng chung cho nút AI và upload tự động)
  import.ts            runImportTick: cron xử lý hàng đợi upload tự động
  zip.ts               Đọc chữ trong .docx/.xlsx trên Worker, không dùng thư viện
  util.ts              Env, LOAI, MAX_FILE, ALLOWED_EXT, hash mật khẩu, norm() bỏ dấu
workers/gemini-proxy/  Worker chuyển tiếp tới Gemini, không có địa chỉ công khai
web/src/
  App.tsx              Toàn bộ các trang và component
  Preview.tsx          Xem PDF/ảnh (iframe), .docx (docx-preview), .xlsx/.xls (SheetJS)
  extract.ts           Đọc chữ Word/Excel ở trình duyệt để gửi AI
  api.ts               Hàm api(), kiểu User/Doc, LOAI, định dạng ngày
  style.css            Toàn bộ CSS
web/public/privacy.html  Trang chính sách riêng tư (cho màn hình OAuth của Google)
migrations/            Schema D1, đánh số 0001..0005
scripts/               gen-seed.mjs (CSV -> SQL), get-refresh-token.mjs (lấy token OAuth)
dist/, .wrangler/, seed_users.sql   Sinh tự động, không sửa tay, không commit
```

## Các trang (hash router trong `App.tsx`)

| Đường dẫn | Component | Ai vào được | Nội dung |
|---|---|---|---|
| (chưa đăng nhập) | `Login` | mọi người | Đăng nhập |
| `#/` | `DocList` | mọi user | Tra cứu: tab hướng, chip loại, từ khóa, số, đơn vị, khoảng ngày, trạng thái đọc |
| `#/doc/:id` | `DocView` | mọi user | Chi tiết, xem trước, tải, đánh dấu chưa đọc, sửa/xóa |
| `#/new` | `DocForm` | write, admin | Upload một văn bản, nút "✨ Trích xuất bằng AI" |
| `#/auto` | `AutoUpload` | write, admin | Chọn nhiều file, theo dõi hàng đợi của mình |
| `#/admin` | `Admin` | admin | Tab: Phân quyền user, Google Drive, Upload tự động, Nhật ký |
| `#/account` | `Account` | mọi user | Đổi mật khẩu |

## Quy tắc nghiệp vụ

- Vai trò: `read` (mặc định), `write` (sửa/xóa văn bản của mình), `admin` (tất cả). Chỉ admin đổi Hướng/Loại, khi đó file được chuyển thư mục trên Drive **trước** khi cập nhật DB.
- Quyền luôn được kiểm tra ở server; giao diện chỉ ẩn nút.
- Mật khẩu ban đầu là `654321`, DB chỉ lưu bản băm PBKDF2 (salt riêng từng user). User tự đổi ở `#/account` (tối thiểu 6 ký tự). Admin reset thì về lại `654321`.
- **Bắt buộc đổi mật khẩu** (`users.must_change_password`): cờ bật khi seed user mới, khi admin reset, và khi đăng nhập bằng `654321`. Lúc cờ bật, middleware `auth` chỉ cho `/api/me` và `/api/change-password` (logout không qua `auth`); giao diện chỉ hiện form đổi mật khẩu. Mật khẩu mới không được là `654321` hay trùng mật khẩu cũ; đổi xong xóa các phiên khác của user.
- File nằm ở `Văn bản đến|đi / <Loại>`. ID thư mục con được cache trong `drive_folders`, xóa cache khi admin đổi folder gốc.
- Mở chi tiết = đã đọc, theo từng user (`doc_reads`). Upload tay tự tính là đã đọc; upload tự động thì **không**, để người upload mở lại kiểm tra.
- Upload tay: tối đa 25 MB. AI và upload tự động: tối đa 15 MB; tự động chỉ nhận pdf, png, jpg/jpeg, txt, docx, xlsx.
- Upload tự động: file vào thư mục `_Chờ xử lý`, cron mỗi phút xử lý tối đa **một** file cho toàn hệ thống, giãn cách `import_interval` (1–60 phút). Luôn là Văn bản đến, ngày nhận = ngày xử lý. Thử tối đa 2 lần, cách 15 phút; dòng đã xong giữ 7 ngày.

## Lựa chọn thiết kế cần giữ

- **Một Worker cho cả giao diện và API:** không CORS, một lần deploy.
- **File ở Drive, stream qua Worker:** không lộ link công khai, người xem không cần quyền Drive.
- **OAuth refresh token thay vì Service Account:** Service Account không có dung lượng nên upload vào My Drive bị lỗi.
- **`gemini-proxy` tách riêng:** chạy gần Google để tránh lỗi `User location is not supported`. Phải deploy trước Worker chính (`npm run deploy` đã làm đúng thứ tự).
- **Upload tự động đi qua app, không quét folder Drive dùng chung:** cách cũ (migration 0003) đã bị thay bằng hàng đợi (0004) để file thuộc sở hữu tài khoản của app. Đừng quay lại cách cũ.
- **Tìm kiếm bằng `search_text` đã bỏ dấu + `LIKE`:** đủ cho vài chục nghìn văn bản, FTS5 để dành sau.
- **Tiết kiệm CPU Worker:** render Word/Excel ở trình duyệt, `zip.ts` dùng giải nén native, cron xử lý từng file.
- **Nạp động** `docx-preview`, `xlsx`, `jszip` để trang đầu nhẹ.

## Quy ước code

- Giao diện, thông báo lỗi, comment và tài liệu đều bằng **tiếng Việt có dấu**. Commit hiện có ngắn gọn, không theo khuôn mẫu.
- Tên cột và trường nghiệp vụ là tiếng Việt không dấu dạng snake_case: `so_van_ban`, `trich_yeu`, `don_vi_soan_thao`, `ngay_nhan`, `huong` (`den`/`di`).
- Code gọn, ít file, ít phụ thuộc. Comment giải thích *vì sao*.
- SQL luôn dùng `bind()` cho giá trị từ người dùng.
- Lỗi API trả `{ error: "<câu tiếng Việt>" }` kèm mã HTTP; hàm `api()` ném `Error` với câu đó để hiển thị.
- Thao tác ghi quan trọng gọi `audit()`.
- CSS dùng biến trong `:root`, có sẵn chế độ tối theo hệ thống; tái dùng `.card`, `.row`, `.grid`, `.tabs`, `.chip`, `.tag`, `.ghost`, `.danger`, `.muted`, `.err`, `.ok`, `.hide-m`.

## Phải sửa đồng bộ

- **Loại văn bản** (`LOAI`, hiện 10 loại): `src/worker/util.ts` và `web/src/api.ts`. Đổi tên loại còn phải sửa dữ liệu cũ, xem `docs/van-hanh.md` mục 7.6.
- **Giới hạn số từ của AI** (trích yếu 20, tóm tắt 250): cả `EXTRACT_PROMPT` và các lệnh `cut()` trong `src/worker/ai.ts`; chữ "250 từ" còn nằm trong `DocForm`.
- **Số vòng PBKDF2** (50000): `src/worker/util.ts` và `scripts/gen-seed.mjs`.
- **Định dạng và cỡ file tự động:** `MIME_BY_EXT` (`import.ts`), `AI_MAX_FILE` (`ai.ts`) và `AUTO_ACCEPT`, `AUTO_MAX` (`App.tsx`).
- **Mật khẩu ban đầu:** `DEFAULT_PASSWORD` (`util.ts`), `DEFAULT_PW` (`gen-seed.mjs`), và chữ `654321` trong hộp xác nhận reset ở `App.tsx`.
- **Trường tìm kiếm:** `buildSearch` (`index.ts`) và chuỗi `search` trong `importOne` (`import.ts`).
- **Schema:** thêm migration mới, không sửa migration đã áp dụng.

## Lưu ý và vấn đề đã biết

- **`Danh sách_user.csv` chứa email và SĐT:** đã có trong `.gitignore` và ngừng theo dõi từ 12/2026, không thêm lại vào git. Tệp vẫn còn trong lịch sử git (từ commit đầu tiên `44e6694`). Không in nội dung tệp này ra log, chat hay tài liệu.
- Ngày mặc định ở form và ngày nhận của upload tự động tính theo **UTC**: từ 0h đến 7h sáng giờ Việt Nam sẽ ra ngày hôm trước. Nhật ký cũng hiển thị giờ UTC.
- Mật khẩu ban đầu dùng chung: tài khoản chưa đổi vẫn có thể bị người khác đăng nhập trước và đặt mật khẩu mới (admin reset để lấy lại). Chưa giới hạn số lần đăng nhập sai.
- Chưa có giao diện thêm user: thêm vào CSV rồi chạy seed (chỉ thêm user chưa có).
- Mỗi văn bản một file đính kèm; `.doc`, `.ppt`, `.pptx`, `.txt` không xem trước được.

### Tài liệu đang lệch code

- README và `docs/van-hanh.md` ghi 9 loại văn bản; code có 10 (thêm "Lịch phát sóng").
- `docs/` ghi tóm tắt AI tối đa 100 từ; code là 250.
- `docs/van-hanh.md` ghi prompt, model và `cut()` ở `index.ts`; thực tế ở `ai.ts`. `MAX_FILE`, `ALLOWED_EXT` ở `util.ts`.
- `docs/system-architecture.md` mục 2.4 chỉ nhắc `0001_init.sql`; hiện có năm migration.
- README chưa nhắc tính năng đã đọc/chưa đọc và các route `/api/docs/:id/read`, `/api/meta`.
