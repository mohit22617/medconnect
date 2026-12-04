import express from "express";
import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "socket.io";
import { GoogleGenAI, ApiError } from "@google/genai";
import {
  verifyUser, createAccount, publicUser, createSession, getSessionUser, deleteSession,
  listDoctors, setDoctorStatus, countUsers, DEMO_ACCOUNTS,
} from "./users.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Gemini: key comes from the GEMINI_API_KEY environment variable (or the .env file).
const GEMINI_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";
// How long the model "thinks" before replying: MINIMAL (fastest), LOW, MEDIUM, HIGH (slowest).
const GEMINI_THINKING = (process.env.GEMINI_THINKING || "LOW").toUpperCase();
// Backup models used when the main one is overloaded or not responding (comma-separated).
// Each model has its own quota, so the "lite" models keep working when the others run out.
const GEMINI_FALLBACKS = (process.env.GEMINI_FALLBACK_MODELS ??
  "gemini-3.6-flash,gemini-3.5-flash,gemini-3.5-flash-lite,gemini-3.1-flash-lite")
  .split(",").map((s) => s.trim()).filter(Boolean);
const GEMINI_MODELS = [...new Set([GEMINI_MODEL, ...GEMINI_FALLBACKS])];
// Give up on a model if it hasn't started replying within this many ms.
const FIRST_REPLY_TIMEOUT_MS = Number(process.env.GEMINI_FIRST_REPLY_TIMEOUT_MS) || 20000;
const gemini = GEMINI_KEY ? new GoogleGenAI({ apiKey: GEMINI_KEY }) : null;

// Local Ollama backup: used automatically for chat when Gemini is unconfigured or unavailable.
const OLLAMA_URL = (process.env.OLLAMA_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
const OLLAMA_MODEL = (process.env.OLLAMA_MODEL ?? "llama3.2").trim();

// Behind the Cloudflare tunnel or a hosting proxy: use the visitor's real IP (for the login attempt limit).
// TRUST_PROXY: "loopback" (default: Cloudflare tunnel on this computer) or "true" on hosts like Render.
const TRUST_PROXY = process.env.TRUST_PROXY || "loopback";
app.set("trust proxy", TRUST_PROXY === "true" ? true : /^d+$/.test(TRUST_PROXY) ? Number(TRUST_PROXY) : TRUST_PROXY);
app.use(express.json({ limit: "200kb" }));

// ---------- Dev mode: live reload (npm run dev) ----------
const DEV = process.argv.includes("--dev");
const reloadClients = new Set();
app.get("/dev-reload.js", (req, res) => {
  res.type("application/javascript");
  if (!DEV) return res.send("");
  // Reloads the page when public/ files change, or when the server restarts after a code change.
  res.send(`(() => {
    let wasDown = false;
    const es = new EventSource("/__dev/reload");
    es.onmessage = (e) => e.data === "reload" && location.reload();
    es.onerror = () => { wasDown = true; };
    es.onopen = () => { if (wasDown) location.reload(); };
  })();`);
});
if (DEV) {
  const fs = await import("node:fs");
  app.get("/__dev/reload", (req, res) => {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.flushHeaders();
    reloadClients.add(res);
    req.on("close", () => reloadClients.delete(res));
  });
  let timer;
  fs.watch(path.join(__dirname, "public"), { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => reloadClients.forEach((c) => c.write("data: reload\n\n")), 150);
  });
}
// Separate login and sign-up pages for patients and doctors (each page reads the role from the URL).
const page = (file) => (req, res) => res.sendFile(path.join(__dirname, "public", file));
app.get(["/patient", "/doctor"], page("login.html"));
app.get(["/patient/signup", "/doctor/signup"], page("signup.html"));
app.get("/admin", page("admin.html"));
app.use(express.static(path.join(__dirname, "public")));

// Lets async route handlers report errors (e.g. database down) as a 500 instead of hanging.
const safe = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((err) => {
  console.error(`${req.method} ${req.path} failed:`, err?.message || err);
  if (!res.headersSent) res.status(500).json({ error: "Something went wrong. Please try again." });
});

// Health check for the hosting platform.
app.get("/healthz", (req, res) => res.send("ok"));

// Tells the login page whether to show the demo accounts (only on your own computer).
app.get("/api/config", (req, res) => res.json({ demoAccounts: DEMO_ACCOUNTS }));

