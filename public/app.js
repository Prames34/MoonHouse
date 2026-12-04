const $ = s => document.querySelector(s);
const rs = n => 'Rs ' + Number(n).toLocaleString();
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function renderFooter(info = {}) {
  const name = info.name || 'MoonHouse', developer = info.developer || name;
  let website = location.origin;
  try { const candidate = new URL(info.baseUrl || website, location.origin); if (['http:', 'https:'].includes(candidate.protocol)) website = candidate.href.replace(/\/$/, ''); } catch {}
  let footer = document.querySelector('.site-footer');
  if (!footer) { footer = document.createElement('footer'); footer.className = 'site-footer'; document.body.appendChild(footer); }
  footer.innerHTML = `<div class="footer-inner"><span>© ${new Date().getFullYear()} ${esc(name)}. All rights reserved.</span><span>Developed by ${esc(developer)}</span><span>Website: <a href="${esc(website)}">${esc(website)}</a></span></div>`;
}
async function api(p, m = 'GET', b) {
  const r = await fetch('/api' + p, { method: m, headers: { 'Content-Type': 'application/json', Authorization: localStorage.t || '' }, body: b ? JSON.stringify(b) : undefined });
  if (r.status === 401) { localStorage.clear(); location = '/'; }
  const text = await r.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = {}; }
  if (!r.ok && !data.error) data.error = `Request failed (${r.status})`;
  return data;
}
function guard(role) { if (!localStorage.t || (localStorage.role !== role && localStorage.role !== 'admin')) location = '/'; }
function live(fn) { fn(); io().on('update', fn); }
function toast(m) { const t = document.createElement('div'); t.className = 'toast'; t.textContent = m; document.body.appendChild(t); setTimeout(() => t.remove(), 2200); }
function head() {
  const L = { admin: [['Admin', 'admin.html'], ['Waiter', 'waiter.html'], ['Kitchen', 'kitchen.html']], waiter: [['Waiter', 'waiter.html']], kitchen: [['Kitchen', 'kitchen.html']] }[localStorage.role] || [];
  document.body.insertAdjacentHTML('afterbegin', `<header><div class=brand>🍽 MoonHouse</div><nav>${L.map(([n, h]) => `<a href=${h} class="${location.pathname.endsWith(h) ? 'on' : ''}">${n}</a>`).join('')}</nav><div class=user>${localStorage.name}<button class=ghost onclick="localStorage.clear();location='/'">Logout</button></div></header>`);
  renderFooter();
  fetch('/api/public/site').then(r=>r.json()).then(renderFooter).catch(()=>{});
}
