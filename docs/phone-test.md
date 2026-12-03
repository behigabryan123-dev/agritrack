# Phone / local-network check

Date: 2026-12-03
App commit under test: `6d0e86d` (same application code as `main`; this branch only adds tests and this note)
Host computer: `Bryans-MacBook-Air.local`
LAN address used: `http://192.168.100.117:3000`
Network: Wi-Fi `192.168.100.0/24`, host `192.168.100.117`, gateway `192.168.100.1`

## Device note

No physical phone or mobile device was attached to this machine (no USB device, Android
debug bridge, Xcode device tooling, or simulator was available). The LAN checks below were
therefore run from the host computer's Chromium browser using the same non-localhost
`http://192.168.100.117:3000` origin a phone would use. That exercises the real network
origin, HTTP cookie rules, and dev-server origin checks, but it is **not** a substitute for
the final confirmation on the owner's actual phone.

## Dev server (`pnpm dev`)

Commands:

```bash
cp .env.example .env   # then set APP_PASSWORD and DATABASE_URL=file:./dev.db
pnpm prisma migrate deploy
pnpm prisma db seed
pnpm dev
```

What worked:

- `http://192.168.100.117:3000` loaded, redirected to `/login`, and the page rendered.
- Logging in with the configured password reached the harvest list.

What did not work:

- The page never became interactive. Clicking **New harvest** did nothing: the button stayed
  `aria-expanded="false"`, no form appeared, and the element had no React fiber/props.
  Because of that, adding an expense, closing a harvest, and reopening it could not be done
  in the dev server.
- The browser console showed repeated failed HMR WebSocket connections
  (`ws://192.168.100.117:3000/_next/hmr`, `ERR_INVALID_HTTP_RESPONSE`) and a `403` for
  `/_nextjs_font/geist-latin.woff2`.
- The dev server printed the exact cause:

  ```text
  ⚠ Blocked cross-origin request to Next.js dev resource /_next/hmr from "192.168.100.117".
  Cross-origin access to Next.js dev resources is blocked by default for safety.

  To allow this host in development, add it to "allowedDevOrigins" in next.config.js and restart the dev server:

  // next.config.js
  module.exports = {
    allowedDevOrigins: ['192.168.100.117'],
  }
  ```

Setting involved: Next.js `allowedDevOrigins` (no override is present in
`next.config.ts`). No app change was made.

## Production build (`pnpm build`, then `pnpm start`)

Commands:

```bash
pnpm build
pnpm start
```

### LAN address

What worked:

- `http://192.168.100.117:3000` loaded and the login request accepted the password.
- The login response set the session cookie with the `Secure` flag:

  ```text
  Set-Cookie: agritrack_session=…; Path=/; Max-Age=604800; Secure; HttpOnly; SameSite=lax
  ```

What did not work:

- The browser did not keep/send that `Secure` cookie over plain HTTP. After logging in,
  the first server action (creating a harvest) returned
  “Your session has expired. Please log in again.”, and reloading `/` sent the browser back
  to `/login`.
- A separate `curl` cookie jar also refused to store the `Secure` cookie from the HTTP
  response.
- Therefore the production flow (add an expense, close, reopen) could not be completed over
  plain HTTP at the LAN address.

Setting involved: `secure: process.env.NODE_ENV === "production"` in `lib/auth.ts`. With
`pnpm start`, `NODE_ENV` is production, so the cookie is marked `Secure`. No app change was
made.

### Localhost control

For comparison, the same production build at `http://localhost:3000` worked end to end:

- logged in;
- created a harvest;
- added a ₱250.00 expense;
- closed the harvest (expense controls became read-only);
- reopened the harvest (the expense was still there and editable).

`localhost` is treated as a secure context by the browser, so the `Secure` cookie is
accepted there.

## What this means for the paper

- Do not promise that the **production build** is usable from a phone over plain
  `http://<computer-ip>:3000`: the `Secure` session cookie is not sent over HTTP, so login
  does not survive the next request/action.
- `pnpm dev` may load on the phone but its client-side buttons can stop working until the
  LAN host is added to `allowedDevOrigins`.
- Usable options are HTTPS (even with a local certificate) or a deliberate
  LAN/HTTP-specific cookie setting. Both are code/configuration changes outside this task.
- The final claim still needs one run on the owner's real phone after one of those options
  is chosen.
