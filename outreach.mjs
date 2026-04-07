/**
 * WhatsApp Web Outreach Bot
 * =========================
 * Self-healing, CSV-driven WhatsApp Web automation.
 * Sends personalized messages, rotates A/B variants,
 * skips invalid numbers, and resumes where it left off.
 *
 * Usage:
 *   node outreach.mjs --csv leads.csv
 *   node outreach.mjs --csv leads.csv --limit 50 --delay-min 50 --delay-max 75
 *   node outreach.mjs --csv leads.csv --dry-run
 *
 * CSV columns (flexible — uses first match):
 *   Phone / phone / phone_clean / WhatsApp      (required — mobile number)
 *   Name / name / FirstName                      (optional)
 *   Business / Company / BusinessName            (optional)
 *   Trade / Category / trade                     (optional)
 *
 * Results: ./results.jsonl
 *   status: sent | invalid_number | no_phone | landline | timeout | error | dry_run
 */

import { chromium } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ── Config ─────────────────────────────────────────────────────────────────────

const DEFAULT_LIMIT     = 100;
const DEFAULT_DELAY_MIN = 50;   // seconds between messages (randomized)
const DEFAULT_DELAY_MAX = 75;
const BURST_SIZE        = 8;    // messages before a longer break
const BURST_BREAK_MIN   = 90;   // seconds min for burst break
const BURST_BREAK_MAX   = 150;  // seconds max for burst break
const CHAT_LOAD_TIMEOUT = 28000;
const SEND_CONFIRM_WAIT = 3000;

const SESSION_DIR   = path.join(os.homedir(), '.whatsapp-outreach-session');
const RESULTS_PATH  = path.resolve('results.jsonl');

// ── Message variants ──────────────────────────────────────────────────────────
// Edit these. Use {name}, {business}, {trade} as placeholders.

const MESSAGE_VARIANTS = [
  `Hey {name} — just wanted to share something we launched.

Check it out at https://example.com

Would love your feedback if you give it a try.`,

  `Hi {name} 👋 Quick heads up — we just went live with a new tool.

https://example.com

Built it for businesses like {business}. Keen to hear what you think.`,

  `Hi there — reaching out because I think this might be useful for {trade}.

https://example.com

Free to use, no strings. Let me know if you have any feedback.`,

  `Hey — just launched something I think {trade} businesses will find useful.

https://example.com

Would genuinely love to hear your thoughts.`,

  `Hi {name} — wanted to let you know about a free tool we just shipped.

https://example.com

No catch, no trial. Let us know what's useful and what's missing.`,
];

// ── Arg parser ────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      args[key] = val;
    }
  }
  return args;
}

// ── CSV parser ────────────────────────────────────────────────────────────────

function parseCSV(content) {
  const lines = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  if (lines.length < 2) return [];
  const headers = parseCSVRow(lines[0]);
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const values = parseCSVRow(lines[i]);
    const row = {};
    headers.forEach((h, idx) => { row[h.trim()] = (values[idx] || '').trim(); });
    rows.push(row);
  }
  return rows;
}

function parseCSVRow(line) {
  const cells = [];
  let current = '', inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { current += '"'; i++; }
      else { inQuotes = !inQuotes; }
    } else if (ch === ',' && !inQuotes) { cells.push(current); current = ''; }
    else { current += ch; }
  }
  cells.push(current);
  return cells;
}

// ── Field extraction ──────────────────────────────────────────────────────────

function pick(row, candidates, fallback = '') {
  for (const k of candidates) if (row[k]?.trim()) return row[k].trim();
  return fallback;
}

function extractLead(row) {
  return {
    phone:    pick(row, ['phone_clean','Phone','phone','PhoneNumber','WhatsApp','whatsapp']),
    name:     pick(row, ['FirstName','first_name','Name','name'], 'there'),
    business: pick(row, ['BusinessName','Business Name','Business','business','Company'], ''),
    trade:    pick(row, ['Category','category','Trade','trade'], 'your business'),
  };
}

// ── Phone normalization ───────────────────────────────────────────────────────
// Default: South African format. Override normalizePhone() for other countries.

