import { Hono, Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { Env, LOAI, MAX_FILE, ALLOWED_EXT, DEFAULT_PASSWORD, hashPassword, verifyPassword, sha256Hex, norm, extractFolderId } from "./util";
import { ensureFolder, ensureStagingFolder, uploadFile, downloadFile, trashFile, moveFile } from "./drive";
import { AiError, AiInput, AI_MAX_FILE, aiMimeFor, extractWithAi } from "./ai";
import { runImportTick, checkAutoFile, MIME_BY_EXT, MAX_ATTEMPTS, LOCK_MINUTES } from "./import";

type User = { id: number; username: string; full_name: string; role: "admin" | "write" | "read"; must_change_password: number };
type Ctx = Context<{ Bindings: Env; Variables: { user: User } }>;

const app = new Hono<{ Bindings: Env; Variables: { user: User } }>();
const SESSION_DAYS = 7;

app.onError((e, c) => {
  console.error(e);
  return c.json({ error: e.message || "Lỗi máy chủ" }, 500);
});

// Chống CSRF: request ghi phải cùng origin
app.use("/api/*", async (c, next) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    const origin = c.req.header("origin");
    if (origin && new URL(origin).host !== new URL(c.req.url).host) return c.json({ error: "Forbidden" }, 403);
  }
  await next();
});

async function audit(c: Ctx, action: string, docId: number | null, detail = "") {
  const u = c.get("user");
  await c.env.DB.prepare("INSERT INTO audit_log(user_id,action,doc_id,detail) VALUES (?,?,?,?)").bind(u?.id ?? null, action, docId, detail).run();
}

const auth = async (c: Ctx, next: () => Promise<void>) => {
  const sid = getCookie(c, "sid");
  if (!sid) return c.json({ error: "Chưa đăng nhập" }, 401);
  const row = await c.env.DB.prepare(
    "SELECT u.id,u.username,u.full_name,u.role,u.must_change_password FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id=? AND s.expires_at>? AND u.active=1"
  ).bind(await sha256Hex(sid), Date.now()).first<User>();
  if (!row) return c.json({ error: "Phiên hết hạn" }, 401);
  // Chưa đổi mật khẩu ban đầu thì chỉ được xem mình là ai và đổi mật khẩu (logout không qua auth)
  if (row.must_change_password && !["/api/me", "/api/change-password"].includes(c.req.path))
    return c.json({ error: "Bạn cần đổi mật khẩu trước khi sử dụng" }, 403);
  c.set("user", row);
  await next();
};
const needWrite = async (c: Ctx, next: () => Promise<void>) =>
  c.get("user").role === "read" ? c.json({ error: "Bạn chỉ có quyền đọc" }, 403) : next();
const needAdmin = async (c: Ctx, next: () => Promise<void>) =>
  c.get("user").role !== "admin" ? c.json({ error: "Chỉ admin" }, 403) : next();

// ---------- Auth ----------
app.post("/api/login", async (c) => {
  const { username, password } = await c.req.json<{ username: string; password: string }>();
  const u = await c.env.DB.prepare("SELECT id,username,full_name,role,password_hash,active,must_change_password FROM users WHERE username=?")
    .bind((username || "").trim()).first<any>();
  if (!u || !u.active || !(await verifyPassword(password || "", u.password_hash)))
    return c.json({ error: "Sai tên đăng nhập hoặc mật khẩu" }, 401);
  // Bắt cả tài khoản có từ trước khi có cờ này
  if (password === DEFAULT_PASSWORD && !u.must_change_password) {
    await c.env.DB.prepare("UPDATE users SET must_change_password=1 WHERE id=?").bind(u.id).run();
    u.must_change_password = 1;
  }
  const token = crypto.randomUUID() + crypto.randomUUID();
  await c.env.DB.prepare("DELETE FROM sessions WHERE expires_at<?").bind(Date.now()).run();
  await c.env.DB.prepare("INSERT INTO sessions(id,user_id,expires_at) VALUES (?,?,?)")
    .bind(await sha256Hex(token), u.id, Date.now() + SESSION_DAYS * 864e5).run();
  setCookie(c, "sid", token, { httpOnly: true, secure: true, sameSite: "Lax", path: "/", maxAge: SESSION_DAYS * 86400 });
  return c.json({ id: u.id, username: u.username, full_name: u.full_name, role: u.role, must_change_password: u.must_change_password });
});

