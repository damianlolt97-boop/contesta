// Builds the TwiML that hands a phone call to our WebSocket via ConversationRelay.
import { config } from './config.js';

export function escapeXml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// Bilingual greeting: the caller hears both languages and answers in whichever they want.
export function greeting(business) {
  const en = business.nameSpoken?.en || business.name;
  return `Thanks for calling ${en}. Para español, solo hable en español. How can I help you?`;
}

// Spoken when the AI comes back after the owner did not pick up a transfer.
export function missedTransferGreeting(business, lang) {
  return lang === 'es'
    ? `${business.ownerName} no pudo contestar ahorita. Le tomo un mensaje y le regresa la llamada. ¿Cuál es su nombre?`
    : `${business.ownerName} couldn't pick up right now. I'll take a message for a call back. What's your name?`;
}

export function relayTwiml({ publicUrl, business, callerParams = {}, welcome = greeting(business) }) {
  const wsUrl = publicUrl.replace(/^http/, 'ws') + '/relay';
  const action = publicUrl + '/connect-action';
  const { ttsProvider, enVoice, esVoice } = config.voice;
  const params = Object.entries(callerParams)
    .map(([name, value]) => `      <Parameter name="${escapeXml(name)}" value="${escapeXml(value)}"/>`)
    .join('\n');
  // transcriptionLanguage="multi" (Deepgram) lets the caller switch between English and Spanish mid-call.
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect action="${escapeXml(action)}">
    <ConversationRelay url="${escapeXml(wsUrl)}" welcomeGreeting="${escapeXml(welcome)}" language="en-US" transcriptionLanguage="multi" transcriptionProvider="Deepgram" speechModel="nova-3-general" interruptible="any" dtmfDetection="true">
      <Language code="en-US" ttsProvider="${escapeXml(ttsProvider)}" voice="${escapeXml(enVoice)}"/>
      <Language code="es-US" ttsProvider="${escapeXml(ttsProvider)}" voice="${escapeXml(esVoice)}"/>
${params}
    </ConversationRelay>
  </Connect>
</Response>`;
}

export function sayTwiml(text) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say>${escapeXml(text)}</Say>
  <Hangup/>
</Response>`;
}
