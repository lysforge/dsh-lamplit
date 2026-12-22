import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { Store } from '../lib/store.js'
import { Notes } from '../lib/notes.js'
import { SyncLedger, SYNC_STATES } from '../lib/sync/ledger.js'
import { SyncEngine, sameProgress } from '../lib/sync/engine.js'
import { capabilitiesFor } from '../lib/providers/capabilities.js'
import { encryptLadon, encryptArgus, encodeQuery } from '../lib/providers/fanqie-account.js'
import { WereadWriteClient, buildReadPayload, signedQuery, webSign, obfuscate } from '../lib/providers/weread-write.js'
import { ratioToWereadOffset, wereadOffsetToRatio, locateWereadRange, resolveWereadRange } from '../lib/providers/weread-coord.js'
import { ProviderError } from '../lib/http.js'
import { createApi } from '../lib/api.js'
import { accountId } from '../lib/providers/reading-sync.js'

async function temp(t, prefix = 'lamplit-bidir-') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return root
}

const wereadBook = {
  source: 'weread', sourceId: '123', format: 'online', title: '测试书',
  chapters: [
    { chapterId: '41', title: '上卷', blocks: [{ t: 'p', x: '甲'.repeat(300) }] },
    { chapterId: '92', title: '下卷', blocks: [{ t: 'p', x: '乙'.repeat(200) }] },
  ],
}

async function progressHarness(t) {
  const root = await temp(t)
  const store = new Store({ root })
  const ledger = new SyncLedger(root)
  await store.patchProvider('weread', { owner: 'owner-1', cookie: 'fixture-cookie' })
  const book = await store.putBook(wereadBook)
  let remote = null
  let writes = 0
  let beforeWrite = null
  const provider = {
    generation: 1,
    async readCloudProgress() { return remote },
    async writeCloudProgress({ snapshot }) {
      writes += 1
      if (beforeWrite) await beforeWrite(snapshot, writes)
      remote = { ...snapshot, updatedAt: Date.now() }
      return { accepted: true }
    },
  }
  const engine = new SyncEngine({
    store, ledger, providerFor: () => provider, recordFor: () => store.providerRecord('weread'),
    verifyDelays: [0], maxReplays: 0, sleep: async () => {},
  })
  return { root, store, ledger, book, provider, engine, get remote() { return remote }, set remote(value) { remote = value }, get writes() { return writes }, setBeforeWrite(fn) { beforeWrite = fn } }
}

test('统一能力声明：按平台开放真实读写能力，字段完整', () => {
  const fields = ['qrLogin', 'shelfRead', 'shelfWrite', 'progressRead', 'progressWrite', 'highlightRead', 'highlightWrite', 'thoughtRead', 'thoughtWrite', 'commentRead', 'commentWrite', 'replyWrite'].sort()
  for (const id of ['weread', 'fanqie', 'github', 'local']) assert.deepEqual(Object.keys(capabilitiesFor(id)).sort(), fields)
  assert.equal(capabilitiesFor('weread').progressWrite, true)
  assert.equal(capabilitiesFor('weread').shelfWrite, false)
  assert.equal(capabilitiesFor('fanqie').progressWrite, true)
  assert.equal(capabilitiesFor('fanqie').shelfWrite, true)
  assert.equal(capabilitiesFor('fanqie').replyWrite, true)
  assert.equal(capabilitiesFor('local').progressWrite, false)
})

test('番茄签名原语与参考实现向量一致', () => {
  assert.equal(encryptLadon(1700000000, Buffer.from('01020304', 'hex')), 'AQIDBKM7Y7bWnOIUXmTybD6/MpE3JPGNck2f59CGav2m8lR+')
  assert.equal(
    encryptArgus('aid=1967&app_name=novelapp', 1700000000, '123456789', { rand: 123, versionName: '7.3.7.33', deviceType: 'P30', osVersion: '12' }),
    '8oHyrVYEy1xDCDlx64ko40qCjDuhEjgQke6wLTqmfQECfFAWPIHYWwr/bQ81TMjcd7EOhP0SF0K6CJtMHbzT8gtQEknkn4yoZeqx/WmtvTX70ygok7dqf32JVhQBiBePRpgbP/0uPgQz+RJo38fsRojOmkXqoV0pBrFTju2wx3Ky4g1ovakOzWMECzrnbfzs8mrvTbrTIb2Q088pVMr6tk64hTld6wdurDyfW6tYYwCp86a2x8Pz3EM8BbN3L2PShok=',
  )
  assert.equal(encodeQuery({ iid: '1', device_id: '2', ac: 'wifi', aid: '1967', item_ids: '1,2,*+' }), 'iid=1&device_id=2&ac=wifi&aid=1967&item_ids=1,2,*+')
})

test('进度事务：先本机 pending，上传后回读才 confirmed，且不伪造阅读时长', async (t) => {
  const h = await progressHarness(t)
  const saved = await h.store.updateProgress({ bookId: h.book.id, chapterIndex: 0, chapterUid: '41', percent: 0.5 })
  assert.equal(saved.progress.percent, 0.5)
  const captured = await h.engine.afterLocalProgress(h.book.id)
  assert.equal(captured.status, SYNC_STATES.PENDING)
  assert.equal(h.writes, 0, '本机保存不得触发阻塞式网络写入')
  const result = await h.engine.syncBook(h.book.id)
  assert.equal(result.status, SYNC_STATES.CONFIRMED)
  assert.equal(result.confirmedBy, 'readback')
  assert.equal(h.writes, 1)
  const row = await h.ledger.progress('weread', 'owner-1', h.book.id)
  assert.equal(row.status, SYNC_STATES.CONFIRMED)
  assert.equal(row.pending, null)
  assert.equal(row.baseline.chapterUid, '41')
  assert.equal(row.baseline.chapterOffset, 150)
  assert.equal(h.remote.paragraphIndex, null, '字符偏移不能被误标成番茄段落号')
})

test('进度事务：已提交但未回读一致时保持 confirming，后续同步先对账不重复上传', async (t) => {
  const h = await progressHarness(t)
  // First read returns null; after the upload, readback lags behind on the first pass.
  let reads = 0
  h.provider.readCloudProgress = async () => { reads += 1; return reads === 1 ? null : (reads === 2 ? { chapterUid: '41', chapterOffset: 0, chapterRatio: 0, wholePercent: 25, updatedAt: Date.now() } : h.remote) }
  await h.store.updateProgress({ bookId: h.book.id, chapterIndex: 0, chapterUid: '41', percent: 0.5 })
  await h.engine.afterLocalProgress(h.book.id)
  const pendingResult = await h.engine.syncBook(h.book.id)
  assert.equal(pendingResult.status, SYNC_STATES.CONFIRMING)
  assert.equal(pendingResult.confirmed, false)
  const row = await h.ledger.progress('weread', 'owner-1', h.book.id)
  assert.equal(row.status, SYNC_STATES.CONFIRMING)
  assert.equal(row.pending.chapterOffset, 150)
  assert.equal(h.writes, 1)
  const reconciled = await h.engine.syncBook(h.book.id)
  assert.equal(reconciled.status, SYNC_STATES.CONFIRMED)
  assert.equal(reconciled.confirmedBy, 'readback')
  assert.equal(h.writes, 1, '云端已经在时只对账，不重复提交')
})

test('进度冲突：仅云端变化也停下来让用户选；选云端采用位置，选本机强制上传', async (t) => {
  const h = await progressHarness(t)
  await h.store.updateProgress({ bookId: h.book.id, chapterIndex: 0, chapterUid: '41', percent: 0.5 })
  await h.engine.afterLocalProgress(h.book.id)
  assert.equal((await h.engine.syncBook(h.book.id)).status, SYNC_STATES.CONFIRMED)
  h.remote = { chapterUid: '41', chapterOffset: 20, chapterRatio: 0.1, wholePercent: 5, updatedAt: Date.now() }
  const conflict = await h.engine.syncBook(h.book.id)
  assert.equal(conflict.status, SYNC_STATES.CONFLICT)
  assert.equal(conflict.conflict, true)
  assert.equal(h.writes, 1, '冲突时绝不能覆盖云端')
  assert.equal((await h.store.book(h.book.id)).progress.percent, 0.5, '本机位置也不能被悄悄改掉')
  const choseCloud = await h.engine.resolveConflict(h.book.id, 'remote')
  assert.equal(choseCloud.status, SYNC_STATES.CONFIRMED)
  assert.equal(choseCloud.book.progress.percent, 0.1)
  assert.equal((await h.store.book(h.book.id)).progress.percent, 0.1)
  // After sharing a baseline again, a normal local-only advance may upload.
  await h.store.updateProgress({ bookId: h.book.id, chapterIndex: 0, chapterUid: '41', percent: 0.8 })
  await h.engine.afterLocalProgress(h.book.id)
  const advanced = await h.engine.syncBook(h.book.id)
  assert.equal(advanced.status, SYNC_STATES.CONFIRMED)
  assert.equal(h.writes, 2)
  // Another concurrent edit must be resolved explicitly toward local.
  await h.store.updateProgress({ bookId: h.book.id, chapterIndex: 0, chapterUid: '41', percent: 0.9 })
  await h.engine.afterLocalProgress(h.book.id)
  h.remote = { chapterUid: '41', chapterOffset: 4, chapterRatio: 0.02, wholePercent: 1, updatedAt: Date.now() }
  assert.equal((await h.engine.syncBook(h.book.id)).status, SYNC_STATES.CONFLICT)
  const choseLocal = await h.engine.resolveConflict(h.book.id, 'local')
  assert.equal(choseLocal.status, SYNC_STATES.CONFIRMED)
  assert.equal(h.writes, 3)
  assert.equal(h.remote.chapterOffset, 270)
})

