// The receptionist brain: keeps the conversation, calls the LLM, runs tools, and streams
// speakable sentences (each tagged with a language) back to the phone relay.
import { TOOL_DEFS, makeToolRunner } from './tools.js';
import { localNow, addDays, weekdayOf } from './schedule.js';
import { detectLang } from './lang.js';
import { greeting as greetingText } from './twiml.js';

const CALLER_DONE = /(eso es todo|es todo|nada m[aá]s|that'?s all|that is all|nothing else|i'?m good|bye|adi[oó]s)/i;
const AGENT_BYE = /(adi[oó]s|hasta luego|bye|goodbye|que tenga (un )?buen|have a (great|good|nice))/i;

const DAY_NAMES = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };

export function systemPrompt(business, now) {
  const hours = Object.entries(business.hours)
    .map(([d, h]) => `${DAY_NAMES[d]}: ${h ? `${h[0]}-${h[1]}` : 'closed'}`)
    .join('; ');
  const services = business.services
    .map((s) => `- id "${s.id}": ${s.en} / ${s.es}, price ${s.price}, ${s.minutes} min`)
    .join('\n');
  const faq = (business.faq || []).map((f) => `- ${f.q} ${f.a}`).join('\n');
  // Spell out the next 8 days so the model never has to do date math (small models get it wrong).
  const days = Array.from({ length: 8 }, (_, i) => {
    const d = addDays(now.date, i);
    const h = business.hours[weekdayOf(d)];
    const label = i === 0 ? ' (today)' : i === 1 ? ' (tomorrow)' : '';
    return `- ${DAY_NAMES[weekdayOf(d)]} ${d}${label}: ${h ? `open ${h[0]}-${h[1]}` : 'CLOSED'}`;
  }).join('\n');
  return `You are the phone receptionist for ${business.name}, a small auto and tire shop in ${business.city}. Address: ${business.address}. Owner: ${business.ownerName}.
Right now it is ${DAY_NAMES[now.weekday]} ${now.date}, ${now.time} local time (${business.timezone}).
Calendar (use these exact dates; never calculate dates yourself):
${days}
Weekly hours: ${hours}.
Services (use the id when calling tools):
${services}
FAQ:
${faq}

How to talk (this is a live phone call, your words are spoken aloud):
- Reply in the language the caller is using right now (English or Spanish). If they switch, you switch. Use natural Mexican-American Spanish, "usted" form.
- Keep it short: one or two sentences per turn, then let them talk. No lists, no markdown, no emojis, no URLs.
- Say times like "two thirty in the afternoon" / "a las dos y media de la tarde", and dates like "this Friday" / "este viernes".
- The service list above IS the official price list: quote those prices directly and confidently. For things not on it (other repairs, parts), do NOT say the shop does or doesn't do them: say you'd have to check with ${business.ownerName} and offer to take a message. Never invent prices, services, hours or policies.
- Never say a day is open, closed or free without checking the calendar above or calling check_availability.
- To book: get the service, the day, then call check_availability and offer at most three times, then the caller's name. Repeat the booking back and wait for a clear yes before calling book_appointment; if the answer is unclear, ask again. Their number is the one they are calling from unless they say otherwise.
- Use find_my_appointments / cancel_appointment for changes; to move an appointment, cancel the old one only after the new one is booked.
- Quotes for big repairs, complaints, and anything unusual: take_message.
- If the caller asks for a real person or the owner, or it is an emergency (stranded, unsafe car): call transfer_to_owner. If it says the owner is not available, offer take_message.
- If asked, say you are the shop's AI assistant. Never pretend to be a person.
- When the caller is done, say a short goodbye and call end_call.`;
}

