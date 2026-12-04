// Which login this tab uses (?as=doctor or ?as=patient). Each role keeps its own saved login,
// so a doctor and a patient can be logged in at the same time in different tabs.
const pageRole = new URLSearchParams(location.search).get("as") === "doctor" ? "doctor" : "patient";
const tokenKey = `mc_token_${pageRole}`;
const token = localStorage.getItem(tokenKey);
if (!token) location.replace(`/${pageRole}`);

const $ = (id) => document.getElementById(id);
let me = null;
let socket = null;

// ---------------- Session ----------------
async function init() {
  const res = await fetch("/api/me", { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return logout();
  me = (await res.json()).user;

  $("meName").textContent = me.name + (me.specialty ? ` · ${me.specialty}` : "");
  $("meBadge").textContent = me.role;
  $("meBadge").className = `badge ${me.role}`;
  $("peopleTitle").textContent = me.role === "doctor" ? "Online patients" : "Online doctors";
  setupCallNotes();
  addChat("assistant", me.role === "doctor"
    ? `Hello ${me.name}. I can help with clinical references, differentials, and drafting consultation notes.`
    : `Hi ${me.name}! I'm your AI health assistant. Tell me how you're feeling, and I can help you prepare for your video consultation.`);

  connectSocket();
}

async function logout() {
  if (callPeer) endCall();
  try { await fetch("/api/logout", { method: "POST", headers: { Authorization: `Bearer ${token}` } }); } catch {}
  localStorage.removeItem(tokenKey);
  location.href = `/${pageRole}`;
}
$("logoutBtn").onclick = logout;

function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.style.display = "block";
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.style.display = "none"), 3500);
}

// ---------------- Presence ----------------
function renderPeople(list) {
  const others = list.filter((u) => u.role !== me.role);
  const ul = $("people");
  ul.innerHTML = "";
  if (!others.length) {
    ul.innerHTML = `<div class="empty">No ${me.role === "doctor" ? "patients" : "doctors"} online right now.</div>`;
    return;
  }
  for (const u of others) {
    const li = document.createElement("li");
    const info = document.createElement("div");
    info.innerHTML = `<div class="name"><span class="dot ${u.busy ? "busy" : ""}"></span></div><div class="meta"></div>`;
    info.querySelector(".name").append(u.name);
    info.querySelector(".meta").textContent = `${u.id}${u.specialty ? " · " + u.specialty : ""}${u.busy ? " · in a call" : ""}`;
    const btn = document.createElement("button");
    btn.textContent = "📹 Call";
    btn.disabled = u.busy || !!callPeer;
    btn.onclick = () => startCall(u);
    li.append(info, btn);
    ul.append(li);
  }
}

// ---------------- Video call (WebRTC) ----------------
const ICE = { iceServers: [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }] };
let pc = null;
let localStream = null;
let callPeer = null;        // { id, name }
let pendingCandidates = [];
let incomingFrom = null;

function connectSocket() {
  socket = io({ auth: { token } });
  socket.on("connect_error", () => toast("Connection lost. Please log in again."));
  socket.on("presence", renderPeople);
  socket.on("call:error", (msg) => { $("outgoingModal").classList.remove("show"); resetCall(); toast(msg); });

  socket.on("call:incoming", ({ from }) => {
    if (callPeer) return socket.emit("call:decline", { to: from.id });
    incomingFrom = from;
    $("incomingText").textContent = `${from.name} (${from.role}) is calling…`;
    $("incomingModal").classList.add("show");
  });

  socket.on("call:accepted", async ({ from }) => {
    $("outgoingModal").classList.remove("show");
    setStatus(`In call with ${from.name}`);
    createPeerConnection();
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    socket.emit("signal", { to: from.id, data: { sdp: pc.localDescription } });
  });

  socket.on("call:declined", ({ from }) => {
    $("outgoingModal").classList.remove("show");
    resetCall();
    toast(`${from.name} declined the call.`);
  });

  socket.on("call:ended", ({ from }) => {
    if (incomingFrom?.id === from.id) { $("incomingModal").classList.remove("show"); incomingFrom = null; }
    if (callPeer?.id === from.id) { resetCall(); toast(`${from.name} ended the call.`); }
  });

  socket.on("peer:left", ({ id }) => {
    if (incomingFrom?.id === id) { $("incomingModal").classList.remove("show"); incomingFrom = null; }
    if (callPeer?.id === id) { endCall(); toast("The other person disconnected."); }
  });

  socket.on("signal", async ({ from, data }) => {
    if (!callPeer || from !== callPeer.id) return;
    if (typeof data.notes === "boolean") return showNotesBadge(data.notes && "recording");
    if (typeof data.notesRequest === "boolean") return onRecordingRequest(from, data.notesRequest);
    if (typeof data.notesConsent === "boolean") return onRecordingConsent(data.notesConsent);
    if (data.sdp) {
      if (!pc) createPeerConnection();
      await pc.setRemoteDescription(data.sdp);
      for (const c of pendingCandidates) await pc.addIceCandidate(c).catch(() => {});
      pendingCandidates = [];
      if (data.sdp.type === "offer") {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        socket.emit("signal", { to: from, data: { sdp: pc.localDescription } });
      }
    } else if (data.candidate) {
      if (pc?.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
      else pendingCandidates.push(data.candidate);
    }
  });
}

async function getMedia() {
  if (localStream) return localStream;
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
  } catch {
    toast("Camera/mic unavailable — joining with audio only if possible.");
    localStream = await navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => new MediaStream());
  }
  $("localVideo").srcObject = localStream;
  return localStream;
}

