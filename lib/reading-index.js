// Each library/account/book has its own recoverable SQLite index. FTS stores
// positions only. Encoding one code point per token also supports 1–2 Han names.
import { createHash } from 'node:crypto'
import { mkdirSync, openSync, closeSync, chmodSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { setImmediate as yieldLoop } from 'node:timers/promises'

export const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const scopeOf = (b) => digest([b.source, b.owner || '', b.id])
const encode = (text) =>
  Array.from(text.toLowerCase().replace(/ς/g, 'σ').replace(/ſ/g, 's'), (c) => c.codePointAt(0).toString(36)).join(' ')
const stride = 10000000

export class ReadingIndex {
  constructor(root, book) {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
    const dir = path.join(root, 'reading')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.file = path.join(dir, scopeOf(book) + '.sqlite')
    closeSync(openSync(this.file, 'a', 0o600))
    chmodSync(this.file, 0o600)
    const db = (this.db = new DatabaseSync(this.file))
    db.exec(`PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS chapter(i INTEGER PRIMARY KEY, hash TEXT);
      CREATE VIRTUAL TABLE IF NOT EXISTS terms USING fts5(tokens,content='',contentless_delete=1);
      CREATE TABLE IF NOT EXISTS answers(k TEXT PRIMARY KEY, family TEXT, mode TEXT, ci INTEGER, bi INTEGER, pos INTEGER, prefix TEXT, result TEXT, cost INTEGER, ts INTEGER);
      CREATE INDEX IF NOT EXISTS by_position ON answers(family,mode,ci,bi,pos);
      CREATE TABLE IF NOT EXISTS usage(id INTEGER PRIMARY KEY,calls INTEGER,hits INTEGER,actual INTEGER,estimated INTEGER,saved INTEGER);
      INSERT OR IGNORE INTO usage VALUES(1,0,0,0,0,0);`)
    this.queue = Promise.resolve()
    this.epoch = 0
  }
  sync(chapters) {
    const run = this.queue.then(() => this.update(chapters))
    this.queue = run.catch(() => {})
    return run
  }
  async update(chapters) {
    if (this.last?.deref() === chapters) return { ...this.version, changed: 0 }
    const old = new Map(
      this.db
        .prepare('SELECT i,hash FROM chapter')
        .all()
        .map((r) => [r.i, r.hash]),
    )
    const insert = this.db.prepare('INSERT INTO terms(rowid,tokens) VALUES(?,?)')
    const remove = this.db.prepare('DELETE FROM terms WHERE rowid>=? AND rowid<?')
    const put = this.db.prepare('INSERT OR REPLACE INTO chapter VALUES(?,?)')
    const prefix = []
    let changed = 0,
      cached = 0,
      start = Date.now()
    for (const [i, ch] of chapters.entries()) {
      if (ch.blocks?.length) cached++
      const hash = digest([ch.chapterId, ch.title, ch.blocks])
      prefix.push(digest([prefix[i - 1], hash]))
      if (hash !== old.get(i)) {
        this.db.exec('BEGIN IMMEDIATE')
        try {
          if (old.has(i)) remove.run(i * stride, (i + 1) * stride)
          for (const [j, row] of (ch.blocks || []).entries()) {
            if (row?.x) insert.run(i * stride + j, encode(row.x))
          }
          put.run(i, hash)
          this.db.exec('COMMIT')
          changed++
        } catch (e) {
          this.db.exec('ROLLBACK')
          throw e
        }
      }
      if (Date.now() - start >= 15) {
        await yieldLoop()
        start = Date.now()
      }
    }
    if (old.size > chapters.length) {
      this.db.prepare('DELETE FROM terms WHERE rowid>=?').run(chapters.length * stride)
      this.db.prepare('DELETE FROM chapter WHERE i>=?').run(chapters.length)
    }
    this.last = new WeakRef(chapters)
    return (this.version = { prefix, cached, changed })
  }
  *find(words, end, limit = -1) {
    const query = words.map((s) => '"' + encode(s) + '"').join(' OR ')
    if (!query) return
    const statement = this.db.prepare(
      'SELECT rowid FROM terms WHERE terms MATCH ? AND rowid<=? ORDER BY rowid ' +
        (limit < 0 ? 'ASC' : 'DESC') +
        ' LIMIT ?',
    )
    for (const { rowid } of statement.iterate(query, end, limit)) yield [Math.floor(rowid / stride), rowid % stride]
  }
  search(q, until) {
    return this.find([q], until ? until.chapterIndex * stride + until.block : Number.MAX_SAFE_INTEGER)
  }
  matches(words, until) {
    return this.find(words, until.chapterIndex * stride + until.block, 1200)
  }
  stats() {
    return this.db
      .prepare('SELECT calls,hits,actual,estimated,saved,(SELECT count(*) FROM answers) AS entries FROM usage')
      .get()
  }
  charge(usage) {
    this.db
      .prepare('UPDATE usage SET calls=calls+1, actual=actual+?,estimated=estimated+?')
      .run(usage.estimated ? 0 : usage.total, usage.estimated ? usage.total : 0)
  }
  hit(cost) {
    this.db.prepare('UPDATE usage SET hits=hits+1,saved=saved+?').run(cost)
  }
  read(key) {
    return this.db.prepare('SELECT result,cost FROM answers WHERE k=?').get(key)
  }
  prior(family, mode, p, version) {
    const stmt = this.db.prepare(
      'SELECT * FROM answers WHERE family=? AND mode=? AND (ci,bi,pos)<=(?,?,?) ORDER BY ci DESC,bi DESC,pos DESC,ts DESC',
    )
    for (const row of stmt.iterate(family, mode, p.chapterIndex, p.block, p.char)) {
      if (version.prefix[row.ci] === row.prefix) return { ...row, data: JSON.parse(row.result) }
    }
  }
  save(key, family, mode, p, version, result, cost) {
    this.db
      .prepare('INSERT OR REPLACE INTO answers VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(
        key,
        family,
        mode,
        p.chapterIndex,
        p.block,
        p.char,
        version.prefix[p.chapterIndex] || '',
        JSON.stringify(result),
        cost,
        Date.now(),
      )
    this.db.exec('DELETE FROM answers WHERE k IN (SELECT k FROM answers ORDER BY ts DESC LIMIT -1 OFFSET 200)')
  }
  clear() {
    this.epoch++
    this.db.exec('DELETE FROM answers; UPDATE usage SET calls=0,hits=0,actual=0,estimated=0,saved=0;')
  }
  close(remove = false) {
    this.db.close()
    if (remove) rmSync(this.file, { force: true })
  }
}
