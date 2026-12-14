const net = require('net');
const QRCode = require('qrcode');
const express = require('express'), http = require('http'), fs = require('fs'), crypto = require('crypto');
const app = express(), srv = http.createServer(app), io = require('socket.io')(srv);
if (process.env.RENDER_SERVICE_ID) app.set('trust proxy', 1);
app.use(express.json({ limit: '4mb' }));
app.use(express.static(require('path').join(__dirname, 'public')));

const F = require('path').join(__dirname, 'db.json');
const hash = p => crypto.scryptSync(p, 'MoonHouse', 32).toString('hex');
const legacyHash = p => crypto.scryptSync(p, 'restoro', 32).toString('hex');
const id = () => crypto.randomUUID().slice(0, 8);
const menuUploadDir = require('path').join(__dirname, 'public', 'uploads');
function saveMenuPhoto(data) {
  const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/.exec(String(data || ''));
  if (!match) throw new Error('Menu photos must be JPEG images. Choose a photo or use the camera button.');
  const image = Buffer.from(match[1], 'base64');
  if (image.length > 2 * 1024 * 1024) throw new Error('Photo is too large. Choose a smaller image.');
  if (image[0] !== 0xff || image[1] !== 0xd8) throw new Error('Invalid JPEG image.');
  fs.mkdirSync(menuUploadDir, { recursive: true });
  const filename = `${crypto.randomUUID()}.jpg`;
  fs.writeFileSync(require('path').join(menuUploadDir, filename), image);
  return `/uploads/${filename}`;
}

let db = fs.existsSync(F) ? JSON.parse(fs.readFileSync(F)) : {
  users: [['Admin', 'admin', 'admin123', 'admin'], ['Waiter', 'waiter', 'waiter123', 'waiter'], ['Chef', 'chef', 'chef123', 'kitchen']]
    .map(([name, username, p, role]) => ({ id: id(), name, username, password: hash(p), role })),
  tables: [1, 2, 3, 4, 5, 6].map(n => ({ id: id(), name: 'T' + n, status: 'free' })),
  menu: [['Momo', 'Food', 180], ['Chowmein', 'Food', 200], ['Thukpa', 'Food', 220], ['Tea', 'Drink', 40], ['Cola', 'Drink', 80]]
    .map(([name, category, price]) => ({ id: id(), name, category, price, available: true })),
  orders: []
};
Object.assign(db, { stock: db.stock || [], stockCategories: db.stockCategories || [], dayBalances: db.dayBalances || [], members: db.members || [], ledger: db.ledger || [], rooms: db.rooms || [], reservations: db.reservations || [], tableReservations: db.tableReservations || [], feedback: db.feedback || [], settings: db.settings || { name: 'MoonHouse', vat: 13, printers: {} } });
db.settings.baseUrl = db.settings.baseUrl || '';
db.settings.developer = db.settings.developer || db.settings.name || 'MoonHouse';
db.settings.fonepayMerchant = db.settings.fonepayMerchant || '';
db.settings.fonepayQrUrl = db.settings.fonepayQrUrl || '';
db.printJobs = db.printJobs || [];
db.invoiceSeq = db.invoiceSeq || 0;
db.menu.forEach(m => { m.dept = m.dept || (m.category === 'Drink' ? 'bar' : 'kitchen'); if (!Number.isFinite(+m.stockQty) || (m.stockId && +m.stockQty <= 0)) m.stockQty = m.stockId ? 1 : 0; });
db.stock.forEach(x => { x.unitCost = +x.unitCost || 0; });
const save = () => { fs.writeFileSync(F, JSON.stringify(db, null, 1)); io.emit('update'); };
const newQrToken = () => crypto.randomBytes(18).toString('base64url');
const newOrderPin = () => String(crypto.randomInt(100000, 1000000));
if (db.tables.some(t => !t.qr || !t.orderPin)) {
  db.tables.forEach(t => { if (!t.qr) t.qr = newQrToken(); if (!t.orderPin) t.orderPin = newOrderPin(); });
  save();
}

// Auth: token -> user. admin passes every role check.
const sessions = new Map();
const auth = (...roles) => (q, s, n) => {
  const u = sessions.get(q.headers.authorization);
  if (!u) return s.sendStatus(401);
  if (roles.length && u.role !== 'admin' && !roles.includes(u.role)) return s.sendStatus(403);
  q.user = u; n();
};

app.post('/api/login', (q, s) => {
  const password = q.body.password || '';
  const u = db.users.find(u => u.username === q.body.username);
  if (!u) return s.status(400).json({ error: 'Bad login' });
  if (u.password !== hash(password)) {
    if (u.password !== legacyHash(password)) return s.status(400).json({ error: 'Bad login' });
    u.password = hash(password);
    save();
  }
  const t = crypto.randomUUID(); sessions.set(t, u);
  s.json({ token: t, role: u.role, name: u.name });
});

