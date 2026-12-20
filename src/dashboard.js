// Owner view: today's bookings, messages and recent calls with transcripts. Plain HTML, no build step.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const maskPhone = (p) => {
  const d = String(p || '').replace(/\D/g, '');
  return d.length >= 4 ? `•••-${d.slice(-4)}` : esc(p);
};

export function renderDashboard({ business, data, today }) {
  const upcoming = data.bookings
    .filter((b) => b.status === 'confirmed' && b.date >= today)
    .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  const messages = [...data.messages].reverse().slice(0, 30);
  const calls = [...data.calls].reverse().slice(0, 15);

  const bookingRows = upcoming.length
    ? upcoming.map((b) => `<tr><td>${esc(b.date)}</td><td>${esc(b.time)}</td><td>${esc(b.customerName)}</td><td>${esc(b.service)}</td><td>${maskPhone(b.phone)}</td><td>${b.language === 'es' ? 'ES' : 'EN'}</td><td>${esc(b.notes)}</td></tr>`).join('')
    : '<tr><td colspan="7" class="empty">No upcoming appointments yet.</td></tr>';

  const messageRows = messages.length
    ? messages.map((m) => `<tr${m.urgent ? ' class="urgent"' : ''}><td>${esc(m.createdAt.slice(0, 16).replace('T', ' '))}</td><td>${esc(m.callerName)}</td><td>${maskPhone(m.callbackPhone)}</td><td>${esc(m.message)}</td></tr>`).join('')
    : '<tr><td colspan="4" class="empty">No messages.</td></tr>';

  const callBlocks = calls.length
    ? calls.map((c) => `<details><summary>${esc((c.startedAt || '').slice(0, 16).replace('T', ' '))} · ${maskPhone(c.from)} · ${c.language === 'es' ? 'Español' : 'English'} · ${(c.events || []).map((e) => esc(e.type)).join(', ') || 'no action'}</summary>
<div class="transcript">${(c.transcript || []).map((t) => `<p class="${t.role}"><b>${t.role === 'caller' ? 'Caller' : 'Contesta'}:</b> ${esc(t.text)}</p>`).join('')}</div></details>`).join('')
    : '<p class="empty">No calls yet.</p>';

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(business.name)} · Contesta</title>
<style>
  :root { --ink:#1d1b16; --muted:#6b6558; --line:#e4ddcf; --bg:#faf7f0; --accent:#c2410c; }
  * { box-sizing: border-box; }
  body { margin:0; font:15px/1.5 system-ui, -apple-system, Segoe UI, sans-serif; color:var(--ink); background:var(--bg); }
  header { padding:20px 24px; border-bottom:1px solid var(--line); display:flex; justify-content:space-between; align-items:baseline; flex-wrap:wrap; gap:8px; }
  header h1 { margin:0; font-size:20px; }
  header span { color:var(--muted); }
  main { padding:24px; max-width:1100px; margin:0 auto; display:grid; gap:28px; }
  h2 { font-size:16px; margin:0 0 10px; }
  table { width:100%; border-collapse:collapse; background:#fff; border:1px solid var(--line); border-radius:8px; overflow:hidden; }
  th, td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { font-size:12px; text-transform:uppercase; letter-spacing:.04em; color:var(--muted); background:#f3eee3; }
  tr.urgent td { background:#fff1e8; }
  .empty { color:var(--muted); }
  details { background:#fff; border:1px solid var(--line); border-radius:8px; padding:8px 12px; margin-bottom:8px; }
  summary { cursor:pointer; }
  .transcript p { margin:6px 0; }
  .transcript .agent b { color:var(--accent); }
</style></head>
<body>
<header><h1>${esc(business.name)}</h1><span>Contesta · AI front desk · today ${esc(today)}</span></header>
<main>
<section><h2>Upcoming appointments (${upcoming.length})</h2>
<table><thead><tr><th>Date</th><th>Time</th><th>Name</th><th>Service</th><th>Phone</th><th>Lang</th><th>Notes</th></tr></thead><tbody>${bookingRows}</tbody></table></section>
<section><h2>Messages for ${esc(business.ownerName)}</h2>
<table><thead><tr><th>When</th><th>Name</th><th>Call back</th><th>Message</th></tr></thead><tbody>${messageRows}</tbody></table></section>
<section><h2>Recent calls</h2>${callBlocks}</section>
</main></body></html>`;
}