// ---------- Auth (accounts and sessions live in the SQLite database, see users.js) ----------
// Simple per-IP limit for login/sign-up attempts, to slow down password guessing.
const attempts = new Map(); // ip -> { count, resetAt }
function tooManyAttempts(req, max = 20, windowMs = 10 * 60_000) {
  const now = Date.now();
  const a = attempts.get(req.ip);
  if (!a || a.resetAt < now) { attempts.set(req.ip, { count: 1, resetAt: now + windowMs }); return false; }
  return ++a.count > max;
}

app.post("/api/login", safe(async (req, res) => {
  if (tooManyAttempts(req)) return res.status(429).json({ error: "Too many attempts. Please wait a few minutes and try again." });
  const { id, password, role } = req.body || {};
  if (!["doctor", "patient", "admin"].includes(role)) return res.status(400).json({ error: "Invalid role" });
  const { user, error } = await verifyUser(id, password, role);
  if (error === "pending") {
    return res.status(403).json({ error: "Your doctor account is waiting for approval. You can log in once an administrator approves it." });
  }
  if (error === "rejected") {
    return res.status(403).json({ error: "Your doctor account was not approved. Please contact the clinic administrator." });
  }
  if (!user) return res.status(401).json({ error: "Invalid email/ID or password" });
  res.json({ token: await createSession(user.id), user });
}));

app.post("/api/signup", safe(async (req, res) => {
  if (tooManyAttempts(req)) return res.status(429).json({ error: "Too many attempts. Please wait a few minutes and try again." });
  const { user, error } = await createAccount(req.body || {});
  if (error) return res.status(400).json({ error });
  if (user.status === "pending") {
    return res.json({ pending: true, id: user.id }); // doctors wait for approval
  }
  res.json({ token: await createSession(user.id), user: publicUser(user) });
}));

app.post("/api/logout", safe(async (req, res) => {
  await deleteSession(bearer(req));
  res.json({ ok: true });
}));

function bearer(req) {
  return (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
}

const requireAuth = safe(async (req, res, next) => {
  const user = await getSessionUser(bearer(req));
  if (!user || user.role === "admin") return res.status(401).json({ error: "Not logged in" });
  req.user = user;
  next();
});

const requireAdmin = safe(async (req, res, next) => {
  const user = await getSessionUser(bearer(req));
  if (!user || user.role !== "admin") return res.status(401).json({ error: "Admin login required" });
  req.user = user;
  next();
});

app.get("/api/me", requireAuth, (req, res) => res.json({ user: req.user }));

// ---------- Admin: approve or reject doctors ----------
app.get("/api/admin/doctors", requireAdmin, safe(async (req, res) => {
  const status = ["pending", "active", "rejected"].includes(req.query.status) ? req.query.status : null;
  res.json({ doctors: await listDoctors(status), counts: await countUsers() });
}));

app.post("/api/admin/doctors/:id/:action", requireAdmin, safe(async (req, res) => {
  const status = { approve: "active", reject: "rejected" }[req.params.action];
  if (!status) return res.status(400).json({ error: "Unknown action" });
  if (!(await setDoctorStatus(req.params.id, status))) return res.status(404).json({ error: "Doctor not found" });
  if (status !== "active") kickUser(req.params.id); // a rejected doctor is logged out everywhere
  res.json({ ok: true });
}));

// ---------- AI chatbot (streams text back) ----------
function systemPrompt(user) {
  const base =
    "You are MedConnect Assistant, a friendly AI health assistant inside a telemedicine app " +
    "where patients and doctors meet over video calls. Keep answers clear, concise and well structured.";
  if (user.role === "patient") {
    return (
      base +
      ` You are talking with a patient named ${user.name}. Help them describe symptoms, understand general ` +
      "health information, and prepare questions for their doctor. You are not a doctor: do not give a " +
      "diagnosis or prescribe medication doses. Encourage them to discuss specifics with their doctor on the " +
      "video call. If they describe emergency signs (chest pain, trouble breathing, stroke symptoms, severe " +
      "bleeding, suicidal thoughts), tell them to contact local emergency services immediately."
    );
  }
  return (
    base +
    ` You are talking with ${user.name}, a ${user.specialty || "doctor"}. Support them with clinical reference ` +
    "information, differential considerations, drafting consultation notes and patient-friendly explanations. " +
    "Be precise and note when guidance should be checked against current clinical guidelines."
  );
}

app.post("/api/chat", requireAuth, async (req, res) => {
  const history = Array.isArray(req.body?.messages) ? req.body.messages : [];
  const messages = history
    .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .slice(-30)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 8000) }));
  if (!messages.length || messages[0].role !== "user") {
    return res.status(400).json({ error: "Conversation must start with a user message" });
  }

  // Gemini uses "model" for the assistant role and { parts: [{ text }] } for content.
  const contents = messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));
  await streamGemini(res, {
    contents,
    systemInstruction: systemPrompt(req.user),
    label: "Chat",
    ollamaMessages: messages,
  });
});

