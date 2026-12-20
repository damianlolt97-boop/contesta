// One phone call = one WebSocket from Twilio ConversationRelay. Twilio does speech-to-text and
// text-to-speech; we receive the caller's words ("prompt") and stream back text tokens to speak.
import { Agent } from './agent.js';
import { fromBcp47, toBcp47 } from './lang.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function handleRelay(ws, { business, store, llm, log = console.log, clock }) {
  let session = null;
  let agent = null;
  let controller = null;
  let turnId = 0;

  const send = (obj) => {
    if (ws.readyState === 1) ws.send(JSON.stringify(obj));
  };

  const addTranscript = (role, text, lang) => {
    if (!session) return;
    const call = store.getCall(session.callSid);
    store.upsertCall(session.callSid, { transcript: [...(call?.transcript || []), { role, text, lang, at: new Date().toISOString() }] });
  };

  async function runTurn(userText, lang) {
    controller?.abort();
    controller = new AbortController();
    const myTurn = ++turnId;
    const { signal } = controller;
    const spoken = [];
    let replyLang = null;
    try {
      for await (const piece of agent.respond(userText, { lang, signal })) {
        if (myTurn !== turnId) return;
        replyLang ||= piece.lang;
        spoken.push(piece.text);
        send({ type: 'text', token: piece.text + ' ', lang: toBcp47(replyLang), last: false });
      }
    } catch (err) {
      if (signal.aborted) return;
      log(`[relay] LLM error: ${err.message}`);
      const sorry = session.lang === 'es'
        ? 'Perdón, tengo problemas técnicos. Por favor llame otra vez en un momento.'
        : "Sorry, I'm having technical trouble. Please call back in a moment.";
      spoken.push(sorry);
      replyLang = session.lang;
      send({ type: 'text', token: sorry, lang: toBcp47(session.lang), last: false });
    }
    if (myTurn !== turnId) return;
    send({ type: 'text', token: '', last: true });
    if (spoken.length) addTranscript('agent', spoken.join(' '), replyLang);

    if (session.endRequested) {
      // Let the goodbye play before hanging up (~2.5 words per second, plus a buffer).
      const words = spoken.join(' ').split(/\s+/).length;
      await sleep(Math.min(8000, 1500 + words * 400));
      send({
        type: 'end',
        handoffData: JSON.stringify({ reason: session.endRequested, events: session.events }),
      });
    }
  }

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    switch (msg.type) {
      case 'setup': {
        session = {
          callSid: msg.callSid,
          callerPhone: msg.from || '',
          lang: 'en',
          events: [],
          endRequested: null,
        };
        agent = new Agent({ business, store, llm, session, log, clock });
        store.upsertCall(msg.callSid, { from: msg.from || '', to: msg.to || '', direction: msg.direction || '', status: 'in-progress' });
        log(`[relay] call ${msg.callSid} from ${msg.from}`);
        break;
      }
      case 'prompt': {
        if (!agent) return;
        if (msg.last === false) return; // partial transcript; wait for the final one
        const text = String(msg.voicePrompt || '').trim();
        if (!text) return;
        const lang = fromBcp47(msg.lang);
        addTranscript('caller', text, lang);
        runTurn(text, lang);
        break;
      }
      case 'interrupt': {
        controller?.abort();
        turnId++;
        agent?.onInterrupt(msg.utteranceUntilInterrupt);
        break;
      }
      case 'dtmf': {
        if (!agent) return;
        runTurn(`(The caller pressed ${msg.digit} on the keypad.)`, null);
        break;
      }
      case 'error': {
        log(`[relay] Twilio error: ${msg.description}`);
        break;
      }
      default:
        break;
    }
  });

  ws.on('close', () => {
    controller?.abort();
    if (session) {
      store.upsertCall(session.callSid, { endedAt: new Date().toISOString(), events: session.events, language: session.lang });
      log(`[relay] call ${session.callSid} closed`);
    }
  });
}
