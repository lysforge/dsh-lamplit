/**
 * Lamplit Sync Engine
 *
 * Two ideas from the reference readers are enforced here:
 *  1. local state is saved first; network work is a recoverable transaction;
 *  2. a write is only 'confirmed' after cloud readback (or an explicit id that
 *     can be reconciled) — HTTP 2xx alone never means success.
 *
 * Provider adapters only translate wire formats. Account fencing, immutable
 * pending snapshots, conflict detection, readback and retries live here.
 */
import { ProviderError } from '../http.js'
import { SYNC_STATES, isTerminalSyncState } from './ledger.js'
import { capabilitiesFor } from '../providers/capabilities.js'
import { ratioToWereadOffset, wereadOffsetToRatio, locateWereadRange } from '../providers/weread-coord.js'

const DEFAULT_VERIFY_DELAYS = [0, 1200, 4000]

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value))
}

function numeric(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function normalizeProgress(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null
  const chapterUid = snapshot.chapterUid == null ? '' : String(snapshot.chapterUid)
  if (!chapterUid) return null
  const paragraphIndex = numeric(snapshot.paragraphIndex)
  return {
    ...snapshot,
    chapterUid,
    paragraphIndex: paragraphIndex == null ? null : Math.max(0, Math.round(paragraphIndex)),
    chapterOffset: numeric(snapshot.chapterOffset) ?? 0,
    chapterRatio: Math.max(0, Math.min(1, numeric(snapshot.chapterRatio) ?? 0)),
    wholePercent: Math.max(0, Math.min(100, numeric(snapshot.wholePercent) ?? 0)),
    updatedAt: numeric(snapshot.updatedAt) ?? 0,
  }
}

/** True when two positions describe the same point (MiuRead-style tolerances). */
export function sameProgress(left, right, providerId = '') {
  const a = normalizeProgress(left)
  const b = normalizeProgress(right)
  if (!a || !b) return false
  if (a.chapterUid !== b.chapterUid) return false
  if (providerId === 'fanqie' || a.paragraphIndex != null || b.paragraphIndex != null) {
    // Paragraph ids are discrete: being one paragraph off is a real difference.
    if (a.paragraphIndex == null || b.paragraphIndex == null) return false
    return a.paragraphIndex === b.paragraphIndex
  }
  if (a.chapterOffset != null && b.chapterOffset != null && (a.chapterOffset || b.chapterOffset)) {
    const approxChars = Math.max(Number(a.chapterChars) || 0, Number(b.chapterChars) || 0)
    const tolerance = (a.nativeOffset || b.nativeOffset) ? 32 : Math.max(32, Math.floor(approxChars * 0.005))
    return Math.abs(a.chapterOffset - b.chapterOffset) <= tolerance
  }
  return Math.abs(a.wholePercent - b.wholePercent) <= 2
}

function isUntouched(local) {
  return !local || (!local.updatedAt && local.wholePercent === 0 && local.chapterRatio === 0)
}

function publicBook(book) {
  if (!book) return null
  return clone(book)
}

export class SyncEngine {
  constructor(options) {
    this.store = options.store
    this.ledger = options.ledger
    this.providerFor = options.providerFor
    this.recordFor = options.recordFor
    this.verifyDelays = Array.isArray(options.verifyDelays) && options.verifyDelays.length
      ? options.verifyDelays.map(value => Math.max(0, Number(value) || 0))
      : DEFAULT_VERIFY_DELAYS
    this.maxReplays = Number.isInteger(options.maxReplays) && options.maxReplays >= 0 ? options.maxReplays : 1
    this.sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)))
    this.inFlight = new Map()
  }

  #accountOf(record, providerId) {
    return { provider: providerId, owner: String(record?.owner ?? '') }
  }

  async #assertAccount(providerId, owner, generation) {
    const current = await this.recordFor(providerId)
    const provider = this.providerFor(providerId)
    if (!current?.owner || current.owner !== owner || provider.generation !== generation) {
      throw new ProviderError('ACCOUNT', '账号或连接已切换，本次同步结果已忽略。')
    }
  }

  #provider(providerId) {
    const provider = this.providerFor(providerId)
    if (!provider) throw new ProviderError('NOTFOUND', '未知来源。')
    return provider
  }

  async #project(providerId, owner, bookId, entry, extra = {}) {
    const sync = { ...(extra.sync || {}) }
    if (entry !== undefined) sync.progress = entry ? {
      status: entry.status,
      message: entry.message || '',
      local: entry.local || null,
      remote: entry.remote || null,
      baseline: entry.baseline || null,
      pending: entry.pending || null,
      attempts: entry.attempts || 0,
      updatedAt: entry.updatedAt || 0,
      confirmedAt: entry.confirmedAt || 0,
      reason: entry.reason || '',
    } : null
    // Never let an old projection replace another account's current book.
    const record = await this.recordFor(providerId)
    if (record?.owner === owner) await this.store.setBookSync(bookId, sync, owner)
  }

  /** Capture the local position now. This method never touches the network. */
  async captureLocalProgress(bookId) {
    const raw = await this.store.book(bookId)
    if (!raw) return null
    const providerId = raw.source
    const caps = capabilitiesFor(providerId)
    const record = await this.recordFor(providerId)
    const owner = String(record?.owner ?? '')
    if (raw.owner != null && raw.owner !== owner) throw new ProviderError('ACCOUNT', '账号已切换。')
    if (!caps.progressRead || !owner) {
      await this.store.setBookSync(bookId, { progress: { status: SYNC_STATES.LOCAL, message: 'local_only', local: null, updatedAt: Date.now() } }, raw.owner)
      return { status: SYNC_STATES.LOCAL }
    }
    const local = await this.#localSnapshot(raw)
    if (!local) return null
    const previous = await this.ledger.progress(providerId, owner, bookId)
    const sequence = Math.max(Number(previous?.sequence) || 0, Number(local.updatedAt) || 0) + 1
    const needsParagraph = providerId === 'fanqie'
    const missingParagraph = needsParagraph && local.paragraphIndex == null
    const entry = await this.ledger.patchProgress(providerId, owner, bookId, (row) => ({
      ...row,
      status: missingParagraph ? SYNC_STATES.LOCAL_ONLY : SYNC_STATES.PENDING,
      sequence,
      local,
      pending: missingParagraph ? null : local,
      message: missingParagraph ? '缺少段落位置，已保留本地阅读进度。' : '',
      reason: missingParagraph ? 'paragraph_missing' : '',
      attempts: missingParagraph ? 0 : (row.attempts || 0),
      confirmedAt: row.confirmedAt || 0,
      updatedAt: Date.now(),
    }))
    await this.#project(providerId, owner, bookId, entry)
    return entry
  }

  async #localSnapshot(book) {
    const p = book.progress || {}
    const index = Math.max(0, Math.min(Number(p.chapterIndex) || 0, Math.max((book.chapterCount || 1) - 1, 0)))
    const chapterUid = book.chapterIds?.[index] ?? p.anchor?.chapterUid ?? null
    if (chapterUid == null || String(chapterUid) === '') return null
    const total = Math.max(Number(book.chapterCount) || 1, 1)
    const ratio = Math.max(0, Math.min(1, Number(p.percent) || 0))
    const wholePercent = Math.round(((index + ratio) / total) * 10000) / 100
    const snapshot = {
      chapterUid: String(chapterUid),
      chapterIndex: index,
      chapterRatio: ratio,
      wholePercent,
      updatedAt: Number(p.updatedAt) || 0,
    }
    if (book.source === 'fanqie') {
      const block = numeric(p.anchor?.block)
      snapshot.paragraphIndex = block == null ? null : Math.max(0, Math.round(block))
      snapshot.fraction = Math.max(0, Math.min(1, numeric(p.anchor?.fraction) ?? 0))
      snapshot.chapterOffset = snapshot.paragraphIndex ?? 0
    } else {
      const loaded = await this.store.readBook(book.id)
      const chapter = loaded?.chapters?.[index]
      const chars = Math.max(1, Number(chapter?.chars) || 0,
        (chapter?.blocks || []).reduce((sum, block) => sum + (block?.x?.length || 0), 0))
      snapshot.chapterOffset = ratioToWereadOffset(chapter, ratio)
      snapshot.nativeOffset = Boolean(chapter?.coordSource)
      snapshot.chapterChars = chars
      if (Number.isInteger(chapter?.chapterIdx) && chapter.chapterIdx > 0) snapshot.chapterIdx = chapter.chapterIdx
    }
    return normalizeProgress(snapshot)
  }

  #failEntry(entry, error, { pending = true } = {}) {
    const code = error?.code || 'SYNC'
    return {
      ...entry,
      status: SYNC_STATES.FAILED,
      pending: pending ? entry.pending : null,
      message: error?.message || String(error),
      errorCode: code,
      updatedAt: Date.now(),
    }
  }

  async #confirmed(providerId, owner, bookId, baseline, remote, local, sequence) {
    const entry = await this.ledger.patchProgress(providerId, owner, bookId, (row) => row.sequence > sequence ? row : ({
      ...row,
      sequence,
      status: SYNC_STATES.CONFIRMED,
      local: local || row.local || remote,
      remote,
      baseline: remote,
      pending: null,
      message: '',
      reason: '',
      errorCode: '',
      attempts: 0,
      confirmedAt: Date.now(),
      updatedAt: Date.now(),
    }))
    await this.#project(providerId, owner, bookId, entry)
    return entry
  }

  async #adoptRemote(providerId, owner, bookId, remote, sequence) {
    const local = normalizeProgress(remote)
    const loaded = await this.store.readBook(bookId)
    const chapters = loaded?.chapters ?? []
    const chapter = chapters.find(item => String(item.chapterId) === String(local.chapterUid))
    if (providerId === 'weread' && local.chapterRatio === 0 && local.chapterOffset > 0) {
      local.chapterRatio = wereadOffsetToRatio(chapter, local.chapterOffset)
    }
    if (providerId === 'fanqie' && local.chapterRatio === 0 && local.paragraphIndex != null) {
      const total = chapter?.blocks?.length
      if (total) local.chapterRatio = Math.max(0, Math.min(1, (local.paragraphIndex + (Number(local.fraction) || 0)) / total))
    }
    const saved = await this.store.applyRemoteProgress(bookId, local, remote, owner)
    if (!saved) throw new ProviderError('NOTFOUND', '书已不在书架中。')
    const entry = await this.#confirmed(providerId, owner, bookId, remote, remote, local, sequence)
    return { entry, book: await this.store.book(bookId) }
  }

  async #conflict(providerId, owner, bookId, local, remote, baseline, reason, message, sequence) {
    const entry = await this.ledger.patchProgress(providerId, owner, bookId, (row) => ({
      ...row,
      sequence,
      status: SYNC_STATES.CONFLICT,
      local,
      remote,
      baseline: baseline || row.baseline || null,
      pending: local,
      reason,
      message,
      choice: { local, remote, reason },
      updatedAt: Date.now(),
    }))
    await this.#project(providerId, owner, bookId, entry)
    return entry
  }

  async #readRemote(providerId, record, owner, generation, book, chapters, local) {
    await this.#assertAccount(providerId, owner, generation)
    const provider = this.#provider(providerId)
    if (typeof provider.readCloudProgress !== 'function') {
      throw new ProviderError('UNSUPPORTED', '这个来源暂不支持云端进度。')
    }
    const value = await provider.readCloudProgress({ book, chapters, record, local })
    return normalizeProgress(value?.progress ?? value)
  }

  /**
   * Reconcile one book. The optional choice ('local' | 'remote') resolves a
   * previously surfaced conflict; ordinary calls never overwrite divergent data.
   */
  async syncBook(bookId, options = {}) {
    const scope = (await this.store.book(bookId))?.scope
    const key = 'progress:' + bookId + ':' + (scope || '')
    if (this.inFlight.has(key)) {
      if (!options.choice) return this.inFlight.get(key)
      await this.inFlight.get(key)
      if ((await this.store.book(bookId))?.scope !== scope) throw new ProviderError('ACCOUNT', '账号已切换。')
      return this.syncBook(bookId, options)
    }
    const run = this.#syncBook(String(bookId), { ...options, scope }).finally(() => this.inFlight.delete(key))
    this.inFlight.set(key, run)
    return run
  }

  async #syncBook(bookId, options) {
    const book = await this.store.book(bookId)
    if (!book) throw new ProviderError('NOTFOUND', '这本书已经不在书架里了。')
    if (book.scope !== options.scope) throw new ProviderError('ACCOUNT', '账号已切换。')
    const providerId = book.source
    const caps = capabilitiesFor(providerId)
    if (!caps.progressRead) throw new ProviderError('UNSUPPORTED', '这个来源没有云端进度同步。')
    const provider = this.#provider(providerId)
    const record = await this.recordFor(providerId)
    const owner = String(record?.owner ?? '')
    if (book.owner != null && book.owner !== owner) throw new ProviderError('ACCOUNT', '账号已切换。')
    if (!owner || !record?.cookie) throw new ProviderError('AUTH', '请先连接账号，再同步阅读进度。')
    const generation = provider.generation
    const loaded = await this.store.readBook(bookId)
    const chapters = loaded?.chapters ?? []
    let entry = await this.ledger.progress(providerId, owner, bookId)
    let local = await this.#localSnapshot(book)
    const localUntouched = isUntouched(local)
    // If the store changed without an explicit capture (old data/migration), make
    // the durable pending snapshot now, preserving an earlier in-flight sequence.
    if (!entry || (!entry.pending && local && !localUntouched && !sameProgress(entry.baseline, local, providerId))) {
      await this.captureLocalProgress(bookId)
      entry = await this.ledger.progress(providerId, owner, bookId)
    }
    if (!entry) throw new ProviderError('STALE', '章节尚未加载，请先打开本书。')
    if (entry.status === SYNC_STATES.LOCAL_ONLY && !entry.pending && !localUntouched && options.choice !== 'remote') {
      return { ok: true, status: SYNC_STATES.LOCAL_ONLY, book: publicBook(book) }
    }
    const sequence = Number(entry.sequence) || 0
    const pending = normalizeProgress(entry.pending || local)
    const baseline = normalizeProgress(entry.baseline)
    let remote
    try {
      remote = await this.#readRemote(providerId, record, owner, generation, book, chapters, local)
    } catch (error) {
      const current = await this.ledger.progress(providerId, owner, bookId)
      if ((Number(current?.sequence) || 0) === sequence) {
        const failed = this.#failEntry(current || entry, error, { pending: true })
        await this.ledger.patchProgress(providerId, owner, bookId, () => failed)
        await this.#project(providerId, owner, bookId, failed)
      }
      throw error
    }
    await this.#assertAccount(providerId, owner, generation)
    // A newer local progress event arrived while remote was being read.
    const latestRow = await this.ledger.progress(providerId, owner, bookId)
    if ((Number(latestRow?.sequence) || 0) > sequence) {
      return { ok: true, status: SYNC_STATES.PENDING, superseded: true, book: publicBook(await this.store.book(bookId)) }
    }
    if (options.choice === 'remote') {
      if (!remote) throw new ProviderError('STALE', '云端位置已不可用，已保留本机进度。')
      const adopted = await this.#adoptRemote(providerId, owner, bookId, remote, sequence)
      return { ok: true, status: SYNC_STATES.CONFIRMED, choice: 'remote', remote, book: publicBook(adopted.book) }
    }
    // Nothing in the cloud: a local pending snapshot can be uploaded immediately.
    if (!remote && !pending) {
      const none = await this.#confirmed(providerId, owner, bookId, null, null, local, sequence)
      return { ok: true, status: none.status, book: publicBook(await this.store.book(bookId)) }
    }
    if (remote && pending && sameProgress(pending, remote, providerId)) {
      // This also resolves the classic 'accepted but response was uncertain' case.
      await this.#confirmed(providerId, owner, bookId, remote, remote, pending, sequence)
      return { ok: true, status: SYNC_STATES.CONFIRMED, confirmedBy: 'readback', remote, book: publicBook(await this.store.book(bookId)) }
    }
    if (remote && localUntouched && !entry.baseline) {
      const adopted = await this.#adoptRemote(providerId, owner, bookId, remote, sequence)
      return { ok: true, status: SYNC_STATES.CONFIRMED, adopted: 'remote', remote, book: publicBook(adopted.book) }
    }
    // Pull-only is read-only: never sends a pending local snapshot.
    if (options.direction === 'pull') {
      if (!remote) return { ok: true, status: SYNC_STATES.LOCAL, remote: null, book: publicBook(book) }
      if (baseline && sameProgress(baseline, remote, providerId))
        return { ok: true, status: entry.status, remote, book: publicBook(book) }
      const differing = !pending || !sameProgress(pending, remote, providerId)
      if (differing) {
        const conflict = await this.#conflict(providerId, owner, bookId, local, remote, baseline, 'remote_changed', '云端有不同位置，请选择使用云端或保留本地。', sequence)
        return { ok: true, status: conflict.status, conflict: true, remote, book: publicBook(await this.store.book(bookId)) }
      }
      await this.#confirmed(providerId, owner, bookId, remote, remote, local, sequence)
      return { ok: true, status: SYNC_STATES.CONFIRMED, remote, book: publicBook(await this.store.book(bookId)) }
    }
    // A choice resolves an explicit conflict. Without one, divergent concurrent
    // edits always stop here; the caller has to pick a side.
    if (remote && pending && !sameProgress(pending, remote, providerId)) {
      const remoteChanged = baseline ? !sameProgress(remote, baseline, providerId) : true
      const localChanged = baseline ? !sameProgress(pending, baseline, providerId) : true
      // With a shared baseline, a local-only change is safe to upload. A cloud
      // change (with or without a local change) needs the reader's choice.
      const needsChoice = baseline ? remoteChanged : localChanged
      if (needsChoice && options.choice !== 'local' && options.choice !== 'remote' && !options.force) {
        const reason = baseline && remoteChanged && localChanged ? 'both_changed' : 'remote_changed'
        const conflict = await this.#conflict(providerId, owner, bookId, local, remote, baseline, reason, '本机与云端位置不一致，请选择使用云端或保留本地。', sequence)
        return { ok: true, status: conflict.status, conflict: true, remote, book: publicBook(await this.store.book(bookId)) }
      }
    }
    if (!remote && localUntouched) {
      return { ok: true, status: SYNC_STATES.LOCAL, remote: null, book: publicBook(book) }
    }
    if (!pending) {
      return { ok: true, status: entry.status, remote, book: publicBook(book) }
    }
    if (entry.status === SYNC_STATES.LOCAL_ONLY && !entry.pending) {
      return { ok: true, status: entry.status, remote, book: publicBook(book) }
    }
    return this.#submit(providerId, owner, generation, record, provider, book, chapters, pending, remote, baseline, sequence)
  }

  async #submit(providerId, owner, generation, record, provider, book, chapters, snapshot, previousRemote, baseline, sequence) {
    const currentChapter = chapters.find(chapter => String(chapter.chapterId) === String(snapshot.chapterUid))
    const totalParagraphs = book.source === 'fanqie' ? (currentChapter?.blocks?.length || 0) : 0
    let replay = 0
    while (replay <= this.maxReplays) {
      await this.#assertAccount(providerId, owner, generation)
      const current = await this.ledger.progress(providerId, owner, book.id)
      if ((Number(current?.sequence) || 0) !== sequence) {
        return { ok: true, status: SYNC_STATES.PENDING, superseded: true, book: publicBook(await this.store.book(book.id)) }
      }
      const submitting = await this.ledger.patchProgress(providerId, owner, book.id, (row) => ({
        ...row,
        status: SYNC_STATES.SUBMITTING,
        pending: snapshot,
        message: replay ? '正在重新提交同一阅读位置。' : '正在上传阅读进度。',
        attempts: (row.attempts || 0) + 1,
        updatedAt: Date.now(),
      }))
      await this.#project(providerId, owner, book.id, submitting)
      let write
      try {
        write = await provider.writeCloudProgress({ book, chapters, chapter: currentChapter, record, snapshot, totalParagraphs, force: true, replay })
      } catch (error) {
        const latest = await this.ledger.progress(providerId, owner, book.id)
        if ((Number(latest?.sequence) || 0) !== sequence) {
          return { ok: true, status: SYNC_STATES.PENDING, superseded: true, book: publicBook(await this.store.book(book.id)) }
        }
        // A lost response is not proof of rejection: keep it in readback state.
        const uncertain = !['AUTH', 'BADREQ'].includes(error?.code)
        if (!uncertain) {
          const failed = this.#failEntry(latest || submitting, error, { pending: true })
          await this.ledger.patchProgress(providerId, owner, book.id, () => failed)
          await this.#project(providerId, owner, book.id, failed)
          throw error
        }
        const verifying = await this.ledger.patchProgress(providerId, owner, book.id, (row) => ({
          ...row,
          status: SYNC_STATES.CONFIRMING,
          message: '请求结果未知，正在回读云端确认。',
          errorCode: error?.code || 'NET',
          updatedAt: Date.now(),
        }))
        await this.#project(providerId, owner, book.id, verifying)
      }
      if (write?.accepted === false && !write?.uncertain) {
        const error = new ProviderError('SYNC', write?.error || '云端未接受这次进度更新。')
        const latest = await this.ledger.progress(providerId, owner, book.id)
        if ((Number(latest?.sequence) || 0) === sequence) {
          const failed = this.#failEntry(latest || submitting, error, { pending: true })
          await this.ledger.patchProgress(providerId, owner, book.id, () => failed)
          await this.#project(providerId, owner, book.id, failed)
        }
        throw error
      }
      await this.#assertAccount(providerId, owner, generation)
      const nowCurrent = await this.ledger.progress(providerId, owner, book.id)
      if ((Number(nowCurrent?.sequence) || 0) !== sequence) {
        return { ok: true, status: SYNC_STATES.PENDING, superseded: true, book: publicBook(await this.store.book(book.id)) }
      }
      const confirming = await this.ledger.patchProgress(providerId, owner, book.id, (row) => ({
        ...row,
        status: SYNC_STATES.CONFIRMING,
        message: '已提交，正在回读云端位置。',
        errorCode: '',
        updatedAt: Date.now(),
      }))
      await this.#project(providerId, owner, book.id, confirming)
      for (const delay of this.verifyDelays) {
        if (delay > 0) await this.sleep(delay)
        const recent = await this.ledger.progress(providerId, owner, book.id)
        if ((Number(recent?.sequence) || 0) !== sequence) {
          return { ok: true, status: SYNC_STATES.PENDING, superseded: true, book: publicBook(await this.store.book(book.id)) }
        }
        let remote = null
        try {
          remote = await this.#readRemote(providerId, await this.recordFor(providerId), owner, generation, book, chapters, snapshot)
        } catch (error) {
          if (error?.code === 'ACCOUNT' || error?.code === 'AUTH') {
            const latest = await this.ledger.progress(providerId, owner, book.id)
            if ((Number(latest?.sequence) || 0) === sequence) {
              const failed = this.#failEntry(latest || confirming, error, { pending: true })
              await this.ledger.patchProgress(providerId, owner, book.id, () => failed)
              await this.#project(providerId, owner, book.id, failed)
            }
            throw error
          }
          continue
        }
        if (remote && sameProgress(snapshot, remote, providerId)) {
          await this.#confirmed(providerId, owner, book.id, remote, remote, snapshot, sequence)
          return { ok: true, status: SYNC_STATES.CONFIRMED, confirmedBy: 'readback', remote, book: publicBook(await this.store.book(book.id)) }
        }
      }
      replay += 1
      if (replay > this.maxReplays) break
    }
    const finalRow = await this.ledger.progress(providerId, owner, book.id)
    if ((Number(finalRow?.sequence) || 0) !== sequence) {
      return { ok: true, status: SYNC_STATES.PENDING, superseded: true, book: publicBook(await this.store.book(book.id)) }
    }
    const unconfirmed = await this.ledger.patchProgress(providerId, owner, book.id, (row) => ({
      ...row,
      status: SYNC_STATES.CONFIRMING,
      pending: snapshot,
      message: '已提交，但云端位置尚未确认。稍后重新同步时会先回读。',
      updatedAt: Date.now(),
    }))
    await this.#project(providerId, owner, book.id, unconfirmed)
    return { ok: true, status: SYNC_STATES.CONFIRMING, confirmed: false, remote: previousRemote || null, book: publicBook(await this.store.book(book.id)) }
  }

  /** Resolve the explicit conflict for a book. */
  async resolveConflict(bookId, choice) {
    if (choice !== 'local' && choice !== 'remote') {
      throw new ProviderError('BADREQ', '请选择使用本机位置或云端位置。')
    }
    return this.syncBook(bookId, { choice, direction: 'both', force: choice === 'local' })
  }

  /** Record a freshly read cloud position as baseline when the book has no baseline or pending local change yet. */
  async seedBaseline(bookId, remote) {
    const normalized = normalizeProgress(remote)
    if (!normalized) return null
    const book = await this.store.book(bookId)
    if (!book || book.source !== 'weread') return null
    const record = await this.recordFor('weread')
    const owner = String(record?.owner ?? '')
    if (!owner || (book.owner != null && book.owner !== owner)) return null
    const existing = await this.ledger.progress('weread', owner, bookId)
    if (existing?.baseline || existing?.pending) return existing
    const local = await this.#localSnapshot(book)
    if (!isUntouched(local) && !sameProgress(local, normalized, 'weread')) return existing
    return this.ledger.patchProgress('weread', owner, bookId, (row) => (
      row.baseline || row.pending ? row : {
        ...row,
        status: SYNC_STATES.CONFIRMED,
        remote: normalized,
        baseline: normalized,
        local: local || normalized,
        pending: null,
        updatedAt: Date.now(),
      }
    ))
  }

  /** Capture new local progress for any book whose source supports writing. */
  async afterLocalProgress(bookId) {
    return this.captureLocalProgress(bookId)
  }

  /** Pull own Fanqie paragraph comments and publish local thoughts/replies. */
  async syncFanqieComments(bookId, options = {}) {
    const key = 'fanqie-comments:' + String(bookId) + ':' + (await this.store.book(bookId))?.scope
    if (this.inFlight.has(key)) return this.inFlight.get(key)
    const run = this.#syncFanqieComments(String(bookId), options).finally(() => this.inFlight.delete(key))
    this.inFlight.set(key, run)
    return run
  }

  async #syncFanqieComments(bookId, options) {
    const book = await this.store.book(bookId)
    if (!book || book.source !== 'fanqie') throw new ProviderError('NOTFOUND', '当前账号没有这本番茄小说。')
    const provider = this.#provider('fanqie')
    const record = { ...await this.recordFor('fanqie') }
    const owner = String(record?.owner ?? '')
    if (book.owner !== owner) throw new ProviderError('ACCOUNT', '账号已切换。')
    if (!owner || !record?.cookie) throw new ProviderError('AUTH', '请先扫码连接番茄账号。')
    const generation = provider.generation
    const { notes } = options
    const loaded = await this.store.readBook(bookId)
    const chapters = loaded?.chapters ?? []
    const cloud = []
    const complete = new Set()
    const errors = []
    const onlyChapter = Number.isInteger(options.chapterIndex) ? options.chapterIndex : null
    for (let chapterIndex = 0; chapterIndex < chapters.length; chapterIndex += 1) {
      if (onlyChapter != null && chapterIndex !== onlyChapter) continue
      const chapter = chapters[chapterIndex]
      if (!chapter?.chapterId || !Array.isArray(chapter.blocks)) continue
      await this.#assertAccount('fanqie', owner, generation)
      let full = true
      let stats
      try {
        stats = await provider.commentStats(book.sourceId, chapter.chapterId)
      } catch (error) {
        if (error?.code === 'AUTH') throw error
        errors.push(error?.message || String(error))
        continue
      }
      if (!stats || typeof stats !== 'object') {
        errors.push('段评统计不可用，已保留缓存。')
        continue
      }
      for (const [paraKey, count] of Object.entries(stats || {})) {
        if (!(Number(count) > 0)) continue
        const paragraphIndex = Number(paraKey)
        let cursor = ''
        for (let page = 0; page < 5; page += 1) {
          await this.#assertAccount('fanqie', owner, generation)
          let result
          try {
            result = await provider.comments({ bookId: book.sourceId, chapterId: chapter.chapterId, paragraphIndex, cursor, count: 20 })
          } catch (error) {
            if (error?.code === 'AUTH') throw error
            errors.push(error?.message || String(error))
            full = false
            break
          }
          if (!Array.isArray(result?.items)) {
            errors.push('段评数据不完整，已保留缓存。')
            full = false
            break
          }
          if (record.userId) {
            for (const comment of result.items) {
              if (!comment.id || String(comment.userId) !== String(record.userId)) continue
              const timestamp = Number(comment.createdAt) || 0
              cloud.push({
                id: 'fq_' + String(comment.id).replace(/[^A-Za-z0-9_]/g, ''),
                owner, origin: 'fanqie', mode: 'thought', bookId, bookTitle: book.title,
                chapterUid: String(chapter.chapterId), chapterIndex, chapterTitle: chapter.title,
                quote: chapter.blocks[paragraphIndex]?.x || '', note: comment.text, range: '',
                createdAt: timestamp > 0 && timestamp < 1e12 ? timestamp * 1000 : timestamp,
                paragraphIndex, remoteCommentId: comment.id, remoteUserId: comment.userId,
                likes: comment.likes || 0, replies: [],
              })
            }
          }
          if (!result.hasMore) break
          if (!result.cursor || page === 4) {
            full = false
            errors.push('段评分页未读完，已保留缓存。')
            break
          }
          cursor = result.cursor
        }
      }
      if (full) complete.add(String(chapter.chapterId))
    }
    await this.#assertAccount('fanqie', owner, generation)
    if (record.userId) {
      const unique = [...new Map(cloud.map(item => [item.id, item])).values()]
      await notes.replaceCloud(bookId, unique, false, 'fanqie', { owner, userId: record.userId, complete })
    }

    let confirmed = 0
    let localOnly = 0
    let failed = errors.length
    let confirming = 0
    const eligible = note => !note.origin && note.owner === owner && note.visibility === 'public' &&
      note.mode === 'thought' && (onlyChapter == null || (chapters[onlyChapter]?.chapterId != null &&
        String(chapters[onlyChapter].chapterId) === String(note.chapterUid)))
    let published = 0
    let publishedReplies = 0
    let reconciled = 0
    const publish = async () => {
      const all = await notes.list({ bookId, copies: true })
      const local = all.filter(note => eligible(note) && String(note.note || '').trim())
      for (const note of local) {
        await this.#assertAccount('fanqie', owner, generation)
        if (note.remoteCommentId) continue
        const row = await this.ledger.note('fanqie', owner, note.id)
        if (row?.status === SYNC_STATES.CONFIRMED) continue
        if (row?.status === SYNC_STATES.FAILED && !options.retryFailed) continue
        const chapterIndex = chapters.findIndex(chapter => String(chapter.chapterId) === String(note.chapterUid))
        const chapter = chapters[chapterIndex]
        if (!chapter?.chapterId || !Array.isArray(chapter.blocks)) {
          localOnly += 1
          continue
        }
        let paragraphIndex = Number.isInteger(note.paragraphIndex) ? note.paragraphIndex : -1
        if (paragraphIndex < 0) {
          paragraphIndex = chapter.blocks.findIndex(block => String(block?.x || '').includes(String(note.quote || '')) || String(note.quote || '').includes(String(block?.x || '')))
        }
        if (paragraphIndex < 0 || paragraphIndex >= chapter.blocks.length) {
          localOnly += 1
          await this.ledger.patchNote('fanqie', owner, note.id, {
            bookId, localId: note.id, kind: 'thought', status: SYNC_STATES.LOCAL_ONLY, reason: 'paragraph_unresolved',
            message: '没有找到对应段落，这条段评仅保存在本机。', updatedAt: Date.now(),
          })
          continue
        }
        const paragraphContent = chapter.blocks[paragraphIndex]?.x || note.quote || ''
        // The cloud copy may already exist from another device. Reconcile it
        // before publishing so the same thought is never posted twice.
        const existingCloud = cloud.find(item =>
          String(item.chapterUid) === String(chapter.chapterId) &&
          Number(item.paragraphIndex) === paragraphIndex && item.note === note.note)
        if (existingCloud) {
          await notes.attachRemote(bookId, note.id, {
            remoteCommentId: existingCloud.remoteCommentId, remoteUserId: existingCloud.remoteUserId,
            paragraphIndex, chapterUid: String(chapter.chapterId),
          })
          await this.ledger.patchNote('fanqie', owner, note.id, {
            bookId, localId: note.id, kind: 'thought', status: SYNC_STATES.CONFIRMED,
            remoteId: existingCloud.remoteCommentId, message: '', updatedAt: Date.now(), confirmedAt: Date.now(),
          })
          confirmed += 1
          reconciled += 1
          continue
        }
        if ([SYNC_STATES.CONFIRMING, SYNC_STATES.SUBMITTING].includes(row?.status)) {
          confirming += 1
          continue
        }
        await this.ledger.patchNote('fanqie', owner, note.id, {
          bookId, localId: note.id, kind: 'thought', status: SYNC_STATES.SUBMITTING, updatedAt: Date.now(),
        })
        await this.#assertAccount('fanqie', owner, generation)
        try {
          const comment = await provider.addComment({
            bookId: book.sourceId, chapterId: chapter.chapterId, paragraphIndex, paragraphContent, text: note.note,
          })
          await this.#assertAccount('fanqie', owner, generation)
          if (!comment?.id) throw Object.assign(new Error('段评待确认。'), { uncertain: true })
          await notes.attachRemote(bookId, note.id, {
            remoteCommentId: comment.id, remoteUserId: comment.userId, paragraphIndex, chapterUid: String(chapter.chapterId),
          })
          await this.ledger.patchNote('fanqie', owner, note.id, {
            bookId, localId: note.id, kind: 'thought', status: SYNC_STATES.CONFIRMED, remoteId: comment.id,
            message: '', updatedAt: Date.now(), confirmedAt: Date.now(),
          })
          confirmed += 1
          published += 1
        } catch (error) {
          if (error?.code === 'ACCOUNT') throw error
          const status = error?.code === 'AUTH' || error?.uncertain === false ? SYNC_STATES.FAILED : SYNC_STATES.CONFIRMING
          await this.ledger.patchNote('fanqie', owner, note.id, {
            bookId, localId: note.id, kind: 'thought', status, message: error?.message || String(error),
            reason: error?.code || 'write_failed', updatedAt: Date.now(), attempts: (row?.attempts || 0) + 1,
          })
          if (error?.code === 'AUTH') throw error
          failed += 1
          errors.push(error?.message || String(error))
        }
      }
      // Replies are pushed only after their parent segment has a cloud id.
      const updated = await notes.list({ bookId, copies: true })
      for (const note of updated.filter(item => eligible(item) && item.remoteCommentId)) {
        const replies = Array.isArray(note.replies) ? note.replies : []
        for (let index = 0; index < replies.length; index += 1) {
          const reply = replies[index]
          if (reply.remoteReplyId || reply.visibility !== 'public') continue
          if (['confirming', 'submitting'].includes(reply.syncState)) { confirming += 1; continue }
          if (reply.syncState === 'failed' && !options.retryFailed) continue
          const chapter = chapters.find(chapter => String(chapter.chapterId) === String(note.chapterUid))
          if (!chapter?.chapterId || !Array.isArray(chapter.blocks)) { localOnly += 1; continue }
          const para = Number.isInteger(note.paragraphIndex) ? note.paragraphIndex : 0
          let replyToUserId = note.remoteUserId || ''
          let replyToReplyId = null
          if (Number(reply.replyTo) > 0) {
            const target = replies[Number(reply.replyTo) - 1]
            if (!target?.remoteReplyId) {
              await notes.attachReply(bookId, note.id, index, { syncState: 'local_only', syncReason: 'target_reply_pending' })
              localOnly += 1
              continue
            }
            replyToUserId = target.remoteUserId || target.userId || ''
            replyToReplyId = target.remoteReplyId
          }
          if (!replyToUserId) {
            await notes.attachReply(bookId, note.id, index, { syncState: 'local_only', syncReason: 'reply_target_missing' })
            localOnly += 1
            continue
          }
          await notes.attachReply(bookId, note.id, index, { syncState: 'submitting' })
          await this.#assertAccount('fanqie', owner, generation)
          try {
            const created = await provider.replyComment({
              bookId: book.sourceId, chapterId: chapter.chapterId, paragraphIndex: para,
              paragraphContent: chapter.blocks[para]?.x || note.quote || '', text: reply.text,
              commentId: note.remoteCommentId, replyToUserId, replyToReplyId,
            })
            await this.#assertAccount('fanqie', owner, generation)
            if (!created?.id) throw new Error('回复待确认。')
            await notes.attachReply(bookId, note.id, index, {
              remoteReplyId: created.id, remoteUserId: created.userId, syncState: 'confirmed', syncReason: '',
            })
            publishedReplies += 1
          } catch (error) {
            if (error?.code === 'AUTH' || error?.code === 'ACCOUNT') throw error
            await notes.attachReply(bookId, note.id, index, { syncState: error?.uncertain === false ? 'failed' : 'confirming', syncReason: error?.message || 'reply_failed' })
            failed += 1
            errors.push(error?.message || String(error))
          }
        }
      }
    }
    await publish()
    await this.#assertAccount('fanqie', owner, generation)
    const projection = { comments: { confirming, lastSyncAt: Date.now(), confirmed, reconciled, published, publishedReplies, localOnly, failed, pulled: cloud.length, message: errors[0] || '' } }
    if ((await this.recordFor('fanqie'))?.owner === owner) await this.store.setBookSync(bookId, projection, owner)
    return { ok: true, partial: failed > 0, confirming, published, publishedReplies, reconciled, pulled: cloud.length, confirmed, localOnly, failed, errors }
  }

  async syncAnnotations(bookId, options = {}) {
    const key = 'annotations:' + String(bookId)
    if (this.inFlight.has(key)) return this.inFlight.get(key)
    const run = this.#syncAnnotations(String(bookId), options).finally(() => this.inFlight.delete(key))
    this.inFlight.set(key, run)
    return run
  }

  async #syncAnnotations(bookId, options) {
    const book = await this.store.book(bookId)
    if (!book) throw new ProviderError('NOTFOUND', '这本书已经不在书架里了。')
    const providerId = book.source
    const caps = capabilitiesFor(providerId)
    if (!caps.highlightWrite && !caps.thoughtWrite) {
      throw new ProviderError('UNSUPPORTED', '这个来源暂不支持云端批注写入。')
    }
    const provider = this.#provider(providerId)
    const record = await this.recordFor(providerId)
    const owner = String(record?.owner ?? '')
    if (!owner || !record?.cookie) throw new ProviderError('AUTH', '请先连接账号，再同步批注。')
    const generation = provider.generation
    const loaded = await this.store.readBook(bookId)
    const chapters = loaded?.chapters ?? []
    const notes = options.notes
    const all = options.deletesOnly ? [] : await notes.list({ bookId, copies: true })
    const local = all.filter(note => !note.origin && note.owner === owner && note.visibility === 'cloud' && ['highlight', 'thought'].includes(note.mode))
    let cloudRows = null
    let cloudError = null
    if (typeof provider.readCloudAnnotations === 'function') {
      try { cloudRows = await provider.readCloudAnnotations({ book, chapters, record }) } catch (error) { cloudError = error }
    }
    if (cloudError?.code === 'AUTH') throw cloudError
    const result = { ok: true, confirmed: 0, reconciled: 0, failed: 0, localOnly: 0, deleted: 0, errors: [] }
    for (const note of local) {
      await this.#assertAccount(providerId, owner, generation)
      const current = await this.ledger.note(providerId, owner, note.id)
      if (current?.status === SYNC_STATES.CONFIRMED) continue
      if (current?.status === SYNC_STATES.FAILED && !options.retryFailed) continue
      const chapterIndex = chapters.findIndex(ch => String(ch.chapterId) === String(note.chapterUid))
      let chapter = chapters[chapterIndex]
      let effectiveRange = String(note.range || '')
      let coordBasis = note.coordBasis || ''
      let coordFailed = false
      if (providerId === 'weread' && chapter && coordBasis !== 'weread_raw' && String(note.quote || '').trim() !== '') {
        if (!chapter.coordSource && typeof provider.chapter === 'function') {
          try {
            const fetched = await provider.chapter({ book, chapter })
            if (fetched?.coordSource) {
              const patched = await this.store.patchChapter(bookId, chapterIndex, fetched.blocks, fetched.title, {
                chapterId: chapter.chapterId, coordSource: fetched.coordSource, chapterFormat: fetched.chapterFormat, chapterIdx: fetched.chapterIdx,
              })
              if (patched) { chapter = patched; chapters[chapterIndex] = patched }
            }
          } catch (error) {
            if (error?.code === 'AUTH') throw error
          }
        }
        if (chapter?.coordSource) {
          const located = locateWereadRange(chapter.coordSource, note.quote, {
            hintOffset: note.offset,
            contextBefore: note.contextBefore,
            contextAfter: note.contextAfter,
            isHtml: chapter.chapterFormat !== 'txt',
          })
          if (located.ok) {
            effectiveRange = located.range
            coordBasis = 'weread_raw'
            if (typeof notes.attachRemote === 'function') {
              await notes.attachRemote(bookId, note.id, { range: effectiveRange, coordBasis })
            }
          } else {
            coordFailed = true
          }
        }
      }
      const validRange = !coordFailed && /^\d+-\d+$/.test(effectiveRange) && Number(effectiveRange.split('-')[0]) < Number(effectiveRange.split('-')[1])
      const validText = String(note.quote || '').trim() !== ''
      const validThought = note.mode !== 'thought' || String(note.note || '').trim() !== ''
      const valid = chapter && validRange && validText && validThought && (providerId !== 'fanqie')
      if (!valid) {
        await this.ledger.patchNote(providerId, owner, note.id, {
          bookId, localId: note.id, kind: note.mode, status: SYNC_STATES.LOCAL_ONLY,
          reason: 'coordinate_unverified', message: '这条批注缺少可验证的云端位置，仅保存在本机。',
          updatedAt: Date.now(),
        })
        result.localOnly += 1
        continue
      }
      const existing = cloudRows?.find(remote => {
        if (remote.origin && remote.origin !== providerId) return false
        return remote.mode === note.mode && String(remote.chapterUid) === String(note.chapterUid) &&
          ((remote.range && remote.range === effectiveRange) || (note.mode === 'thought' && remote.quote === note.quote && remote.note === note.note))
      })
      if (existing) {
        const remoteId = existing.remoteId || existing.reviewId || existing.bookmarkId || ''
        await this.ledger.patchNote(providerId, owner, note.id, {
          bookId, localId: note.id, kind: note.mode, status: SYNC_STATES.CONFIRMED,
          remoteId, range: effectiveRange, message: '', updatedAt: Date.now(), confirmedAt: Date.now(),
        })
        if (remoteId && typeof notes.attachRemote === 'function') {
          await notes.attachRemote(bookId, note.id, { remoteId, ...(note.mode === 'thought' ? { reviewId: remoteId } : {}), range: effectiveRange, ...(coordBasis ? { coordBasis } : {}) })
        }
        result.reconciled += 1
        continue
      }
      if ([SYNC_STATES.CONFIRMING, SYNC_STATES.SUBMITTING].includes(current?.status)) {
        result.failed += 1
        result.errors.push({ noteId: note.id, error: '上次写入结果未知，云端对账失败，暂未重复提交。' })
        continue
      }
      await this.ledger.patchNote(providerId, owner, note.id, {
        bookId, localId: note.id, kind: note.mode, status: SYNC_STATES.SUBMITTING, updatedAt: Date.now(),
      })
      await this.#assertAccount(providerId, owner, generation)
      try {
        const wireNote = effectiveRange === note.range ? note : { ...note, range: effectiveRange }
        const written = await provider.writeAnnotation({ note: wireNote, book, chapters, chapter, chapterIndex, record })
        await this.ledger.patchNote(providerId, owner, note.id, {
          bookId, localId: note.id, kind: note.mode, status: SYNC_STATES.CONFIRMED,
          remoteId: written.remoteId || '', range: effectiveRange, message: '',
          updatedAt: Date.now(), confirmedAt: Date.now(),
        })
        if (written.remoteId && typeof notes.attachRemote === 'function') {
          await notes.attachRemote(bookId, note.id, { remoteId: written.remoteId, ...(note.mode === 'thought' ? { reviewId: written.remoteId } : {}), range: effectiveRange, ...(coordBasis ? { coordBasis } : {}) })
        }
        result.confirmed += 1
      } catch (error) {
        const status = error?.code === 'AUTH' ? SYNC_STATES.FAILED
          : error?.uncertain === false ? SYNC_STATES.FAILED : SYNC_STATES.CONFIRMING
        await this.ledger.patchNote(providerId, owner, note.id, {
          bookId, localId: note.id, kind: note.mode, status,
          message: error?.message || String(error), reason: error?.code || 'write_failed',
          updatedAt: Date.now(), attempts: (current?.attempts || 0) + 1,
        })
        if (error?.code === 'AUTH') throw error
        result.failed += 1
        result.errors.push({ noteId: note.id, error: error?.message || String(error) })
      }
    }
    const tombstones = await this.ledger.tombstones(providerId, owner)
    for (const row of Object.values(tombstones)) {
      if (row.bookId !== bookId) continue
      await this.#assertAccount(providerId, owner, generation)
      try {
        if (cloudRows) {
          const stillThere = cloudRows.find(item => String(item.remoteId || item.reviewId || item.bookmarkId) === String(row.remoteId))
          if (!stillThere) {
            await this.ledger.removeTombstone(providerId, owner, row.localId)
            result.deleted += 1
            continue
          }
        }
        if (!row.remoteId) throw new ProviderError('SYNC', '缺少云端批注编号，删除仍待确认。')
        await provider.deleteAnnotation({ row, book, chapters, record })
        await this.ledger.removeTombstone(providerId, owner, row.localId)
        result.deleted += 1
      } catch (error) {
        if (error?.code === 'AUTH') throw error
        result.failed += 1
        result.errors.push({ localId: row.localId, error: error?.message || String(error) })
      }
    }
    const noteRows = await this.ledger.notes(providerId, owner, bookId)
    const counts = { confirmed: 0, pending: 0, failed: 0, localOnly: 0, confirming: 0 }
    for (const row of Object.values(noteRows)) {
      if (row.status === SYNC_STATES.CONFIRMED) counts.confirmed += 1
      else if (row.status === SYNC_STATES.FAILED) counts.failed += 1
      else if (row.status === SYNC_STATES.LOCAL_ONLY) counts.localOnly += 1
      else if (row.status === SYNC_STATES.CONFIRMING) counts.confirming += 1
      else counts.pending += 1
    }
    const sync = { notes: { ...counts, tombstones: Object.keys(await this.ledger.tombstones(providerId, owner)).length, lastSyncAt: Date.now(), message: result.errors[0]?.error || '' } }
    await this.store.setBookSync(bookId, sync, owner)
    return { ...result, counts }
  }
}