// ---------- Call summary: the patient's browser uploads the call audio when a call ends ----------
function callSummaryPrompt(user, doctorName) {
  return (
    `You are MedConnect Assistant. You are given the audio recording of a video consultation between ` +
    `${user.name} (the patient) and ${doctorName || "their doctor"}. Write directly to ${user.name}, in the ` +
    "language the consultation was mainly held in, using short headings and bullet points:\n" +
    "1. **Summary of your consultation**: the main concerns and what the doctor found or said.\n" +
    "2. **What your doctor advised**: medicines, tests, lifestyle changes and instructions exactly as the " +
    "doctor stated them. Never add, change or guess doses or medicines the doctor did not mention.\n" +
    "3. **Suggestions for you**: practical, general self-care tips and reminders consistent with the doctor's advice.\n" +
    "4. **Questions to follow up on**: anything left unclear or unanswered.\n" +
    "5. **When to get help urgently**: warning signs relevant to what was discussed.\n" +
    "Only use what is actually said in the recording; if something is unclear, say so rather than guessing. " +
    "If the recording has no real consultation (silence, only greetings, or too short), say that briefly and " +
    "offer to help with questions instead. You are not a doctor: do not give a new diagnosis."
  );
}

const AUDIO_TYPES = ["audio/webm", "audio/ogg", "audio/mp4", "audio/mpeg", "audio/wav", "audio/aac", "video/webm", "video/mp4"];

