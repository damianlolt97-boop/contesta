// Fast English/Spanish guess for short phone utterances. Used to pick the TTS voice for each sentence.
const ES = new Set(('hola gracias quiero necesito cita llanta llantas por favor buenos buenas dias días tardes noches sí si '
  + 'cuánto cuanto cuándo cuando mañana manana para tengo puedo usted está esta qué que cómo como dónde donde '
  + 'aceite frenos carro troca coche mi me es son una un el la los las de del y o pero hoy ahorita bueno vale '
  + 'claro perfecto nombre llamo soy hablar español quisiera hacer cambiar reparar precio cuesta abren cierran')
  .split(' '));
const EN = new Set(('the and i need want appointment tire tires please hello hi hey good morning afternoon yes yeah '
  + 'how much when tomorrow for have can you is are what where my me a an of or but today okay ok sure great '
  + 'name speak english would like to change fix price cost open close thanks thank brakes oil car truck it this that')
  .split(' '));

export function detectLang(text, fallback = 'en') {
  const s = String(text || '').toLowerCase();
  if (!s.trim()) return fallback;
  let es = /[ñ¿¡]/.test(s) ? 2 : 0;
  es += (s.match(/[áéíóú]/g) || []).length * 0.5;
  let en = 0;
  for (const w of s.split(/[^a-záéíóúñü']+/)) {
    if (!w) continue;
    if (ES.has(w)) es += 1;
    if (EN.has(w)) en += 1;
  }
  if (es === en) return fallback;
  return es > en ? 'es' : 'en';
}

// Twilio gives a BCP-47 code (e.g. "es-US") or "multi"; map to 'en' | 'es' | null.
export function fromBcp47(code) {
  const c = String(code || '').toLowerCase();
  if (c.startsWith('es')) return 'es';
  if (c.startsWith('en')) return 'en';
  return null;
}

export const toBcp47 = (lang) => (lang === 'es' ? 'es-US' : 'en-US');
