// Text messages through Twilio's REST API (no SDK needed). With SMS_ENABLED unset, messages are
// only logged ("dry run"): US texting needs A2P 10DLC or toll-free verification before it's allowed.
import { config } from './config.js';

export async function sendSms(to, body, { log = console.log } = {}) {
  const { accountSid, authToken, smsFrom, smsEnabled } = config.twilio;
  if (!to) return { sent: false, reason: 'no number' };
  if (!smsEnabled || !accountSid || !authToken || !smsFrom) {
    log(`[sms dry-run] to ${to}: ${body}`);
    return { sent: false, reason: 'dry-run', body };
  }
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ To: to, From: smsFrom, Body: body }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    log(`[sms] failed ${res.status}: ${json.message || ''}`);
    return { sent: false, reason: json.message || `HTTP ${res.status}` };
  }
  return { sent: true, sid: json.sid };
}