test('进度事务：写入途中前进的新位置不会被旧响应覆盖', async (t) => {
  const h = await progressHarness(t)
  await h.store.updateProgress({ bookId: h.book.id, chapterIndex: 0, chapterUid: '41', percent: 0.25 })
  await h.engine.afterLocalProgress(h.book.id)
  const gate = Promise.withResolvers()
  let entered = Promise.withResolvers()
  h.setBeforeWrite(async () => { entered.resolve(); await gate.promise })
  const first = h.engine.syncBook(h.book.id)
  await entered.promise
  await h.store.updateProgress({ bookId: h.book.id, chapterIndex: 0, chapterUid: '41', percent: 0.8 })
  await h.engine.afterLocalProgress(h.book.id)
  gate.resolve()
  const stale = await first
  assert.equal(stale.superseded, true)
  assert.equal(stale.status, SYNC_STATES.PENDING)
  let row = await h.ledger.progress('weread', 'owner-1', h.book.id)
  assert.equal(row.pending.chapterOffset, 240)
  // The provider's remote now holds the stale upload; the fresh pending must wait for a choice.
  assert.equal(row.status, SYNC_STATES.PENDING)
  const next = await h.engine.syncBook(h.book.id)
  assert.equal(next.status, SYNC_STATES.CONFLICT, '迟到的 25% 云端位置不能静默覆盖新读到的 80%')
  row = await h.ledger.progress('weread', 'owner-1', h.book.id)
  assert.equal(row.local.chapterOffset, 240)
})

test('进度事务：飞书期间换号/重连的代际使旧结果失效', async (t) => {
  const h = await progressHarness(t)
  await h.store.updateProgress({ bookId: h.book.id, chapterIndex: 0, chapterUid: '41', percent: 0.4 })
  await h.engine.afterLocalProgress(h.book.id)
  const entered = Promise.withResolvers()
  const gate = Promise.withResolvers()
  h.setBeforeWrite(async () => { entered.resolve(); await gate.promise })
  const running = h.engine.syncBook(h.book.id)
  await entered.promise
  h.provider.generation += 1
  gate.resolve()
  await assert.rejects(running, (error) => error.code === 'ACCOUNT')
  const row = await h.ledger.progress('weread', 'owner-1', h.book.id)
  assert.notEqual(row.status, SYNC_STATES.CONFIRMED)
  assert.ok(row.pending, '旧连接的失败不能抹掉本机待同步快照')
})

test('番茄首次打开只拉取云端段落，不向云端写入本机起点', async t => {
  const root = await temp(t)
  const store = new Store({ root })
  const ledger = new SyncLedger(root)
  const book = await store.putBook({
    source: 'fanqie', sourceId: '7293430237977644094', format: 'online', title: '示例',
    chapters: [{ chapterId: '7293430242864022078', title: '第一章',
      blocks: Array.from({length: 10}, (_, i) => ({ t: 'p', x: String(i) })) }],
  })
  const provider = {
    generation: 1,
    async readCloudProgress() { return { chapterUid:'7293430242864022078', paragraphIndex: 7 } },
    async writeCloudProgress() { assert.fail('只读请求不能触发上传') },
  }
  await store.patchProvider('fanqie', { owner: 'demo', cookie: 'fixture' })
  const engine = new SyncEngine({ store, ledger, providerFor: () => provider, recordFor: () => store.providerRecord('fanqie') })
  const pulled = await engine.syncBook(book.id, {direction: 'pull'})
  assert.equal(pulled.adopted, 'remote')
  assert.equal(pulled.book.progress.anchor.block, 7)
  assert.equal(pulled.book.progress.percent, 0.7)
  const reopened = new Store({ root })
  assert.equal((await reopened.book(book.id)).progress.anchor.block, 7)
})

test('番茄进度以段落为坐标；缺段落时只保留本机，明确坐标才上传并回读', async (t) => {
  const root = await temp(t)
  const store = new Store({ root })
  const ledger = new SyncLedger(root)
  await store.patchProvider('fanqie', { owner: 'fq-owner', cookie: 'sessionid=s1' })
  const book = await store.putBook({
    source: 'fanqie', sourceId: '7293430237977644094', format: 'online', title: '长河', shelfOrigin: 'local',
    chapters: [{ chapterId: '7293430242864022078', title: '一', blocks: [{ t: 'p', x: '第一段' }, { t: 'p', x: '第二段' }, { t: 'p', x: '第三段' }] }],
  })
  let remote = null
  let writes = []
  const provider = {
    generation: 1,
    async readCloudProgress() { return remote },
    async writeCloudProgress({ snapshot, totalParagraphs }) {
      writes.push({ snapshot, totalParagraphs })
      remote = { ...snapshot, updatedAt: Date.now() }
      return { accepted: true }
    },
  }
  const engine = new SyncEngine({ store, ledger, providerFor: () => provider, recordFor: () => store.providerRecord('fanqie'), verifyDelays: [0] })
  await store.updateProgress({ bookId: book.id, chapterIndex: 0, chapterUid: '7293430242864022078', percent: 0.4 })
  await engine.afterLocalProgress(book.id)
  let row = await ledger.progress('fanqie', 'fq-owner', book.id)
  assert.equal(row.status, SYNC_STATES.LOCAL_ONLY)
  assert.equal(row.reason, 'paragraph_missing')
  const skipped = await engine.syncBook(book.id)
  assert.equal(skipped.status, SYNC_STATES.LOCAL_ONLY)
  assert.equal(writes.length, 0)
  await store.updateProgress({ bookId: book.id, chapterIndex: 0, chapterUid: '7293430242864022078', percent: 0.4, anchor: { block: 1, fraction: 0.25 } })
  await engine.afterLocalProgress(book.id)
  const synced = await engine.syncBook(book.id)
  assert.equal(synced.status, SYNC_STATES.CONFIRMED)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].snapshot.paragraphIndex, 1)
  assert.equal(writes[0].totalParagraphs, 3)
  assert.equal(sameProgress({ chapterUid: 'c', paragraphIndex: 1 }, { chapterUid: 'c', paragraphIndex: 2 }, 'fanqie'), false)
  row = await ledger.progress('fanqie', 'fq-owner', book.id)
  assert.equal(row.baseline.paragraphIndex, 1)
})

