import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createApi } from '../lib/api.js'
import { fanqieId, publicChapter, directory } from '../lib/providers/fanqie.js'

const bookId = '7293430237977644094'
const first = '7293430242864022078'
const second = '7293430242864022079'
function toc(ids) {
  return (
    '<h1>长河</h1><span class="author-name-text">星野</span><div class="page-directory-content">' +
    ids.map((id) => '<a href="/reader/' + id + '" class="chapter-item-title">同名章</a>').join('') +
    '</div>'
  )
}

async function setup(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'lamp-fanqie-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const urls = []
  const pages = {
    '/': '<a href="/page/' + bookId + '"><h3 class="title">长河</h3><h4 class="author">星野</h4></a>',
    ['/page/' + bookId]: toc([first, second]),
    ['/reader/' + first]:
      '<div class="muye-reader-content noselect"><p>一段话。</p><p>第二段。</p></div><div class="muye-to-vip"></div>',
  }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const u = new URL(url)
    assert.equal(u.origin, 'https://fanqienovel.com')
    assert.equal(options.redirect, 'error')
    assert.equal(options.headers, undefined)
    urls.push(u.pathname)
    return new Response(pages[u.pathname] || '', { status: pages[u.pathname] ? 200 : 404 })
  })
  function client() {
    const api = createApi({ config: { root } })
    return async (route, body) => {
      const r = await api.handle(
        new Request('http://localhost/lamplit/api/' + route, {
          method: body ? 'POST' : 'GET',
          body: JSON.stringify(body),
        }),
      )
      return r.json()
    }
  }
  return { api: client(), client, pages, urls }
}

test('番茄只接受作品页和书号，拒绝跳转、残缺目录和无正文页面', () => {
  assert.equal(fanqieId('https://fanqienovel.com/page/' + bookId + '?src=share'), bookId)
  for (const invalid of [
    'https://example.com/page/' + bookId,
    'https://fanqienovel.com/reader/' + first,
    bookId + '/other',
    '',
  ])
    assert.throws(() => fanqieId(invalid))
  assert.throws(() => directory('<span class="directory-dot"></span>2' + toc([first]), bookId))
  assert.throws(() => publicChapter('<div class="muye-to-vip">会员</div>'))
  assert.throws(() => publicChapter('<div class="muye-reader-content"><p>\ue005</p></div>'))
})

test('番茄书目和书架独立，保留同名章、试读标记及重排后进度', async (t) => {
  const { api, client, pages, urls } = await setup(t)
  assert.equal((await api('provider/fanqie/qr-start', {})).ok, false)
  assert.equal((await api('provider/fanqie/sync', {})).ok, false)
  assert.equal((await api('provider/fanqie/browse')).books[0].title, '长河')
  const added = await api('provider/fanqie/open', { bookId: 'https://fanqienovel.com/page/' + bookId })
  assert.equal(added.toc.length, 2)
  assert.equal(added.book.sourceId, bookId)
  const id = added.book.id
  const read = await api('book/' + id + '/chapter/0')
  assert.equal(read.chapter.preview, true)
  assert.equal(read.chapter.blocks.length, 2)
  await api('progress', { bookId: id, chapterIndex: 0, chapterUid: first, percent: 0.35 })
  pages['/page/' + bookId] = toc([second, first])
  const refreshed = await api('provider/fanqie/open', { bookId })
  assert.equal(refreshed.book.id, id)
  assert.equal(refreshed.book.progress.chapterIndex, 1)
  assert.equal(refreshed.book.progress.percent, 0.35)
  const after = client()
  assert.equal((await after('state')).shelf.length, 1)
  assert.equal((await after('book/' + id + '/chapter/1')).chapter.preview, true)
  assert.equal(urls.filter((url) => url.startsWith('/reader/')).length, 1)
})

test('本机段评及回复持久化、导出，不能跨书回复，不发送到外部', async (t) => {
  const { api, client, urls } = await setup(t)
  const { book } = await api('provider/fanqie/open', { bookId })
  const data = await api('notes', {
    bookId: book.id,
    chapterIndex: 0,
    chapterUid: first,
    quote: '一段话。',
    note: '我的段评',
    mode: 'thought',
  })
  const route = 'notes/' + data.note.id + '/replies'
  assert.equal((await api(route, { bookId: 'other', text: '错误' })).ok, false)
  assert.equal((await api(route, { bookId: book.id, text: '  ' })).ok, false)
  await Promise.all(['回复一', '回复二'].map((text) => api(route, { bookId: book.id, text })))
  const after = client()
  const saved = (await after('notes')).notes[0]
  assert.equal(saved.replies.length, 2)
  assert.match((await after('notes/export')).markdown, /回复二/)
  assert.deepEqual(urls, ['/page/' + bookId])
})

test('检查连载按章节 ID 识别新增，目录残缺时保留已保存的段落位置', async (t) => {
  const { api, client, pages } = await setup(t)
  const { book } = await api('provider/fanqie/open', { bookId })
  const anchor = { block: 1, fraction: 0.37 }
  await api('progress', { bookId: book.id, chapterIndex: 0, chapterUid: first, percent: 0.43, anchor })
  const route = 'provider/fanqie/updates'
  const req = { bookId: book.id }
  pages['/page/' + bookId] = toc([second, first, '7293430242864022080'])
  assert.equal((await api(route, req)).added, 1)
  assert.equal((await api(route, req)).added, 0)
  pages['/page/' + bookId] = toc([second])
  assert.equal((await api(route, req)).ok, false)
  const saved = (await client()('state')).shelf[0]
  assert.equal(saved.chapterCount, 3)
  assert.equal(saved.progress.chapterIndex, 1)
  assert.deepEqual(saved.progress.anchor, { ...anchor, chapterUid: first })
  assert.equal(saved.progress.percent, 0.43)
})

test('楼中楼引用限定在当前段评，重启和导出后保留引用', async (t) => {
  const { api, client, urls } = await setup(t)
  const { book } = await api('provider/fanqie/open', { bookId })
  const { note } = await api('notes', {
    bookId: book.id,
    chapterIndex: 0,
    quote: '一段话',
    note: '段评',
    mode: 'thought',
  })
  const route = 'notes/' + note.id + '/replies'
  const add = (text, replyTo) => api(route, { bookId: book.id, text, replyTo })
  assert.equal((await add('不存在', 1)).ok, false)
  await add('第一条')
  await add('回复第一条', 1)
  assert.equal((await add('无效', -1)).ok, false)
  const after = client()
  assert.equal((await after('notes')).notes[0].replies[1].replyTo, 1)
  assert.match((await after('notes/export')).markdown, /#2 → #1 · 回复第一条/)
  assert.deepEqual(urls, ['/page/' + bookId])
})

test('连载更新按新增章节计数，重复检查不累加，标记后重启不再提示',async t=>{
  const {api,client,pages}=await setup(t)
  const {book}=await api('provider/fanqie/open',{bookId})
  pages['/page/'+bookId]=toc([first,second,'7293430242864022076'])
  const check=()=>api('book/'+book.id+'/updates',{scope:book.scope})
  assert.equal((await check()).book.updates,1)
  assert.equal((await check()).book.firstUpdate,2)
  assert.equal((await client()('state')).shelf[0].updates,1)
  await api('book/'+book.id+'/seen',{scope:book.scope})
  assert.equal((await client()('state')).shelf[0].updates,0)
})
