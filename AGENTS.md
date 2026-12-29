# Working on Tenda SMS API

This directory contains the standalone Tenda 4G06 SMS gateway. Keep the app runnable from this directory without files from the router research workspace.

## Development

Use Node.js 24.2 or newer. The app uses ES modules, built-in SQLite, and plain browser JavaScript. Run `npm test` from this directory. Tests use a simulated router on loopback. Run `npm start` only when you intend to connect to the configured router. Check for an existing instance before starting another.

- `server.js` handles HTTP, authentication, polling, and serialized router operations.
- `router.js` handles Tenda sessions, device requests, and firmware-specific validation.
- `archive.js` owns SQLite storage, pagination, local unread state, and send deduplication.
- `public/` contains the browser app. Keep the interface simple and uncluttered. Omit decorative text, slogans, and unnecessary labels.
- `test/gateway.test.js` exercises the API against a simulated device.

## Protect live data

- Keep credentials and message contents out of source, fixtures, screenshots, and logs. Never commit `.env`, `data/`, or SQLite sidecar files. Treat `data/Open.html` as a credential.
- Keep the server bound to loopback and require bearer authentication on every API endpoint. Keep the router password server-side.
- Use temporary databases for tests. Preserve the archive, cursor ordering, unread flags, and send records across migrations. Stop the gateway before moving its database and keep any WAL and SHM files with it.
- Use the simulator for SMS sends, history imports, schedule writes, and restarts unless the user requests the corresponding live action. Importing threads can mark messages read on the router.

## Changes

Preserve the router operation queue and login lockout protection. Never automatically retry a send after an ambiguous failure. Keep the same idempotency key for retries of one logical send. Preserve explicit restart confirmation and schedule readback.

Add regression coverage for changed behavior and run `npm test`. For UI changes, check the affected flow at desktop and narrow widths with synthetic messages. Keep README examples and the API tab consistent with the implementation.
