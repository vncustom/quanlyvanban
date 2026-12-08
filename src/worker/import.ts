import { Env, LOAI, norm } from "./util";
import { ensureFolder, ensureStagingFolder, downloadFile, moveFile } from "./drive";
import { AiError, AI_MAX_FILE, aiMimeFor, extractWithAi, Extracted } from "./ai";
import { docxToText, xlsxToText } from "./zip";

// Upload tự động: người dùng chọn nhiều file trong app -> app upload lên Drive (thư mục chờ) và ghi vào import_queue.
// Mỗi lượt cron (mỗi phút) xử lý TỐI ĐA 1 file: trích xuất AI -> chuyển vào "Văn bản đến / <Loại>" -> ghi vào D1.
// Giãn cách giữa 2 file (admin cấu hình) chính là chống rate limit API.

export const MAX_ATTEMPTS = 2;      // tối đa 2 lần xử lý/file; hết lượt thì ngừng, chờ bấm "Thử lại"
const BACKOFF_MINUTES = 15;         // sau mỗi lần lỗi, file nghỉ 15 phút mới thử lại (file khác vẫn được xử lý)
export const LOCK_MINUTES = 4;      // khóa tối đa 4 phút phòng lượt trước bị treo
const KEEP_DONE_DAYS = 7;           // giữ dòng "đã xong" để người upload xem kết quả

export const MIME_BY_EXT: Record<string, string> = {
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", txt: "text/plain",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

/** Kiểm tra ngay lúc nhận file, để không đưa vào hàng đợi file chắc chắn sẽ lỗi. Trả về câu lỗi hoặc null. */
export function checkAutoFile(name: string, size: number) {
  const ext = name.split(".").pop()?.toLowerCase() || "";
  if (!MIME_BY_EXT[ext]) return `Định dạng .${ext} chưa hỗ trợ upload tự động (hỗ trợ: PDF, ảnh, txt, docx, xlsx)`;
  if (size > AI_MAX_FILE) return "File quá lớn để AI trích xuất (tối đa 15MB)";
  return null;
}

type QueueItem = { file_id: string; file_name: string; mime: string; size: number; user_id: number };

class ImportError extends Error {
  constructor(public stage: string, msg: string, public permanent = false) { super(msg); }
}

/** Chạy một khâu; lỗi bất kỳ được gắn tên khâu để biết hỏng ở đâu. */
async function step<T>(stage: string, fn: () => Promise<T>): Promise<T> {
  try { return await fn(); }
  catch (e: any) {
    if (e instanceof ImportError) throw e;
    // 400 từ AI (không có nội dung/định dạng không đọc được) thì thử lại cũng vô ích
    throw new ImportError(stage, e?.message || String(e), e instanceof AiError && e.status === 400);
  }
}

async function setSetting(env: Env, key: string, value: string) {
  await env.DB.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)").bind(key, value).run();
}

/** File chờ lâu nhất, còn lượt thử và không đang nghỉ chờ thử lại. */
function pickItem(env: Env) {
  return env.DB.prepare(
    `SELECT file_id,file_name,mime,size,user_id FROM import_queue
     WHERE doc_id IS NULL AND attempts<? AND (attempts=0 OR updated_at<=datetime('now',?))
     ORDER BY created_at, rowid LIMIT 1`
  ).bind(MAX_ATTEMPTS, `-${BACKOFF_MINUTES} minutes`).first<QueueItem>();
}

