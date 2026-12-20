// Talk to the receptionist by typing, using the real LLM, without Twilio or a phone.
//   npm run simulate                       (interactive)
//   node scripts/simulate.js --script "Hola|Mañana a las 10|Me llamo Ana|Gracias"   (scripted)
//   node scripts/simulate.js --phone +15595550123
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { config } from '../src/config.js';
import { Store } from '../src/store.js';
import { makeLlm } from '../src/llm.js';
import { Agent } from '../src/agent.js';
import { greeting } from '../src/twiml.js';

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
};

const business = JSON.parse(fs.readFileSync(config.businessFile, 'utf8'));
const store = new Store(path.join(config.dataDir, 'simulator'));
const session = { callSid: `SIM${Date.now()}`, callerPhone: arg('--phone') || '+15595550123', lang: 'en', events: [], endRequested: null };
const verbose = process.argv.includes('--verbose');
const agent = new Agent({ business, store, llm: makeLlm(config.llm), session, log: verbose ? console.log : () => {} });

console.log(`[${config.llm.provider} · ${config.llm.model}] caller ${session.callerPhone}`);
console.log(`Contesta: ${greeting(business)}`);

async function say(text) {
  const t0 = Date.now();
  let first = null;
  const parts = [];
  for await (const piece of agent.respond(text)) {
    first ??= Date.now() - t0;
    parts.push(`[${piece.lang}] ${piece.text}`);
  }
  console.log(`Contesta (${first ?? '-'} ms to first sentence): ${parts.join(' ')}`);
  if (session.endRequested) {
    console.log(`(call ended: ${session.endRequested}; events: ${JSON.stringify(session.events)})`);
    return true;
  }
  return false;
}

const script = arg('--script');
if (script) {
  for (const line of script.split('|')) {
    console.log(`Caller: ${line}`);
    if (await say(line)) break;
  }
} else {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.setPrompt('Caller: ');
  rl.prompt();
  for await (const line of rl) {
    if (line.trim() && (await say(line.trim()))) break;
    rl.prompt();
  }
  rl.close();
}