app.post(
  "/api/call-summary",
  requireAuth,
  express.raw({ type: AUDIO_TYPES, limit: "25mb" }),
  async (req, res) => {
    if (req.user.role !== "patient") return res.status(403).json({ error: "Call summaries are for patients" });
    const mimeType = (req.headers["content-type"] || "").split(";")[0].trim().replace(/^video\//, "audio/");
    if (!Buffer.isBuffer(req.body) || req.body.length < 2000 || !AUDIO_TYPES.includes(mimeType)) {
      return res.status(400).json({ error: "No call audio received" });
    }
    const doctorName = String(req.query.doctor || "").slice(0, 80);
    const minutes = Math.max(1, Math.round(Number(req.query.seconds) / 60) || 1);

    const contents = [{
      role: "user",
      parts: [
        { inlineData: { mimeType, data: req.body.toString("base64") } },
        { text: `This is my ${minutes}-minute consultation with ${doctorName || "my doctor"}. Please summarize it and give me suggestions.` },
      ],
    }];
    await streamGemini(res, {
      contents,
      systemInstruction: callSummaryPrompt(req.user, doctorName),
      label: "Call summary",
      firstReplyTimeoutMs: Math.max(FIRST_REPLY_TIMEOUT_MS, 60000), // listening to audio takes longer
    });
  },
);

// Streams a Gemini reply to `res` as plain text. Tries the main model first; if Google reports it
// overloaded, rate-limited, or it stalls before sending anything, quietly switches to the next model,
// and falls back to local Ollama (when `ollamaMessages` is provided) if Gemini cannot reply.
async function streamGemini(res, { contents, systemInstruction, label, firstReplyTimeoutMs = FIRST_REPLY_TIMEOUT_MS, ollamaMessages = null }) {
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");

  let clientGone = false;
  res.on("close", () => { clientGone = true; });

  let wrote = false;
  let lastErr = null;
  if (gemini) {
    // Skip models that recently ran out of quota (unless every model has).
    const ready = GEMINI_MODELS.filter((m) => !(modelCooldownUntil.get(m) > Date.now()));
    for (const model of ready.length ? ready : GEMINI_MODELS) {
      if (clientGone) return;
      const abort = new AbortController();
      const onClose = () => abort.abort();
      res.on("close", onClose);
      let stalled = false;
      const stallTimer = setTimeout(() => { stalled = true; abort.abort(); }, firstReplyTimeoutMs);
      try {
        const stream = await gemini.models.generateContentStream({
          model,
          contents,
          config: {
            systemInstruction,
            maxOutputTokens: 4096,
            thinkingConfig: { thinkingLevel: GEMINI_THINKING },
            abortSignal: abort.signal,
          },
        });
        let blocked = false;
        for await (const chunk of stream) {
          if (chunk.text) {
            if (!wrote) clearTimeout(stallTimer);
            res.write(chunk.text);
            wrote = true;
          }
          const reason = chunk.candidates?.[0]?.finishReason;
          if (chunk.promptFeedback?.blockReason || reason === "SAFETY" || reason === "PROHIBITED_CONTENT") blocked = true;
        }
        clearTimeout(stallTimer);
        if (blocked || !wrote) {
          res.write("\n\nSorry, I can't help with that request. Please discuss it with your doctor.");
        }
        return res.end();
      } catch (err) {
        clearTimeout(stallTimer);
        if (clientGone) return; // user left the page mid-reply
        lastErr = stalled ? Object.assign(new Error(`no reply within ${firstReplyTimeoutMs / 1000}s`), { status: 504 }) : err;
        console.error(`${label} error (${model}):`, lastErr?.status, String(lastErr?.message).slice(0, 200));
        // Once part of a reply has been shown we can't switch models without repeating text.
        if (lastErr?.status === 429) coolDown(model, lastErr);
        if (wrote || !isRetryable(lastErr)) break;
      } finally {
        res.off("close", onClose);
      }
    }
  }

  if (!wrote && !clientGone && ollamaMessages && OLLAMA_MODEL) {
    console.warn(`${label}: falling back to local Ollama (${OLLAMA_MODEL})`);
    const handled = await streamOllama(res, {
      messages: ollamaMessages,
      systemInstruction,
      label,
      firstReplyTimeoutMs,
    });
    if (handled) return;
  }

  if (!gemini) {
    if (!res.headersSent) res.status(500);
    return res.end("[AI assistant is not configured: add GEMINI_API_KEY to the .env file (or run Ollama locally) and restart.]");
  }

  const status = lastErr?.status || 0;
  const msg =
    status === 400 && /api key/i.test(lastErr.message) || status === 401 || status === 403
      ? "AI assistant is not configured (missing or invalid GEMINI_API_KEY)."
      : status === 404
        ? `Gemini model "${GEMINI_MODEL}" was not found. Set GEMINI_MODEL in .env to a model your key can use.`
        : status === 429
          ? "AI assistant is busy right now (rate limit or quota reached). Please try again in a moment."
          : wrote
            ? "The reply was cut off. Please ask again."
            : "AI assistant is temporarily unavailable. Please try again in a moment.";
  if (!res.headersSent) res.status(500);
  res.end(`\n\n[${msg}]`);
}

// Streams a chat reply from a local Ollama server as plain text.
// Returns true if the response was handled (completed or cut off mid-stream), false if it failed before writing.
async function streamOllama(res, { messages, systemInstruction, label, firstReplyTimeoutMs = FIRST_REPLY_TIMEOUT_MS }) {
  const abort = new AbortController();
  let clientGone = false;
  const onClose = () => {
    clientGone = true;
    abort.abort();
  };
  res.on("close", onClose);

  let stalled = false;
  const stallTimer = setTimeout(() => { stalled = true; abort.abort(); }, firstReplyTimeoutMs);
  let wrote = false;

  try {
    const response = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        messages: [
          ...(systemInstruction ? [{ role: "system", content: systemInstruction }] : []),
          ...messages,
        ],
        stream: true,
      }),
      signal: abort.signal,
    });

    if (!response.ok || !response.body) {
      const errText = await response.text().catch(() => "");
      throw new Error(`HTTP ${response.status}${errText ? `: ${errText.slice(0, 150)}` : ""}`);
    }

    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let newlineIdx;
      while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        if (!line) continue;
        const data = JSON.parse(line);
        if (data.error) throw new Error(data.error);
        if (data.message?.content) {
          if (!wrote) clearTimeout(stallTimer);
          res.write(data.message.content);
          wrote = true;
        }
      }
    }
    const tail = buffer.trim();
    if (tail) {
      const data = JSON.parse(tail);
      if (data.error) throw new Error(data.error);
      if (data.message?.content) {
        if (!wrote) clearTimeout(stallTimer);
        res.write(data.message.content);
        wrote = true;
      }
    }

    clearTimeout(stallTimer);
    if (!wrote) {
      res.write("\n\nSorry, I can't help with that request. Please discuss it with your doctor.");
    }
    res.end();
    return true;
  } catch (err) {
    clearTimeout(stallTimer);
    if (clientGone) return true;
    const reason = stalled ? `no reply within ${firstReplyTimeoutMs / 1000}s` : String(err?.message || err).slice(0, 200);
    console.error(`${label} Ollama backup error (${OLLAMA_MODEL}):`, reason);
    if (wrote) {
      res.end("\n\n[The reply was cut off. Please ask again.]");
      return true;
    }
    return false;
  } finally {
    res.off("close", onClose);
  }
}