app.get('/api/state', auth(), (q, s) => {
  const tables = q.user.role === 'kitchen' ? db.tables.map(({ orderPin, ...t }) => t) : db.tables;
  s.json({ tables, menu: db.menu, stock: db.stock, stockCategories: db.stockCategories, members: db.members, rooms: db.rooms, reservations: db.reservations, tableReservations: db.tableReservations, feedback: db.feedback, settings: db.settings, orders: db.orders.filter(o => !o.paid),
    users: q.user.role === 'admin' ? db.users.map(({ password, ...u }) => u) : [] });
});
app.get('/api/orders/history', auth('admin','waiter'), (q, s) => {
  const query = cleanText(q.query.q, 80).toLowerCase();
  const rows = db.orders.filter(o => q.query.status === 'open' ? !o.paid : q.query.status === 'paid' ? o.paid : true)
    .filter(o => !query || [o.invoiceNo, o.id, o.waiter, o.tableName, o.paymentRef, ...(o.items||[]).map(i=>i.name)].some(v=>String(v||'').toLowerCase().includes(query)))
    .sort((a,b)=>(b.paidAt||b.createdAt)-(a.paidAt||a.createdAt));
  s.json(rows.map(o=>({ ...o, tableName:o.tableName || (db.tables.find(t=>t.id===o.tableId)||{}).name || 'Takeaway', invoiceNo:o.invoiceNo || `INV-${new Date(o.paidAt||o.createdAt).getFullYear()}-${o.id.toUpperCase()}` })));
});

