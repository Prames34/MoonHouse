const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

function loadEnvFile(file) {
  let source;
  try { source = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const line of source.split(/\r?\n/)) {
    const match = line.trim().replace(/^export\s+/, '').match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match || process.env[match[1]] !== undefined) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }
    process.env[match[1]] = value;
  }
}

loadEnvFile(path.join(__dirname, '.env'));

const base = String(process.env.PRINT_SERVER_URL || '').replace(/\/+$/, '');
const username = process.env.PRINT_USERNAME;
const password = process.env.PRINT_PASSWORD;
const stateFile = process.env.PRINT_AGENT_STATE || path.join(os.homedir(), '.moonhouse-print-agent.json');
const missing = [['PRINT_SERVER_URL', base], ['PRINT_USERNAME', username], ['PRINT_PASSWORD', password]].filter(([, value]) => !value).map(([key]) => key);
if (missing.length) {
  console.error(`Missing ${missing.join(', ')} in the environment or project .env file.`);
  process.exit(1);
}

let token = '';
let completed = new Set();
try { completed = new Set(JSON.parse(fs.readFileSync(stateFile, 'utf8'))); } catch {}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function login() {
  const response = await fetch(base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.token) throw new Error(data.error || `Login failed (${response.status})`);
  token = data.token;
}
async function request(route, method = 'GET') {
  if (!token) await login();
  let response = await fetch(base + route, { method, headers: { Authorization: token } });
  if (response.status === 401) {
    token = '';
    await login();
    response = await fetch(base + route, { method, headers: { Authorization: token } });
  }
  if (!response.ok) throw new Error(`${method} ${route} failed (${response.status})`);
  return response.json().catch(() => ({}));
}
function print(job) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(job.port) || 9100, job.ip);
    socket.once('connect', () => socket.end(Buffer.concat([
      Buffer.from([0x1b, 0x40]), Buffer.from(job.content + '\n\n\n\n'), Buffer.from([0x1d, 0x56, 0x42, 0x00])
    ])));
    socket.once('error', reject);
    socket.once('close', resolve);
    socket.setTimeout(5000, () => socket.destroy(new Error('Printer connection timed out')));
  });
}
function saveCompleted() {
  const ids = [...completed].slice(-2000);
  completed = new Set(ids);
  fs.writeFileSync(stateFile, JSON.stringify(ids));
}

async function run() {
  console.log(`MoonHouse print agent connected to ${base}`);
  while (true) {
    try {
      const jobs = await request('/api/print/jobs');
      for (const job of jobs) {
        try {
          if (!completed.has(job.id)) {
            await print(job);
            completed.add(job.id);
            saveCompleted();
            console.log(`Printed ${job.dept === 'bill' ? 'customer bill' : job.dept === 'bar' ? 'BOT' : 'KOT'} for ticket ${job.id}`);
          }
          await request(`/api/print/jobs/${encodeURIComponent(job.id)}/ack`, 'POST');
        } catch (err) {
          console.error(`Print job ${job.id} failed: ${err.message}`);
          try { await request(`/api/print/jobs/${encodeURIComponent(job.id)}/retry`, 'POST'); } catch {}
        }
      }
    } catch (err) {
      console.error(`Print agent connection error: ${err.message}`);
    }
    await pause(2000);
  }
}
run();