app.post("/api/logout", async (c) => {
  const sid = getCookie(c, "sid");
  if (sid) await c.env.DB.prepare("DELETE FROM sessions WHERE id=?").bind(await sha256Hex(sid)).run();
  deleteCookie(c, "sid", { path: "/" });
  return c.json({ ok: true });
});

app.get("/api/me", auth, (c) => c.json(c.get("user")));

app.post("/api/change-password", auth, async (c) => {
  const { old_password, new_password } = await c.req.json<any>();
  if (!new_password || new_password.length < 6) return c.json({ error: "Mật khẩu mới tối thiểu 6 ký tự" }, 400);
  if (new_password === DEFAULT_PASSWORD) return c.json({ error: "Mật khẩu mới không được trùng mật khẩu ban đầu" }, 400);
  if (new_password === old_password) return c.json({ error: "Mật khẩu mới phải khác mật khẩu hiện tại" }, 400);
  const u = await c.env.DB.prepare("SELECT password_hash FROM users WHERE id=?").bind(c.get("user").id).first<any>();
  if (!(await verifyPassword(old_password || "", u.password_hash))) return c.json({ error: "Mật khẩu cũ không đúng" }, 400);
  await c.env.DB.prepare("UPDATE users SET password_hash=?,must_change_password=0 WHERE id=?").bind(await hashPassword(new_password), c.get("user").id).run();
  // Đăng xuất các phiên khác: ai đã đăng nhập bằng mật khẩu cũ không được dùng tiếp
  await c.env.DB.prepare("DELETE FROM sessions WHERE user_id=? AND id<>?").bind(c.get("user").id, await sha256Hex(getCookie(c, "sid")!)).run();
  return c.json({ ok: true });
});

app.get("/api/meta", auth, async (c) => {
  const { results } = await c.env.DB.prepare("SELECT DISTINCT don_vi_soan_thao v FROM documents ORDER BY v").all<{ v: string }>();
  return c.json({ loai: LOAI, don_vi: results.map((r) => r.v) });
});

// ---------- Văn bản ----------
const COLS = "d.id,d.so_van_ban,d.don_vi_soan_thao,d.huong,d.loai,d.trich_yeu,d.tom_tat,d.ten_file,d.mime,d.size,d.ngay_nhan,d.ghi_chu,d.created_by,d.created_at,u.full_name AS nguoi_tao";

const READ_SQL = "EXISTS(SELECT 1 FROM doc_reads r WHERE r.doc_id=d.id AND r.user_id=?)";

app.get("/api/docs", auth, async (c) => {
  const q = c.req.query();
  const uid = c.get("user").id;
  const where: string[] = [], args: any[] = [];
  if (q.read === "unread") { where.push(`NOT ${READ_SQL}`); args.push(uid); }
  else if (q.read === "read") { where.push(READ_SQL); args.push(uid); }
  if (q.huong === "den" || q.huong === "di") { where.push("d.huong=?"); args.push(q.huong); }
  if (q.loai) { where.push("d.loai=?"); args.push(q.loai); }
  if (q.don_vi) { where.push("d.don_vi_soan_thao=?"); args.push(q.don_vi); }
  if (q.so) { where.push("d.so_van_ban LIKE ?"); args.push(`%${q.so}%`); }
  if (q.from) { where.push("d.ngay_nhan>=?"); args.push(q.from); }
  if (q.to) { where.push("d.ngay_nhan<=?"); args.push(q.to); }
  if (q.q) for (const w of norm(q.q).split(/\s+/).filter(Boolean)) { where.push("d.search_text LIKE ?"); args.push(`%${w}%`); }
  const w = where.length ? "WHERE " + where.join(" AND ") : "";
  const size = Math.min(Math.max(Number(q.size) || 20, 1), 100);
  const page = Math.max(Number(q.page) || 1, 1);
  const total = (await c.env.DB.prepare(`SELECT COUNT(*) n FROM documents d ${w}`).bind(...args).first<{ n: number }>())!.n;
  const { results } = await c.env.DB.prepare(
    `SELECT ${COLS},${READ_SQL} AS is_read FROM documents d JOIN users u ON u.id=d.created_by ${w} ORDER BY d.ngay_nhan DESC, d.id DESC LIMIT ? OFFSET ?`
  ).bind(uid, ...args, size, (page - 1) * size).all();
  return c.json({ total, page, size, items: results });
});

