// Runtime settings. Everything comes from environment variables (or a local .env file),
// so no key is ever written into the code or the repo.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Minimal .env loader (KEY=value lines). Real environment variables win.
function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    const value = m[2].replace(/^['"]|['"]$/g, '');
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}
loadDotEnv(path.join(ROOT, '.env'));

// A key can be given directly (LLM_API_KEY) or as a path to a file holding it (LLM_API_KEY_FILE).
function secret(name) {
  if (process.env[name]) return process.env[name].trim();
  const file = process.env[`${name}_FILE`];
  if (file && fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  return '';
}

// LLM presets: both speak the OpenAI-compatible chat completions API.
const PRESETS = {
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    // Lite model with thinking off: a phone caller needs the first words in about a second.
    model: 'gemini-flash-lite-latest',
    fallbackModel: 'gemini-flash-latest',
    reasoningEffort: 'none',
  },
  nebius: {
    baseUrl: 'https://api.tokenfactory.nebius.com/v1',
    model: 'meta-llama/Llama-3.3-70B-Instruct',
  },
};

const provider = (process.env.LLM_PROVIDER || 'gemini').toLowerCase();
const preset = PRESETS[provider] || {};

export const config = {
  root: ROOT,
  port: Number(process.env.PORT || 8080),
  // Public https URL of this server (e.g. your tunnel or host). Used to build the wss:// relay URL.
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/$/, ''),
  businessFile: process.env.BUSINESS_FILE || path.join(ROOT, 'config', 'business.json'),
  dataDir: process.env.DATA_DIR || path.join(ROOT, 'data'),
  dashboardToken: process.env.DASHBOARD_TOKEN || '',
  llm: {
    provider,
    baseUrl: (process.env.LLM_BASE_URL || preset.baseUrl || '').replace(/\/$/, ''),
    model: process.env.LLM_MODEL || preset.model || '',
    fallbackModel: process.env.LLM_FALLBACK_MODEL ?? preset.fallbackModel ?? '',
    reasoningEffort: process.env.LLM_REASONING_EFFORT ?? preset.reasoningEffort ?? '',
    apiKey: secret('LLM_API_KEY'),
    temperature: Number(process.env.LLM_TEMPERATURE || 0.4),
  },
  twilio: {
    accountSid: process.env.TWILIO_ACCOUNT_SID || '',
    authToken: secret('TWILIO_AUTH_TOKEN'),
    smsFrom: process.env.TWILIO_SMS_FROM || '',
    // Off by default: SMS to US numbers needs A2P 10DLC or toll-free verification first.
    smsEnabled: process.env.SMS_ENABLED === 'true',
    validateSignature: process.env.TWILIO_VALIDATE_SIGNATURE !== 'false',
  },
  voice: {
    enVoice: process.env.VOICE_EN || 'en-US-Journey-O',
    esVoice: process.env.VOICE_ES || 'es-US-Neural2-A',
    ttsProvider: process.env.TTS_PROVIDER || 'Google',
  },
};