test('番茄账号书架：本地与账号分别管理，远端移除只影响账号副本，换号不串书', async (t) => {
  const root = await temp(t)
  const store = new Store({ root })
  await store.patchProvider('fanqie', { owner: 'acc-a', cookie: 'sessionid=a' })
  const local = await store.putBook({ source: 'fanqie', sourceId: '1', format: 'online', title: '本地书', chapters: [] })
  await store.putOnlineBooks('fanqie', [{ sourceId: '1', title: '本地书' }, { sourceId: '2', title: '账号书' }], 'acc-a', { reconcile: true })
  let books = await store.books()
  assert.equal(books.length, 2)
  assert.equal(books.find(item => item.sourceId === '1').id, local.id)
  assert.equal(books.find(item => item.sourceId === '1').shelfOrigin, 'both')
  assert.equal(books.find(item => item.sourceId === '2').shelfOrigin, 'account')
  // Removing book 1 remotely must not delete the locally imported copy.
  await store.putOnlineBooks('fanqie', [{ sourceId: '2', title: '账号书' }], 'acc-a', { reconcile: true })
  books = await store.books()
  assert.equal(books.find(item => item.sourceId === '1').shelfOrigin, 'local')
  // Removing the account-only book hides it; it can be restored on re-sync.
  await store.putOnlineBooks('fanqie', [{ sourceId: '1', title: '本地书' }], 'acc-a', { reconcile: true })
  assert.equal((await store.books()).some(item => item.sourceId === '2'), false)
  await store.putOnlineBooks('fanqie', [{ sourceId: '1', title: '本地书' }, { sourceId: '2', title: '账号书' }], 'acc-a', { reconcile: true })
  assert.equal((await store.books()).some(item => item.sourceId === '2'), true)
  // A different account gets a separate record for the same remote book id.
  await store.patchProvider('fanqie', { owner: 'acc-b', cookie: 'sessionid=b' })
  await store.putOnlineBooks('fanqie', [{ sourceId: '2', title: '另一个账号的账号书' }], 'acc-b', { reconcile: true })
  books = await store.books()
  assert.deepEqual(books.map(item => item.sourceId).sort(), ['1', '2'])
  assert.equal(books.find(item => item.sourceId === '2').title, '另一个账号的账号书')
  await store.patchProvider('fanqie', { owner: 'acc-a', cookie: 'sessionid=a' })
  books = await store.books()
  assert.equal(books.find(item => item.sourceId === '1').shelfOrigin, 'both')
  assert.ok(books.some(item => item.sourceId === '2'))
  assert.equal(books.find(item => item.sourceId === '2').title, '账号书')
  // Local import and a later account pull of the same source id reuse one record.
  await store.patchProvider('fanqie', { owner: '', cookie: '' })
  const offlineLocal = await store.putBook({ source: 'fanqie', sourceId: '9', format: 'online', title: '离线加的', chapters: [] })
  await store.patchProvider('fanqie', { owner: 'acc-c', cookie: 'sessionid=c' })
  await store.putOnlineBooks('fanqie', [{ sourceId: '9', title: '云端同名书' }], 'acc-c', { reconcile: true })
  books = await store.books()
  const merged = books.filter(item => item.sourceId === '9')
  assert.equal(merged.length, 1)
  assert.equal(merged[0].id, offlineLocal.id)
  assert.equal(merged[0].shelfOrigin, 'both')
})

test('番茄段评与楼中楼：发布本地想法、写入回复元数据，并拉回自己的云端段评去重', async (t) => {
  const root = await temp(t)
  const store = new Store({ root })
  const notes = new Notes(root)
  const ledger = new SyncLedger(root)
  await store.patchProvider('fanqie', { owner: 'fq-owner', cookie: 'sessionid=s1', userId: 'u1' })
  const book = await store.putBook({
    source: 'fanqie', sourceId: '7293430237977644094', format: 'online', title: '长河', shelfOrigin: 'local',
    chapters: [{ chapterId: 'c1', title: '一', blocks: [{ t: 'p', x: '第一段正文' }, { t: 'p', x: '第二段正文' }] }],
  })
  const local = await notes.add({ visibility: 'public', owner: 'fq-owner', bookId: book.id, chapterUid: 'c1', chapterIndex: 0, quote: '第二段', note: '我的段评', mode: 'thought' })
  await notes.reply(book.id, local.id, '第一条回复', 0, 'public')
  await notes.reply(book.id, local.id, '回复第一条', 1, 'public')
  let cloudComments = [{ id: '900', userId: 'u1', text: '旧设备段评', createdAt: 1700000000, likes: 2, replies: 0, author: '我' }]
  const added = []
  const replies = []
  const fakeProvider = {
    generation: 1,
    async commentStats() { return { 1: cloudComments.length } },
    async comments() { return { items: cloudComments.map(c => ({ ...c })), hasMore: false, cursor: '', total: cloudComments.length } },
    async addComment(input) { added.push(input); const c = { id: String(1000 + added.length), userId: 'u1', text: input.text, likes: 0, replies: 0 }; cloudComments.push(c); return c },
    async replyComment(input) { replies.push(input); return { id: String(1999 + replies.length), userId: 'u1', text: input.text } },
  }
  const engine = new SyncEngine({ store, ledger, providerFor: () => fakeProvider, recordFor: () => store.providerRecord('fanqie') })
  const first = await engine.syncFanqieComments(book.id, { notes })
  assert.equal(first.failed, 0)
  assert.equal(first.published, 1)
  assert.equal(first.publishedReplies, 2)
  assert.equal(added[0].paragraphIndex, 1)
  assert.equal(added[0].paragraphContent, '第二段正文')
  assert.equal(replies.length, 2)
  assert.equal(replies[0].replyToReplyId, null)
  assert.equal(replies[1].replyToReplyId, '2000')
  assert.equal(replies[1].replyToUserId, 'u1')
  let listed = await notes.list({ bookId: book.id })
  assert.equal(listed.filter(n => n.origin === 'fanqie' && n.note === '旧设备段评').length, 1)
  const mine = listed.find(n => n.note === '我的段评')
  assert.ok(mine.remoteCommentId, '本地想法获得云端段评编号')
  assert.deepEqual(mine.replies.map(r => r.remoteReplyId), ['2000', '2001'])
  // Next sync must reconcile the published comment instead of posting it again.
  const second = await engine.syncFanqieComments(book.id, { notes })
  assert.equal(second.published, 0)
  assert.equal(second.publishedReplies, 0)
  assert.equal(added.length, 1)
  listed = await notes.list({ bookId: book.id })
  assert.equal(listed.filter(n => n.note === '我的段评').length, 1, '本地与云端副本合并展示')
  await fs.access(ledger.file)
})

test('微信读书 Web 写入：签名回执、Base64 原文、云端版本号与 rt=0', async (t) => {
  const calls = []
  let setCookie = false
  t.mock.method(globalThis, 'fetch', async (rawUrl, options = {}) => {
    const url = new URL(rawUrl)
    calls.push({ path: url.pathname, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null, cookie: options.headers.cookie })
    if (url.pathname === '/web/book/info') return Response.json({ bookId: '123', bookVersion: 7 })
    if (url.pathname.startsWith('/web/reader/')) {
      const headers = new Headers({ 'content-type': 'text/html' })
      if (setCookie) headers.append('set-cookie', 'wr_skey=new-key; Path=/; Domain=.weread.qq.com')
      return new Response('<html><script>window.__INITIAL_STATE__={"psvts":"ps-1","pclts":"pc-1","token":"tok-1"}</script></html>', { headers })
    }
    if (url.pathname === '/web/book/read') return Response.json({ succ: 1, synckey: 'next' })
    if (url.pathname === '/web/book/addBookmark') return Response.json({ succ: 1, bookmarkId: 'bm-1' })
    if (url.pathname === '/web/review/add') return Response.json({ succ: 1, reviewId: 'rv-1' })
    if (url.pathname === '/web/book/removeBookmark') return Response.json({ succ: 1 })
    return new Response('not found', { status: 404 })
  })
  let cookie = 'wr_vid=1; wr_skey=old'
  const refreshed = []
  const client = new WereadWriteClient({ getCookie: () => cookie, onCookieRefresh: (values) => { refreshed.push(...values); cookie = 'wr_vid=1; wr_skey=new-key' } })
  setCookie = true
  const book = { id: 'local-b', sourceId: '123' }
  const snapshot = { chapterUid: '41', chapterIndex: 0, chapterOffset: 150, wholePercent: 25, updatedAt: Date.now() }
  const progress = await client.writeProgress({ book, snapshot })
  assert.equal(progress.accepted, true)
  const read = calls.find(call => call.path === '/web/book/read')
  assert.equal(read.cookie, 'wr_vid=1; wr_skey=new-key')
  assert.equal(read.body.rt, 0, '进度同步不能伪造阅读时间')
  assert.equal(read.body.pr, 25)
  assert.equal(read.body.ci, 0)
  assert.equal(read.body.co, 150)
  assert.equal(read.body.ps, 'ps-1')
  assert.equal(read.body.pc, 'pc-1')
  assert.equal(read.body.b, obfuscate('123'))
  assert.equal(read.body.c, obfuscate('41'))
  assert.equal(read.body.s, webSign(signedQuery(read.body)))
  assert.match(read.body.sg, /^[a-f0-9]{64}$/)
  assert.equal(refreshed.length, 1)
  setCookie = false
  const chapter = { chapterId: '41', title: '上卷' }
  const highlight = await client.writeAnnotation({ book, chapter, chapterIndex: 0, note: { mode: 'highlight', chapterUid: '41', range: '2-9', quote: '原文片段', note: '' } })
  assert.equal(highlight.remoteId, 'bm-1')
  const mark = calls.find(call => call.path === '/web/book/addBookmark')
  assert.equal(Buffer.from(mark.body.markText, 'base64').toString('utf8'), '原文片段')
  assert.equal(mark.body.type, 1)
  assert.equal(mark.body.bookVersion, 7)
  assert.equal(mark.body.chapterIdx, 0)
  assert.equal(mark.body.range, '2-9')
  const thought = await client.writeAnnotation({ book, chapter, chapterIndex: 0, note: { mode: 'thought', chapterUid: '41', range: '2-9', quote: '原文片段', note: '我的想法' } })
  assert.equal(thought.remoteId, 'rv-1')
  const review = calls.find(call => call.path === '/web/review/add')
  assert.equal(review.body.content, '我的想法')
  assert.equal(review.body.abstract, '原文片段')
  assert.equal(review.body.isPrivate, 1)
  assert.equal(review.body.bookVersion, 7)
  // Without an explicit cloud id the adapter must not pretend success.
  const originalFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async () => Response.json({ succ: 1 }))
  await assert.rejects(client.writeAnnotation({ book, chapter, chapterIndex: 0, note: { mode: 'highlight', chapterUid: '41', range: '2-9', quote: '原文片段', note: '' } }), (error) => error.uncertain === true)
})