// Admin CRUD: menu, tables, users
const C = '/api/:c(menu|tables|users|stock|members)';
app.post(C, auth('admin'), (q, s) => {
  const c = q.params.c, b = { ...q.body, id: id() };
  if (c === 'menu') {
    if (b.stockId && !db.stock.some(x => x.id === b.stockId)) return s.status(400).json({ error: 'Choose an existing stock item or select No stock link' });
    b.price = +b.price; b.stockQty = b.stockId ? Math.max(0.001, +b.stockQty || 1) : 0; b.available = true;
    try { b.imageUrl = b.imageData ? saveMenuPhoto(b.imageData) : ''; } catch (err) { return s.status(400).json({ error: err.message }); }
    delete b.imageData;
  }
  if (c === 'tables') { b.status = 'free'; b.qr = newQrToken(); b.orderPin = newOrderPin(); }
  if (c === 'stock') {
    b.name = cleanText(b.name, 80); if (!b.name) return s.status(400).json({ error: 'Enter an inventory item name' });
    b.category = cleanText(b.category, 60); b.unit = cleanText(b.unit, 20); b.qty = Math.max(0, +b.qty || 0); b.min = Math.max(0, +b.min || 0); b.unitCost = Math.max(0, +b.unitCost || 0);
    const method=['cash','fonepay','card'].includes(q.body.paymentMethod)?q.body.paymentMethod:'cash';
    if (q.body.recordPurchase === 'on' && b.qty*b.unitCost > 0) db.ledger.push({ id: id(), type:'expense', amount:b.qty*b.unitCost, category:'Stock purchase', paymentMethod:method, note:`${b.name} opening stock +${b.qty}`, date:day(Date.now()), ts:Date.now() });
  }
  if (c === 'members') b.discount = +b.discount || 0;
  if (c === 'users') b.password = hash(b.password);
  db[c].push(b); save(); s.json({ ok: 1 });
});
app.delete(C + '/:id', auth('admin'), (q, s) => {
  if (q.params.c === 'stock' && db.menu.some(m => m.stockId === q.params.id)) return s.status(409).json({ error: 'Unlink this stock item from its menu items before deleting it' });
  if (q.params.c === 'menu') {
    const item = db.menu.find(x => x.id === q.params.id);
    if (item && item.imageUrl && item.imageUrl.startsWith('/uploads/')) {
      const file = require('path').join(menuUploadDir, require('path').basename(item.imageUrl));
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
  }
  db[q.params.c] = db[q.params.c].filter(x => x.id !== q.params.id); save(); s.json({ ok: 1 });
});
app.post('/api/menu/:id/toggle', auth('admin'), (q, s) => {
  const m = db.menu.find(m => m.id === q.params.id); if (m) m.available = !m.available; save(); s.json({ ok: 1 });
});
app.post('/api/stock-categories', auth('admin'), (q, s) => {
  const name = cleanText(q.body.name, 60);
  if (!name) return s.status(400).json({ error: 'Enter a category name' });
  if (db.stockCategories.some(x => x.name.toLowerCase() === name.toLowerCase())) return s.status(409).json({ error: 'That category already exists' });
  const category = { id: id(), name }; db.stockCategories.push(category); save(); s.json({ ok: 1, category });
});
app.delete('/api/stock-categories/:id', auth('admin'), (q, s) => { db.stockCategories = db.stockCategories.filter(x => x.id !== q.params.id); save(); s.json({ ok: 1 }); });
app.post('/api/tables/:id/rotate-code', auth('waiter'), (q, s) => {
  const t = db.tables.find(x => x.id === q.params.id); if (!t) return s.sendStatus(404);
  t.orderPin = newOrderPin(); save(); s.json({ ok: 1, orderPin: t.orderPin });
});

// Waiter: place order (adds to table's open order), pay
const cleanText = (v, max) => String(v || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max);
function placeOrder(t, rawItems, waiter, note) {
  const requested = (Array.isArray(rawItems) ? rawItems : []).slice(0, 50).filter(i => i && typeof i === 'object');
  for (const i of requested) { const m = db.menu.find(m => m.id === i.menuId && m.available); if (m?.stockId && !db.stock.some(x => x.id === m.stockId)) return { error: `${m.name} is linked to an inventory item that no longer exists` }; }
  const items = requested.map(i => {
    const m = db.menu.find(m => m.id === i.menuId && m.available);
    const qty = Math.min(50, Math.max(1, +i.qty | 0)), st = m && db.stock.find(x => x.id === m.stockId), stockQty = st ? Math.max(0, +m.stockQty || 0) : 0;
    return m && { menuId: m.id, stockId: st && st.id || '', name: m.name, price: m.price, qty, dept: m.dept, note: cleanText(i.note, 140), status: 'pending', stockQty, cost: st ? stockQty * (+st.unitCost || 0) : 0 };
  }).filter(Boolean);
  if (!items.length) return { error: 'There are no available items in this order' };
  const required = new Map();
  items.forEach(i => { if (i.stockId && i.stockQty > 0) required.set(i.stockId, (required.get(i.stockId) || 0) + i.qty * i.stockQty); });
  for (const [stockId, qty] of required) { const st = db.stock.find(x => x.id === stockId); if (!st || st.qty < qty) return { error: `${st ? st.name : 'Linked inventory'} has only ${st ? st.qty : 0} ${st ? st.unit || 'units' : 'units'} available` }; }
  let o = db.orders.find(o => o.tableId === t.id && !o.paid);
  if (!o) db.orders.push(o = { id: id(), tableId: t.id, waiter, items: [], paid: false, createdAt: Date.now() });
  note = cleanText(note, 200); if (note) (o.notes = o.notes || []).push(note);
  o.items.push(...items); t.status = 'occupied';
  items.forEach(i => { const st = i.stockId && db.stock.find(x => x.id === i.stockId); if (st) st.qty = Math.max(0, st.qty - i.qty * i.stockQty); });
  save();
  ['kitchen', 'bar'].forEach(d => { const it = items.filter(i => i.dept === d); if (it.length) dispatchTicket(d, t.name, it, note); });
  return { ok: 1 };
}
app.post('/api/orders', auth('waiter'), (q, s) => {
  const t = db.tables.find(t => t.id === q.body.tableId); if (!t) return s.sendStatus(400);
  const result = placeOrder(t, q.body.items, q.user.name, q.body.note); if (result.error) return s.status(result.error.startsWith('There are no') ? 400 : 409).json(result); s.json(result);
});
app.post('/api/orders/:id/pay', auth('waiter'), (q, s) => {
  const o = db.orders.find(o => o.id === q.params.id); if (!o) return s.sendStatus(404);
  if (o.paid) return s.status(409).json({ error: 'This order has already been paid' });
  const paymentMethod = ['cash','fonepay','card','due'].includes(q.body.paymentMethod) ? q.body.paymentMethod : 'cash';
  const paymentRef = cleanText(q.body.paymentRef, 80);
  if (paymentMethod === 'fonepay' && !paymentRef) return s.status(400).json({ error: 'Enter the Fonepay transaction reference after confirming payment' });
  const customerName = cleanText(q.body.customerName, 100), customerPhone = cleanText(q.body.customerPhone, 30), customerEmail = cleanText(q.body.customerEmail, 120);
  if (paymentMethod === 'due') {
    if (!customerName) return s.status(400).json({ error: 'Enter the customer name for a due invoice' });
    if ((customerPhone.match(/\d/g) || []).length < 7 || (customerPhone.match(/\d/g) || []).length > 15) return s.status(400).json({ error: 'Enter a valid customer mobile number' });
    if (customerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) return s.status(400).json({ error: 'Enter a valid email or leave it blank' });
  }
  const sub = o.items.reduce((a, i) => a + i.price * i.qty, 0);
  const d = Math.min(100, Math.max(0, +q.body.discount || 0));
  const discount = Math.round(sub * d / 100), vat = Math.round((sub - discount) * db.settings.vat / 100), total = sub - discount + vat;
  const received = paymentMethod === 'due' ? 0 : paymentMethod === 'cash' ? (+q.body.cashReceived || total) : total;
  if (paymentMethod === 'cash' && received < total) return s.status(400).json({ error: 'Cash received must cover the invoice total' });
  o.paid = true; o.paidAt = Date.now(); o.sub = sub; o.disc = discount; o.vat = vat; o.total = total;
  o.paymentMethod = paymentMethod; o.paymentRef = paymentRef; o.cashReceived = received;
  o.amountPaid = received; o.dueBalance = total - received; o.paymentStatus = o.dueBalance > 0 ? 'due' : 'paid';
  if (paymentMethod === 'due') { o.customer = { name: customerName, phone: customerPhone, email: customerEmail }; }
  o.changeDue = Math.max(0, o.cashReceived - o.total); o.invoiceNo = `INV-${new Date(o.paidAt).getFullYear()}-${String(++db.invoiceSeq).padStart(6,'0')}`;
  const t = db.tables.find(t => t.id === o.tableId); if (t) { t.status = 'free'; t.orderPin = newOrderPin(); }
  o.tableName = t && t.name || 'Takeaway';
  const mb = db.members.find(m => m.id === q.body.memberId); o.member = mb && mb.name;
  if (received > 0) db.ledger.push({ id: id(), type: 'sale', amount: received, category: 'Sales', paymentMethod, note: `${o.invoiceNo} - Table ${o.tableName}${o.member ? ' - ' + o.member : ''}`, date: day(Date.now()), ts: Date.now() });
  printRaw(db.settings.printers.bill, invoiceText(o));
  save(); s.json({ ok: 1, order: o });
});
app.get('/api/customers/due', auth('admin'), (q, s) => {
  const orders = db.orders.filter(o => o.paid && (+o.dueBalance || 0) > 0).sort((a,b)=>(a.paidAt||0)-(b.paidAt||0));
  const customers = new Map();
  orders.forEach(o => {
    const c = o.customer || {}, key = c.phone || c.name || o.id;
    if (!customers.has(key)) customers.set(key, { name: c.name || 'Customer', phone: c.phone || '', email: c.email || '', dueBalance: 0, invoices: [] });
    const row = customers.get(key); row.dueBalance += +o.dueBalance || 0;
    row.invoices.push({ id: o.id, invoiceNo: o.invoiceNo, tableName: o.tableName, dueBalance: +o.dueBalance || 0, total: +o.total || 0, paidAt: o.paidAt });
  });
  s.json([...customers.values()].sort((a,b)=>b.dueBalance-a.dueBalance));
});
app.post('/api/orders/:id/collect-due', auth('admin','waiter'), (q, s) => {
  const o = db.orders.find(x => x.id === q.params.id && x.paid);
  if (!o || !(+o.dueBalance > 0)) return s.status(404).json({ error: 'No outstanding balance found for this invoice' });
  const amount = +q.body.amount, method = ['cash','fonepay','card'].includes(q.body.paymentMethod) ? q.body.paymentMethod : 'cash', ref = cleanText(q.body.paymentRef, 80);
  if (!(amount > 0) || amount > o.dueBalance) return s.status(400).json({ error: 'Enter an amount greater than zero and no more than the outstanding balance' });
  if (method === 'fonepay' && !ref) return s.status(400).json({ error: 'Enter the Fonepay transaction reference' });
  o.amountPaid = (+o.amountPaid || 0) + amount; o.dueBalance = Math.max(0, o.dueBalance - amount); o.paymentStatus = o.dueBalance ? 'partial' : 'paid';
  (o.duePayments = o.duePayments || []).push({ amount, method, ref, at: Date.now(), by: q.user.name });
  db.ledger.push({ id: id(), type: 'sale', amount, category: 'Due collection', paymentMethod: method, note: `${o.invoiceNo} - ${o.customer?.name || 'Customer'}${ref ? ' - ' + ref : ''}`, date: day(Date.now()), ts: Date.now() });
  save(); s.json({ ok: 1, dueBalance: o.dueBalance });
});
app.post('/api/orders/:id/print-invoice', auth('waiter'), (q, s) => {
  const o = db.orders.find(x => x.id === q.params.id && x.paid);
  if (!o) return s.sendStatus(404);
  printRaw(db.settings.printers.bill, invoiceText(o)); s.json({ ok: 1 });
});
app.post('/api/orders/:id/print-bill', auth('waiter'), async (q, s) => {
  const o = db.orders.find(x => x.id === q.params.id && !x.paid);
  if (!o) return s.status(404).json({ error: 'Open order not found' });
  const sub = o.items.reduce((a, i) => a + i.price * i.qty, 0), percent = Math.min(100, Math.max(0, +q.body.discount || 0));
  const discount = Math.round(sub * percent / 100), vat = Math.round((sub - discount) * db.settings.vat / 100), total = sub - discount + vat;
  const table = db.tables.find(t => t.id === o.tableId), bill = { billNo: `BILL-${o.id.toUpperCase()}`, createdAt: Date.now(), tableName: table?.name || 'Takeaway', waiter: o.waiter, items: o.items.map(i => ({ name: i.name, qty: i.qty, price: i.price })), sub, discount, vat, total };
  const content = customerBillText(bill), hosted = Boolean(process.env.RENDER || process.env.RENDER_SERVICE_ID), printer = db.settings.printers.bill?.ip ? db.settings.printers.bill : hosted ? { ip: '127.0.0.1', port: 9100 } : null;
  if (printer && (hosted || db.settings.baseUrl)) {
    db.printJobs.push({ id: id(), dept: 'bill', ip: printer.ip, port: printer.port || 9100, content, createdAt: Date.now(), claimedAt: 0 }); save();
    return s.json({ ok: 1, queued: true, bill });
  }
  const printed = printer ? await printRaw(printer, content) : false;
  s.json({ ok: 1, printed, bill });
});

// Kitchen: item status
app.post('/api/orders/:id/items/:i/status', auth('kitchen'), (q, s) => {
  const o = db.orders.find(o => o.id === q.params.id), i = o && o.items[+q.params.i];
  if (!i || !['pending', 'preparing', 'ready'].includes(q.body.status)) return s.sendStatus(400);
  i.status = q.body.status; save(); s.json({ ok: 1 });
});

// ---- printing (network ESC/POS, port 9100) ----
const day = t => { const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kathmandu', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(t)), v = Object.fromEntries(p.map(x => [x.type, x.value])); return `${v.year}-${v.month}-${v.day}`; };
const ticket = (ty, tb, it, note) => `${db.settings.name}\n${ty}  Table ${tb}  ${new Date().toLocaleTimeString()}\n--------------------------------\n` + it.map(i => `${i.qty} x ${i.name}` + (i.note ? `\n   * ${i.note}` : '')).join('\n') + (note ? `\nNOTE: ${note}` : '');
function invoiceText(o) {
  const name = o.tableName || (db.tables.find(t => t.id === o.tableId) || {}).name || 'Takeaway';
  return `${db.settings.name}\nTAX INVOICE\nInvoice: ${o.invoiceNo}\nDate: ${new Date(o.paidAt).toLocaleString()}\nTable: ${name}  Staff: ${o.waiter}\n--------------------------------\n` +
    o.items.map(i => `${i.qty} x ${i.name}  ${i.price * i.qty}`).join('\n') +
    `\n--------------------------------\nSubtotal ${o.sub}\nDiscount ${o.disc}\nVAT ${o.vat}\nTOTAL ${o.total}\nPayment: ${(o.paymentMethod || 'cash').toUpperCase()}` +
    (o.dueBalance > 0 ? `\nPAID ${o.amountPaid || 0}\nBALANCE DUE ${o.dueBalance}\nCustomer: ${o.customer?.name || ''}  ${o.customer?.phone || ''}` : '') +
    (o.paymentRef ? `\nFonepay reference: ${o.paymentRef}` : '') + (o.changeDue ? `\nCash received ${o.cashReceived}\nChange ${o.changeDue}` : '') + '\n\nThank you!';
}
function customerBillText(b) {
  return `${db.settings.name}\nCUSTOMER BILL · PAYMENT DUE\nBill: ${b.billNo}\n${new Date(b.createdAt).toLocaleString()}\nTable: ${b.tableName}  Staff: ${b.waiter}\n--------------------------------\n` +
    b.items.map(i => `${i.qty} x ${i.name}  ${i.price * i.qty}`).join('\n') +
    `\n--------------------------------\nSubtotal ${b.sub}\nDiscount ${b.discount}\nVAT ${b.vat}\nAMOUNT DUE ${b.total}\n\nPlease choose cash, Fonepay, or another payment method when ready.\nThis is a bill; payment has not been recorded.`;
}

function printRaw(p, text) {
  return new Promise(resolve => {
    if (!p || !p.ip) {
      console.error('[PRINTER] No printer IP configured');
      return resolve(false);
    }

    const c = new net.Socket();
    let finished = false;

    const done = (ok, error) => {
      if (finished) return;
      finished = true;

      if (error) {
        console.error('[PRINTER ERROR]', p.ip, error);
      } else {
        console.log('[PRINTER]', p.ip, ok ? 'Data sent' : 'Failed');
      }

      resolve(ok);
      if (!c.destroyed) c.destroy();
    };

    c.setTimeout(5000);

    c.on('connect', () => {
      console.log('[PRINTER] Connected:', p.ip);

      const data = Buffer.concat([
        Buffer.from(text, 'utf8'),
        Buffer.from([0x1D, 0x56, 0x00])
      ]);

      c.end(data, () => done(true));
    });

    c.on('error', err => done(false, err.message));

    c.on('timeout', () => {
      done(false, 'Printer connection timeout');
    });

    c.connect(Number(p.port) || 9100, p.ip);
  });
}

function dispatchTicket(dept, table, items, note) {
  const hosted = Boolean(process.env.RENDER || process.env.RENDER_SERVICE_ID);
  const printer = db.settings.printers[dept] && db.settings.printers[dept].ip
    ? db.settings.printers[dept]
    : hosted ? { ip: '127.0.0.1', port: 9100 } : null;
  const content = ticket(dept === 'bar' ? 'BOT' : 'KOT', table, items, note);
  if (!printer || !printer.ip) return;
  // Hosted servers cannot reach the restaurant's LAN directly, so the local agent prints queued tickets.
  if (hosted || db.settings.baseUrl) {
    db.printJobs.push({ id: id(), dept, ip: printer.ip, port: printer.port || 9100, content, createdAt: Date.now(), claimedAt: 0 });
    save();
    return;
  }
  printRaw(printer, content);
}

// ---- ledger, stock, settings, table move ----
app.get('/api/ledger', auth('admin'), (q, s) => s.json(db.ledger.filter(e => (!q.query.from || e.date >= q.query.from) && (!q.query.to || e.date <= q.query.to)).slice().reverse()));
function dailyTill(date) {
  const opening = db.dayBalances.find(x => x.date === date) || { cashOpening: 0, fonepayOpening: 0 }, entries = db.ledger.filter(e => e.date === date);
  const total = (type, method) => entries.filter(e => e.type === type && (e.paymentMethod || 'cash') === method).reduce((n,e)=>n+(+e.amount||0),0);
  const cashSales = total('sale','cash'), fonepaySales = total('sale','fonepay'), cashExpenses = total('expense','cash'), fonepayExpenses = total('expense','fonepay');
  return { date, cashOpening: +opening.cashOpening||0, fonepayOpening: +opening.fonepayOpening||0, cashSales, fonepaySales, cashExpenses, fonepayExpenses, cardSales: total('sale','card'), cashExpected: (+opening.cashOpening||0)+cashSales-cashExpenses, fonepayExpected: (+opening.fonepayOpening||0)+fonepaySales-fonepayExpenses };
}
app.get('/api/day-balance', auth('admin'), (q,s)=>{const date=/^\d{4}-\d{2}-\d{2}$/.test(q.query.date||'')?q.query.date:day(Date.now());s.json(dailyTill(date))});
app.post('/api/day-balance', auth('admin'), (q,s)=>{
  const date=String(q.body.date||'');if(!/^\d{4}-\d{2}-\d{2}$/.test(date))return s.status(400).json({error:'Choose a valid business date'});
  const cashOpening=+q.body.cashOpening,fonepayOpening=+q.body.fonepayOpening;if(!Number.isFinite(cashOpening)||cashOpening<0||!Number.isFinite(fonepayOpening)||fonepayOpening<0)return s.status(400).json({error:'Opening balances must be zero or greater'});
  let row=db.dayBalances.find(x=>x.date===date);if(!row){row={date};db.dayBalances.push(row)}row.cashOpening=cashOpening;row.fonepayOpening=fonepayOpening;save();s.json(dailyTill(date));
});
app.post('/api/expense', auth('admin'), (q, s) => {
  const a = +q.body.amount; if (!(a > 0)) return s.sendStatus(400);
  const paymentMethod=['cash','fonepay','card'].includes(q.body.paymentMethod)?q.body.paymentMethod:'cash';
  db.ledger.push({ id: id(), type: 'expense', amount: a, category: cleanText(q.body.category,60) || 'General', paymentMethod, note: cleanText(q.body.note,200), date: day(Date.now()), ts: Date.now() });
  save(); s.json({ ok: 1 });
});
app.delete('/api/ledger/:id', auth('admin'), (q, s) => { db.ledger = db.ledger.filter(e => e.id !== q.params.id); save(); s.json({ ok: 1 }); });
app.post('/api/stock/:id/restock', auth('admin'), (q, s) => {
  const st = db.stock.find(x => x.id === q.params.id), n = +q.body.qty, c = +q.body.cost || 0, paymentMethod=['cash','fonepay','card'].includes(q.body.paymentMethod)?q.body.paymentMethod:'cash'; if (!st || !(n > 0) || c < 0) return s.status(400).json({error:'Enter a valid quantity and purchase cost'});
  const oldQty = st.qty; if (c > 0) st.unitCost = ((oldQty * (+st.unitCost || 0)) + c) / (oldQty + n);
  st.qty += n;
  if (c > 0) db.ledger.push({ id: id(), type: 'expense', amount: c, category: 'Stock purchase', paymentMethod, note: `${st.name} +${n}`, date: day(Date.now()), ts: Date.now() });
  save(); s.json({ ok: 1 });
});
app.post('/api/settings', auth('admin'), (q, s) => {
  const b = q.body, p = db.settings.printers; db.settings.name = b.name || 'MoonHouse'; db.settings.vat = +b.vat || 0;
  db.settings.developer = String(b.developer || '').trim().slice(0, 100) || db.settings.name;
  db.settings.baseUrl = String(b.baseUrl || '').trim().replace(/\/+$/, '');
  db.settings.fonepayMerchant = cleanText(b.fonepayMerchant, 100);
  const qrUrl = String(b.fonepayQrUrl || '').trim();
  db.settings.fonepayQrUrl = /^https:\/\//i.test(qrUrl) ? qrUrl.slice(0, 500) : '';
  for (const k of ['kitchen', 'bar', 'bill']) p[k] = { ip: b[k + 'Ip'] || '', port: +b[k + 'Port'] || 9100 };
  save(); s.json({ ok: 1 });
});
app.get('/api/print/jobs', auth('admin'), (q, s) => {
  const now = Date.now(), jobs = db.printJobs.filter(j => !j.claimedAt || now - j.claimedAt > 30000).slice(0, 10);
  jobs.forEach(j => { j.claimedAt = now; });
  if (jobs.length) save();
  s.json(jobs);
});
app.post('/api/print/jobs/:id/ack', auth('admin'), (q, s) => {
  const before = db.printJobs.length;
  db.printJobs = db.printJobs.filter(j => j.id !== q.params.id);
  if (db.printJobs.length !== before) save();
  s.json({ ok: 1 });
});
app.post('/api/print/jobs/:id/retry', auth('admin'), (q, s) => {
  const job = db.printJobs.find(j => j.id === q.params.id);
  if (!job) return s.sendStatus(404);
  job.claimedAt = 0; save(); s.json({ ok: 1 });
});
app.post('/api/orders/:id/move', auth('waiter'), (q, s) => {
  const o = db.orders.find(o => o.id === q.params.id && !o.paid), n = db.tables.find(t => t.id === q.body.tableId && t.status === 'free');
  if (!o || !n) return s.sendStatus(400);
  const old = db.tables.find(t => t.id === o.tableId); if (old) old.status = 'free';
  n.status = 'occupied'; o.tableId = n.id; save(); s.json({ ok: 1 });
});
app.get('/api/report', auth('admin'), (q, s) => {
  const L = db.ledger, sum = (t, d) => L.filter(e => e.type === t && (!d || e.date === d)).reduce((a, e) => a + e.amount, 0), td = day(Date.now()), top = {};
  db.orders.filter(o => o.paid).forEach(o => o.items.forEach(i => top[i.name] = (top[i.name] || 0) + i.qty));
  const cogs = d => db.orders.filter(o => o.paid && (!d || day(o.paidAt) === d)).reduce((n,o)=>n+o.items.reduce((a,i)=>a+(+i.cost||0)*i.qty,0),0);
  const days = [...Array(7)].map((_, k) => { const d = day(Date.now() - (6 - k) * 864e5); return { d, sales: sum('sale', d), exp: sum('expense', d), cogs:cogs(d) }; });
  s.json({ today: { sales: sum('sale', td), exp: sum('expense', td), cogs:cogs(td) }, days, top: Object.entries(top).sort((a, b) => b[1] - a[1]).slice(0, 5) });
});

// QR self-order: a random per-table token identifies the table without a login.
const qrHits = new Map(), qrPinAttempts = new Map();
const tableForQr = token => db.tables.find(t => t.qr === token);
app.get('/api/public/site', (q, s) => s.json({ name: db.settings.name, developer: db.settings.developer, baseUrl: db.settings.baseUrl }));
app.get('/api/public/rooms', (q, s) => s.json({ name: db.settings.name, rooms: db.rooms.filter(r => r.status !== 'occupied') }));
// Basic hotel and guest experience modules. External booking channels require their own credentials/integrations.
app.post('/api/rooms', auth('admin'), (q, s) => {
  const room = { id: id(), name: cleanText(q.body.name, 60), type: cleanText(q.body.type, 60), rate: Math.max(0, +q.body.rate || 0), status: 'available' };
  if (!room.name) return s.status(400).json({ error: 'Room name is required' });
  db.rooms.push(room); save(); s.json({ ok: 1, room });
});
app.delete('/api/rooms/:id', auth('admin'), (q, s) => {
  if (db.reservations.some(r => r.roomId === q.params.id && !['cancelled','checked-out'].includes(r.status))) return s.status(409).json({ error: 'Cancel or check out active reservations before removing this room' });
  db.rooms = db.rooms.filter(x => x.id !== q.params.id); save(); s.json({ ok: 1 });
});
app.post('/api/reservations', auth('admin'), (q, s) => {
  const b = q.body, room = db.rooms.find(x => x.id === b.roomId);
  if (!room || !b.guest || !b.checkIn || !b.checkOut || b.checkOut <= b.checkIn) return s.status(400).json({ error: 'Enter a guest, room, and valid stay dates' });
  const conflict = db.reservations.some(x => x.roomId === room.id && !['cancelled','checked-out'].includes(x.status) && x.checkIn < b.checkOut && x.checkOut > b.checkIn);
  if (conflict) return s.status(409).json({ error: 'Room is already reserved for those dates' });
  const r = { id: id(), roomId: room.id, guest: cleanText(b.guest, 100), phone: cleanText(b.phone, 30), checkIn: b.checkIn, checkOut: b.checkOut, guests: Math.max(1, +b.guests || 1), status: 'booked', createdAt: Date.now() };
  db.reservations.push(r); save(); s.json({ ok: 1, reservation: r });
});
app.post('/api/public/reservations', (q, s) => {
  const b = q.body, room = db.rooms.find(x => x.id === b.roomId);
  if (!room || !b.guest || !b.checkIn || !b.checkOut || b.checkOut <= b.checkIn) return s.status(400).json({ error: 'Enter your details and valid stay dates' });
  const conflict = db.reservations.some(x => x.roomId === room.id && !['cancelled','checked-out'].includes(x.status) && x.checkIn < b.checkOut && x.checkOut > b.checkIn);
  if (conflict) return s.status(409).json({ error: 'This room is unavailable for those dates' });
  db.reservations.push({ id: id(), roomId: room.id, guest: cleanText(b.guest, 100), phone: cleanText(b.phone, 30), checkIn: b.checkIn, checkOut: b.checkOut, guests: Math.max(1, +b.guests || 1), status: 'booked', createdAt: Date.now() });
  save(); s.json({ ok: 1 });
});
app.post('/api/reservations/:id/status', auth('admin'), (q, s) => {
  const r = db.reservations.find(x => x.id === q.params.id), status = q.body.status;
  if (!r || !['booked','checked-in','checked-out','cancelled'].includes(status)) return s.sendStatus(400);
  r.status = status; const room = db.rooms.find(x => x.id === r.roomId);
  if (room) room.status = status === 'checked-in' ? 'occupied' : 'available';
  save(); s.json({ ok: 1 });
});
app.post('/api/public/feedback', (q, s) => {
  const rating = +q.body.rating;
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return s.status(400).json({ error: 'Choose a rating from 1 to 5' });
  db.feedback.push({ id: id(), guest: cleanText(q.body.guest || 'Guest', 80), rating, message: cleanText(q.body.message, 500), createdAt: Date.now() });
  save(); s.json({ ok: 1 });
});
app.post('/api/public/table-reservations', (q, s) => {
  const b=q.body, start=Date.parse(`${b.date}T${b.time}:00`), duration=2*60*60*1000;
  if(!b.guest||!Number.isFinite(start)||start<Date.now()||!(+b.guests>0))return s.status(400).json({error:'Enter your details and a future date and time'});
  const table=db.tables.find(t=>!db.tableReservations.some(r=>r.tableId===t.id&&r.status!=='cancelled'&&start<r.endAt&&start+duration>r.startAt));
  if(!table)return s.status(409).json({error:'No tables are available for that time'});
  db.tableReservations.push({id:id(),guest:cleanText(b.guest,100),phone:cleanText(b.phone,30),guests:Math.min(30,+b.guests),tableId:table.id,startAt:start,endAt:start+duration,status:'booked',createdAt:Date.now()});
  save();s.json({ok:1,table:table.name});
});
app.post('/api/table-reservations/:id/status',auth('admin'),(q,s)=>{
  const r=db.tableReservations.find(x=>x.id===q.params.id),status=q.body.status;
  if(!r||!['booked','seated','cancelled','completed'].includes(status))return s.sendStatus(400);
  r.status=status;save();s.json({ok:1});
});
app.get('/api/qr', auth('admin'), async (q, s, next) => {
  try {
    const base = db.settings.baseUrl || `${q.protocol}://${q.get('host')}`;
    const tables = await Promise.all(db.tables.map(async t => {
      const url = `${base}/m.html?t=${encodeURIComponent(t.qr)}`;
      return { id: t.id, name: t.name, url, svg: await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }) };
    }));
    s.json({ base, name: db.settings.name, tables });
  } catch (err) { next(err); }
});
app.get('/api/public/menu', (q, s) => {
  const t = tableForQr(q.query.t); if (!t) return s.sendStatus(404);
  const o = db.orders.find(o => o.tableId === t.id && !o.paid);
  s.json({
    table: t.name, name: db.settings.name, developer: db.settings.developer, baseUrl: db.settings.baseUrl,
    menu: db.menu.filter(m => m.available).map(({ id, name, category, price, imageUrl }) => ({ id, name, category, price, imageUrl })),
    order: o ? o.items.map(i => ({ qty: i.qty, name: i.name, status: i.status })) : []
  });
});
app.post('/api/public/order', (q, s) => {
  const t = tableForQr(q.body.t); if (!t) return s.sendStatus(404);
  const now = Date.now();
  const attemptKey = `${q.ip}:${t.id}`, attempt = qrPinAttempts.get(attemptKey);
  if (attempt && attempt.blockedUntil > now) return s.status(429).json({ error: 'Too many incorrect table codes. Ask staff for help.' });
  if (!/^\d{6}$/.test(String(q.body.pin || '')) || q.body.pin !== t.orderPin) {
    const next = attempt && now - attempt.windowStarted < 300000 ? attempt.count + 1 : 1;
    qrPinAttempts.set(attemptKey, { count: next, windowStarted: attempt && next > 1 ? attempt.windowStarted : now, blockedUntil: next >= 10 ? now + 300000 : 0 });
    return s.status(403).json({ error: 'Enter the current six-digit code from restaurant staff to place an order.' });
  }
  qrPinAttempts.delete(attemptKey);
  if (now - (qrHits.get(t.id) || 0) < 15000) return s.status(429).json({ error: 'Please wait a few seconds before ordering again.' });
  const result = placeOrder(t, q.body.items, 'Customer (QR)', q.body.note); if (result.error) return s.status(result.error.startsWith('There are no') ? 400 : 409).json(result);
  qrHits.set(t.id, now);
  s.json({ ok: 1 });
});

const configuredPort = Number(process.env.PORT);
const P = configuredPort && configuredPort !== 80 ? configuredPort : 3000;
srv.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${P} is already in use. Set PORT to an available port and try again.`);
    process.exit(1);
  }
  throw err;
});
srv.listen(P, () => console.log('http://localhost:' + P));