// Mở chi tiết văn bản = đã đọc (ghi nhận lần đọc đầu tiên của user này)
app.get("/api/docs/:id", auth, async (c) => {
  const d = await c.env.DB.prepare(`SELECT ${COLS} FROM documents d JOIN users u ON u.id=d.created_by WHERE d.id=?`).bind(c.req.param("id")).first<any>();
  if (!d) return c.json({ error: "Không tìm thấy" }, 404);
  const r = await c.env.DB.prepare("SELECT read_at FROM doc_reads WHERE user_id=? AND doc_id=?").bind(c.get("user").id, d.id).first<{ read_at: string }>();
  let readAt = r?.read_at ?? null;
  if (!r) {
    await c.env.DB.prepare("INSERT OR IGNORE INTO doc_reads(user_id,doc_id) VALUES (?,?)").bind(c.get("user").id, d.id).run();
    readAt = new Date().toISOString().slice(0, 19).replace("T", " ");
  }
  return c.json({ ...d, is_read: 1, read_at: readAt });
});

// Đánh dấu lại là chưa đọc / đã đọc
app.delete("/api/docs/:id/read", auth, async (c) => {
  await c.env.DB.prepare("DELETE FROM doc_reads WHERE user_id=? AND doc_id=?").bind(c.get("user").id, c.req.param("id")).run();
  return c.json({ ok: true });
});
app.put("/api/docs/:id/read", auth, async (c) => {
  const exists = await c.env.DB.prepare("SELECT 1 x FROM documents WHERE id=?").bind(c.req.param("id")).first();
  if (!exists) return c.json({ error: "Không tìm thấy" }, 404);
  await c.env.DB.prepare("INSERT OR IGNORE INTO doc_reads(user_id,doc_id) VALUES (?,?)").bind(c.get("user").id, c.req.param("id")).run();
  return c.json({ ok: true });
});

app.get("/api/docs/:id/file", auth, async (c) => {
  const d = await c.env.DB.prepare("SELECT drive_file_id,ten_file,mime FROM documents WHERE id=?").bind(c.req.param("id")).first<any>();
  if (!d) return c.json({ error: "Không tìm thấy" }, 404);
  const r = await downloadFile(c.env, d.drive_file_id);
  if (!r.ok) return c.json({ error: "Không đọc được file từ Drive" }, 502);
  const inline = c.req.query("download") !== "1" && (d.mime === "application/pdf" || d.mime.startsWith("image/"));
  return new Response(r.body, {
    headers: {
      "content-type": d.mime,
      "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(d.ten_file)}`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, max-age=3600",
    },
  });
});

function buildSearch(f: any) {
  return norm([f.so_van_ban, f.don_vi_soan_thao, f.loai, f.trich_yeu, f.tom_tat, f.ghi_chu].join(" "));
}
function readFields(f: FormData | Record<string, any>) {
  const g = (k: string) => String((f instanceof FormData ? f.get(k) : f[k]) ?? "").trim();
  return {
    so_van_ban: g("so_van_ban"), don_vi_soan_thao: g("don_vi_soan_thao"), huong: g("huong"), loai: g("loai"),
    trich_yeu: g("trich_yeu"), tom_tat: g("tom_tat"), ngay_nhan: g("ngay_nhan"), ghi_chu: g("ghi_chu"),
  };
}
function validate(f: ReturnType<typeof readFields>) {
  if (!f.don_vi_soan_thao) return "Thiếu đơn vị soạn thảo";
  if (f.huong !== "den" && f.huong !== "di") return "Hướng văn bản không hợp lệ";
  if (!LOAI.includes(f.loai)) return "Loại văn bản không hợp lệ";
  if (!f.trich_yeu) return "Thiếu trích yếu";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f.ngay_nhan)) return "Ngày nhận không hợp lệ";
  return null;
}

// ---------- Trích xuất bằng AI (Gemini) ----------
app.post("/api/extract", auth, needWrite, async (c) => {
  const form = await c.req.formData();
  const file = form.get("file");
  const text = String(form.get("text") ?? "");
  let input: AiInput;
  if (file instanceof File && file.size) {
    if (file.size > AI_MAX_FILE) return c.json({ error: "File quá lớn để trích xuất (tối đa 15MB)" }, 400);
    const ext = file.name.split(".").pop()?.toLowerCase() || "";
    const mime = aiMimeFor(ext);
    if (!mime) return c.json({ error: `Định dạng .${ext} chưa hỗ trợ trích xuất bằng AI` }, 400);
    input = { mime, data: await file.arrayBuffer() };
  } else if (text.trim()) input = { text };
  else return c.json({ error: "Không có nội dung để trích xuất" }, 400);

  try {
    const out = await extractWithAi(c.env, input);
    await audit(c, "ai_extract", null);
    return c.json(out);
  } catch (e: any) {
    if (e instanceof AiError) return c.json({ error: e.message }, e.status as any);
    throw e;
  }
});