test('微信读书个人批注：无可靠 range 只留在本机；有云端同项只对账；删除走墓碑并确认', async (t) => {
  const root = await temp(t)
  const store = new Store({ root })
  const notes = new Notes(root)
  const ledger = new SyncLedger(root)
  await store.patchProvider('weread', { owner: 'wr-owner', cookie: 'fixture-cookie' })
  const book = await store.putBook(wereadBook)
  const localHighlight = await notes.add({ visibility: 'cloud', owner: 'wr-owner', bookId: book.id, chapterUid: '41', chapterIndex: 0, quote: '原文片段', range: '2-9', mode: 'highlight' })
  const localThought = await notes.add({ visibility: 'cloud', owner: 'wr-owner', bookId: book.id, chapterUid: '41', chapterIndex: 0, quote: '原文片段', range: '2-9', mode: 'thought', note: '我的想法' })
  const unsafe = await notes.add({ visibility: 'cloud', owner: 'wr-owner', bookId: book.id, chapterUid: '41', chapterIndex: 0, quote: '没有云坐标', range: '', mode: 'highlight' })
  const duplicate = await notes.add({ visibility: 'cloud', owner: 'wr-owner', bookId: book.id, chapterUid: '41', chapterIndex: 0, quote: '已有划线', range: '20-24', mode: 'highlight' })
  const cloudRows = [{ origin: 'weread', mode: 'highlight', remoteId: 'existing', chapterUid: '41', range: '20-24', quote: '已有划线', note: '' }]
  const writes = []
  const deletes = []
  const provider = {
    generation: 1,
    async readCloudAnnotations() { return cloudRows },
    async writeAnnotation({ note }) {
      writes.push(note.id)
      const remoteId = note.mode === 'highlight' ? 'bm-new' : 'rv-new'
      cloudRows.push({ origin: 'weread', mode: note.mode, remoteId, chapterUid: note.chapterUid, range: note.range, quote: note.quote, note: note.note })
      return { remoteId }
    },
    async deleteAnnotation({ row }) { deletes.push(row.remoteId); const i = cloudRows.findIndex(c => c.remoteId === row.remoteId); if (i >= 0) cloudRows.splice(i, 1); return { removed: true } },
  }
  const engine = new SyncEngine({ store, ledger, providerFor: () => provider, recordFor: () => store.providerRecord('weread') })
  const first = await engine.syncAnnotations(book.id, { notes })
  assert.equal(first.confirmed, 2)
  assert.equal(first.reconciled, 1)
  assert.equal(first.localOnly, 1)
  assert.equal(first.failed, 0)
  assert.deepEqual(writes.sort(), [localHighlight.id, localThought.id].sort())
  assert.equal((await ledger.note('weread', 'wr-owner', duplicate.id)).remoteId, 'existing')
  const unsafeRow = await ledger.note('weread', 'wr-owner', unsafe.id)
  assert.equal(unsafeRow.status, SYNC_STATES.LOCAL_ONLY)
  assert.equal(unsafeRow.reason, 'coordinate_unverified')
  // Deleting the synced thought creates a durable tombstone; no network happens here.
  const thoughtRow = await ledger.note('weread', 'wr-owner', localThought.id)
  assert.equal(thoughtRow.status, SYNC_STATES.CONFIRMED)
  await ledger.addTombstone('weread', 'wr-owner', localThought.id, { bookId: book.id, sourceBookId: book.sourceId, remoteId: thoughtRow.remoteId, kind: 'thought', chapterUid: '41', range: '2-9' })
  await notes.remove(localThought.id, new Set([book.id]))
  await ledger.patchNote('weread', 'wr-owner', localThought.id, () => null)
  const second = await engine.syncAnnotations(book.id, { notes })
  assert.equal(second.deleted, 1)
  assert.deepEqual(deletes, ['rv-new'])
  assert.equal(Object.keys(await ledger.tombstones('weread', 'wr-owner')).length, 0)
})

