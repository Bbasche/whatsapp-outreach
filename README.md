# whatsapp-outreach

Self-healing WhatsApp Web outreach bot. Sends personalized messages to phone numbers from a CSV file, rotates A/B message variants, skips invalid numbers, and resumes where it left off.

## Features

- **CSV-driven** — feed it any CSV with a phone number column
- **A/B testing** — rotates 5 message variants automatically
- **Self-healing** — crashes restart automatically (up to 5 attempts)
- **Persistent session** — scan WhatsApp QR once, reuse across runs
- **Invalid number detection** — detects "not on WhatsApp" dialogs, logs and skips permanently
- **Meta AI guard** — detects when invalid numbers resolve to Meta AI chat
- **Resume support** — tracks sent/invalid in `results.jsonl`, never double-sends
- **Rate limiting** — randomized delays between messages + burst breaks
- **Landline filter** — skips non-mobile numbers before sending

## Setup

```bash
git clone https://github.com/Bbasche/whatsapp-outreach.git
cd whatsapp-outreach
npm install
npx playwright install chromium
```

## Usage

```bash
# Dry run — see what would be sent without actually sending
node outreach.mjs --csv leads.csv --dry-run

# Send to first 50 numbers
node outreach.mjs --csv leads.csv --limit 50

# Custom timing (seconds between messages)
node outreach.mjs --csv leads.csv --limit 200 --delay-min 50 --delay-max 75

# Full run (default limit: 100)
node outreach.mjs --csv leads.csv
```

First run opens a browser window — scan the WhatsApp Web QR code once. The session is saved to `~/.whatsapp-outreach-session/` and reused on subsequent runs.

## CSV Format

Flexible column matching. Uses the first match from each group:

| Field | Column names (any of) |
|-------|----------------------|
| Phone (required) | `phone_clean`, `Phone`, `phone`, `PhoneNumber`, `WhatsApp` |
| Name | `FirstName`, `first_name`, `Name`, `name` |
| Business | `BusinessName`, `Business Name`, `Business`, `Company` |
| Trade | `Category`, `Trade`, `trade` |

Example:
```csv
phone,Name,Business,Trade
0821234567,John,Acme Plumbing,Plumber
0731234567,Jane,Spark Electric,Electrician
```

## Message Variants

Edit the `MESSAGE_VARIANTS` array in `outreach.mjs`. Available placeholders:

- `{name}` — contact's first name (falls back to business name or "there")
- `{business}` — business name
- `{trade}` — trade/category

## Results

All results are appended to `results.jsonl`:

```json
{"phone":"27821234567","name":"John","business":"Acme Plumbing","variant":"A","status":"sent","timestamp":"2026-04-07T10:25:56.989Z","error":null}
{"phone":"27731234567","name":"Jane","business":"Spark Electric","variant":"B","status":"invalid_number","timestamp":"2026-04-07T10:26:03.123Z","error":"Number not on WhatsApp"}
```

Statuses:
- `sent` — message delivered (permanent, never retried)
- `invalid_number` — not on WhatsApp (permanent, never retried)
- `timeout` — chat didn't load (will retry on next run)
- `error` — unexpected failure (will retry on next run)
- `dry_run` — dry run mode

## Rate Limiting

Default settings (configurable via CLI args and constants):

| Setting | Default | Description |
|---------|---------|-------------|
| `--delay-min` | 50s | Min seconds between messages |
| `--delay-max` | 75s | Max seconds between messages |
| `BURST_SIZE` | 8 | Messages before a longer break |
| `BURST_BREAK_MIN` | 90s | Min burst break duration |
| `BURST_BREAK_MAX` | 150s | Max burst break duration |

## Phone Normalization

Default: South African numbers. Accepts:
- `0821234567` → `27821234567`
- `27821234567` → `27821234567`
- `821234567` → `27821234567`

Edit `normalizePhone()` and `isMobile()` for other countries.

## License

MIT