function createPeerConnection() {
  pc = new RTCPeerConnection(ICE);
  localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
  pc.onicecandidate = (e) => e.candidate && socket.emit("signal", { to: callPeer.id, data: { candidate: e.candidate } });
  pc.ontrack = (e) => {
    $("remoteVideo").srcObject = e.streams[0];
    $("placeholder").style.display = "none";
    if (e.track.kind === "audio") { remoteStream = e.streams[0]; requestRecordingConsent(); }
  };
  pc.onconnectionstatechange = () => {
    if (pc?.connectionState === "failed") { toast("Connection failed."); endCall(); }
  };
}

async function startCall(user) {
  callPeer = { id: user.id, name: user.name };
  try { await getMedia(); } catch { resetCall(); return toast("Could not access camera/microphone."); }
  $("outgoingText").textContent = `Calling ${user.name}…`;
  $("outgoingModal").classList.add("show");
  setStatus(`Calling ${user.name}…`);
  socket.emit("call:request", { to: user.id });
}

$("cancelCallBtn").onclick = () => { $("outgoingModal").classList.remove("show"); endCall(); };

$("acceptBtn").onclick = async () => {
  $("incomingModal").classList.remove("show");
  const from = incomingFrom;
  incomingFrom = null;
  callPeer = { id: from.id, name: from.name };
  try { await getMedia(); } catch {}
  setStatus(`In call with ${from.name}`);
  socket.emit("call:accept", { to: from.id });
};

$("declineBtn").onclick = () => {
  $("incomingModal").classList.remove("show");
  if (incomingFrom) socket.emit("call:decline", { to: incomingFrom.id });
  incomingFrom = null;
};

function endCall() {
  // Always tell the server so both users are marked free again.
  if (callPeer) socket?.emit("call:end", { to: callPeer.id });
  resetCall();
}

function resetCall() {
  finishCallNotes(callPeer?.name); // must run before the media tracks are stopped
  remoteStream = null;
  resetCallNotesState();
  pc?.close();
  pc = null;
  pendingCandidates = [];
  callPeer = null;
  localStream?.getTracks().forEach((t) => t.stop());
  localStream = null;
  $("localVideo").srcObject = null;
  $("remoteVideo").srcObject = null;
  $("placeholder").style.display = "";
  setStatus("Not in a call");
  $("micBtn").textContent = "🎙️ Mute";
  $("camBtn").textContent = "📷 Camera off";
}

function setStatus(text) {
  $("callStatus").textContent = text;
  const inCall = !!callPeer;
  ["micBtn", "camBtn", "hangupBtn"].forEach((id) => ($(id).disabled = !inCall));
  document.querySelectorAll("#people button").forEach((b) => (b.disabled = inCall));
}