test('API：番茄段落进度写入、回读确认、冲突选择与手动进度仅本机', async (t) => {
  const root = await temp(t, 'lamplit-api-fq-')
  const setup = new Store({ root })
  const device = {
    channel: '43536163a', version_code: '73733', version_name: '7.3.7.33', device_type: 'P30', device_brand: 'HUAWEI',
    language: 'zh', os_api: '31', os_version: '12', resolution: '1280*720', dpi: '240', host_abi: 'arm64-v8a',
    rom_version: 'S643.217451.03386707', cdid: 'c', openudid: 'o', clientudid: 'u', device_id: '123', install_id: '456',
  }
  await setup.patchProvider('fanqie', { owner: 'fq-owner', cookie: 'sessionid=s1', userId: 'u1', device })
  const book = await setup.putBook({
    source: 'fanqie', sourceId: '7293430237977644094', format: 'online', title: '长河', shelfOrigin: 'local',
    chapters: [{ chapterId: 'c1', title: '一', blocks: Array.from({ length: 8 }, (_, i) => ({ t: 'p', x: `第${i + 1}段正文` })) }],
  })
  let remotePara = null
  const queried = []
  const uploads = []
  t.mock.method(globalThis, 'fetch', async (raw, options = {}) => {
    const url = new URL(raw)
    if (url.hostname === 'api5-normal-sinfonlinec.fqnovel.com') {
      if (url.pathname === '/reading/bookapi/read_progress/get/v') {
        queried.push(options.body)
        if (remotePara === 'missing') return Response.json({code:0,data:[{book_id:book.sourceId,item_id:'c1'}]})
        return Response.json({ code: 0, data: remotePara == null ? [] : [{ book_id: book.sourceId, item_id: 'c1', paragraph_id: String(remotePara), read_timestamp_ms: Date.now() }] })
      }
      if (url.pathname === '/reading/bookapi/read_progress/upload/v') {
        const payload = JSON.parse(options.body).books[0]
        uploads.push(payload)
        remotePara = payload.progress_pos_info_v2.start_container_index
        return Response.json({ code: 0 })
      }
    }
    if (url.hostname === 'fanqienovel.com' && url.pathname === '/api/reader/book/progress') {
      return Response.json({ code: 0, data: remotePara == null ? [] : [{ book_id: book.sourceId, item_id: 'c1', read_progress: remotePara, read_timestamp: Date.now() }] })
    }
    throw new Error('unexpected request: ' + raw)
  })
  const api = createApi({ config: { root, verifyDelays: [0], maxReplays: 0 } })
  const post = async (route, body = {}) => {
    const response = await api.handle(new Request('http://localhost/lamplit/api/' + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
    return response.json()
  }
  const firstLocal = await post('progress', { bookId: book.id, chapterIndex: 0, chapterUid: 'c1', percent: 0.4, anchor: { block: 2, fraction: 0.2 } })
  assert.equal(firstLocal.book.sync.progress.status, SYNC_STATES.PENDING)
  assert.equal(uploads.length, 0)
  const firstSync = await post('sync/books/' + book.id)
  assert.equal(firstSync.status, SYNC_STATES.CONFIRMED)
  assert.equal(firstSync.book.sync.progress.status, SYNC_STATES.CONFIRMED)
  assert.equal('owner' in firstSync.book, false, '账号 owner 哈希不应返回给前端')
  assert.ok(queried.length && queried.every(text => text.includes(book.sourceId)), '查询书号不能丢精度')
  assert.equal(uploads[0].paragraph_id, '2')
  assert.equal(uploads[0].progress_pos_info_v2.start_container_index, 2)
  await post('progress', { bookId: book.id, chapterIndex: 0, chapterUid: 'c1', percent: 0.55, anchor: { block: 4, fraction: 0.1 } })
  const pull = await post('sync/books/' + book.id, {direction: 'pull'})
  assert.equal(pull.status, SYNC_STATES.PENDING)
  assert.equal(pull.remote.wholePercent, 25)
  assert.equal(uploads.length, 1)
  const secondSync = await post('sync/books/' + book.id)
  assert.equal(secondSync.status, SYNC_STATES.CONFIRMED)
  assert.equal(uploads.length, 2)
  assert.equal(uploads[1].page_progress_rate, 4 / 8)
  // Another device moves ahead: sync must surface a conflict without writing.
  remotePara = 'missing'
  const incomplete = await post('sync/books/' + book.id, {direction:'pull'})
  assert.equal(incomplete.ok,false)
  assert.equal(uploads.length,2)
  remotePara = 6
  const conflict = await post('sync/books/' + book.id)
  assert.equal(conflict.status, SYNC_STATES.CONFLICT)
  assert.equal(uploads.length, 2)
  assert.equal(conflict.book.sync.progress.status, SYNC_STATES.CONFLICT)
  const resolved = await post('sync/books/' + book.id + '/resolve', { choice: 'remote' })
  assert.equal(resolved.status, SYNC_STATES.CONFIRMED)
  assert.equal(resolved.book.progress.anchor.block, 6)
  // Without a paragraph anchor, even a new local position remains local-only.
  await post('progress', { bookId: book.id, chapterIndex: 0, chapterUid: 'c1', percent: 0.7 })
  const localOnly = await post('sync/books/' + book.id)
  assert.equal(localOnly.status, SYNC_STATES.LOCAL_ONLY)
  assert.equal(uploads.length, 2)
})

test('API：番茄扫码登录只交换官方会话，成功后自动同步账号书架且不泄露凭据', async (t) => {
  const root = await temp(t, 'lamplit-api-qr-')
  let shelf = ['7293430237977644094']
  let malformed = false, delayed = true
  const requests = []
  t.mock.method(globalThis, 'fetch', async (raw, options = {}) => {
    const url = new URL(raw)
    requests.push({ url, options })
    if (url.hostname === 'fanqienovel.com' && url.pathname === '/passport/web/get_qrcode/') {
      return Response.json({ data: { qrcode: 'https://fanqienovel.com/qr?x=1', token: 'tok123', expire_time: 123 } })
    }
    if (url.hostname === 'fanqienovel.com' && url.pathname === '/passport/web/check_qrconnect/') {
      return Response.json({ data: { status: 'confirmed', redirect_url: 'https://fanqienovel.com/login/callback', user_data: { session_key: 'fallback' } } })
    }
    if (url.hostname === 'fanqienovel.com' && url.pathname === '/login/callback') {
      assert.equal(options.redirect, 'manual')
      return new Response('', { status: 302, headers: { location: 'https://fanqienovel.com/after', 'set-cookie': 'sessionid=sid-1; Path=/; HttpOnly' } })
    }
    if (url.hostname === 'fanqienovel.com' && url.pathname === '/after') return new Response('ok')
    if (url.hostname === 'fanqienovel.com' && url.pathname === '/api/user/info/v2') {
      assert.match(options.headers.Cookie, /sessionid=sid-1/)
      return Response.json({ code: 0, data: { user_name: '番茄用户', user_id: '42' } })
    }
    if (url.hostname === 'fanqienovel.com' && url.pathname.startsWith('/reading/bookapi/bookshelf/info')) {
      if (malformed) return Response.json({code:0,data:{}})
      if (shelf.length) return new Response('{"code":0,"data":{"book_shelf_info":[{"book_id":7293430237977644094}]}}')
      return Response.json({code:0,data:{book_shelf_info:[]}})
    }
    if (url.hostname === 'fanqienovel.com' && url.pathname === '/api/book/simple/info') {
      return Response.json({ code: 0, data: [{ book_id: '7293430237977644094', book_name: '云书', author_name: '作者', thumb_url: 'https://img.example/cover' }] })
    }
    if (url.hostname === 'fanqienovel.com' && url.pathname === '/api/reader/book/progress') return Response.json({ code: 0, data: [] })
    if (url.hostname === 'fanqienovel.com' && url.pathname.startsWith('/reading/bookapi/bookshelf/add/')) {
      if (!delayed) shelf = ['7293430237977644094']
      return Response.json({ code: 0 })
    }
    if (url.hostname === 'fanqienovel.com' && url.pathname.startsWith('/reading/bookapi/bookshelf/delete/')) {
      if (!delayed) shelf = []
      return Response.json({ code: 0 })
    }
    throw new Error('unexpected request: ' + raw)
  })
  const api = createApi({ config: { root, qrPollMs: 10 } })
  const call = async (route, body) => {
    const response = await api.handle(new Request('http://localhost/lamplit/api/' + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return response.json()
  }
  const started = await call('provider/fanqie/qr-start', {})
  assert.equal(started.ok, true)
  assert.equal(started.uid, 'tok123')
  assert.match(started.qrSvg, /<svg/)
  let status
  for (let i = 0; i < 80; i += 1) {
    status = await call('provider/fanqie/qr-status?uid=tok123')
    if (status.status === 'done' || status.status === 'error') break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(status.status, 'done', JSON.stringify(status))
  assert.equal(status.added, 1)
  const state = await call('state')
  const account = state.providers.find(item => item.id === 'fanqie')
  assert.equal(account.connected, true)
  assert.equal(account.account, '番茄用户')
  assert.equal(account.shelfCount, 1)
  assert.equal(state.shelf[0].title, '云书')
  assert.equal(state.shelf[0].shelfOrigin, 'account')
  assert.equal(JSON.stringify(state).includes('sid-1'), false, '会话 cookie 不得回显')
  assert.equal(requests.some(req => req.url.hostname === 'log.snssdk.com'), false, '网页登录同步书架无需设备签名')
  // Removing from the cloud shelf hides the account-only copy without deleting notes/logic locally.
  malformed = true
  assert.equal((await call('provider/fanqie/sync', {})).ok,false)
  assert.equal((await call('state')).shelf.length,1)
  malformed = false
  const remove = {bookId:state.shelf[0].sourceId,scope:state.shelf[0].scope}
  assert.equal((await call('provider/fanqie/shelf-remove', {...remove,scope:'stale'})).code,'ACCOUNT')
  assert.equal((await call('provider/fanqie/shelf-remove', remove)).code,'UNCONFIRMED')
  assert.equal((await call('state')).shelf.length,1)
  delayed = false
  const removed = await call('provider/fanqie/shelf-remove', { bookId: '7293430237977644094' })
  assert.equal(removed.ok, true)
  assert.equal((await call('state')).shelf.length, 0)
  const add = { bookId: remove.bookId }
  delayed = true
  assert.equal((await call('provider/fanqie/shelf-add', add)).code, 'UNCONFIRMED')
  delayed = false
  assert.equal((await call('provider/fanqie/shelf-add', add)).confirmed, true)
  assert.equal((await call('state')).shelf[0].sourceId, add.bookId)
})

test('API：微信读书真实 Provider 走 Web 签名写进度并回读确认，空云端视为首次', async (t) => {
  const root = await temp(t, 'lamplit-api-wr-')
  const setup = new Store({ root })
  await setup.patchProvider('weread', { owner: 'wr-owner', cookie: 'wr_vid=1; wr_skey=old' })
  const book = await setup.putBook(wereadBook)
  let remote = null
  let uploaded = null
  t.mock.method(globalThis, 'fetch', async (raw, options = {}) => {
    const url = new URL(raw)
    assert.equal(url.hostname, 'weread.qq.com')
    if (url.pathname === '/') return new Response('ok')
    if (url.pathname === '/web/book/getProgress') return Response.json(remote || {})
    if (url.pathname.startsWith('/web/reader/')) {
      return new Response('<html><script>window.__INITIAL_STATE__={"psvts":"server-ps","pclts":"server-pc","token":"server-token"}</script></html>')
    }
    if (url.pathname === '/web/book/info') return Response.json({ bookId: '123', bookVersion: 9 })
    if (url.pathname === '/web/book/read') {
      uploaded = JSON.parse(options.body)
      remote = { book: { bookId: '123', chapterUid: 41, chapterOffset: uploaded.co, progress: uploaded.pr, updateTime: Math.floor(Date.now() / 1000) } }
      return Response.json({ succ: 1, synckey: 'next' })
    }
    throw new Error('unexpected WeRead request: ' + raw)
  })
  const api = createApi({ config: { root, verifyDelays: [0], maxReplays: 0 } })
  const post = async (route, body = {}) => {
    const response = await api.handle(new Request('http://localhost/lamplit/api/' + route, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }))
    return response.json()
  }
  const local = await post('progress', { bookId: book.id, chapterIndex: 0, chapterUid: '41', percent: 0.5 })
  assert.equal(local.book.sync.progress.status, SYNC_STATES.PENDING)
  assert.equal(uploaded, null)
  const synced = await post('sync/books/' + book.id)
  assert.equal(synced.ok, true, synced.error)
  assert.equal(synced.status, SYNC_STATES.CONFIRMED)
  assert.equal(uploaded.rt, 0)
  assert.equal(uploaded.pr, 25)
  assert.equal(uploaded.ci, 0)
  assert.equal(uploaded.co, 150)
  assert.equal(uploaded.ps, 'server-ps')
  assert.equal(uploaded.pc, 'server-pc')
  assert.equal(uploaded.s, webSign(signedQuery(uploaded)))
  assert.equal(synced.remote.chapterUid, '41')
  assert.equal(synced.book.sync.progress.status, SYNC_STATES.CONFIRMED)
})

test('API：微信读书划线新增与云端删除走真实 Provider（Base64、编号、墓碑对账）', async (t) => {
  const root = await temp(t, 'lamplit-api-wr-note-')
  const setup = new Store({ root })
  await setup.patchProvider('weread', { owner: 'wr-owner', cookie: 'wr_vid=1; wr_skey=old' })
  const book = await setup.putBook({
    source: 'weread', sourceId: '123', format: 'online', title: '书',
    chapters: [{ chapterId: '41', title: '一', blocks: [{ t: 'p', x: '原文片段可以划线' }] }],
  })
  let marks = []
  const paths = []
  let addedBody = null
  t.mock.method(globalThis, 'fetch', async (raw, options = {}) => {
    const url = new URL(raw)
    assert.equal(url.hostname, 'weread.qq.com')
    paths.push(url.pathname)
    if (url.pathname === '/') return new Response('ok')
    if (url.pathname === '/web/book/bookmarklist') return Response.json({ updated: marks })
    if (url.pathname === '/web/book/info') return Response.json({ bookId: '123', bookVersion: 9 })
    if (url.pathname === '/web/book/addBookmark') {
      addedBody = JSON.parse(options.body)
      const quote = Buffer.from(addedBody.markText, 'base64').toString('utf8')
      marks = [{ bookmarkId: 'bm1', chapterUid: 41, range: addedBody.range, markText: quote, type: 1 }]
      return Response.json({ bookmarkId: 'bm1' })
    }
    if (url.pathname === '/web/book/removeBookmark') {
      marks = []
      return Response.json({ succ: 1 })
    }
    throw new Error('unexpected WeRead request: ' + raw)
  })
  const api = createApi({ config: { root } })
  const call = async (route, body, method) => {
    const response = await api.handle(new Request('http://localhost/lamplit/api/' + route, {
      method: method || (body !== undefined ? 'POST' : 'GET'),
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }))
    return response.json()
  }
  const created = await call('notes', { visibility: 'cloud', bookId: book.id, chapterIndex: 0, chapterUid: '41', quote: '原文片段', range: '0-4', mode: 'highlight' })
  assert.equal(created.ok, true)
  const synced = await call('sync/books/' + book.id + '/notes', {})
  assert.equal(synced.confirmed, 1, JSON.stringify(synced))
  assert.equal(Buffer.from(addedBody.markText, 'base64').toString('utf8'), '原文片段')
  assert.equal(addedBody.bookVersion, 9)
  assert.equal(addedBody.chapterIdx, 0)
  const deleted = await call('notes/' + created.note.id, undefined, 'DELETE')
  assert.equal(deleted.ok, true)
  assert.equal(deleted.pendingCloudDelete, true)
  await call('notes', { visibility: 'cloud', bookId: book.id, chapterIndex: 0, chapterUid: '41', quote: '原文', range: '0-2', mode: 'highlight' })
  const finalized = await call('sync/books/' + book.id + '/notes', { deletesOnly: true })
  assert.equal(finalized.confirmed, 0)
  assert.equal(finalized.deleted, 1)
  assert.ok(paths.includes('/web/book/removeBookmark'))
  assert.equal(marks.length, 0)
})

test('使用云端位置时远端已消失，不得反向覆盖；并发刷新不能吞掉明确选择', async t => {
  const h = await progressHarness(t)
  const id = h.book.id
  await h.store.updateProgress({bookId:id,chapterIndex:0,percent:.5})
  await h.engine.afterLocalProgress(id)
  await assert.rejects(h.engine.resolveConflict(id,'remote'), {code:'STALE'})
  assert.equal(h.writes,0)
  h.remote = {chapterUid:'92',chapterOffset:50,wholePercent:63,updatedAt:Date.now()}
  const [,resolved] = await Promise.all([h.engine.syncBook(id),h.engine.resolveConflict(id,'remote')])
  assert.equal(resolved.choice,'remote')
  assert.equal(resolved.book.progress.chapterIndex,1)
  assert.equal(resolved.book.sync.progress.status,'confirmed')
  assert.equal(h.writes,0)
})
test('微信读书实网协议修复：pclts=0 生成有效 pc、空 token 走 getConfig、-2054 刷新重试、使用真实 chapterIdx', async (t) => {
  let configCalls = 0
  const readBodies = []
  t.mock.method(globalThis, 'fetch', async (raw, options = {}) => {
    const url = new URL(raw)
    if (url.pathname === '/') return new Response('ok')
    if (url.pathname.startsWith('/web/reader/')) {
      return new Response('<html><script>window.__INITIAL_STATE__={"other":{"token":"wrong-token"},"reader":{"psvts":"live-ps","pclts":0,"token":"","currentChapter":{"chapterIdx":5},"bookInfo":{"bookId":"123","version":12}}};</script></html>')
    }
    if (url.pathname === '/web/getConfig') {
      configCalls += 1
      return Response.json({ token: configCalls === 1 ? 'cfg-tok-1' : 'cfg-tok-2' })
    }
    if (url.pathname === '/web/book/read') {
      const body = JSON.parse(options.body)
      readBodies.push(body)
      if (readBodies.length === 1) return Response.json({ errCode: -2054, errMsg: 'token expired' })
      return Response.json({ synckey: 'ok-after-retry' })
    }
    throw new Error('unexpected url: ' + raw)
  })
  const client = new WereadWriteClient({ getCookie: () => 'wr_vid=1; wr_skey=abc' })
  const result = await client.writeProgress({
    book: { id: 'b1', sourceId: '123' },
    chapter: { chapterId: '41', chapterIdx: 5, title: '第一章 雾中' },
    snapshot: { chapterUid: '41', chapterIndex: 0, chapterOffset: 512, wholePercent: 18, updatedAt: Date.now() },
  })
  assert.equal(result.accepted, true)
  assert.equal(configCalls, 2)
  assert.equal(readBodies.length, 2)
  assert.notEqual(readBodies[0].pc, '0', 'pclts=0 不得原样发送成 pc="0"')
  assert.ok(readBodies[0].pc.length >= 20)
  assert.equal(readBodies[0].ci, 5, '必须发送微信读书真实 chapterIdx 而非过滤后的 0 基下标')
  assert.equal(readBodies[0].sm, '第一章 雾中')
  assert.notEqual(readBodies[0].sg, readBodies[1].sg, '-2054 后必须用新 token 重新签名')
  assert.equal(readBodies[1].s, webSign(signedQuery(readBodies[1])))
})

test('微信读书原始 XHTML 坐标：chapterOffset 双向无漂移、上下文消歧定位 range 并 round-trip 校验', () => {
  const xhtml = '\ufeff<?xml version="1.0" encoding="utf-8"?><html><head><title>重复句</title><style>.p{color:red}</style></head><body><p class="p">前面一段：重复句，出现在第一处。</p><p class="p">中间有很多&nbsp;文字用于拉大偏移差值，测试原始坐标与可见文本的双向映射精度。</p><p class="p">后面一段：重复句，出现在第二处。</p></body></html>'
  const chapter = { chapterId: '41', chapterFormat: 'epub', coordSource: xhtml, blocks: [{ t: 'p', x: '前面一段：重复句，出现在第一处。' }, { t: 'p', x: '中间有很多 文字用于拉大偏移差值，测试原始坐标与可见文本的双向映射精度。' }, { t: 'p', x: '后面一段：重复句，出现在第二处。' }] }
  const co = ratioToWereadOffset(chapter, 0.5)
  assert.ok(co > xhtml.indexOf('<body>'), 'co 必须是原始 XHTML 偏移，位于 <body> 之后')
  const backRatio = wereadOffsetToRatio(chapter, co)
  assert.ok(Math.abs(backRatio - 0.5) <= 0.02, `往返比例偏差过大: ${backRatio}`)
  assert.equal(ratioToWereadOffset(chapter, backRatio), co, '往返 co 必须精确一致')

  const ambiguous = locateWereadRange(xhtml, '重复句')
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.reason, 'quote_ambiguous')

  const second = locateWereadRange(xhtml, '重复句', { contextBefore: '后面一段：', contextAfter: '，出现在第二处' })
  assert.equal(second.ok, true)
  assert.ok(second.start > xhtml.indexOf('后面一段：'))
  const resolved = resolveWereadRange(xhtml, second.range, true)
  assert.equal(resolved.ok, true)
  assert.equal(resolved.text, '重复句')
})

test('微信读书会话过期（-2012）自动续期重试，并支持无 API Key 时的 Cookie 想法对账', async (t) => {
  const root = await temp(t, 'lamplit-wr-renew-')
  const setup = new Store({ root })
  await setup.patchProvider('weread', { owner: 'wr-owner', cookie: 'wr_vid=1; wr_skey=expired; wr_rt=valid-rt' })
  const xhtml = '<html><head><title>试</title></head><body><p>正文里的核心句子用来写想法。</p></body></html>'
  const book = await setup.putBook({
    source: 'weread', sourceId: '123', format: 'online', title: '书',
    chapters: [{ chapterId: '41', chapterIdx: 3, title: '第三章', chapterFormat: 'epub', coordSource: xhtml, blocks: [{ t: 'p', x: '正文里的核心句子用来写想法。' }] }],
  })
  let renewed = false
  let reviewAddBody = null
  t.mock.method(globalThis, 'fetch', async (raw, options = {}) => {
    const url = new URL(raw)
    const ck = String(options.headers?.cookie || options.headers?.Cookie || '')
    if (url.pathname === '/') return new Response('ok')
    if (url.pathname === '/web/login/renewal') {
      renewed = true
      return new Response(JSON.stringify({ succ: 1 }), { headers: { 'content-type': 'application/json', 'set-cookie': 'wr_skey=fresh; Path=/' } })
    }
    if (url.pathname === '/web/book/bookmarklist') return Response.json({ updated: [] })
    if (url.pathname === '/web/review/list') {
      if (!ck.includes('wr_skey=fresh')) return Response.json({ errCode: -2012, errMsg: '登录超时' })
      return Response.json({ reviews: [] })
    }
    if (url.pathname === '/web/book/info') return Response.json({ bookId: '123', bookVersion: 11 })
    if (url.pathname === '/web/review/add') {
      if (!ck.includes('wr_skey=fresh')) return Response.json({ errCode: -2012, errMsg: '登录超时' })
      reviewAddBody = JSON.parse(options.body)
      return Response.json({ reviewId: 'rv-fresh-1' })
    }
    throw new Error('unexpected url: ' + raw)
  })
  const api = createApi({ config: { root } })
  const call = async (route, body) => {
    const response = await api.handle(new Request('http://localhost/lamplit/api/' + route, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }))
    return response.json()
  }
  const created = await call('notes', { visibility: 'cloud', bookId: book.id, chapterIndex: 0, chapterUid: '41', quote: '核心句子', note: '值得记住', mode: 'thought', offset: 4 })
  assert.equal(created.ok, true)
  assert.equal(created.note.coordBasis, 'weread_raw')
  assert.equal(resolveWereadRange(xhtml, created.note.range, true).text, '核心句子')
  const synced = await call('sync/books/' + book.id + '/notes', {})
  assert.equal(renewed, true, '遇到 -2012 必须自动续期并重试')
  assert.equal(synced.confirmed, 1, JSON.stringify(synced))
  assert.equal(reviewAddBody.chapterIdx, 3)
  assert.equal(reviewAddBody.range, created.note.range)
})

test('番茄扫码登录修复：scanned 状态透传、多跳跳转携带已收 Cookie、稳定 userId owner', async (t) => {
  const root = await temp(t, 'lamplit-fq-qr-fix-')
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64').toString('base64')
  let pollCount = 0
  let hop1Cookie = ''
  t.mock.method(globalThis, 'fetch', async (raw, options = {}) => {
    const url = new URL(raw)
    if (url.pathname.includes('/passport/web/get_qrcode/')) return Response.json({ data: { error_code: 0, token: 'tok-qr', qrcode: png } })
    if (url.pathname.includes('/passport/web/check_qrconnect/')) {
      pollCount += 1
      if (pollCount === 1) return Response.json({ data: { status: 'scanned' } })
      return Response.json({ data: { status: 'confirmed', redirect_url: 'https://sso.toutiao.com/auth/step1' } })
    }
    if (url.hostname === 'sso.toutiao.com') {
      return new Response('', { status: 302, headers: { location: 'https://fanqienovel.com/auth/step2', 'set-cookie': 'sso_ticket=tk1; Path=/' } })
    }
    if (url.pathname === '/auth/step2') {
      hop1Cookie = String(options.headers?.Cookie || options.headers?.cookie || '')
      const headers = new Headers()
      headers.append('set-cookie', 'sessionid=fq-sid-1; Path=/')
      headers.append('set-cookie', 'sessionid=; Max-Age=0; Path=/')
      return new Response('ok', { status: 200, headers })
    }
    if (url.pathname === '/api/user/info/v2') return Response.json({ code: 0, data: { user_name: '读者甲', user_id: '888999' } })
    if (url.pathname.includes('/reading/bookapi/bookshelf/info/v1/')) return Response.json({ code: 0, data: { book_shelf_info: [] } })
    if (url.pathname === '/api/reader/book/progress') return Response.json({ code: 0, data: [] })
    throw new Error('unexpected url: ' + raw)
  })
  const api = createApi({ config: { root, qrPollMs: 15 } })
  const call = async (route, method = 'GET', body) => {
    const response = await api.handle(new Request('http://localhost/lamplit/api/' + route, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    }))
    return response.json()
  }
  const started = await call('provider/fanqie/qr-start', 'POST', {})
  assert.equal(started.ok, true)
  let sawScanned = false
  let done = null
  for (let i = 0; i < 40; i += 1) {
    const st = await call('provider/fanqie/qr-status?uid=' + encodeURIComponent(started.uid))
    if (st.status === 'scanned') sawScanned = true
    if (st.status === 'done') { done = st; break }
    await new Promise(r => setTimeout(r, 20))
  }
  assert.equal(sawScanned, true, '必须把 scanned 状态透传给前端')
  assert.ok(done && done.status === 'done')
  assert.ok(hop1Cookie.includes('sso_ticket=tk1'), '后续跳转必须携带前序跳收到的 Cookie')
  const st = new Store({ root })
  const rec1 = await st.providerRecord('fanqie')
  assert.equal(rec1.userId, '888999')
  // Re-login with a brand-new sessionid for the same userId must preserve the exact same owner.
  const relogin = await call('provider/fanqie/login', 'POST', { cookie: 'sessionid=fq-sid-2' })
  assert.equal(relogin.ok, true)
  const rec2 = await st.providerRecord('fanqie')
  assert.equal(rec2.owner, rec1.owner)
})

test('微信读书无 API Key（仅 Cookie）可读取热门划线、本章大家想法、书评与回复，自动解码 underline 坐标并续期重试', async (t) => {
  const root = await temp(t, 'lamplit-wr-community-')
  const store = new Store({ root })
  const owner = accountId('3003')
  await store.patchProvider('weread', { owner, cookie: 'wr_vid=3003; wr_skey=expired; wr_rt=rt3' })
  const xhtml = '<html><body><p>清晨的雾还没散。山道转了一个弯，溪流又出现在松林的另一边。</p></body></html>'
  const underlineStart = xhtml.indexOf('山道转了一个弯')
  const underlineEnd = underlineStart + '山道转了一个弯，溪流又出现在松林的另一边。'.length
  const underlineRange = underlineStart + '-' + underlineEnd
  const book = await store.putBook({
    source: 'weread',
    sourceId: '22261199',
    format: 'online',
    title: '山行记',
    chapters: [{
      chapterId: '109',
      chapterIdx: 1,
      title: '沿溪而上',
      blocks: [{ t: 'p', x: '清晨的雾还没散。山道转了一个弯，溪流又出现在松林的另一边。' }],
      coordSource: xhtml,
      chapterFormat: 'epub',
    }],
  })
  let renewed = false
  let readReviewsPayload = null
  let bestReviewFailedOnce = false
  t.mock.method(globalThis, 'fetch', async (raw, options = {}) => {
    const url = new URL(raw)
    const ck = String(options.headers?.cookie || options.headers?.Cookie || '')
    if (url.pathname === '/' || url.pathname === '/web/shelf') return new Response('ok', { status: 200 })
    if (url.pathname === '/web/login/renewal') {
      renewed = true
      return new Response(JSON.stringify({ succ: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'set-cookie': 'wr_skey=fresh; Path=/' },
      })
    }
    if (!ck.includes('wr_skey=fresh')) {
      return Response.json({ errCode: -2012, errMsg: '登录超时' })
    }
    if (url.pathname === '/web/book/bestbookmarks') {
      return Response.json({
        bestBookMarks: {
          items: [
            { bookId: '22261199', chapterUid: 109, range: '15-23', markText: '清晨的雾还没散。', totalCount: 88 },
            { bookId: '22261199', chapterUid: 999, range: '1-5', markText: '他章句子', totalCount: 500 },
          ],
        },
      })
    }
    if (url.pathname === '/web/book/underlines') {
      return Response.json({
        underlines: [
          { range: underlineRange, totalCount: 19 },
        ],
      })
    }
    if (url.pathname === '/web/book/readReviews') {
      readReviewsPayload = JSON.parse(options.body)
      return Response.json({
        reviews: [{
          range: underlineRange,
          pageReviews: [{
            likesCount: 12,
            review: {
              reviewId: 'rv-pub-1',
              content: '这段写景很有画面感。',
              abstract: '山道转了一个弯，溪流又出现在松林的另一边。',
              createTime: 1700001000,
              author: { name: '青崖' },
            },
          }],
        }],
      })
    }
    if (url.pathname === '/web/review/list/best') {
      bestReviewFailedOnce = true
      return Response.json({ reviews: [] })
    }
    if (url.pathname === '/web/review/list') {
      return Response.json({
        reviews: [{
          idx: 1,
          review: {
            reviewId: 'rv-book-1',
            review: {
              content: '整本书节奏克制，耐读。',
              chapterName: '沿溪而上',
              createTime: 1700002000,
              author: { nick: '松风' },
            },
          },
        }],
        reviewsHasMore: 1,
        synckey: 77,
        reviewsCnt: 5,
      })
    }
    if (url.pathname === '/web/review/commentloadmore') {
      if (url.searchParams.get('reviewId') === 'rv-pub-1') {
        return Response.json({
          commentsCount: 2,
          comments: [{
            commentId: 'c1',
            content: '同感！',
            createTime: 1700003000,
            author: { name: '旅人' },
            subComments: [{
              commentId: 'c2',
              toCommentId: 'c99',
              replyUser: { name: '旅人' },
              content: '尤其是松林那一句。',
              createTime: 1700003500,
              author: { name: '清溪' },
            }],
          }],
        })
      }
      return Response.json({ comments: [] })
    }
    if (url.pathname === '/web/review/single') {
      return Response.json({
        comments: [{ comment: { author: { name: '远山' }, content: '来自 single 的回复', createTime: 1700004000 } }],
      })
    }
    throw new Error('unexpected url: ' + raw)
  })

  const api = createApi({ config: { root } })
  const call = async (route, body) => {
    const response = await api.handle(new Request('http://localhost/lamplit/api/' + route, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }))
    return response.json()
  }

  const pop = await call('reading/' + book.id + '/popular', { index: 0 })
  assert.equal(pop.ok, true, JSON.stringify(pop))
  assert.equal(renewed, true)
  assert.equal(pop.items.length, 2)
  assert.equal(pop.items[0].quote, '清晨的雾还没散。')
  assert.equal(pop.items[0].count, 88)
  assert.equal(pop.items[1].quote, '山道转了一个弯，溪流又出现在松林的另一边。')
  assert.equal(pop.items[1].range, underlineRange)

  const thoughts = await call('reading/' + book.id + '/thoughts', { index: 0 })
  assert.equal(thoughts.ok, true, JSON.stringify(thoughts))
  assert.ok(readReviewsPayload.reviews.some((r) => r.range === underlineRange))
  assert.equal(thoughts.items.length, 1)
  assert.equal(thoughts.items[0].id, 'rv-pub-1')
  assert.equal(thoughts.items[0].author, '青崖')
  assert.equal(thoughts.items[0].likes, 12)
  const hot = thoughts.highlights.find((h) => h.range === underlineRange)
  assert.equal(hot.thoughtCount, 1)
  assert.equal(hot.quote, '山道转了一个弯，溪流又出现在松林的另一边。')

  const reviews = await call('reading/' + book.id + '/reviews', {})
  assert.equal(reviews.ok, true, JSON.stringify(reviews))
  assert.equal(bestReviewFailedOnce, true)
  assert.equal(reviews.items[0].id, 'rv-book-1')
  assert.equal(reviews.items[0].author, '松风')
  assert.equal(reviews.next, 1)
  assert.equal(reviews.synckey, 77)

  const replies = await call('reading/' + book.id + '/replies', { reviewId: 'rv-pub-1' })
  assert.equal(replies.ok, true, JSON.stringify(replies))
  assert.equal(replies.items.length, 2)
  assert.equal(replies.items[0].author, '旅人')
  assert.equal(replies.items[1].text, '回复 旅人：尤其是松林那一句。')

  const fallbackReplies = await call('reading/' + book.id + '/replies', { reviewId: 'rv-book-1' })
  assert.equal(fallbackReplies.ok, true)
  assert.equal(fallbackReplies.items[0].text, '来自 single 的回复')

  await call('provider/weread/logout', {})
  const afterLogout = await call('reading/' + book.id + '/thoughts', { index: 0 })
  assert.equal(afterLogout.ok, false)
  assert.equal(afterLogout.code, 'NOTFOUND')
  await store.patchProvider('weread', { owner: accountId('9999'), cookie: 'wr_vid=9999; wr_skey=other' })
  const switchedApi = createApi({ config: { root } })
  const denied = await (await switchedApi.handle(new Request('http://localhost/lamplit/api/reading/' + book.id + '/thoughts', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ index: 0 }),
  }))).json()
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'NOTFOUND')
})