async function importOne(env: Env, q: QueueItem): Promise<number> {
  const ext = q.file_name.split(".").pop()?.toLowerCase() || "";
  const invalid = checkAutoFile(q.file_name, q.size);
  if (invalid) throw new ImportError("validate", invalid, true);

  // 1. Tải file từ Drive
  const data = await step("download", async () => {
    const r = await downloadFile(env, q.file_id);
    if (!r.ok) throw new Error(`Drive trả về ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r.arrayBuffer();
  });

  // 2. Trích xuất bằng AI
  const ai: Extracted = await step("extract", async () => {
    const aiMime = aiMimeFor(ext);
    if (aiMime) return extractWithAi(env, { mime: aiMime, data });
    const text = ext === "docx" ? await docxToText(data) : await xlsxToText(data);
    if (!text.trim()) throw new AiError("File không có nội dung văn bản để đọc", 400);
    return extractWithAi(env, { text });
  });

  // Trường AI không đọc được thì điền giá trị dự phòng để vẫn lưu được, và ghi chú lại cho người kiểm tra
  const notes: string[] = [];
  const loai = LOAI.includes(ai.loai) ? ai.loai : (notes.push("AI không xác định được loại (đặt \"Khác\")"), "Khác");
  const donVi = ai.don_vi_soan_thao || (notes.push("AI không đọc được đơn vị soạn thảo"), "Chưa xác định");
  const trichYeu = ai.trich_yeu || (notes.push("AI không đọc được trích yếu (lấy tên file)"), q.file_name.replace(/\.[^.]+$/, ""));
  const ghiChu = ["Upload tự động.", ...notes].join(" ");

  // 3. Tìm/tạo thư mục đích và chuyển file ra khỏi thư mục chờ
  const folder = await step("folder", () => ensureFolder(env, "den", loai));
  await step("move", () => moveFile(env, q.file_id, folder));

  // 4. Lưu vào D1 (lỗi thì trả file về thư mục chờ để không mất dấu)
  const soVb = ai.so_van_ban;
  const search = norm([soVb, donVi, loai, trichYeu, ai.tom_tat, ghiChu].join(" "));
  try {
    const r = await env.DB.prepare(
      `INSERT INTO documents(so_van_ban,don_vi_soan_thao,huong,loai,trich_yeu,tom_tat,drive_file_id,ten_file,mime,size,ngay_nhan,ghi_chu,search_text,created_by)
       VALUES (?,?,'den',?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(soVb, donVi, loai, trichYeu, ai.tom_tat, q.file_id, q.file_name, q.mime, q.size, new Date().toISOString().slice(0, 10), ghiChu, search, q.user_id).run();
    const id = r.meta.last_row_id as number;
    await env.DB.prepare("INSERT INTO audit_log(user_id,action,doc_id,detail) VALUES (?,'auto_import',?,?)").bind(q.user_id, id, q.file_name).run();
    return id;
  } catch (e: any) {
    try { await moveFile(env, q.file_id, await ensureStagingFolder(env)); } catch { /* bỏ qua */ }
    throw new ImportError("save", e?.message || String(e));
  }
}

/** Một lượt cron: xử lý tối đa 1 file. Lỗi của file được ghi vào chính dòng hàng đợi. */
export async function runImportTick(env: Env): Promise<void> {
  const { results } = await env.DB.prepare("SELECT key,value FROM settings WHERE key IN ('import_interval','import_last_start')").all<{ key: string; value: string }>();
  const s = Object.fromEntries(results.map((r) => [r.key, r.value]));

  const now = Date.now();
  const gap = Math.max(1, Number(s.import_interval) || 1) * 60_000;
  if (now - (Number(s.import_last_start) || 0) < gap - 5_000) return; // chưa đủ giãn cách giữa 2 văn bản

  // Khóa: chỉ một lượt chạy tại một thời điểm
  await env.DB.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES ('import_lock','0')").run();
  const lock = await env.DB.prepare("UPDATE settings SET value=? WHERE key='import_lock' AND CAST(value AS INTEGER) < ?")
    .bind(String(now + LOCK_MINUTES * 60_000), now).run();
  if (!lock.meta.changes) return;

  try {
    await env.DB.prepare("DELETE FROM import_queue WHERE doc_id IS NOT NULL AND updated_at<datetime('now',?)").bind(`-${KEEP_DONE_DAYS} days`).run();
    const q = await pickItem(env);
    if (!q) return; // hàng đợi trống: không tính vào giãn cách, file mới được xử lý ngay lượt sau

    // Tính lượt thử TRƯỚC khi xử lý, để file làm Worker bị ngắt giữa chừng cũng không lặp vô hạn
    const claim = await env.DB.prepare(
      "UPDATE import_queue SET attempts=attempts+1, stage='processing', message=NULL, updated_at=datetime('now') WHERE file_id=? AND doc_id IS NULL"
    ).bind(q.file_id).run();
    if (!claim.meta.changes) return; // vừa bị người dùng bỏ khỏi hàng đợi
    await setSetting(env, "import_last_start", String(now));

    try {
      // Lượt trước có thể đã lưu xong văn bản rồi mới bị ngắt -> không tạo bản thứ hai
      const old = await env.DB.prepare("SELECT id FROM documents WHERE drive_file_id=?").bind(q.file_id).first<{ id: number }>();
      const docId = old?.id ?? (await importOne(env, q));
      await env.DB.prepare("UPDATE import_queue SET doc_id=?, stage=NULL, message=NULL, updated_at=datetime('now') WHERE file_id=?").bind(docId, q.file_id).run();
    } catch (e: any) {
      const ie = e instanceof ImportError ? e : new ImportError("save", e?.message || String(e));
      console.error(`Import lỗi [${ie.stage}] ${q.file_name}:`, ie.message);
      await env.DB.prepare(
        "UPDATE import_queue SET stage=?, message=?, attempts=CASE WHEN ? THEN ? ELSE attempts END, updated_at=datetime('now') WHERE file_id=?"
      ).bind(ie.stage, ie.message.slice(0, 500), ie.permanent ? 1 : 0, MAX_ATTEMPTS, q.file_id).run();
    }
  } finally {
    await setSetting(env, "import_lock", "0");
  }
}
