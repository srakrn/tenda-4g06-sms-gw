# Tenda SMS API

Local web inbox, bearer-authenticated JSON API, and daily restart controls for the Tenda 4G06. Developed on the 4G06 V3.0 with V04.06.01.19_multi. Status, inbox access, and schedule reads were also verified with V04.06.01.34_multi. The server uses Node.js and its built-in SQLite module. There are no package dependencies.

## Quick start

Open a terminal in `tenda-sms-api`. The gateway runs on a computer that can reach the router. It requires no firmware modification.

Use Node.js 24.2 or later. If you moved an existing installation, keep its private `.env` and `data/` directory. For a fresh installation, copy `.env.example` to `.env`, enter the router password, and set `API_TOKEN` to the output of `openssl rand -hex 32`. Keep the token distinct from the router password. Restrict access with `chmod 600 .env`.

```sh
npm start
```

Open [the gateway](http://127.0.0.1:8787/) and paste the API token, or open `data/Open.html` locally to sign in with a separate key that rotates on each server start. The browser keeps its key in tab session storage. To sign out, use the API tab. Stop the server with Ctrl+C. Restart after changing the environment.

| Setting | Default | Purpose |
| --- | --- | --- |
| TENDA_URL | http://192.168.0.1 | Router management origin |
| TENDA_PASSWORD | required | Admin password used by the server |
| API_TOKEN | required | Random bearer credential of at least 32 characters |
| PORT | 8787 | HTTP port on 127.0.0.1 |
| POLL_SECONDS | 20 | Seconds between inbox syncs, 5 to 3600 |
| SMS_WEBHOOK_URL | unset | HTTP(S) receiver for new incoming SMS |
| SMS_WEBHOOK_TOKEN | unset | Receiver-specific bearer token |

When started with npm, the API and UI bind only to the local machine. The router uses HTTP on the LAN. Keep the gateway on a trusted network. Both the token and local shortcut grant full access, including SMS sending and restarts. The ignored `data/` folder contains the shortcut and unencrypted message history. The app never deletes SMS from the router. If its storage fills up, import the history and manage space in the router interface.

## Docker Compose and Portainer

Use a Docker Standalone host that can reach the router. In Portainer, create a stack using **Git repository**, point it at a repository containing this directory, and set the Compose path to `compose.yaml` (relative to the repository root). Portainer builds the image from the checked-out files.

Set `TENDA_PASSWORD` and `API_TOKEN` in the stack's environment variables. Generate a token with `openssl rand -hex 32`. Set `TENDA_URL` if the router uses an address other than `http://192.168.0.1`.

For Docker Compose outside Portainer, use the same `.env` setup as above, then run:

```sh
docker compose up -d --build
```

The published port defaults to `127.0.0.1:8787` on the Docker host. For access from another machine, set `GATEWAY_BIND_IP` to the host's trusted LAN IP and use HTTPS through a trusted reverse proxy when transmitting the token over the network. Set `GATEWAY_PORT` to change the published port. Open the published address and paste the API token into the web UI.

The stack stores the archive, send deduplication records and pending webhooks in the `gateway-data` named volume. Keep the same stack name and volume when redeploying. To migrate an existing archive, stop the old gateway and copy `messages.sqlite` and any SQLite sidecar files into the volume before starting the stack. Set ownership of the copied files and volume directory to UID and GID 1000, which the container uses. Back up the volume with the gateway stopped.

### Automatic startup and recovery

Deploy the stack once and configure Docker to start with its host. The Compose `unless-stopped` policy restarts the gateway after a process exit or Docker restart, unless the container was explicitly stopped. Keep the stack environment and named volume when upgrading. Router outages leave the archive available while polling continues and reconnects when the router becomes reachable.

## Messages

On first sync the app stores the latest SMS from each conversation. **Import history** retrieves older messages across all conversations. Opening a thread on the router can mark it read there. The app retrieves changed threads automatically to capture multiple messages arriving between polls. Its own unread markers are local. Polling continues while the server runs, even if the browser is closed.

The firmware's compose form accepts up to 12 digits with no spaces or plus sign. Alphanumeric senders are read-only. The message limit is 1600 ASCII characters or 700 UTF-16 code units for non-ASCII text. Long messages may incur multiple SMS charges. Outgoing status comes from the router and does not guarantee delivery to the recipient.

## USSD

Open the **USSD** tab, enter a command from your mobile carrier, and select **Send USSD**. The router returns the carrier's response in the same request. For a menu, enter the carrier's requested numeric reply separately while its session is still active. The carrier controls session availability and which commands are supported. Some commands can change your mobile plan or incur charges.

USSD commands and responses are kept out of the SMS archive. The gateway serializes USSD with other router operations and waits up to 60 seconds for the firmware's reply after submission. If the result is unconfirmed, check with the carrier before trying again.

## Incoming SMS webhooks

Set `SMS_WEBHOOK_URL` in `.env` or the stack environment and restart the gateway. The receiver must be reachable from the gateway. Use HTTPS when delivering outside the local machine because the request includes SMS content. If the receiver requires bearer authentication, set `SMS_WEBHOOK_TOKEN` to its token.

The gateway sends a JSON POST for newly archived inbound SMS found during regular sync after the initial snapshot. Explicit history imports do not generate events. The request carries an `Idempotency-Key` matching the event ID.

```json
{
  "event": "sms.received",
  "id": "sms.received:42",
  "message": {
    "id": 42,
    "routerId": "17",
    "phone": "0812345678",
    "time": 1798000000,
    "content": "Hello"
  }
}
```

Return any HTTP 2xx response after accepting the event. Failed or timed-out deliveries retry with backoff from five seconds up to one hour. The queue survives gateway restarts. Deduplicate by event ID within each gateway because a receiver can accept a request whose acknowledgement never reaches the gateway. Pending deliveries stay associated with the URL configured when they were queued and resume if that URL is restored.

### Pause automatic polling

Select **Polling** in Messages. Enter a duration in seconds or leave it blank to pause until you select **Resume polling**. The pause applies across gateway restarts. A timed pause ends at the saved deadline, and resuming requests a sync immediately. An automatic sync already in progress can finish. Manual sync, history imports, SMS sends, and delivery of queued webhooks remain available.

## API

Use the API tab to edit requests, send them with your current browser credential, inspect HTTP status and JSON, or copy a cURL command. Write requests require confirmation. For each new SMS, enter a new idempotency key. Keep the existing key when retrying the same SMS. Use a bearer token for every request and JSON bodies for writes. Load just the token from the configured file in a local shell without printing it.

```sh
export API_TOKEN="$(node --env-file=.env -p 'process.env.API_TOKEN')"
BASE=http://127.0.0.1:8787/api
curl -H "Authorization: Bearer $API_TOKEN" "$BASE/status"
curl -H "Authorization: Bearer $API_TOKEN" "$BASE/messages?direction=in&after=0&limit=100"
```

The response includes `messages` and `cursor`. Save the cursor after processing each page and pass it as `after` for the next poll. The ID tracks insertion order in the gateway. Explicit history imports also advance it. The timestamp is Unix time in seconds. Check `online` and `lastSync` on the status endpoint to distinguish a cached response from a recent sync.

```json
{
  "messages": [
    {"id": 1, "routerId": "42", "phone": "0812345678", "time": 1798000000,
     "content": "Hello", "direction": "in", "status": "received", "unread": 1}
  ],
  "cursor": 1
}
```

To send a real SMS, replace the example recipient. Generate a fresh key for each new message and keep that same key for retries of that request.

```sh
KEY="$(uuidgen)"
curl -X POST "$BASE/messages" \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Idempotency-Key: $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"phone":"0812345678","content":"Hello"}'
```

HTTP 202 means the router accepted the submission. A reused key with the same payload returns the saved acceptance. A conflicting payload or unconfirmed previous attempt returns 409. Inspect the thread before trying a new key after an ambiguous failure. The gateway never automatically resends an SMS. For updated send status, fetch the thread again. Updates to existing rows do not advance the cursor.

| Method and path under /api | Request or result |
| --- | --- |
| GET /status | Router state, SIM readiness, clock, signal, firmware, schedule, sync status, and polling state |
| GET /polling | Current state as `{"paused":true,"resumeAt":null}`. A timed pause returns an ISO 8601 deadline |
| PUT /polling | `{"paused":true}` pauses until resumed. Add `"seconds":60` for a timed pause (1 to 2,147,483 seconds). Use `{"paused":false}` to resume |
| GET /messages | Optional `after`, `direction=in` or `out`, and `limit` from 1–500 |
| POST /ussd | `{"code":"*123#"}` submits a USSD command. Returns `{"response":"..."}` |
| POST /messages | `{"phone":"0812345678","content":"Hello"}` |
| GET /inbox?q=text | Search archived messages and sender IDs, one row per conversation |
| GET /thread?phone=0812345678 | All cached messages for this sender in time order |
| POST /read | `{"phone":"0812345678","through":42}` marks local rows through gateway ID 42 as read |
| POST /sync | `{}` refreshes now. `{"history":true}` imports older messages too |
| GET /schedule | Last synced daily restart settings |
| PUT /schedule | `{"enabled":true,"time":"03:00","delay":true}` |
| POST /restart | `{"confirm":true}` immediately interrupts service for about 45 seconds |

## Restarts

The schedule lives on the router, so it runs even with the gateway offline. Use a five-minute increment in the router's local 24-hour clock. The router clock must be synchronized to enable it. The delay option postpones the restart when traffic exceeds 3 KB/s. Saving writes the settings and reads them back for verification. Switch off the daily restart and save to disable it. Starting the gateway leaves the existing schedule intact.

## Moving or backing up the gateway

Stop the app before copying its files. Preserve `.env` and the entire private `data/` directory together, including any `messages.sqlite-wal` and `messages.sqlite-shm` files. The database contains the SMS archive, send deduplication records and pending webhooks. Keep backups private.

Start one instance with `npm start` in the new directory. Reopen the newly generated `data/Open.html` if the previous browser session asks for a token. API clients can keep using the same token and port. Verify `online`, `simReady`, and `lastSync` with `GET /api/status` before sending a message.

## Docker Hub releases

GitHub Actions runs the simulator tests and builds the Docker image on pull requests, pushes to `main`, and published GitHub releases.

To enable publishing, create a Docker Hub repository named `tenda-4g06-sms-gw`. In the GitHub repository's Actions settings, set the repository variable `DOCKERHUB_USERNAME` and the repository secret `DOCKERHUB_TOKEN` with a Docker Hub access token that can write to the repository.

### Versioning and release process

Use [Semantic Versioning](https://semver.org/). Bump the patch for compatible fixes, the minor for compatible features, and the major for breaking API, configuration, or deployment changes. Use `-alpha.1`, `-beta.1`, or `-rc.1` for previews and increment the suffix for each new preview.

1. Update `package.json` to the release version and commit it. Use a new version for each release.
2. Publish a [GitHub release](https://github.com/srakrn/tenda-4g06-sms-gw/releases/new) from the tested commit with a matching `v`-prefixed tag, such as `v1.0.0` or `v1.1.0-rc.1`. Mark previews as pre-releases. Include user-visible changes and any upgrade steps in the release notes.
3. After CI passes, verify the matching Docker Hub tag. Each release publishes one multi-platform image for Linux AMD64 and ARM64. The workflow also moves `latest` to that image digest when GitHub identifies the release as the latest stable release. For a maintenance release on an older version line, leave GitHub's **Set as the latest release** option unchecked.

Use the exact version tag or image digest for repeatable deployments and rollbacks. Keep the stack's data volume and configuration when changing image versions. Use a new version to ship a fix, and check release notes for database compatibility before rolling back.

## Tests

`npm test` runs integration tests against a simulated router on loopback. No router credentials, internet connection, or live SIM are needed.