$("hangupBtn").onclick = () => endCall();
$("micBtn").onclick = () => {
  const t = localStream?.getAudioTracks()[0];
  if (!t) return;
  t.enabled = !t.enabled;
  $("micBtn").textContent = t.enabled ? "🎙️ Mute" : "🔇 Unmute";
};
$("camBtn").onclick = () => {
  const t = localStream?.getVideoTracks()[0];
  if (!t) return;
  t.enabled = !t.enabled;
  $("camBtn").textContent = t.enabled ? "📷 Camera off" : "📷 Camera on";
};
window.addEventListener("beforeunload", () => callPeer && socket?.emit("call:end", { to: callPeer.id }));

// ---------------- AI chatbot ----------------
const history = []; // [{role, content}] sent to the server each turn

function addChat(role, text) {
  const div = document.createElement("div");
  div.className = `msg ${role}`;
  div.textContent = text;
  $("chatLog").append(div);
  $("chatLog").scrollTop = $("chatLog").scrollHeight;
  return div;
}

$("chatInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("chatForm").requestSubmit(); }
});

let chatQueue = Promise.resolve();
let chatJobs = 0;
// Runs one AI reply at a time (typed questions and call summaries share the chat history).
function queueChat(job) {
  chatJobs++;
  $("sendBtn").disabled = true;
  chatQueue = chatQueue.then(job).catch(() => {}).finally(() => {
    if (--chatJobs === 0) $("sendBtn").disabled = false;
  });
  return chatQueue;
}

// Minimal, safe Markdown for AI replies: escapes HTML first, then headings, bold, italics and bullets.
function renderMarkdown(text) {
  const esc = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return esc.split("\n").map((line) => {
    const l = line
      .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
      .replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, "$1<i>$2</i>");
    if (/^\s*#{1,6}\s+/.test(l)) return `<span class="md-h">${l.replace(/^\s*#{1,6}\s+/, "")}</span>`;
    if (/^\s*---+\s*$/.test(l)) return "<hr>";
    return l.replace(/^(\s*)[*-]\s+/, "$1• ");
  }).join("\n");
}

// Streams a plain-text reply from the server into a chat bubble; returns the full text.
async function streamReply(fetchPromise, bubble, waitingText = "…") {
  let reply = "";
  bubble.textContent = waitingText;
  try {
    const res = await fetchPromise;
    if (res.status === 401) { logout(); return ""; }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      reply += decoder.decode(value, { stream: true });
      bubble.innerHTML = renderMarkdown(reply);
      $("chatLog").scrollTop = $("chatLog").scrollHeight;
    }
  } catch {
    reply = reply || "[Network error — please try again.]";
    bubble.textContent = reply;
  }
  return reply;
}

$("chatForm").onsubmit = (e) => {
  e.preventDefault();
  const text = $("chatInput").value.trim();
  if (!text || chatJobs) return;
  $("chatInput").value = "";
  addChat("user", text);
  queueChat(async () => {
    history.push({ role: "user", content: text });
    const reply = await streamReply(fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ messages: history }),
    }), addChat("assistant", "…"));
    history.push({ role: "assistant", content: reply || "(no response)" });
    $("chatInput").focus();
  });
};

// ---------------- Call notes: AI summary of the consultation for the patient ----------------
// The patient's browser records both voices during the call. When the call ends (whoever hangs up,
// or if the connection drops), the audio is sent to the server, Gemini summarizes it, and the summary
// appears in the AI chat so the patient can ask follow-up questions. Nothing is stored on the server.
//
// Consent: recording only starts after BOTH people agree in a popup. The patient is asked first, then
// the doctor. Either one can stop it at any time (the patient with "AI summary", the doctor with
// "Stop recording"); a stopped recording is thrown away.
const MIN_SUMMARY_SECONDS = 10;
let remoteStream = null;
let notes = null; // { recorder, ctx, chunks, startedAt, mimeType }
let notesWanted = localStorage.getItem("mc_call_notes") !== "off"; // patient's default for new calls
let consentStage = "idle"; // patient side, per call: idle | askPatient | waitDoctor | granted | declined