app.post("/api/docs", auth, needWrite, async (c) => {
  const form = await c.req.formData();
  const f = readFields(form);
  const err = validate(f);
  if (err) return c.json({ error: err }, 400);
  const file = form.get("file");
  if (!(file instanceof File) || !file.size) return c.json({ error: "Chưa chọn file" }, 400);
  if (file.size > MAX_FILE) return c.json({ error: "File quá lớn (tối đa 25MB)" }, 400);
  const ext = file.name.split(".").pop()?.toLowerCase() || "";
  if (!ALLOWED_EXT.includes(ext)) return c.json({ error: `Định dạng .${ext} không được hỗ trợ` }, 400);

  const folder = await ensureFolder(c.env, f.huong as "den" | "di", f.loai);
  const mime = file.type || "application/octet-stream";
  const driveId = await uploadFile(c.env, folder, file.name, mime, await file.arrayBuffer());
  const r = await c.env.DB.prepare(
    `INSERT INTO documents(so_van_ban,don_vi_soan_thao,huong,loai,trich_yeu,tom_tat,drive_file_id,ten_file,mime,size,ngay_nhan,ghi_chu,search_text,created_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(f.so_van_ban, f.don_vi_soan_thao, f.huong, f.loai, f.trich_yeu, f.tom_tat, driveId, file.name, mime, file.size,
    f.ngay_nhan, f.ghi_chu, buildSearch(f), c.get("user").id).run();
  const id = r.meta.last_row_id as number;
  await c.env.DB.prepare("INSERT OR IGNORE INTO doc_reads(user_id,doc_id) VALUES (?,?)").bind(c.get("user").id, id).run(); // người upload coi như đã đọc
  await audit(c, "create", id, f.so_van_ban);
  return c.json({ id }, 201);
});

async function canEdit(c: Ctx, id: string) {
  const d = await c.env.DB.prepare("SELECT created_by,drive_file_id,huong,loai FROM documents WHERE id=?").bind(id).first<any>();
  if (!d) return { err: c.json({ error: "Không tìm thấy" }, 404) };
  const u = c.get("user");
  if (u.role === "read" || (u.role !== "admin" && d.created_by !== u.id)) return { err: c.json({ error: "Không có quyền" }, 403) };
  return { d };
}

app.put("/api/docs/:id", auth, async (c) => {
  const { err, d } = await canEdit(c, c.req.param("id")!);
  if (err) return err;
  const f = readFields(await c.req.json());
  const v = validate(f);
  if (v) return c.json({ error: v }, 400);
  // Đổi Hướng/Loại chỉ admin được phép; khi đổi thì chuyển luôn file sang đúng folder trên Drive.
  if (f.huong !== d.huong || f.loai !== d.loai) {
    if (c.get("user").role !== "admin") return c.json({ error: "Chỉ admin được đổi Hướng/Loại văn bản" }, 403);
    const folder = await ensureFolder(c.env, f.huong as "den" | "di", f.loai);
    await moveFile(c.env, d.drive_file_id, folder);
  }
  await c.env.DB.prepare(
    `UPDATE documents SET so_van_ban=?,don_vi_soan_thao=?,huong=?,loai=?,trich_yeu=?,tom_tat=?,ngay_nhan=?,ghi_chu=?,search_text=?,updated_at=datetime('now') WHERE id=?`
  ).bind(f.so_van_ban, f.don_vi_soan_thao, f.huong, f.loai, f.trich_yeu, f.tom_tat, f.ngay_nhan, f.ghi_chu, buildSearch(f), c.req.param("id")).run();
  await audit(c, "update", Number(c.req.param("id")), f.so_van_ban);
  return c.json({ ok: true });
});

app.delete("/api/docs/:id", auth, async (c) => {
  const { err, d } = await canEdit(c, c.req.param("id")!);
  if (err) return err;
  await c.env.DB.prepare("DELETE FROM doc_reads WHERE doc_id=?").bind(c.req.param("id")).run();
  await c.env.DB.prepare("DELETE FROM documents WHERE id=?").bind(c.req.param("id")).run();
  try { await trashFile(c.env, d.drive_file_id); } catch (e) { console.error(e); }
  await audit(c, "delete", Number(c.req.param("id")));
  return c.json({ ok: true });
});

// ---------- Upload tự động (hàng đợi) ----------
// Nhận từng file một; app tự upload lên Drive nên file thuộc sở hữu tài khoản Google của app. Cron xử lý sau.
app.post("/api/import/files", auth, needWrite, async (c) => {
  const file = (await c.req.formData()).get("file");
  if (!(file instanceof File) || !file.size) return c.json({ error: "Chưa chọn file" }, 400);
  const invalid = checkAutoFile(file.name, file.size);
  if (invalid) return c.json({ error: invalid }, 400);
  const mime = MIME_BY_EXT[file.name.split(".").pop()!.toLowerCase()];
  const driveId = await uploadFile(c.env, await ensureStagingFolder(c.env), file.name, mime, await file.arrayBuffer());
  try {
    await c.env.DB.prepare("INSERT INTO import_queue(file_id,file_name,mime,size,user_id) VALUES (?,?,?,?,?)")
      .bind(driveId, file.name, mime, file.size, c.get("user").id).run();
  } catch (e) {
    try { await trashFile(c.env, driveId); } catch (x) { console.error(x); }
    throw e;
  }
  await audit(c, "auto_upload", null, file.name);
  return c.json({ ok: true }, 201);
});

// Đang được cron xử lý (không cho bỏ/thử lại giữa chừng)
const busy = (t = "") => `(IFNULL(${t}stage,'')='processing' AND ${t}updated_at>datetime('now','-${LOCK_MINUTES} minutes'))`;

// User thấy file của mình; admin thêm ?all=1 để thấy của mọi người
app.get("/api/import/queue", auth, needWrite, async (c) => {
  const u = c.get("user");
  const all = u.role === "admin" && c.req.query("all") === "1";
  const { results } = await c.env.DB.prepare(
    `SELECT q.file_id,q.file_name,q.stage,q.message,q.doc_id,q.updated_at,u.full_name AS nguoi_tao,d.loai,
       CASE WHEN q.doc_id IS NOT NULL THEN 'done' WHEN ${busy("q.")} THEN 'processing'
            WHEN q.attempts>=${MAX_ATTEMPTS} THEN 'failed' WHEN q.attempts>0 THEN 'retry' ELSE 'waiting' END AS status
     FROM import_queue q JOIN users u ON u.id=q.user_id LEFT JOIN documents d ON d.id=q.doc_id
     ${all ? "" : "WHERE q.user_id=?"}
     ORDER BY q.doc_id IS NOT NULL, CASE WHEN q.doc_id IS NULL THEN q.created_at END, q.updated_at DESC, q.rowid LIMIT 200`
  ).bind(...(all ? [] : [u.id])).all();
  const s = await c.env.DB.prepare("SELECT value FROM settings WHERE key='import_interval'").first<{ value: string }>();
  const w = await c.env.DB.prepare("SELECT COUNT(*) n FROM import_queue WHERE doc_id IS NULL AND attempts<?").bind(MAX_ATTEMPTS).first<{ n: number }>();
  return c.json({ interval: Number(s?.value) || 1, waiting: w!.n, items: results });
});

// Người upload hoặc admin
async function ownQueueItem(c: Ctx) {
  const q = await c.env.DB.prepare("SELECT file_id,file_name,user_id,doc_id FROM import_queue WHERE file_id=?").bind(c.req.param("id")).first<any>();
  const u = c.get("user");
  if (!q || (u.role !== "admin" && q.user_id !== u.id)) return null;
  return q;
}

app.post("/api/import/queue/:id/retry", auth, needWrite, async (c) => {
  const q = await ownQueueItem(c);
  if (!q) return c.json({ error: "Không tìm thấy" }, 404);
  await c.env.DB.prepare(`UPDATE import_queue SET attempts=0, stage=NULL, message=NULL WHERE file_id=? AND doc_id IS NULL AND NOT ${busy()}`).bind(q.file_id).run();
  return c.json({ ok: true });
});

// Bỏ file chưa xử lý khỏi hàng đợi (kèm đưa file trên Drive vào thùng rác)
app.delete("/api/import/queue/:id", auth, needWrite, async (c) => {
  const q = await ownQueueItem(c);
  if (!q) return c.json({ error: "Không tìm thấy" }, 404);
  const r = await c.env.DB.prepare(`DELETE FROM import_queue WHERE file_id=? AND doc_id IS NULL AND NOT ${busy()}`).bind(q.file_id).run();
  if (!r.meta.changes) return c.json({ error: "File đang được xử lý hoặc đã xử lý xong" }, 409);
  const used = await c.env.DB.prepare("SELECT 1 x FROM documents WHERE drive_file_id=?").bind(q.file_id).first();
  if (!used) try { await trashFile(c.env, q.file_id); } catch (e) { console.error(e); }
  await audit(c, "auto_remove", null, q.file_name);
  return c.json({ ok: true });
});

// ---------- Admin ----------
app.get("/api/admin/users", auth, needAdmin, async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id,username,full_name,role,active,ban,phong,chuc_danh FROM users ORDER BY full_name"
  ).all();
  return c.json(results);
});

app.put("/api/admin/users/:id", auth, needAdmin, async (c) => {
  const b = await c.req.json<any>();
  if (!["admin", "write", "read"].includes(b.role)) return c.json({ error: "Role không hợp lệ" }, 400);
  if (Number(c.req.param("id")) === c.get("user").id && (b.role !== "admin" || !b.active))
    return c.json({ error: "Không thể tự hạ quyền hoặc khóa chính mình" }, 400);
  await c.env.DB.prepare("UPDATE users SET role=?,active=? WHERE id=?").bind(b.role, b.active ? 1 : 0, c.req.param("id")).run();
  if (!b.active) await c.env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(c.req.param("id")).run();
  await audit(c, "user_update", null, `${c.req.param("id")} -> ${b.role}/${b.active}`);
  return c.json({ ok: true });
});

app.post("/api/admin/users/:id/reset-password", auth, needAdmin, async (c) => {
  const { password } = await c.req.json<{ password?: string }>();
  const pw = password || DEFAULT_PASSWORD;
  await c.env.DB.prepare("UPDATE users SET password_hash=?,must_change_password=1 WHERE id=?").bind(await hashPassword(pw), c.req.param("id")).run();
  await c.env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(c.req.param("id")).run();
  await audit(c, "reset_password", null, c.req.param("id"));
  return c.json({ ok: true });
});

app.get("/api/admin/settings", auth, needAdmin, async (c) => {
  const { results } = await c.env.DB.prepare("SELECT key,value FROM settings").all<{ key: string; value: string }>();
  return c.json(Object.fromEntries(results.map((r) => [r.key, r.value])));
});

app.put("/api/admin/settings", auth, needAdmin, async (c) => {
  const b = await c.req.json<any>();
  for (const [k, huong] of [["drive_folder_den", "den"], ["drive_folder_di", "di"]] as const) {
    if (b[k] === undefined) continue;
    const id = b[k] ? extractFolderId(b[k]) : "";
    if (b[k] && !id) return c.json({ error: `Link/ID folder không hợp lệ: ${k}` }, 400);
    await c.env.DB.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)").bind(k, id).run();
    await c.env.DB.prepare("DELETE FROM drive_folders WHERE huong=?").bind(huong).run();
  }
  // Upload tự động: admin chỉ cấu hình giãn cách giữa 2 văn bản
  if (b.import_interval !== undefined) {
    const n = Math.floor(Number(b.import_interval));
    if (!(n >= 1 && n <= 60)) return c.json({ error: "Khoảng cách giữa 2 văn bản phải từ 1 đến 60 phút" }, 400);
    await c.env.DB.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('import_interval',?)").bind(String(n)).run();
  }
  await audit(c, "settings", null);
  return c.json({ ok: true });
});

app.get("/api/admin/log", auth, needAdmin, async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT l.id,l.action,l.doc_id,l.detail,l.created_at,u.username FROM audit_log l LEFT JOIN users u ON u.id=l.user_id ORDER BY l.id DESC LIMIT 200"
  ).all();
  return c.json(results);
});

app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

export default {
  fetch: app.fetch,
  // Cron mỗi phút (xem [triggers] trong wrangler.toml): xử lý hàng đợi upload tự động
  scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runImportTick(env).catch((e) => console.error("runImportTick:", e)));
  },
};

