# wa-relay

**Self-hosted HTTP relay for sending WhatsApp messages from any app during development.**

Link a WhatsApp number once by scanning a QR code, then any app, script or service can send messages with a single `POST` request. No Meta developer account, no message templates, no per-message fees.

Built on [whatsapp-web.js](https://github.com/pedroslopez/whatsapp-web.js) and Express.

> [!WARNING]
> **For development and testing only.** wa-relay automates a regular WhatsApp account through WhatsApp Web, which is against WhatsApp's Terms of Service. Numbers used this way can be banned without warning. Use a spare number, message only people who expect it, and use the official [WhatsApp Cloud API](https://developers.facebook.com/docs/whatsapp/cloud-api) for production.

## Why wa-relay?

Testing WhatsApp notifications usually means setting up a Meta business account, getting templates approved and wiring up webhooks before you can send a single message. wa-relay skips all of that for development:

- Run one instance and share it across all your projects
- Call it from any language that can make an HTTP request
- Swap it for the official API later by changing one function in your app

## Features

- `POST /send` to message one number or several
- API key authentication
- Optional allowlist so a bug can never message real users
- Built-in queue with delays between messages
- Checks that a number is on WhatsApp before sending
- Saved session, so you only scan the QR code once
- Browser page for scanning the QR code
- Web page for sending test messages and viewing recent sends with their status codes

## Self-hosting

### Requirements

- Node.js 18 or newer
- A WhatsApp account on a phone (use a spare number)
- About 300–500 MB of free RAM, because whatsapp-web.js runs a headless Chromium
- An always-on machine: your laptop, a home server or a VPS. Serverless platforms (Vercel, Netlify, AWS Lambda) won't work.

### Install

```bash
git clone git@github.com:DevAxis-GY/wa-relay.git
cd wa-relay
npm install
cp .env.example .env
```

Generate an API key and set it as `API_KEY` in `.env`:

```bash
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

### Run

```bash
npm start
```

### Link your WhatsApp account

1. Open `http://localhost:3000/qr?key=YOUR_API_KEY` in a browser.
2. On your phone, go to **WhatsApp → Settings → Linked devices → Link a device**.
3. Scan the QR code. When the page says the account is linked, you're ready to send.

The session is saved to disk, so restarts don't need a new scan.

### Send a test message

Open `http://localhost:3000/ui?key=YOUR_API_KEY`. The page has a form for sending a message and a log of recent `/send` calls from any app, with the status code and per-recipient result of each.

The log keeps the newest 200 calls, including the message text. By default it's kept in memory and clears on restart; set `LOG_STORAGE=file` to save it to disk.

### Configuration

All settings are environment variables, read from `.env`:

| Variable          | Required | Default           | Description                                                                |
| ----------------- | -------- | ----------------- | -------------------------------------------------------------------------- |
| `API_KEY`         | Yes      | —                 | Secret that callers send in the `x-api-key` header. Minimum 16 characters. |
| `PORT`            | No       | `3000`            | Port for the HTTP server.                                                  |
| `ALLOWED_NUMBERS` | No       | empty (any)       | Comma-separated numbers allowed to receive messages. Strongly recommended. |
| `SEND_DELAY_MS`   | No       | `1500`            | Minimum gap between messages, in ms. A small random delay is added.        |
| `MAX_RECIPIENTS`  | No       | `20`              | Maximum numbers per `/send` request.                                       |
| `SESSION_PATH`    | No       | `.wwebjs_auth`    | Folder where the WhatsApp session is stored.                               |
| `LOG_STORAGE`     | No       | `memory`          | Where the send log is kept: `memory` (clears on restart) or `file`.        |
| `LOG_FILE`        | No       | `logs/sends.json` | File for the send log when `LOG_STORAGE=file`. Contains message text.      |

### Making it reachable from other machines

By default wa-relay is only reachable where it runs. To call it from a deployed app or another network, put it behind HTTPS with a reverse proxy (Caddy, Nginx) or a tunnel (Cloudflare Tunnel, ngrok).

Never expose it over plain HTTP. The API key would travel unencrypted, and anyone who has it can send messages from your number.

## API

Authenticate every protected request with either header:

```
x-api-key: YOUR_API_KEY
Authorization: Bearer YOUR_API_KEY
```

Phone numbers use the full international format with the country code. Spaces, dashes, brackets and `+` are ignored, so `+1 (555) 010-2030` and `15550102030` are the same number.

### `POST /send`

Send a text message to one or more numbers.

| Field     | Type               | Description                          |
| --------- | ------------------ | ------------------------------------ |
| `to`      | string or string[] | Phone number(s) to send to.          |
| `message` | string             | Message text, up to 4096 characters. |

```bash
curl -X POST http://localhost:3000/send \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_API_KEY" \
  -d '{"to": "15550102030", "message": "Your order #1042 has shipped 📦"}'
```

```json
{
  "results": [
    { "to": "15550102030", "status": "sent", "messageId": "true_15550102030@c.us_3EB0..." }
  ]
}
```

Each recipient gets a `status` of `sent`, `failed` or `skipped`, plus a `reason` when it wasn't sent.

| Code  | Meaning                                       |
| ----- | --------------------------------------------- |
| `200` | At least one message was sent                 |
| `400` | Invalid request body                          |
| `401` | Missing or wrong API key                      |
| `422` | No messages were sent (see each `reason`)     |
| `503` | WhatsApp isn't linked yet                     |

### `GET /status`

Public health check. Returns no sensitive data.

```json
{ "state": "ready", "ready": true }
```

`state` is one of `starting`, `qr`, `ready`, `disconnected` or `auth_failure`.

### `GET /qr?key=YOUR_API_KEY`

Page that shows the QR code for linking WhatsApp. It refreshes itself until the account is linked.

### `GET /ui?key=YOUR_API_KEY`

Page for sending test messages and viewing the send log. Messages sent from it go through `POST /send` like any other app's.

### `GET /log`

Protected. Returns the send log, newest first, up to 200 entries.

```json
{
  "storage": "memory",
  "entries": [
    {
      "id": "6f1c…",
      "time": "2026-12-08T17:42:05.123Z",
      "source": "api",
      "code": 200,
      "to": "15550102030",
      "message": "Your order #1042 has shipped 📦",
      "results": [{ "to": "15550102030", "status": "sent", "messageId": "true_15550102030@c.us_3EB0..." }]
    }
  ]
}
```

`source` is `ui` for messages sent from the web page and `api` for everything else. Failed requests are logged too, with an `error` field instead of `results`. For requests with a missing or wrong API key, only the time and status code are recorded.

## Usage examples

Store the URL and key in your app's environment as `WA_RELAY_URL` and `WA_RELAY_KEY`.

**JavaScript / TypeScript**

```js
await fetch(`${process.env.WA_RELAY_URL}/send`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.WA_RELAY_KEY },
  body: JSON.stringify({ to: '15550102030', message: 'Hello from my app 👋' }),
});
```

**Python**

```python
import os, requests

requests.post(
    f"{os.environ['WA_RELAY_URL']}/send",
    headers={"x-api-key": os.environ["WA_RELAY_KEY"]},
    json={"to": "15550102030", "message": "Hello from my app 👋"},
)
```

**PHP (Laravel)**

```php
Http::withHeaders(['x-api-key' => env('WA_RELAY_KEY')])
    ->post(env('WA_RELAY_URL') . '/send', [
        'to' => '15550102030',
        'message' => 'Hello from my app 👋',
    ]);
```

## Avoiding bans

- Use a dedicated number, never your personal one.
- Set `ALLOWED_NUMBERS` to your own and your team's numbers.
- Only message people who have messaged the number first or saved it as a contact.
- Keep the send delay. Don't loop hundreds of messages.
- Vary message content instead of sending identical text to many people.
- Open WhatsApp on the linked phone now and then. The session unlinks if the phone stays offline for about 14 days.

## Troubleshooting

- **Chromium fails to launch on Linux.** Install Chromium's system libraries. On Debian/Ubuntu, `sudo apt install -y chromium` usually works. See the [Puppeteer troubleshooting guide](https://pptr.dev/troubleshooting) for details.
- **The QR code keeps coming back.** Stop the server, delete the session folder, start again and rescan.
- **Sending stopped after a WhatsApp update.** Update the library with `npm update whatsapp-web.js`. If that doesn't fix it, check the [whatsapp-web.js issues](https://github.com/pedroslopez/whatsapp-web.js/issues).
- **`/send` returns `503`.** The account isn't linked yet. Check `GET /status` and scan the QR code.

## Contributing

Contributions are welcome.

1. Fork the repository and create a branch: `git checkout -b feature/my-change`
2. Make your changes and test them against a spare WhatsApp number.
3. Open a pull request describing what changed and why.

For bigger changes, please open an issue first so we can agree on the approach. Bug reports should include your Node.js version, OS and the relevant logs (with phone numbers and keys removed).

## Disclaimer

wa-relay is an independent open-source project. It is not affiliated with, endorsed by or connected to WhatsApp or Meta Platforms, Inc. "WhatsApp" is a trademark of its respective owner.

The software is provided as is, without warranty of any kind. You are responsible for how you use it, including compliance with WhatsApp's Terms of Service and any laws that apply to the messages you send. The authors are not responsible for banned numbers, lost data or misuse.