function setupCallNotes() {
  if (me.role === "doctor") {
    // Doctors get a "Stop recording" button while a patient is recording.
    $("notesBtn").onclick = () => {
      if (!callPeer) return;
      socket.emit("signal", { to: callPeer.id, data: { notesConsent: false } });
      showNotesBadge(false);
      toast("Recording stopped. The patient will not get an AI summary of this call.");
    };
    return;
  }
  if (!window.MediaRecorder) return;
  $("notesBtn").hidden = false;
  renderNotesBtn();
  $("notesBtn").onclick = () => {
    notesWanted = !notesWanted;
    localStorage.setItem("mc_call_notes", notesWanted ? "on" : "off");
    renderNotesBtn();
    if (notesWanted) {
      consentStage = "idle";
      requestRecordingConsent();
    } else {
      cancelRecording();
      toast("AI call summary turned off. This call is not being recorded.");
    }
  };
}

function renderNotesBtn() {
  if (me.role === "doctor") return;
  $("notesBtn").textContent = notesWanted ? "📝 AI summary: On" : "📝 AI summary: Off";
  $("notesBtn").classList.toggle("on", notesWanted);
}

// state: "recording", "waiting" or false
function showNotesBadge(state) {
  const badge = $("notesBadge");
  badge.hidden = !state;
  badge.classList.toggle("waiting", state === "waiting");
  if (state === "waiting") badge.textContent = `Waiting for ${callPeer?.name || "the doctor"} to allow recording…`;
  else badge.textContent = me.role === "patient" ? "● Recording for your AI summary" : "● Patient is recording this call for an AI summary";
  if (me.role === "doctor") {
    $("notesBtn").hidden = state !== "recording";
    $("notesBtn").textContent = "⏹ Stop recording";
  }
}

// ----- Consent popup (shared by patient and doctor) -----
let consentResolve = null;
function askConsent({ title, text, yes, no }) {
  closeConsent();
  $("consentTitle").textContent = title;
  $("consentText").textContent = text;
  $("consentYes").textContent = yes;
  $("consentNo").textContent = no;
  $("consentModal").classList.add("show");
  return new Promise((resolve) => { consentResolve = resolve; });
}
function closeConsent(answer = null) {
  $("consentModal").classList.remove("show");
  const resolve = consentResolve;
  consentResolve = null;
  resolve?.(answer);
}
$("consentYes").onclick = () => closeConsent(true);
$("consentNo").onclick = () => closeConsent(false);

// Patient: step 1, ask the patient; step 2, ask the doctor.
async function requestRecordingConsent() {
  if (me.role !== "patient" || !notesWanted || !callPeer || !remoteStream || !window.MediaRecorder) return;
  if (consentStage !== "idle") return;
  consentStage = "askPatient";
  const peer = callPeer;
  const yes = await askConsent({
    title: "Record this consultation?",
    text: `To give you an AI summary and suggestions after the call, MedConnect can record the audio of this call ` +
      `(your voice and ${peer.name}'s). The recording is sent to Google Gemini to write the summary and is not stored ` +
      `by MedConnect. ${peer.name} will also be asked to agree. You can stop it at any time.`,
    yes: "Yes, record",
    no: "Don't record",
  });
  if (yes === null || callPeer?.id !== peer.id) return; // call ended while asking
  if (!yes) {
    consentStage = "declined";
    notesWanted = false; // just for this call; the saved default is unchanged
    renderNotesBtn();
    toast("This call will not be recorded. Turn on 📝 AI summary if you change your mind.");
    return;
  }
  consentStage = "waitDoctor";
  showNotesBadge("waiting");
  socket.emit("signal", { to: peer.id, data: { notesRequest: true } });
}

// Doctor: the patient asks to record.
async function onRecordingRequest(from, wanted) {
  if (!wanted) return closeConsent(); // patient cancelled the request
  const yes = await askConsent({
    title: "Allow recording?",
    text: `${callPeer?.name || "The patient"} would like to record this call to get an AI summary and suggestions ` +
      `afterwards. The audio of both of you is sent to Google Gemini to write the summary and is not stored by ` +
      `MedConnect. You can stop the recording at any time.`,
    yes: "Allow",
    no: "Don't allow",
  });
  if (yes === null || callPeer?.id !== from) return;
  socket.emit("signal", { to: from, data: { notesConsent: yes } });
}

