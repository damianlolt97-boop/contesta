// HTTP + WebSocket server.
//   POST /voice           Twilio voice webhook: AI answers right away.
//   POST /forward         Alternative webhook: ring the owner's phone first, AI answers if nobody picks up.
//   POST /after-dial      (used by /forward)
//   POST /after-transfer  (used when the AI transfers a caller to the owner)
//   POST /connect-action  Twilio calls this when the AI conversation ends (text-back for dropped calls).
//   WS   /relay           ConversationRelay WebSocket.
//   GET  /dashboard       Owner dashboard (needs ?token= when DASHBOARD_TOKEN is set).
import http from 'node:http';
import fs from 'node:fs';
import { WebSocketServer } from 'ws';
import { config } from './config.js';
import { Store } from './store.js';
import { makeLlm } from './llm.js';
import { handleRelay } from './relay.js';
import { relayTwiml, escapeXml, missedTransferGreeting } from './twiml.js';
import { renderDashboard } from './dashboard.js';
import { localNow } from './schedule.js';
import { sendSms } from './sms.js';
import { isValidSignature } from './twilio-signature.js';

export function createServer({
  business = JSON.parse(fs.readFileSync(config.businessFile, 'utf8')),
  store = new Store(config.dataDir),
  llm = makeLlm(config.llm),
  publicUrl = config.publicUrl,
  log = console.log,
  clock,
} = {}) {
  const readBody = (req) => new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 1e6) req.destroy();
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });

  const baseUrl = (req) => publicUrl || `http://${req.headers.host}`;

  const twilioOk = (req, params) => {
    if (!config.twilio.authToken || !config.twilio.validateSignature) return true;
    return isValidSignature(config.twilio.authToken, req.headers['x-twilio-signature'], baseUrl(req) + req.url, params);
  };

  const xml = (res, body) => {
    res.writeHead(200, { 'Content-Type': 'text/xml' });
    res.end(body);
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local');
    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, llm: config.llm.provider, model: config.llm.model }));
      }

      if (req.method === 'GET' && (url.pathname === '/dashboard' || url.pathname === '/api/data')) {
        if (config.dashboardToken && url.searchParams.get('token') !== config.dashboardToken) {
          res.writeHead(401, { 'Content-Type': 'text/plain' });
          return res.end('Add ?token=... to the URL.');
        }
        if (url.pathname === '/api/data') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(store.data));
        }
        const today = localNow(business.timezone, clock ? clock() : new Date()).date;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(renderDashboard({ business, data: store.data, today }));
      }

      if (req.method === 'POST') {
        const params = Object.fromEntries(new URLSearchParams(await readBody(req)));
        if (!twilioOk(req, params)) {
          log(`[http] rejected ${url.pathname}: bad Twilio signature`);
          res.writeHead(403);
          return res.end();
        }

        if (url.pathname === '/voice') {
          return xml(res, relayTwiml({ publicUrl: baseUrl(req), business }));
        }

        if (url.pathname === '/forward') {
          const owner = process.env.SHOP_FORWARD_NUMBER;
          if (!owner) return xml(res, relayTwiml({ publicUrl: baseUrl(req), business }));
          const timeout = Number(process.env.FORWARD_RING_SECONDS || 15);
          return xml(res, `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Dial timeout="${timeout}" action="${escapeXml(baseUrl(req) + '/after-dial')}">${escapeXml(owner)}</Dial>
</Response>`);
        }

        if (url.pathname === '/after-dial') {
          if (params.DialCallStatus === 'completed') return xml(res, '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
          return xml(res, relayTwiml({ publicUrl: baseUrl(req), business }));
        }

        if (url.pathname === '/after-transfer') {
          if (params.DialCallStatus === 'completed') return xml(res, '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
          const welcome = missedTransferGreeting(business, url.searchParams.get('lang'));
          return xml(res, relayTwiml({ publicUrl: baseUrl(req), business, welcome }));
        }

        if (url.pathname === '/connect-action') {
          const callSid = params.CallSid;
          const call = callSid ? store.getCall(callSid) : null;
          if (callSid) store.upsertCall(callSid, { sessionStatus: params.SessionStatus || '', status: 'done' });
          // Check the store directly: the WebSocket close (which saves events) can arrive after this webhook.
          const didSomething = (call?.events || []).length > 0
            || store.data.bookings.some((b) => b.callSid === callSid)
            || store.data.messages.some((m) => m.callSid === callSid);
          const caller = params.From || call?.from;
          // The AI asked to hand the caller to the owner: ring them; if no answer, the AI comes back to take a message.
          let handoff = {};
          try { handoff = JSON.parse(params.HandoffData || '{}'); } catch { handoff = {}; }
          const owner = process.env.SHOP_FORWARD_NUMBER;
          if (handoff.reason === 'transfer' && owner) {
            const timeout = Number(process.env.FORWARD_RING_SECONDS || 20);
            return xml(res, `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Dial timeout="${timeout}" action="${escapeXml(`${baseUrl(req)}/after-transfer?lang=${call?.language === 'es' ? 'es' : 'en'}`)}">${escapeXml(owner)}</Dial>
</Response>`);
          }
          // Dropped call or AI failure with nothing done: text the caller so the shop doesn't lose them.
          if (!didSomething && caller && ['completed', 'failed'].includes(params.SessionStatus)) {
            const es = call?.language === 'es';
            const text = es
              ? `${business.name}: Perdón, se cortó la llamada. Responda a este mensaje o llámenos y con gusto le ayudamos.`
              : `${business.name}: Sorry we got cut off. Reply to this text or call us back and we'll help you.`;
            sendSms(caller, text, { log }).catch(() => {});
          }
          if (params.SessionStatus === 'failed') {
            return xml(res, `<?xml version="1.0" encoding="UTF-8"?>
<Response><Say>Sorry, we're having trouble. We'll text you right away.</Say><Hangup/></Response>`);
          }
          return xml(res, '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
        }
      }

      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(`Contesta is running for ${business.name}. Point your Twilio number's voice webhook to POST ${baseUrl(req)}/voice`);
      }

      res.writeHead(404);
      res.end();
    } catch (err) {
      log(`[http] ${url.pathname} error: ${err.message}`);
      res.writeHead(500);
      res.end();
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://local').pathname !== '/relay') return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => handleRelay(ws, { business, store, llm, log, clock }));
  });

  return { server, store, business };
}

// Run directly: node src/server.js
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('src/server.js')) {
  const { server, business } = createServer();
  server.listen(config.port, () => {
    console.log(`Contesta for ${business.name} on http://localhost:${config.port}`);
    console.log(`LLM: ${config.llm.provider} ${config.llm.model}${config.llm.apiKey ? '' : ' (NO API KEY SET)'}`);
    if (!config.publicUrl) console.log('PUBLIC_URL not set: Twilio needs a public https URL (tunnel or host).');
  });
}
