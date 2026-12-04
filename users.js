// Accounts and login sessions.
// - Deployed (DATABASE_URL set): stored in Postgres, e.g. a free Neon database.
// - On your own computer (no DATABASE_URL): stored in a SQLite file, data/medconnect.db (Node's built-in SQLite).
// The SQL below is written to work on both.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SESSION_DAYS = 30;

// ---------- Database connection ----------
let db; // { kind, all(sql, params) -> rows, run(sql, params), exec(sql) }

if (process.env.DATABASE_URL) {
  const { default: pg } = await import("pg");
  // Neon's URLs use sslmode=require; verify-full is what pg does for it today (fully verified TLS)
  // and avoids pg's warning that "require" will mean something weaker in its next major version.
  const connectionString = process.env.DATABASE_URL.replace(/([?&]sslmode=)(require|prefer|verify-ca)\b/, "$1verify-full");
  const pool = new pg.Pool({ connectionString, max: 5 });
  pool.on("error", (err) => console.error("Database connection error:", err.message));
  const toPg = (sql) => { let i = 0; return sql.replace(/\?/g, () => `$${++i}`); }; // ? -> $1, $2, ...
  db = {
    kind: "postgres",
    all: async (sql, params = []) => (await pool.query(toPg(sql), params)).rows,
    run: async (sql, params = []) => { await pool.query(toPg(sql), params); },
    exec: async (sql) => { await pool.query(sql); },
  };
} else {
  // node:sqlite prints an "experimental" warning once; hide just that one.
  const emitWarning = process.emitWarning;
  process.emitWarning = (w, ...rest) => (String(w?.message ?? w).includes("SQLite") ? undefined : emitWarning.call(process, w, ...rest));
  const { DatabaseSync } = await import("node:sqlite");
  process.emitWarning = emitWarning;
  const file = process.env.DB_PATH || path.join(__dirname, "data", "medconnect.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const sqlite = new DatabaseSync(file);
  sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  db = {
    kind: "sqlite",
    all: async (sql, params = []) => sqlite.prepare(sql).all(...params),
    run: async (sql, params = []) => { sqlite.prepare(sql).run(...params); },
    exec: async (sql) => sqlite.exec(sql),
  };
}
const one = async (sql, params) => (await db.all(sql, params))[0];

await db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY,              -- PAT001 / DOC001 / ADMIN
    role          TEXT NOT NULL CHECK (role IN ('patient', 'doctor', 'admin')),
    name          TEXT NOT NULL,
    email         TEXT UNIQUE,                   -- always stored in lowercase
    phone         TEXT,
    specialty     TEXT,
    reg_number    TEXT,                          -- doctor's medical registration number
    status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending', 'rejected')),
    salt          TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at    TEXT NOT NULL,
    reviewed_at   TEXT
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,                 -- sha256 of the token; the token itself is never stored
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at BIGINT NOT NULL
  );
`);

function hash(password, salt) {
  return crypto.scryptSync(password, salt, 32).toString("hex");
}
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const now = () => new Date().toISOString().slice(0, 19).replace("T", " "); // "2026-12-04 14:31:42" (UTC)

export function publicUser(u) {
  return u && { id: u.id, name: u.name, role: u.role, specialty: u.specialty || null };
}

async function insertUser({ id, role, name, email = null, phone = null, specialty = null, regNumber = null, status = "active", password }) {
  const salt = crypto.randomBytes(16).toString("hex");
  await db.run(
    `INSERT INTO users (id, role, name, email, phone, specialty, reg_number, status, salt, password_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, role, name, email, phone, specialty, regNumber, status, salt, hash(password, salt), now()],
  );
  return getUser(id);
}

const getUser = (id) => one("SELECT * FROM users WHERE id = ?", [id]);

async function nextId(role) {
  const prefix = role === "doctor" ? "DOC" : "PAT";
  const row = await one(
    "SELECT id FROM users WHERE id LIKE ? ORDER BY CAST(substr(id, 4) AS INTEGER) DESC LIMIT 1",
    [`${prefix}%`],
  );
  const n = row ? parseInt(row.id.slice(3), 10) + 1 : 1;
  return prefix + String(n).padStart(3, "0");
}

// Demo accounts (password doctor123 / patient123) are only for trying the app on your own computer.
// They are NOT created on a deployed server (DATABASE_URL set), unless SEED_DEMO=true:
// anyone could log in as a demo doctor with the public password.
export const DEMO_ACCOUNTS = process.env.SEED_DEMO ? process.env.SEED_DEMO === "true" : db.kind === "sqlite";
if (DEMO_ACCOUNTS && !(await getUser("DOC001"))) {
  await insertUser({ id: "DOC001", role: "doctor", name: "Dr. Asha Mehta", specialty: "General Physician", password: "doctor123" });
  await insertUser({ id: "DOC002", role: "doctor", name: "Dr. Rahul Verma", specialty: "Cardiologist", password: "doctor123" });
  await insertUser({ id: "PAT001", role: "patient", name: "Priya Sharma", password: "patient123" });
  await insertUser({ id: "PAT002", role: "patient", name: "Arjun Singh", password: "patient123" });
}