// Models that hit their quota (429) are skipped until Google says to retry (capped at 1 hour),
// so each message doesn't waste time on models that will refuse it.
const modelCooldownUntil = new Map();
function coolDown(model, err) {
  const m = String(err?.message || "").match(/retry in (?:(d+)h)?(?:(d+)m)?(?:([d.]+)s)?/);
  const secs = m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 60;
  modelCooldownUntil.set(model, Date.now() + Math.min(Math.max(secs, 30), 3600) * 1000);
  console.warn(`${model} is out of quota; skipping it for ${Math.round(Math.min(Math.max(secs, 30), 3600) / 60)} min`);
}

// Overloaded (503), rate-limited (429), server error (5xx), stalled, model missing (404) or network failure: try the next model.
function isRetryable(err) {
  const status = err instanceof ApiError || err?.status ? err.status : 0;
  // 400 "User location is not supported" / FAILED_PRECONDITION: Google blocks some models or tiers
  // from the server's region; another model may still work.
  const regionBlocked = status === 400 && /location is not supported|FAILED_PRECONDITION/i.test(String(err?.message));
  return !status || status === 404 || status === 429 || status >= 500 || regionBlocked;
}

// ---------- Video call signaling (Socket.IO + WebRTC) ----------
const online = new Map(); // userId -> { user, socketId, busy }

// Disconnects a user who was just logged out by an admin (e.g. a rejected doctor).
function kickUser(userId) {
  const entry = online.get(userId);
  if (entry) io.sockets.sockets.get(entry.socketId)?.disconnect(true);
}

function broadcastPresence() {
  const list = [...online.values()].map((o) => ({ ...o.user, busy: o.busy }));
  io.emit("presence", list);
}

io.use(async (socket, next) => {
  const user = await getSessionUser(socket.handshake.auth?.token).catch(() => null);
  if (!user || user.role === "admin") return next(new Error("unauthorized"));
  socket.user = user;
  next();
});

io.on("connection", (socket) => {
  const me = socket.user;
  // One active connection per user: drop older tab.
  const prev = online.get(me.id);
  if (prev && prev.socketId !== socket.id) io.sockets.sockets.get(prev.socketId)?.disconnect(true);
  online.set(me.id, { user: me, socketId: socket.id, busy: false });
  broadcastPresence();

  const peerSocket = (userId) => {
    const entry = online.get(userId);
    return entry ? io.sockets.sockets.get(entry.socketId) : null;
  };
  const setBusy = (id, busy) => {
    const e = online.get(id);
    if (e) e.busy = busy;
  };

  // Caller -> callee: ring
  socket.on("call:request", ({ to }) => {
    const target = online.get(to);
    if (!target) return socket.emit("call:error", "That user is offline.");
    if (target.user.role === me.role) return socket.emit("call:error", "Calls are only between a doctor and a patient.");
    if (target.busy) return socket.emit("call:error", `${target.user.name} is in another call.`);
    peerSocket(to).emit("call:incoming", { from: me });
  });

  socket.on("call:accept", ({ to }) => {
    setBusy(me.id, true);
    setBusy(to, true);
    peerSocket(to)?.emit("call:accepted", { from: me });
    broadcastPresence();
  });

  socket.on("call:decline", ({ to }) => peerSocket(to)?.emit("call:declined", { from: me }));

  // WebRTC relay: offer / answer / ICE candidates
  socket.on("signal", ({ to, data }) => peerSocket(to)?.emit("signal", { from: me.id, data }));

  socket.on("call:end", ({ to }) => {
    setBusy(me.id, false);
    setBusy(to, false);
    peerSocket(to)?.emit("call:ended", { from: me });
    broadcastPresence();
  });

  socket.on("disconnect", () => {
    const entry = online.get(me.id);
    if (entry?.socketId === socket.id) {
      online.delete(me.id);
      io.emit("peer:left", { id: me.id });
      broadcastPresence();
    }
  });
});

server.listen(PORT, () => {
  console.log(`MedConnect running at http://localhost:${PORT}`);
  console.log(gemini ? `AI chatbot: Gemini (${GEMINI_MODEL})` : "Note: GEMINI_API_KEY not set - add it to .env for Gemini (video calls work without it).");
  if (OLLAMA_MODEL) console.log(`Ollama backup: ${OLLAMA_MODEL} (${OLLAMA_URL})`);
});