function normalizePhone(raw) {
  const digits = raw.replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length === 11 && digits.startsWith('27')) return digits;
  if (digits.length === 10 && digits.startsWith('0')) return '27' + digits.slice(1);
  if (digits.length === 9) return '27' + digits;
  return null;
}

function isMobile(phone) {
  if (!phone || phone.length !== 11) return false;
  return parseInt(phone[2]) >= 6; // SA: 06x/07x/08x
}

// ── Message builder ───────────────────────────────────────────────────────────

function buildMessage(variant, lead) {
  const greeting = (lead.name && lead.name !== 'there') ? lead.name : (lead.business || 'there');
  return variant
    .replace(/{name}/g,     greeting)
    .replace(/{business}/g, lead.business || 'your business')
    .replace(/{trade}/g,    lead.trade    || 'your business');
}

// ── Results DB ────────────────────────────────────────────────────────────────

const TERMINAL_STATUSES = new Set(['sent', 'invalid_number']);

function loadResults() {
  if (!fs.existsSync(RESULTS_PATH)) return new Map();
  const map = new Map();
  for (const line of fs.readFileSync(RESULTS_PATH, 'utf-8').split('\n').filter(Boolean)) {
    try {
      const o = JSON.parse(line);
      if (!o.phone) continue;
      const existing = map.get(o.phone);
      if (existing && TERMINAL_STATUSES.has(existing.status)) continue;
      map.set(o.phone, o);
    } catch {}
  }
  return map;
}

function appendResult(result) {
  fs.appendFileSync(RESULTS_PATH, JSON.stringify(result) + '\n', 'utf-8');
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ── Self-healing dialog dismisser ─────────────────────────────────────────────

async function dismissAnyPopup(page) {
  for (const sel of [
    'button:has-text("OK")', 'button:has-text("Ok")',
    '[role="button"]:has-text("OK")', '[data-animate-modal-body] button',
  ]) {
    try { await page.click(sel, { timeout: 800 }); await sleep(500); return true; } catch {}
  }
  return false;
}

// ── WhatsApp send logic ───────────────────────────────────────────────────────

async function sendMessage(page, phone, message, dryRun) {
  const chatUrl = `https://web.whatsapp.com/send?phone=${phone}`;
  const invalidPhrases = ["isn't on whatsapp", "not on whatsapp", "phone number shared via url is invalid", "not registered"];

  // Navigate home first to clear any open chat
  try {
    await page.goto('https://web.whatsapp.com/', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await sleep(1500);
  } catch {}

  // Navigate to target phone
  try {
    await page.goto(chatUrl, { waitUntil: 'domcontentloaded', timeout: CHAT_LOAD_TIMEOUT });
  } catch {
    return { status: 'timeout', error: 'Navigation timed out' };
  }
  await sleep(5000);

  // Check for invalid number
  const isInvalid = async () => {
    try {
      const text = (await page.evaluate(() => document.body?.innerText || '')).toLowerCase();
      return invalidPhrases.some(p => text.includes(p));
    } catch { return false; }
  };

  if (await isInvalid()) {
    await dismissAnyPopup(page);
    return { status: 'invalid_number', error: 'Number not on WhatsApp' };
  }

  // Verify not Meta AI
  try {
    const headerText = (await page.$eval('#main header', el => el.innerText || '')).toLowerCase();
    if (headerText.includes('meta ai') || headerText.includes('llama')) {
      return { status: 'invalid_number', error: 'Resolved to Meta AI' };
    }
  } catch {}

  // Wait for compose box
  const findInput = async () => {
    for (const sel of [
      '#main footer div[contenteditable="true"]',
      '#main div[contenteditable="true"][aria-placeholder*="message" i]',
      '[data-testid="conversation-compose-box-input"]',
      'footer div[contenteditable="true"]',
    ]) {
      try { const el = await page.$(sel); if (el) return el; } catch {}
    }
    return null;
  };

  let inputEl = null;
  const deadline = Date.now() + CHAT_LOAD_TIMEOUT;
  while (Date.now() < deadline && !inputEl) {
    if (await isInvalid()) { await dismissAnyPopup(page); return { status: 'invalid_number', error: 'Not on WhatsApp' }; }
    try {
      const h = (await page.$eval('#main header', el => el.innerText || '')).toLowerCase();
      if (h.includes('meta ai')) return { status: 'invalid_number', error: 'Resolved to Meta AI' };
    } catch {}
    inputEl = await findInput();
    if (!inputEl) await sleep(800);
  }

  if (!inputEl) return { status: 'timeout', error: 'Compose box never appeared' };

  if (dryRun) {
    console.log('\n  [DRY RUN] Would send:\n  ' + message.split('\n').join('\n  '));
    return { status: 'dry_run' };
  }

  // Type message
  await inputEl.click();
  await sleep(400);
  const lines = message.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]) await page.keyboard.type(lines[i], { delay: 15 });
    if (i < lines.length - 1) { await page.keyboard.press('Shift+Enter'); await sleep(30); }
  }
  await sleep(700);

  // Send
  let sent = false;
  for (const sel of ['button[aria-label="Send"]', '[data-testid="send"]', 'span[data-icon="send"]']) {
    try { const btn = await page.$(sel); if (btn) { await btn.click(); sent = true; break; } } catch {}
  }
  if (!sent) await page.keyboard.press('Enter');

  await sleep(SEND_CONFIRM_WAIT);
  return { status: 'sent' };
}

