# MedConnect

A doctor–patient video consultation app with an AI health assistant chatbot.

- **Accounts**: patients sign up at `/patient/signup` and can use the app straight away. Doctors sign up at `/doctor/signup` with their specialty and medical registration number; their account stays *pending* until an administrator approves it at `/admin`. Everyone logs in with their email (or their ID, e.g. `PAT001`). Accounts and logins are stored in a SQLite database (`data/medconnect.db`), so they survive restarts.
- **Separate login pages**: patients at `/patient`, doctors at `/doctor` (the home page links to both). Each role keeps its own saved login, so a doctor and a patient can be logged in side by side in two tabs of the same browser.
- **Video call room**: peer-to-peer WebRTC video/audio, signaled through Socket.IO. Patients see online doctors and doctors see online patients; either side can call, and the other accepts or declines. Includes mute, camera toggle, and end call.
- **AI call summary for patients**: when a call connects, the patient is asked in a popup whether to record it; if they agree, the doctor is asked too. Recording starts only when **both** agree, both see a red "recording" badge, and either can stop it (patient: **📝 AI summary**, doctor: **⏹ Stop recording**; a stopped recording is discarded). When the call ends, however it ends, the audio is sent to Gemini and a summary (what was discussed, the doctor's advice, suggestions, follow-up questions, warning signs) appears in the patient's AI chat, where they can ask follow-up questions. The audio is not stored on the server.
- **AI chatbot** powered by Google Gemini (`gemini-3.8-flash` by default), streamed live. Patients get symptom/preparation help with safety guidance; doctors get a clinical-reference and note-drafting assistant.

## Run it

```bash
cd medconnect
npm install
npm run dev      # auto-reloads the browser and restarts on code changes
# or: npm start
```

Put your Gemini key in the `.env` file (`GEMINI_API_KEY=...`). `.env` is git-ignored.
Open http://localhost:3001 (the port is set in `.env`).

### Admin

Open `/admin` and log in as `ADMIN` with the `ADMIN_PASSWORD` from `.env`. Change that value and restart to change the password.

### Demo accounts

| Role    | Login ID         | Password     |
|---------|------------------|--------------|
| Doctor  | `DOC001`, `DOC002` | `doctor123`  |
| Patient | `PAT001`, `PAT002` | `patient123` |

To test a call on one machine, open `/doctor` in one tab and `/patient` in another and log in on each. Demo accounts are created in the database on first start (see `users.js`).

## Notes for real deployment

- Browsers only allow camera/mic on `https://` or `localhost`. Serve over HTTPS for other devices.
- Only a public STUN server is configured. Users behind strict NATs or firewalls need a TURN server (e.g. coturn) added to `ICE` in `public/app.js`.
- Accounts live in a local SQLite file (`data/medconnect.db`; back it up). On hosts with temporary disks (e.g. Render free tier) use a persistent disk or move to Postgres. Email verification and password reset are not built yet. Real patient data brings legal requirements (e.g. HIPAA/GDPR/DPDP).
- Set `GEMINI_MODEL` in `.env` to use a different Gemini model.
- If the main model is overloaded (503), rate-limited, or doesn't start replying within 20s, the chat automatically retries with `GEMINI_FALLBACK_MODELS` (default `gemini-3.6-flash,gemini-3.5-flash,gemini-3.5-flash-lite,gemini-3.1-flash-lite`). Each model has its own quota (the free tier allows about 20 requests per model per day); a model that runs out is skipped until its quota resets. `GEMINI_THINKING` (default `LOW`) trades answer depth for speed.
- **Local Ollama backup**: if Gemini is unconfigured or all Gemini models fail before replying, `/api/chat` automatically falls back to a local [Ollama](https://ollama.com) instance (`OLLAMA_URL`, default `http://127.0.0.1:11434`, and `OLLAMA_MODEL`, default `llama3.2`). Set `OLLAMA_MODEL=` in `.env` to disable it. (Audio call summaries require Gemini and do not fall back to Ollama.)
