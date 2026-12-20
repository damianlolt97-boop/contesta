# Contesta: a bilingual AI front desk for small shops

**Contesta** ("it answers") picks up the phone for small businesses that can't, in **English and Spanish**.
It answers questions from the shop's own price list, books and cancels appointments, takes messages for
the owner, and texts back callers who got cut off. The owner sees everything on a simple dashboard.

Built for neighborhood shops (tire shops, barbers, taquerías) whose owners are under a car or behind a
counter when the phone rings. In places like Fresno, many of their customers prefer Spanish, and a missed
call usually means a lost customer.

## What a call sounds like

> **Contesta:** Thanks for calling Sol Auto and Tire. Para español, solo hable en español. How can I help you?
> **Caller:** Hi, do you guys do oil changes tomorrow?
> **Contesta:** One moment, let me check. Yes, we have plenty of openings tomorrow, including 8 AM, 1 PM and 5:30 PM.
> **Caller:** Actually, ¿puedo hablar en español? Mejor a las nueve y media.
> **Contesta:** ¡Claro que sí! A las nueve y media está disponible. ¿Me podría dar su nombre?
> **Caller:** Carlos Ruiz.
> **Contesta:** Quedaría el cambio de aceite para mañana lunes a las nueve y media, a nombre de Carlos Ruiz. ¿Es correcto?
> **Caller:** Sí, correcto.
> **Contesta:** Listo, ya quedó su cita. ¿Se le ofrece algo más?

(Real transcript from `npm run simulate`; the demo shop is fictional.)

## Features

- **Real-time voice over a real phone number** with [Twilio ConversationRelay](https://www.twilio.com/docs/voice/conversationrelay):
  Twilio handles speech-to-text and text-to-speech; Contesta streams back sentences as soon as they're ready.
- **Switches language mid-call.** Transcription runs in `multi` mode (Deepgram) and every reply sentence is
  tagged `en-US` or `es-US`, so the voice follows the caller.
- **Grounded answers.** Prices, hours and FAQ come from `config/business.json`; the next 8 days are spelled out
  in the prompt so the model never does date math.
- **Safe booking.** Availability is computed in code (shop timezone, service length, conflicts, booking window).
  A booking is refused in code unless the caller's last words were a clear "yes" after a read-back.
- **Callers can only see or cancel their own appointments** (matched by caller ID).
- **Natural turn-taking.** Handles interruptions (keeps only what the caller actually heard), ignores partial
  transcripts, says "one moment, let me check" during lookups, and hangs up after a goodbye.
- **Never dead air.** If the AI fails, the caller hears an apology; if the call drops before anything happened,
  the caller gets a text back.
- **Live transfer to the owner.** "Can I talk to Ramón?" or an emergency: Contesta checks the shop is open,
  says it's connecting them, and hands the call to the owner's phone. If the owner doesn't pick up, the
  call comes back to Contesta, which apologizes in the caller's language and takes a message.
- **Rings the owner first (optional).** Point the number at `/forward`: the owner's phone rings for 15 seconds,
  and Contesta answers only if nobody picks up.
- **Owner dashboard** at `/dashboard`: upcoming appointments, messages, and every call's transcript
  (phone numbers masked).
- **Bring your own model.** Any OpenAI-compatible API: Gemini (free tier) or Nebius Token Factory, with an
  automatic fallback model on overload.

## Architecture

```
Caller ──phone──▶ Twilio number ──POST /voice──▶ Contesta (TwiML: <Connect><ConversationRelay>)
                       │
                       └──WebSocket /relay──▶ relay.js ──▶ agent.js ──▶ LLM (OpenAI-compatible, streaming)
                          (Twilio does STT + TTS)              │
                                                               └──▶ tools.js ──▶ schedule.js / store.js / sms.js
Owner ──browser──▶ /dashboard
```

| File | Role |
|---|---|
| `src/server.js` | HTTP routes (`/voice`, `/forward`, `/after-dial`, `/connect-action`, `/dashboard`) + WebSocket upgrade |
| `src/relay.js` | ConversationRelay protocol: `setup`, `prompt`, `interrupt`, `dtmf` in; `text` tokens and `end` out |
| `src/agent.js` | Conversation state, system prompt, streaming sentences, tool loop, interruption handling |
| `src/tools.js` | `check_availability`, `book_appointment`, `find_my_appointments`, `cancel_appointment`, `take_message`, `end_call` |
| `src/schedule.js` | Slots and date/time parsing in the shop's timezone |
| `src/llm.js` | Streaming OpenAI-compatible client with retry + fallback model |
| `src/twilio-signature.js` | Verifies `X-Twilio-Signature` on webhooks |

## Run it

Requires Node 20+.

```bash
npm install
cp .env.example .env      # set LLM_API_KEY (or LLM_API_KEY_FILE)
npm test                  # 28 tests, no network needed
npm run simulate          # talk to it by typing (uses the real model)
npm start                 # server on http://localhost:8080
```

### Connect a phone number

1. Expose the server over HTTPS, e.g. `cloudflared tunnel --url http://localhost:8080`, and set `PUBLIC_URL`
   in `.env` to that https URL.
2. In the Twilio Console: accept the *Predictive and Generative AI/ML Features Addendum*
   (Voice > Settings), buy or pick a number, and set its **A call comes in** webhook to
   `POST {PUBLIC_URL}/voice` (or `/forward` to ring the owner first).
3. Set `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` so webhooks are signature-checked.
4. Call the number.

Text messages stay in dry-run (logged only) until `SMS_ENABLED=true`; US texting needs A2P 10DLC or toll-free
verification first.

### Use Nebius Token Factory

```
LLM_PROVIDER=nebius
LLM_API_KEY=...            # from the Nebius Token Factory console
LLM_MODEL=...              # any Token Factory model with tool calling
```

### Make it yours

Edit `config/business.json`: name, address, hours, services (with prices and length), FAQ, owner name.

## Tests

`npm test` runs 28 tests with a scripted model and a fixed clock: scheduling edge cases, bilingual booking,
the yes-before-booking guard, live transfer (open/closed/missed), cancel permissions, interruption, LLM failure, the full WebSocket call flow,
TwiML, text-back on dropped calls, dashboard escaping, and Twilio signature checks.

## License

MIT