// ── Login ─────────────────────────────────────────────────────────────────────

async function isLoggedIn(page) {
  try {
    return !!(await page.$('[data-testid="chat-list"], [aria-label="Chat list"], [data-testid="default-user"]'));
  } catch { return false; }
}

async function waitForQRScan(page) {
  console.log('\n  Scan the QR code in the browser window (3 minutes)...\n');
  try {
    await page.waitForSelector(
      '[data-testid="chat-list"], [data-testid="default-user"], [aria-label="Chat list"]',
      { timeout: 180000 }
    );
    console.log('  Logged in to WhatsApp Web\n');
    return true;
  } catch {
    console.error('  QR scan timed out'); return false;
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv);

  const csvPath  = args.csv ? String(args.csv) : null;
  const limit    = parseInt(args.limit        || DEFAULT_LIMIT);
  const delayMin = parseInt(args['delay-min'] || DEFAULT_DELAY_MIN);
  const delayMax = parseInt(args['delay-max'] || DEFAULT_DELAY_MAX);
  const dryRun   = Boolean(args['dry-run'] || args.dryrun);

  if (!csvPath || !fs.existsSync(csvPath)) {
    console.error('Usage: node outreach.mjs --csv leads.csv [--limit 50] [--delay-min 50] [--delay-max 75] [--dry-run]');
    if (csvPath) console.error(`File not found: ${csvPath}`);
    process.exit(1);
  }

  const rows = parseCSV(fs.readFileSync(csvPath, 'utf-8'));
  console.log(`Loaded ${rows.length} rows from ${path.basename(csvPath)}`);

  const results = loadResults();
  console.log(`Results DB: ${results.size} previous attempts`);

  // Build queue
  const queue = [];
  let skippedNoPhone = 0, skippedLandline = 0, skippedPrev = 0;

  for (const row of rows) {
    const lead = extractLead(row);
    const phone = normalizePhone(lead.phone);
    if (!phone) { skippedNoPhone++; continue; }
    if (!isMobile(phone)) { skippedLandline++; continue; }
    if (results.has(phone) && TERMINAL_STATUSES.has(results.get(phone).status)) {
      skippedPrev++; continue;
    }
    queue.push({ ...lead, phone });
  }

  const sessionQueue = queue.slice(0, limit);

  console.log(`\n-- Queue --`);
  console.log(`  To send:           ${sessionQueue.length} (of ${queue.length} pending)`);
  console.log(`  Skipped no phone:  ${skippedNoPhone}`);
  console.log(`  Skipped landline:  ${skippedLandline}`);
  console.log(`  Skipped prev sent: ${skippedPrev}`);
  console.log(`  Delay:             ${delayMin}-${delayMax}s`);
  if (dryRun) console.log('  DRY RUN — nothing will be sent');
  console.log();

  if (sessionQueue.length === 0) { console.log('  Nothing to send.\n'); return; }

  // Launch browser with persistent session
  fs.mkdirSync(SESSION_DIR, { recursive: true });
  const browser = await chromium.launchPersistentContext(SESSION_DIR, {
    headless: false,
    viewport: { width: 1366, height: 900 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
  });

  const pages = browser.pages();
  const page = pages[0] || await browser.newPage();

  await page.goto('https://web.whatsapp.com', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(3000);

  if (!(await isLoggedIn(page))) {
    if (!(await waitForQRScan(page))) { await browser.close(); return; }
    await sleep(2500);
  } else {
    console.log('  Session restored — no QR needed\n');
  }

  // Send loop
  const stats = { sent: 0, invalid: 0, timeout: 0, error: 0 };

  for (let i = 0; i < sessionQueue.length; i++) {
    const lead = sessionQueue[i];
    const variantIdx = i % MESSAGE_VARIANTS.length;
    const variant = MESSAGE_VARIANTS[variantIdx];
    const message = buildMessage(variant, lead);
    const variantLabel = String.fromCharCode(65 + variantIdx); // A, B, C, D, E

    const display = `${lead.name}${lead.business ? ` @ ${lead.business}` : ''} [${lead.phone}] (${variantLabel})`;
    process.stdout.write(`[${i + 1}/${sessionQueue.length}] ${display} ... `);

    let result;
    try {
      result = await sendMessage(page, lead.phone, message, dryRun);
    } catch (err) {
      result = { status: 'error', error: String(err) };
    }

    appendResult({
      phone: lead.phone, name: lead.name, business: lead.business,
      variant: variantLabel, status: result.status,
      timestamp: new Date().toISOString(), error: result.error || null,
    });

    switch (result.status) {
      case 'sent':           console.log('sent');              stats.sent++;    break;
      case 'dry_run':        console.log('dry run');           stats.sent++;    break;
      case 'invalid_number': console.log('not on WhatsApp');   stats.invalid++; break;
      case 'timeout':        console.log('timeout');           stats.timeout++; break;
      default:               console.log(result.error || result.status); stats.error++; break;
    }

    // Delay only after successful sends
    if (['sent', 'dry_run'].includes(result.status) && i < sessionQueue.length - 1) {
      const isBurst = stats.sent % BURST_SIZE === 0;
      const minSec = isBurst ? BURST_BREAK_MIN : delayMin;
      const maxSec = isBurst ? BURST_BREAK_MAX : delayMax;
      const sec = Math.round(minSec + Math.random() * (maxSec - minSec));
      const label = isBurst ? `Burst break (${stats.sent} sent)` : 'Next';
      for (let t = sec; t > 0; t--) {
        process.stdout.write(`\r  ${label} in ${t}s...   `);
        await sleep(1000);
      }
      process.stdout.write('\r' + ' '.repeat(50) + '\r');
    }
  }

  await browser.close().catch(() => {});

  const remaining = queue.length - sessionQueue.length;
  console.log(`\n${'='.repeat(50)}`);
  console.log(`Session complete`);
  console.log(`  Sent:            ${stats.sent}`);
  console.log(`  Not on WhatsApp: ${stats.invalid}`);
  console.log(`  Timed out:       ${stats.timeout}`);
  console.log(`  Errors:          ${stats.error}`);
  console.log(`  Remaining:       ${remaining}`);
  console.log(`\n  Results: ${RESULTS_PATH}`);
  if (remaining > 0) console.log(`  Run again for next ${Math.min(limit, remaining)}.`);
  console.log(`${'='.repeat(50)}\n`);
}

// ── Self-healing runner ───────────────────────────────────────────────────────

async function runWithRecovery() {
  let attempt = 0;
  while (true) {
    attempt++;
    if (attempt > 1) {
      console.log(`\nRestarting after crash (attempt ${attempt})... waiting 10s\n`);
      await sleep(10000);
    }
    try {
      await main();
      break; // clean exit
    } catch (err) {
      console.error(`\nCrash: ${err.message}`);
      if (attempt >= 5) { console.error('Too many crashes. Giving up.'); break; }
    }
  }
}

runWithRecovery();