// Admin account (approves doctors). Its password comes from ADMIN_PASSWORD.
if (process.env.ADMIN_PASSWORD) {
  const admin = await getUser("ADMIN");
  if (!admin) await insertUser({ id: "ADMIN", role: "admin", name: "Administrator", password: process.env.ADMIN_PASSWORD });
  else if (hash(process.env.ADMIN_PASSWORD, admin.salt) !== admin.password_hash) {
    const salt = crypto.randomBytes(16).toString("hex"); // ADMIN_PASSWORD was changed
    await db.run("UPDATE users SET salt = ?, password_hash = ? WHERE id = 'ADMIN'", [salt, hash(process.env.ADMIN_PASSWORD, salt)]);
    await db.run("DELETE FROM sessions WHERE user_id = 'ADMIN'");
  }
} else {
  console.warn("Note: ADMIN_PASSWORD is not set, so nobody can log in at /admin to approve doctors.");
}

await db.run("DELETE FROM sessions WHERE expires_at < ?", [Date.now()]); // tidy up old logins
console.log(`Accounts database: ${db.kind === "postgres" ? "Postgres (DATABASE_URL)" : "SQLite file (data/medconnect.db)"}`);

// ---------- Sign up ----------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function createAccount(input) {
  const role = input.role;
  const name = String(input.name || "").trim().replace(/\s+/g, " ");
  const email = String(input.email || "").trim().toLowerCase();
  const phone = String(input.phone || "").trim();
  const password = String(input.password || "");
  const specialty = String(input.specialty || "").trim();
  const regNumber = String(input.regNumber || "").trim();

  if (!["patient", "doctor"].includes(role)) return { error: "Invalid role" };
  if (name.length < 2 || name.length > 80) return { error: "Please enter your full name." };
  if (!EMAIL_RE.test(email) || email.length > 120) return { error: "Please enter a valid email address." };
  if (phone && !/^[+\d][\d\s-]{6,19}$/.test(phone)) return { error: "Please enter a valid phone number." };
  if (password.length < 8) return { error: "Password must be at least 8 characters." };
  if (password.length > 200) return { error: "Password is too long." };
  if (role === "doctor") {
    if (specialty.length < 2 || specialty.length > 60) return { error: "Please enter your specialty." };
    if (regNumber.length < 3 || regNumber.length > 40) return { error: "Please enter your medical registration number." };
  }
  const taken = { error: "An account with this email already exists. Please log in instead." };
  if (await one("SELECT 1 AS x FROM users WHERE email = ?", [email])) return taken;

  // Retry if two people sign up at the same instant and get the same new ID.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const user = await insertUser({
        id: await nextId(role), role, name, email, phone: phone || null,
        specialty: role === "doctor" ? specialty : null,
        regNumber: role === "doctor" ? regNumber : null,
        status: role === "doctor" ? "pending" : "active", // doctors wait for admin approval
        password,
      });
      return { user };
    } catch (err) {
      const msg = String(err?.message || "");
      if (/email/i.test(msg) && /unique|duplicate/i.test(msg)) return taken;
      if (!/unique|duplicate/i.test(msg) || attempt === 2) throw err;
    }
  }
}

// ---------- Log in ----------
// `login` is an email address or an account ID (e.g. PAT001).
export async function verifyUser(login, password, role) {
  const key = String(login || "").trim();
  const user = key.includes("@")
    ? await one("SELECT * FROM users WHERE email = ?", [key.toLowerCase()])
    : await one("SELECT * FROM users WHERE id = ?", [key.toUpperCase()]);
  if (!user || user.role !== role) return { error: "invalid" };
  const candidate = Buffer.from(hash(String(password), user.salt), "hex");
  if (!crypto.timingSafeEqual(candidate, Buffer.from(user.password_hash, "hex"))) return { error: "invalid" };
  if (user.status === "pending") return { error: "pending" };
  if (user.status === "rejected") return { error: "rejected" };
  return { user: publicUser(user) };
}

// ---------- Sessions ----------
export async function createSession(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  await db.run("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)",
    [sha256(token), userId, Date.now() + SESSION_DAYS * 86400_000]);
  return token;
}

export async function getSessionUser(token) {
  if (!token || typeof token !== "string") return null;
  const row = await one(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ? AND u.status = 'active'`,
    [sha256(token), Date.now()],
  );
  return publicUser(row);
}

export async function deleteSession(token) {
  if (token) await db.run("DELETE FROM sessions WHERE token_hash = ?", [sha256(token)]);
}

// ---------- Admin: doctor approval ----------
export async function listDoctors(status) {
  const rows = status
    ? await db.all("SELECT * FROM users WHERE role = 'doctor' AND status = ? ORDER BY created_at DESC", [status])
    : await db.all("SELECT * FROM users WHERE role = 'doctor' ORDER BY created_at DESC");
  return rows.map((u) => ({
    id: u.id, name: u.name, email: u.email, phone: u.phone, specialty: u.specialty,
    regNumber: u.reg_number, status: u.status, createdAt: u.created_at, reviewedAt: u.reviewed_at,
  }));
}

export async function setDoctorStatus(id, status) {
  const u = await getUser(id);
  if (!u || u.role !== "doctor") return false;
  await db.run("UPDATE users SET status = ?, reviewed_at = ? WHERE id = ?", [status, now(), id]);
  if (status !== "active") await db.run("DELETE FROM sessions WHERE user_id = ?", [id]); // log them out
  return true;
}

export async function countUsers() {
  const r = await one(`SELECT
      SUM(CASE WHEN role = 'patient' THEN 1 ELSE 0 END) AS patients,
      SUM(CASE WHEN role = 'doctor' AND status = 'active' THEN 1 ELSE 0 END) AS doctors,
      SUM(CASE WHEN role = 'doctor' AND status = 'pending' THEN 1 ELSE 0 END) AS pending
    FROM users`);
  return { patients: Number(r?.patients) || 0, doctors: Number(r?.doctors) || 0, pending: Number(r?.pending) || 0 };
}