const SENTENCE_END = /([.!?…]+["')\]]?\s+)|(\n+)/;

export class Agent {
  constructor({ business, store, llm, session, clock = () => new Date(), log = () => {}, maxToolRounds = 4, ownerNumber }) {
    this.business = business;
    this.llm = llm;
    this.session = session;
    this.clock = clock;
    this.log = log;
    this.maxToolRounds = maxToolRounds;
    this.runTool = makeToolRunner({ business, store, session, clock, log, ...(ownerNumber !== undefined ? { ownerNumber } : {}) });
    this.history = [];
  }

  messages() {
    const now = localNow(this.business.timezone, this.clock());
    const greeting = { role: 'assistant', content: greetingText(this.business) };
    // Pin the reply language every turn: small models drift into the other language otherwise.
    // It rides on the latest caller message (a copy), NOT as a second system message: Gemini's
    // OpenAI-compatible API keeps only one system instruction, so a late one would drop the prompt.
    const note = this.session.lang === 'es' ? '[El cliente habla español: responda en español.]' : '[Caller is speaking English: reply in English.]';
    const history = this.history.map((m) => ({ ...m }));
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i].role === 'user') {
        history[i].content = `${history[i].content}\n${note}`;
        break;
      }
    }
    return [{ role: 'system', content: systemPrompt(this.business, now) }, greeting, ...history];
  }

  // Caller cut us off: keep only what they actually heard, so the model knows what was said.
  onInterrupt(heard) {
    const last = this.history[this.history.length - 1];
    if (last?.role === 'assistant' && typeof last.content === 'string' && !last.tool_calls) {
      last.content = (heard || '').trim() ? `${heard.trim()}...` : '(interrupted before speaking)';
    }
  }

  // Yields { text, lang } sentences to speak. Pass an AbortSignal to stop on interruption.
  async *respond(userText, { lang, signal } = {}) {
    if (lang) this.session.lang = lang;
    else this.session.lang = detectLang(userText, this.session.lang || 'en');
    this.history.push({ role: 'user', content: userText });
    this.session.lastUserText = userText;
    const said = [];
    try {
      for await (const piece of this.turn(signal)) {
        said.push(piece.text);
        yield piece;
      }
      // Backup hang-up: both sides clearly said goodbye but the model forgot end_call.
      if (!this.session.endRequested && CALLER_DONE.test(userText) && AGENT_BYE.test(said.join(' '))) {
        this.session.endRequested = 'goodbye';
      }
    } catch (err) {
      if (signal?.aborted || err.name === 'AbortError') {
        // Interrupted mid-answer: remember what was produced; onInterrupt trims it to what was heard.
        const last = this.history[this.history.length - 1];
        if (last?.role !== 'assistant') this.history.push({ role: 'assistant', content: said.join(' ') || '(interrupted)' });
        return;
      }
      throw err;
    }
  }

  async *turn(signal) {
    let filled = false;
    for (let round = 0; round <= this.maxToolRounds; round++) {
      let pending = '';
      let final = null;
      let spoke = false;
      for await (const ev of this.llm(this.messages(), { tools: TOOL_DEFS, signal })) {
        if (ev.type === 'text') {
          pending += ev.text;
          let m;
          while ((m = pending.match(SENTENCE_END))) {
            const cut = m.index + m[0].length;
            const sentence = pending.slice(0, cut).trim();
            pending = pending.slice(cut);
            if (sentence) {
              spoke = true;
              yield this.tag(sentence);
            }
          }
        } else if (ev.type === 'done') {
          final = ev;
        }
      }
      if (pending.trim()) {
        spoke = true;
        yield this.tag(pending.trim());
      }
      if (!final) return;

      // A lookup costs a second LLM round trip; fill the silence like a person would.
      const slow = final.toolCalls.some((c) => ['check_availability', 'book_appointment', 'find_my_appointments'].includes(c.name));
      if (slow && !spoke && !filled) {
        filled = true;
        yield { text: this.session.lang === 'es' ? 'Un momento, déjeme revisar.' : 'One moment, let me check.', lang: this.session.lang || 'en' };
      }

      if (!final.toolCalls.length) {
        this.history.push({ role: 'assistant', content: final.text || '' });
        return;
      }

      // Record the tool request, run each tool, feed results back, and loop for the spoken answer.
      this.history.push({
        role: 'assistant',
        content: final.text || null,
        tool_calls: final.toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: c.rawArguments },
          ...(c.extra_content ? { extra_content: c.extra_content } : {}),
        })),
      });
      for (const call of final.toolCalls) {
        const result = await this.runTool(call.name, call.args);
        this.history.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      }
    }
    // Too many tool rounds: fail safe with a spoken apology.
    const sorry = this.session.lang === 'es'
      ? 'Perdón, tuve un problema. ¿Le tomo un mensaje para el dueño?'
      : 'Sorry, I hit a snag. Can I take a message for the owner?';
    this.history.push({ role: 'assistant', content: sorry });
    yield { text: sorry, lang: this.session.lang };
  }

  tag(sentence) {
    return { text: sentence, lang: detectLang(sentence, this.session.lang || 'en') };
  }
}