// Patient: the doctor answered, or stopped the recording.
function onRecordingConsent(allowed) {
  if (allowed && consentStage === "waitDoctor") {
    consentStage = "granted";
    return startCallNotes();
  }
  if (!allowed && (consentStage === "waitDoctor" || consentStage === "granted")) {
    const wasRecording = !!notes;
    discardCallNotes();
    consentStage = "declined";
    notesWanted = false;
    renderNotesBtn();
    showNotesBadge(false);
    toast(wasRecording
      ? `${callPeer?.name || "The doctor"} stopped the recording. No AI summary will be made for this call.`
      : `${callPeer?.name || "The doctor"} did not allow recording. No AI summary will be made for this call.`);
  }
}

// Patient turned the summary off: stop recording, or withdraw a pending request.
function cancelRecording() {
  if (consentStage === "waitDoctor" && callPeer) socket.emit("signal", { to: callPeer.id, data: { notesRequest: false } });
  if (notes && callPeer) socket.emit("signal", { to: callPeer.id, data: { notes: false } });
  discardCallNotes();
  closeConsent();
  if (callPeer) consentStage = "declined";
  showNotesBadge(false);
}

function resetCallNotesState() {
  closeConsent();
  consentStage = "idle";
  notesWanted = localStorage.getItem("mc_call_notes") !== "off";
  renderNotesBtn();
  showNotesBadge(false);
}

function pickAudioType() {
  return ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"]
    .find((t) => MediaRecorder.isTypeSupported(t)) || "";
}

function startCallNotes() {
  if (me.role !== "patient" || consentStage !== "granted" || notes || !callPeer || !remoteStream || !window.MediaRecorder) return;
  try {
    // Mix my microphone and the doctor's audio into one recording.
    const ctx = new AudioContext();
    ctx.resume().catch(() => {});
    const mix = ctx.createMediaStreamDestination();
    for (const stream of [localStream, remoteStream]) {
      if (stream?.getAudioTracks().length) ctx.createMediaStreamSource(stream).connect(mix);
    }
    const mimeType = pickAudioType();
    const recorder = new MediaRecorder(mix.stream, { ...(mimeType && { mimeType }), audioBitsPerSecond: 32000 });
    const chunks = [];
    recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    recorder.start(1000);
    notes = { recorder, ctx, chunks, startedAt: Date.now(), mimeType: recorder.mimeType || mimeType };
    showNotesBadge("recording");
    socket.emit("signal", { to: callPeer.id, data: { notes: true } });
  } catch (err) {
    console.warn("Call recording unavailable:", err);
    notes = null;
    showNotesBadge(false);
    toast("Recording isn't available in this browser, so no AI summary can be made.");
  }
}

// Stops recording and throws the audio away.
function discardCallNotes() {
  if (!notes) return;
  const n = notes;
  notes = null;
  n.recorder.onstop = () => n.ctx.close();
  if (n.recorder.state !== "inactive") n.recorder.stop();
}

// Stops recording and sends the audio for a summary.
function finishCallNotes(doctorName) {
  if (!notes) return;
  const n = notes;
  notes = null;
  const seconds = Math.round((Date.now() - n.startedAt) / 1000);
  n.recorder.onstop = () => {
    n.ctx.close();
    const blob = new Blob(n.chunks, { type: n.mimeType || "audio/webm" });
    if (seconds < MIN_SUMMARY_SECONDS || blob.size < 2000) return;
    summarizeCall(blob, doctorName, seconds);
  };
  if (n.recorder.state !== "inactive") n.recorder.stop();
}

function summarizeCall(blob, doctorName = "your doctor", seconds) {
  const mins = Math.max(1, Math.round(seconds / 60));
  const note = addChat("note", `📞 Your call with ${doctorName} ended (${mins} min). Preparing your consultation summary…`);
  const ask = `My video consultation with ${doctorName} just ended. Please summarize it and give me suggestions.`;
  queueChat(async () => {
    const bubble = addChat("assistant", "");
    const reply = await streamReply(fetch(`/api/call-summary?doctor=${encodeURIComponent(doctorName)}&seconds=${seconds}`, {
      method: "POST",
      headers: { "Content-Type": blob.type.split(";")[0], Authorization: `Bearer ${token}` },
      body: blob,
    }), bubble, "🎧 Listening to your consultation…");
    note.textContent = `📞 Your call with ${doctorName} (${mins} min): summary below. You can ask me follow-up questions.`;
    if (reply && !/^\s*\[/.test(reply)) {
      history.push({ role: "user", content: ask }, { role: "assistant", content: reply });
    }
  });
}

init();
