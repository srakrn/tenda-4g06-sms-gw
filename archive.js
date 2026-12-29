import { DatabaseSync } from 'node:sqlite'
import { GatewayError } from './router.js'

function normalize(phone, m) {
  const inbound = String(m.isSend) === 'false'
  const time = Number(m.time)
  if (
    !phone ||
    m.id == null ||
    !Number.isSafeInteger(time) ||
    typeof m.content !== 'string' ||
    !['true', 'false'].includes(String(m.isSend))
  ) {
    throw new GatewayError(502, 'Invalid message record from router.')
  }
  return {
    phone,
    routerId: String(m.id),
    time,
    content: m.content,
    direction: inbound ? 'in' : 'out',
    status: inbound ? 'received' : m.status || 'unknown',
    unread: Number(inbound && String(m.isRead) === 'false'),
  }
}

export class Archive {
  constructor(path) {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY, phone TEXT NOT NULL, routerId TEXT NOT NULL,
        time INTEGER NOT NULL, content TEXT NOT NULL, direction TEXT NOT NULL,
        status TEXT NOT NULL, unread INTEGER NOT NULL,
        UNIQUE(phone, routerId, time, direction)
      );
      CREATE INDEX IF NOT EXISTS thread ON messages(phone, time);
      CREATE TABLE IF NOT EXISTS submissions (
        key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, accepted INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS webhook_outbox (
        messageId INTEGER PRIMARY KEY, destination TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, nextAttempt INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS webhook_due ON webhook_outbox(destination, nextAttempt, messageId);
      CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT);
    `)
  }

  async sync(router, history = false, webhookDestination) {
    const status = await router.status()
    const summaries = await router.summaries()
    const initialized = this.db.prepare("SELECT 1 FROM state WHERE key='initialized'").get()
    const exists = this.db.prepare(
      'SELECT status FROM messages WHERE phone=? AND routerId=? AND time=? AND direction=?',
    )
    const pending = this.db.prepare(
      "SELECT 1 FROM messages WHERE phone=? AND direction='out' AND status='sending'",
    )
    const records = []
    for (const row of summaries) {
      const latest = row.note?.at(-1)
      if (!latest) continue
      const m = normalize(row.phone, latest)
      const known = exists.get(m.phone, m.routerId, m.time, m.direction)
      // Opening a router thread may mark it read. Preserve the initial unread
      // state and fetch full threads on change to catch bursts between polls.
      if (
        history ||
        (initialized && !known) ||
        pending.get(row.phone) ||
        (!known && m.direction === 'out')
      ) {
        const thread = await router.thread(row.phone)
        const items = thread.map((item) => normalize(row.phone, item))
        const seen = items.map((r) => exists.get(r.phone, r.routerId, r.time, r.direction))
        // History preceding our last snapshot should never become new SMS events
        // merely because the same sender contacted us again.
        const anchor = seen.findLastIndex(Boolean)
        for (const [index, record] of items.entries()) {
          if (
            !history &&
            !seen[index] &&
            (index < anchor || (!initialized && record.routerId !== m.routerId))
          )
            continue
          if (record.direction === 'in' && !seen[index]) {
            record.unread = record.routerId === m.routerId ? m.unread : Number(!history)
          }
          records.push(record)
        }
        if (!known && !items.some((item) => item.routerId === m.routerId)) records.push(m)
      } else if (!known) {
        records.push(m)
      }
    }

    const write = this.db
      .prepare(`INSERT INTO messages(phone,routerId,time,content,direction,status,unread)
      VALUES ($phone,$routerId,$time,$content,$direction,$status,$unread)
      ON CONFLICT(phone,routerId,time,direction) DO NOTHING RETURNING id`)
    const update = this.db.prepare(
      'UPDATE messages SET status=? WHERE phone=? AND routerId=? AND time=? AND direction=?',
    )
    const enqueue = this.db.prepare(
      'INSERT INTO webhook_outbox(messageId, destination) VALUES (?,?)',
    )
    this.db.exec('BEGIN')
    try {
      for (const record of records.sort(
        (a, b) => a.time - b.time || Number(a.routerId) - Number(b.routerId),
      )) {
        const inserted = write.get(record)
        if (!inserted) {
          update.run(record.status, record.phone, record.routerId, record.time, record.direction)
        } else if (webhookDestination && initialized && !history && record.direction === 'in') {
          enqueue.run(inserted.id, webhookDestination)
        }
      }
      this.db.exec("INSERT OR IGNORE INTO state VALUES ('initialized','1'); COMMIT")
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return status
  }

  getPollingPause() {
    const row = this.db.prepare("SELECT value FROM state WHERE key='pollingPause'").get()
    return row ? Number(row.value) : null
  }

  setPollingPause(until) {
    if (until === null) {
      this.db.prepare("DELETE FROM state WHERE key='pollingPause'").run()
    } else {
      this.db.prepare(
        "INSERT INTO state VALUES ('pollingPause', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      ).run(String(until))
    }
  }

  nextWebhook(destination, now) {
    return this.db.prepare(
      `SELECT o.attempts, m.id, m.routerId, m.phone, m.time, m.content
       FROM webhook_outbox o JOIN messages m ON m.id=o.messageId
       WHERE o.destination=? AND o.nextAttempt<=?
       ORDER BY o.nextAttempt, o.messageId LIMIT 1`,
    ).get(destination, now)
  }

  completeWebhook(id) {
    this.db.prepare('DELETE FROM webhook_outbox WHERE messageId=?').run(id)
  }

  retryWebhook(id, nextAttempt) {
    this.db.prepare(
      'UPDATE webhook_outbox SET attempts=attempts+1, nextAttempt=? WHERE messageId=?',
    ).run(nextAttempt, id)
  }

  messages(after, direction, limit) {
    const messages = this.db
      .prepare(
        `SELECT * FROM messages WHERE id > ? AND (? = '' OR direction = ?)
      ORDER BY id LIMIT ?`,
      )
      .all(after, direction, direction, limit)
    return { messages, cursor: messages.at(-1)?.id ?? after }
  }

  inbox(search) {
    return this.db
      .prepare(
        `WITH ranked AS (
        SELECT *, ROW_NUMBER() OVER w AS position,
          SUM(unread) OVER (PARTITION BY phone) AS unreadCount,
          MAX(direction='out') OVER (PARTITION BY phone) AS sent,
          MAX(instr(lower(phone),lower(?)) OR instr(lower(content),lower(?))) OVER (PARTITION BY phone) AS found
        FROM messages WINDOW w AS (PARTITION BY phone ORDER BY time DESC, CAST(routerId AS INTEGER) DESC, id DESC)
      ) SELECT phone, content, time, direction, unreadCount, sent FROM ranked
        WHERE position=1 AND found ORDER BY time DESC, id DESC`,
      )
      .all(search, search)
  }

  thread(phone) {
    return this.db
      .prepare('SELECT * FROM messages WHERE phone=? ORDER BY time, CAST(routerId AS INTEGER), id')
      .all(phone)
  }

  markRead(phone, through) {
    this.db.prepare('UPDATE messages SET unread=0 WHERE phone=? AND id<=?').run(phone, through)
  }

  async submit(key, fingerprint, send) {
    const old = this.db.prepare('SELECT * FROM submissions WHERE key=?').get(key)
    if (old) {
      if (old.fingerprint !== fingerprint)
        throw new GatewayError(409, 'This key belongs to another message.')
      if (!old.accepted)
        throw new GatewayError(
          409,
          'Previous attempt unconfirmed. Check the conversation before retrying.',
        )
      return { accepted: true, key, replay: true }
    }
    this.db.prepare('INSERT INTO submissions VALUES (?,?,0)').run(key, fingerprint)
    try {
      await send()
    } catch (error) {
      if (error.status === 409) this.db.prepare('DELETE FROM submissions WHERE key=?').run(key)
      throw error
    }
    this.db.prepare('UPDATE submissions SET accepted=1 WHERE key=?').run(key)
    return { accepted: true, key, replay: false }
  }
}
