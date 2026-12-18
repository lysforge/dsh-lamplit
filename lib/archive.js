import crypto from 'node:crypto'
import { ProviderError } from './http.js'

function identity(book) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([book.id, book.source, book.sourceId, book.owner || '']))
    .digest('hex')
}

export async function backup(store, visibleNotes) {
  const books = await store.books()
  const shelf = books.map((book) => ({
    id: book.id,
    title: book.title,
    source: book.source,
    key: identity(book),
    progress: book.progress,
    chapterUid: book.chapterIds?.[book.progress?.chapterIndex],
    finished: book.finished,
    chapterCount: book.chapterCount,
  }))
  const notes = (await visibleNotes(undefined, true))
    .filter((n) => !n.origin)
    .map((n) => ({
      id: n.id,
      bookId: n.bookId,
      chapterIndex: n.chapterIndex,
      chapterUid: n.chapterUid,
      mode: n.mode,
      paragraphIndex: n.paragraphIndex,
      quote: n.quote,
      note: n.note,
      range: n.range,
      color: n.color,
      createdAt: n.createdAt,
      replies: n.replies?.map((r) => ({ text: r.text, replyTo: r.replyTo, createdAt: r.createdAt })),
    }))
  const current = await store.books()
  if (JSON.stringify(current.map(identity)) !== JSON.stringify(shelf.map((b) => b.key)))
    throw new ProviderError('ACCOUNT', '书架已变化，请重试。')
  return {
    app: 'lamplit',
    schema: 2,
    exportedAt: Date.now(),
    shelf,
    notes,
    settings: (await store.stateSnapshot()).settings,
  }
}

export async function restore(store, notes, data, settings) {
  if (data?.app !== 'lamplit' || !Array.isArray(data.notes) || !Array.isArray(data.shelf))
    throw new ProviderError('BADREQ', '不是灯下备份文件。')
  const active = new Map((await store.books()).map((book) => [book.id, book]))
  const matches = new Map()
  for (const row of data.shelf) {
    const book = active.get(row?.id)
    if (
      !book ||
      (row.key !== identity(book) && !(data.schema == null && book.source === 'local' && row.source === 'local'))
    )
      continue
    const p = row.progress
    const index =
      row.chapterUid != null
        ? book.chapterIds?.findIndex((id) => String(id) === String(row.chapterUid))
        : p?.chapterIndex
    let progress
    if (
      p?.updatedAt &&
      Number.isInteger(index) &&
      index >= 0 &&
      index < book.chapterCount &&
      Number.isFinite(p.percent) &&
      p.percent >= 0 &&
      p.percent <= 1
    ) {
      progress = {
        chapterIndex: index,
        percent: p.percent,
        charsRead: Math.round((book.chars * (index + p.percent)) / book.chapterCount),
        updatedAt: Math.min(Date.now(), Math.max(1, Number(p.updatedAt) || 1)),
      }
      const a = p.anchor
      if (
        a &&
        Number.isSafeInteger(a.block) &&
        a.block >= 0 &&
        Number.isFinite(a.fraction) &&
        String(a.chapterUid) === String(book.chapterIds?.[index])
      ) {
        progress.anchor = {
          chapterUid: String(a.chapterUid),
          block: a.block,
          fraction: Math.min(1, Math.max(0, a.fraction)),
        }
      }
    }
    matches.set(book.id, { book, progress })
  }
  const items = []
  for (const row of data.notes) {
    const book = matches.get(row?.bookId)?.book
    if (
      !book ||
      row.origin ||
      typeof row.id !== 'string' ||
      !['note', 'highlight', 'thought', 'bookmark', 'expand', 'explain'].includes(row.mode)
    )
      continue
    const chapterIndex =
      row.chapterUid != null && book.chapterIds
        ? book.chapterIds.findIndex((id) => String(id) === String(row.chapterUid))
        : row.chapterIndex
    if (!Number.isInteger(chapterIndex) || chapterIndex < 0 || chapterIndex >= book.chapterCount) continue
    items.push({
      id: row.id,
      bookId: book.id,
      bookTitle: book.title,
      chapterIndex,
      chapterUid: book.chapterIds?.[chapterIndex],
      quote: String(row.quote || '').slice(0, 4000),
      note: String(row.note || '').slice(0, 20000),
      mode: row.mode,
      visibility: 'local',
      owner: book.owner || '',
      createdAt: Number(row.createdAt) || Date.now(),
      color: ['mint', 'blue', 'rose'].includes(row.color) ? row.color : 'amber',
      range: /^\d+-\d+$/.test(row.range) ? String(row.range) : '',
      paragraphIndex: Number.isSafeInteger(row.paragraphIndex) ? row.paragraphIndex : undefined,
      replies: Array.isArray(row.replies)
        ? row.replies.map((r, i) => ({
            text: String(r?.text || '').slice(0, 2000),
            createdAt: Number(r?.createdAt) || Date.now(),
            visibility: 'local',
            replyTo: Number.isInteger(r?.replyTo) && r.replyTo >= 0 && r.replyTo <= i ? r.replyTo : 0,
          }))
        : [],
    })
  }
  const entries = [...matches.values()].map(({ book, progress }) => ({
    id: book.id,
    owner: book.owner,
    scope: book.scope,
    progress,
  }))
  const result = await store.restoreMissing(entries, settings ? data.settings : null, () => notes.restoreLocal(items))
  return { ...result, skipped: data.notes.length - result.restored, unmatched: data.shelf.length - matches.size }
}