test('微信读书扫码 Cookie 不含 wr_rt 时探活按真实会话判断，不因 -2013 误判掉线；空章回落展示全书划线与想法', async (t) => {
  const root = await temp(t, 'lamplit-wr-nort-')
  const store = new Store({ root })
  const owner = accountId('4004')
  await store.patchProvider('weread', { owner, cookie: 'wr_vid=4004; wr_skey=alive-qr', sessionValid: false })
  const book = await store.putBook({
    source: 'weread',
    sourceId: '3300212572',
    format: 'online',
    title: '周易',
    chapters: [
      { chapterId: '6', title: '乾卦', blocks: [{ t: 'p', x: '元亨利贞。' }] },
      { chapterId: '54', title: '井卦', blocks: [{ t: 'p', x: '改邑不改井。' }] },
    ],
  })
  t.mock.method(globalThis, 'fetch', async (raw) => {
    const url = new URL(raw)
    if (url.pathname === '/' || url.pathname === '/web/shelf') return new Response('ok', { status: 200 })
    if (url.pathname === '/web/login/renewal') return Response.json({ errCode: -2013, errMsg: 'no wr_rt' })
    if (url.pathname === '/web/shelf/sync') return Response.json({ books: [{ bookId: '3300212572', title: '周易' }] })
    if (url.pathname === '/web/book/bestbookmarks') {
      return Response.json({
        bestBookMarks: {
          items: [{ bookId: '3300212572', chapterUid: 6, range: '10-15', markText: '元亨利贞。', totalCount: 661 }],
        },
      })
    }
    if (url.pathname === '/web/book/underlines') return Response.json({ underlines: [] })
    if (url.pathname === '/web/review/list') {
      if (url.searchParams.get('chapterUid')) return Response.json({ reviews: [] })
      return Response.json({
        reviews: [{
          reviewId: 'rv-all-1',
          review: { bookId: '3300212572', chapterUid: 6, chapterName: '乾卦', abstract: '元亨利贞。', content: '全书书友想法', author: { name: '书友甲' }, createTime: 1700005000 },
        }],
      })
    }
    throw new Error('unexpected url: ' + raw)
  })
  const api = createApi({ config: { root } })
  const status = await (await api.handle(new Request('http://localhost/lamplit/api/provider/weread/status'))).json()
  assert.equal(status.ok, true)
  assert.equal(status.valid, true, '无 wr_rt 但 wr_skey 有效时必须判为在线')
  assert.equal(status.provider.sessionValid, true)

  const popEmptyCh = await (await api.handle(new Request('http://localhost/lamplit/api/reading/' + book.id + '/popular', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ index: 1 }),
  }))).json()
  assert.equal(popEmptyCh.ok, true)
  assert.equal(popEmptyCh.items.length, 0)
  assert.equal(popEmptyCh.bookItems.length, 1)
  assert.equal(popEmptyCh.bookItems[0].chapterIndex, 0)
  assert.equal(popEmptyCh.bookItems[0].chapter, '乾卦')

  const thEmptyCh = await (await api.handle(new Request('http://localhost/lamplit/api/reading/' + book.id + '/thoughts', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ index: 1 }),
  }))).json()
  assert.equal(thEmptyCh.ok, true)
  assert.equal(thEmptyCh.items.length, 0)
  assert.equal(thEmptyCh.highlights.length, 0)
  assert.equal(thEmptyCh.bookItems.length, 1)
  assert.equal(thEmptyCh.bookItems[0].chapterIndex, 0)
  assert.equal(thEmptyCh.bookItems[0].author, '书友甲')
})
