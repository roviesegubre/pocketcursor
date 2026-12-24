# PocketCursor Agent Bus Gmail Doorbell ($0)

This optional Google Apps Script Web App lets PocketCursor ring your Gmail with a lightweight, secret-free subject tag (`[PC-BUS] to:<role> thread:<id> hop:<n>`) so a Gemini email-triggered Scheduled Action can wake up automatically when a task is posted to the D1 Agent Bus.

## Quick Setup
1. Paste `Code.gs` into a new Apps Script project (or deploy through your `gas-bridge` repo).
2. In **Project Settings → Script Properties**, add `BUS_WAKE_WEBHOOK_SECRET` with a random string.
3. Click **Deploy → New deployment → Web app** (*Execute as: Me*, *Who has access: Anyone*) and copy the `/exec` URL.
4. Set two Cloudflare Worker secrets on `pocketcursor-cockpit`:
   - `BUS_WAKE_WEBHOOK_URL` = your Web App `/exec` URL (append `?secret=<your-secret>` since Apps Script `doPost` reads query params rather than custom HTTP headers)
   - `BUS_WAKE_WEBHOOK_SECRET` = the same secret
5. In Gemini, create an email-triggered Scheduled Action watching `subject:"[PC-BUS] to:reviewer"` (or any registered role).
