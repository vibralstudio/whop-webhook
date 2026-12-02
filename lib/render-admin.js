const fs = require('fs');
const path = require('path');
// Same stylesheet as the Custom admin so both tabs look like one tool.
const ADMIN_CSS = fs.readFileSync(path.join(__dirname, '..', 'views', 'custom', 'admin.css'), 'utf8');

function renderAdminDashboard(subscribers, published, draft, weekly = {}) {
  // Only active subscribers are listed; cancelled ones stay in the database but are hidden here.
  const active = subscribers.filter(s => s.active)
    // Postgres returns created_at (snake_case)
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  const activeCount = active.length;

  const subscriberRows = active.map(s => `
      <tr>
        <td><b style="color:var(--ink)">${escHtml(s.email)}</b></td>
        <td><span class="badge green">Active</span></td>
        <td class="small muted">${fmtDate(s.created_at)}</td>
        <td class="actions">
          <button type="button" class="ghost sm" data-copy="/vgb/${s.token}">Copy link</button>
          <a class="ghost sm" href="/vgb/${s.token}" target="_blank">Open</a>
          <form method="POST" action="/admin/vgb/${s.id}/resend" onsubmit="return confirm('Resend the access email to ${escHtml(s.email)}?')"><button type="submit" class="ghost sm">Resend email</button></form>
          <form method="POST" action="/admin/vgb/${s.id}/active" onsubmit="return confirm('Remove access for ${escHtml(s.email)}?')"><input type="hidden" name="active" value="0"><button type="submit" class="ghost sm danger">Remove</button></form>
        </td>
      </tr>`).join('');

  const draftCard = draft ? `
    <section class="card" style="border-color:rgba(201,162,75,.45)">
      <div class="head" style="margin:0;align-items:center">
        <div><h2 style="margin:0">Draft ready <span class="badge gold">${escHtml(draft.weekLabel || '')}</span></h2><div class="muted small">Created ${fmtDate(draft.createdAt)}</div></div>
        <div class="actions">
          <a class="ghost" href="/admin/preview/draft" target="_blank">Preview in app ↗</a>
          <form method="POST" action="/admin/dashboard/draft"><button type="submit" class="ghost">${hasDash(draft) ? 'Rebuild dashboard' : 'Build dashboard'}</button></form>
          <form method="POST" action="/admin/publish"><button type="submit">Publish to all subscribers →</button></form>
        </div>
      </div>
    </section>` : '';

  const liveCard = `
    <section class="card">
      <div class="head" style="margin:0;align-items:center">
        <div><h2 style="margin:0">Live app <span class="badge green">${escHtml(published.weekLabel || '')}</span></h2><div class="muted small">This Week dashboard: ${hasDash(published) ? 'ready' : 'not built yet'}</div></div>
        <div class="actions">
          <a class="ghost" href="/admin/preview" target="_blank">Open live app ↗</a>
          <form method="POST" action="/admin/dashboard/published"><button type="submit" class="ghost">${hasDash(published) ? 'Rebuild dashboard' : 'Build dashboard'}</button></form>
        </div>
      </div>
    </section>`;

  const wkStatus = weekly.running ? 'Running now… (takes about 5 to 15 minutes, refresh to check)'
    : weekly.status === 'ok' ? `Last run ${fmtDate(weekly.finishedAt)}: ${escHtml(weekly.weekLabel || '')}, ${weekly.posts || 0} posts${weekly.published ? ', published' : ', draft only'}`
    : weekly.status === 'failed' ? `<span class="err">Last run failed ${fmtDate(weekly.finishedAt)}: ${escHtml(weekly.error || '')}</span>`
    : 'Next run: Monday morning';
  const weeklyCard = `
    <section class="card">
      <div class="head" style="margin:0;align-items:center">
        <div><h2 style="margin:0">Weekly auto-update <span class="badge dim">Every Monday</span></h2><div class="muted small">${wkStatus}</div></div>
        <form method="POST" action="/admin/weekly/run" onsubmit="return confirm('Scrape Instagram and update the VGB now?')"><button type="submit" class="ghost" ${weekly.running ? 'disabled' : ''}>Run weekly update now</button></form>
      </div>
    </section>`;

  const sectionsJson = JSON.stringify(published.sections ?? [], null, 2);
  const copyJs = `<script>document.addEventListener("click",function(e){var b=e.target.closest("[data-copy]");if(!b)return;var u=location.origin+b.dataset.copy,t=b.textContent;function ok(){b.textContent="Copied ✓";setTimeout(function(){b.textContent=t},1200)}try{navigator.clipboard.writeText(u).then(ok,function(){prompt("Copy:",u)})}catch(_){prompt("Copy:",u)}})</script>`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>VGB · Admin</title><style>${ADMIN_CSS}
.tabs{display:flex;gap:6px}.tabs a{color:var(--muted);padding:8px 14px;border-radius:999px;font-weight:600;font-size:13.5px;border:1px solid transparent}.tabs a.on{color:var(--ink);border-color:var(--line);background:var(--surface)}.tabs a:hover{text-decoration:none;color:var(--ink)}
.stats{display:grid;grid-template-columns:repeat(2,1fr);gap:16px;margin-bottom:16px}.stats .card{margin:0}
.num{font-size:34px;font-weight:800;color:var(--gold);line-height:1;letter-spacing:-.02em}
.actions form{display:inline}
textarea{min-height:360px}
code{color:var(--ink)}
@media(max-width:700px){.stats{grid-template-columns:1fr}}</style></head><body>
<header class="bar"><div class="mark">VIBRAL<span>.</span></div><nav class="tabs"><a href="/admin" class="on">VGB</a><a href="/admin/custom">Custom</a></nav><span></span></header>
<main>
  <div class="stats">
    <section class="card"><div class="num">${activeCount}</div><div class="muted small" style="margin-top:8px">Active subscribers</div></section>
    <section class="card"><div class="num">$${(activeCount * VGB_PRICE).toLocaleString('en-US')}</div><div class="muted small" style="margin-top:8px">Monthly recurring</div></section>
  </div>

  ${draftCard}
  ${liveCard}
  ${weeklyCard}

  <section class="card"><h2>Subscribers <span class="muted">${activeCount}</span></h2>${activeCount ? `<table><thead><tr><th>Email</th><th>Status</th><th>Joined</th><th></th></tr></thead><tbody>${subscriberRows}</tbody></table>` : '<p class="muted">No active subscribers yet.</p>'}</section>

  <section class="card">
    <h2>Edit VGB content</h2>
    <p class="muted small">Modifie les sections en JSON. Chaque section a: <code>num</code>, <code>title</code>, <code>lead</code>, <code>cards</code> (array de {label, title, body}), <code>insight</code>, et optionnellement <code>weeklyUpdate</code> (box "This week" en or). Clique <b>Save & publish</b> pour pusher les changements live à tous les abonnés.</p>
    <form method="POST" action="/admin/save">
      <div class="row" style="margin:14px 0 12px"><input type="text" name="weekLabel" value="${escHtml(published.weekLabel ?? '')}" placeholder="Week label, e.g. Week of June 16, 2026"></div>
      <textarea name="sectionsJson">${escHtml(sectionsJson)}</textarea>
      <button type="submit">Save & publish to all subscribers →</button>
    </form>
  </section>
</main>${copyJs}</body></html>`;
}

function hasDash(doc) {
  return !!(doc && Array.isArray(doc.sections) && doc.sections.some((x) => /this week/i.test(x.num || '') && x.dashboard));
}

// Monthly VGB price used for the MRR card (set VGB_PRICE on Railway if it changes)
const VGB_PRICE = Number(process.env.VGB_PRICE) || 97;

function fmtDate(d) {
  const t = d ? new Date(d) : null;
  return t && !isNaN(t) ? t.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—';
}

function escHtml(str) {
  return String(str)
    .replace(/&/g,'&amp;')
    .replace(/</g,'&lt;')
    .replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;');
}

module.exports = { renderAdminDashboard };
