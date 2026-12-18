/**
 * Durable sync ledger, stored as 0600 JSON next to state.json.
 *
 * Books/notes hold the readable local data; this file holds account-scoped
 * transaction state: immutable pending snapshots, confirmed baselines, remote ids
 * for local annotations and tombstones waiting for cloud confirmation.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'

export const SYNC_STATES = Object.freeze({
  LOCAL: 'local',
  PENDING: 'pending',
  SUBMITTING: 'submitting',
  CONFIRMING: 'confirming',
  CONFIRMED: 'confirmed',
  FAILED: 'failed',
  CONFLICT: 'conflict',
  LOCAL_ONLY: 'local_only',
})

const TERMINAL = new Set([SYNC_STATES.CONFIRMED, SYNC_STATES.FAILED, SYNC_STATES.LOCAL_ONLY, SYNC_STATES.CONFLICT])

function emptyData() {
  return { version: 1, accounts: {} }
}

function emptyAccount() {
  return { progress: {}, notes: {}, tombstones: {}, shelf: { lastSyncAt: 0, remoteIds: [] } }
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value))
}

export function accountKey(provider, owner) {
  if (!provider || !owner) return ''
  return provider + ':' + String(owner)
}

export function isTerminalSyncState(state) {
  return TERMINAL.has(state)
}

export class SyncLedger {
  constructor(root) {
    this.file = path.join(root, 'sync.json')
    this.data = emptyData()
    this.loaded = false
    this.loading = null
    this.queue = Promise.resolve()
  }

  async load() {
    if (this.loaded) return this.data
    if (!this.loading) this.loading = this.#read().finally(() => { this.loading = null })
    return this.loading
  }

  async #read() {
    try {
      const parsed = JSON.parse(await fsp.readFile(this.file, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || !parsed.accounts || typeof parsed.accounts !== 'object') {
        throw new Error('同步账本格式异常，已停止写入。')
      }
      this.data = { version: 1, accounts: parsed.accounts }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      this.data = emptyData()
    }
    this.loaded = true
    return this.data
  }

  serialize(operation) {
    const run = this.queue.then(operation, operation)
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  async #persist() {
    await fsp.mkdir(path.dirname(this.file), { recursive: true })
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`
    await fsp.writeFile(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 })
    await fsp.rename(tmp, this.file)
  }

  async #transact(mutator) {
    return this.serialize(async () => {
      await this.load()
      const before = clone(this.data)
      try {
        const result = await mutator(this.data)
        await this.#persist()
        return clone(result)
      } catch (error) {
        this.data = before
        throw error
      }
    })
  }

  #account(data, provider, owner, create = false) {
    const key = accountKey(provider, owner)
    if (!key) throw new Error('账号标识缺失，无法写入同步账本。')
    if (!data.accounts[key] && create) data.accounts[key] = emptyAccount()
    const account = data.accounts[key]
    if (account) {
      account.progress ||= {}
      account.notes ||= {}
      account.tombstones ||= {}
      account.shelf ||= { lastSyncAt: 0, remoteIds: [] }
    }
    return account || null
  }

  async progress(provider, owner, bookId) {
    const data = await this.load()
    return clone(this.#account(data, provider, owner)?.progress?.[String(bookId)] || null)
  }

  async allProgress(provider, owner) {
    const data = await this.load()
    return clone(this.#account(data, provider, owner)?.progress || {})
  }

  async patchProgress(provider, owner, bookId, updater) {
    return this.#transact((data) => {
      const account = this.#account(data, provider, owner, true)
      const id = String(bookId)
      const current = account.progress[id] || {
        status: SYNC_STATES.LOCAL,
        sequence: 0,
        attempts: 0,
        updatedAt: 0,
        confirmedAt: 0,
      }
      const next = typeof updater === 'function' ? updater(clone(current)) : { ...current, ...updater }
      account.progress[id] = next
      return next
    })
  }

  async removeProgress(provider, owner, bookId) {
    return this.#transact((data) => {
      const account = this.#account(data, provider, owner)
      if (account) delete account.progress[String(bookId)]
      return true
    })
  }

  async note(provider, owner, localId) {
    const data = await this.load()
    return clone(this.#account(data, provider, owner)?.notes?.[String(localId)] || null)
  }

  async notes(provider, owner, bookId = null) {
    const data = await this.load()
    const rows = this.#account(data, provider, owner)?.notes || {}
    const out = bookId == null ? rows : Object.fromEntries(Object.entries(rows).filter(([, row]) => row.bookId === bookId))
    return clone(out)
  }

  async patchNote(provider, owner, localId, updater) {
    return this.#transact((data) => {
      const account = this.#account(data, provider, owner, true)
      const id = String(localId)
      const current = account.notes[id] || { localId: id, status: SYNC_STATES.PENDING, attempts: 0, updatedAt: Date.now() }
      const next = typeof updater === 'function' ? updater(clone(current)) : { ...current, ...updater }
      if (next === null) delete account.notes[id]
      else account.notes[id] = next
      return next
    })
  }

  async tombstones(provider, owner) {
    const data = await this.load()
    return clone(this.#account(data, provider, owner)?.tombstones || {})
  }

  async addTombstone(provider, owner, localId, row) {
    return this.#transact((data) => {
      const account = this.#account(data, provider, owner, true)
      account.tombstones[String(localId)] = { localId: String(localId), ...clone(row), updatedAt: Date.now() }
      return account.tombstones[String(localId)]
    })
  }

  async removeTombstone(provider, owner, localId) {
    return this.#transact((data) => {
      const account = this.#account(data, provider, owner)
      if (account) delete account.tombstones[String(localId)]
      return true
    })
  }

  async shelfState(provider, owner) {
    const data = await this.load()
    return clone(this.#account(data, provider, owner)?.shelf || { lastSyncAt: 0, remoteIds: [] })
  }

  async patchShelf(provider, owner, patch) {
    return this.#transact((data) => {
      const account = this.#account(data, provider, owner, true)
      account.shelf = { ...account.shelf, ...clone(patch) }
      return account.shelf
    })
  }

  async summary(provider, owner) {
    const data = await this.load()
    const account = this.#account(data, provider, owner)
    if (!account) return { bookStates: {}, noteCounts: {}, tombstones: 0, shelf: { lastSyncAt: 0, remoteIds: [] } }
    const bookStates = {}
    for (const [bookId, row] of Object.entries(account.progress)) bookStates[bookId] = row.status
    const noteCounts = {}
    for (const row of Object.values(account.notes)) noteCounts[row.status] = (noteCounts[row.status] || 0) + 1
    return clone({ bookStates, noteCounts, tombstones: Object.keys(account.tombstones).length, shelf: account.shelf })
  }
}
