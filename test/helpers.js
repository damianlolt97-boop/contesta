import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const business = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'business.json'), 'utf8'));

// Monday 2026-12-21, 9:00 AM in Fresno (17:00 UTC).
export const MONDAY_9AM = new Date('2026-12-21T17:00:00Z');
export const clock = () => MONDAY_9AM;

export function tempStore() {
  return new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'contesta-')));
}

// Scripted stand-in for the LLM. Each call consumes one step: { text } and/or { toolCalls: [{ name, args }] }.
export function mockLlm(steps) {
  const calls = [];
  async function* chat(messages, opts = {}) {
    calls.push(JSON.parse(JSON.stringify(messages)));
    const step = steps.shift() || { text: 'Okay.' };
    if (step.delayMs) {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, step.delayMs);
        opts.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      });
    }
    if (step.error) throw new Error(step.error);
    const text = step.text || '';
    // Stream word by word like a real model.
    for (const w of text.match(/\S+\s*/g) || []) yield { type: 'text', text: w };
    const toolCalls = (step.toolCalls || []).map((c, i) => ({
      id: `call_${calls.length}_${i}`,
      name: c.name,
      args: c.args || {},
      rawArguments: JSON.stringify(c.args || {}),
    }));
    yield { type: 'done', text, toolCalls };
  }
  chat.calls = calls;
  return chat;
}
