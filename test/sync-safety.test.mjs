import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../lib/store.js'
import { Notes } from '../lib/notes.js'
import { SyncEngine } from '../lib/sync/engine.js'
import { SyncLedger } from '../lib/sync/ledger.js'
import { createApi } from '../lib/api.js'

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lamplit-isolation-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const store = new Store({ root })
  const notes = new Notes(root)
  const change = owner => store.patchProvider('fanqie', { owner, userId: owner, cookie: owner ? 'fixture' : '' })
  await change('A')
  const { id } = await store.putBook({ source: 'fanqie', sourceId: '123', format: 'online', title: '书',
    chapters: ['10','11'].map(chapterId => ({ chapterId, title: chapterId, blocks: [{ t: 'p', x: '段落' }] })) })
  const add = (note, chapterIndex = 0, visibility = 'public') => notes.add({ bookId: id, chapterIndex,
    chapterUid: String(10 + chapterIndex), quote: '段落', mode: 'thought', note, owner: 'A', visibility })
  const calls = []
  const provider = {
    generation: 1,
    async commentStats() { return {0: 1} },
    async comments({chapterId}) { return {items: [{id: chapterId, userId:'A', text:'云端'+chapterId}]} },
    async addComment({text}) { calls.push(text); return { id: '88', userId: 'A' } },
    async replyComment({text}) { calls.push(text); return { id: '99', userId: 'A' } },
  }
  const engine = new SyncEngine({ store, ledger: new SyncLedger(root), providerFor: () => provider, recordFor: () => store.providerRecord('fanqie') })
  const sync = chapterIndex => engine.syncFanqieComments(id, {notes, chapterIndex})
  const get = async route => (await createApi({config:{root}}).handle(new Request('http://localhost/lamplit/api/'+route))).json()
  return {store, root, notes, id, provider, change, sync, add, get, calls}
}

test('番茄只提交明确授权且属于当前章节的段评与回复', async t => {
  const {notes, id, sync, add, calls} = await fixture(t)
  await notes.add({bookId:id, chapterUid:'10', quote:'段落', mode:'thought', note:'旧笔记'})
  await add('仅本机',0,'local')
  await add('其他章节',1)
  const parent = await add('公开')
  await notes.reply(id,parent.id,'本地回复')
  await sync(0)
  assert.deepEqual(calls,['公开'])
})

test('共享书架隔离账号的进度、云端数据、笔记和统计，切回可恢复', async t => {
  const {store, id, change, sync, get, add, calls} = await fixture(t)
  await store.putOnlineBooks('fanqie',[{sourceId:'123',title:'书',itemId:'11',updatedAt:1700000000}],'A')
  await store.updateProgress({bookId:id,chapterIndex:1,percent:.6})
  await sync()
  await add('未提交')
  await change('B')
  const book = (await get('state')).shelf[0]
  assert.equal(book.notes,0)
  assert.equal(book.progress.updatedAt,0)
  assert.equal(book.remote,null)
  assert.equal(book.sync,null)
  assert.equal(book.shelfOrigin,'local')
  assert.deepEqual((await get('notes')).notes,[])
  await store.putOnlineBooks('fanqie',[{sourceId:'123',title:'书',itemId:'10',updatedAt:1}],'B')
  assert.equal((await store.book(id)).remote.itemId,'10')
  await sync()
  assert.deepEqual(calls,[])
  await change('')
  assert.deepEqual((await get('notes')).notes,[])
  await change('A')
  assert.equal((await get('notes')).notes.length,3)
  assert.equal((await store.book(id)).progress.percent,.6)
  assert.equal((await store.book(id)).remote.itemId,'11')
})

test('单章刷新与拉取超时不会清空全书，错误显式返回', async t => {
  const {sync,get,provider} = await fixture(t)
  await sync()
  await sync(0)
  assert.equal((await get('notes')).notes.length,2)
  provider.commentStats = async () => {throw Error('timeout')}
  assert.ok((await sync()).failed > 0)
  assert.equal((await get('notes')).notes.length,2)
})

for (const method of ['addComment','replyComment']) test(method + ' 回执丢失后不盲重发', async t => {
  const {sync,add,provider,notes,id} = await fixture(t)
  const parent = await add('公开')
  await notes.reply(id,parent.id,'公开回复',0,'public')
  let count = 0
  provider[method] = async () => {count++; throw Object.assign(Error('timeout'),{uncertain:true})}
  await sync()
  provider.commentStats = async () => {throw Error('timeout')}
  await sync()
  assert.equal(count,1)
})

test('换号时中断旧任务，旧阅读器不能覆盖新账号进度', async t => {
  const {store,id,provider,change,add,get,sync,calls} = await fixture(t)
  const {scope} = await store.book(id)
  await add('A待发布')
  provider.comments = async () => {
    await change('B')
    return {items:[{id:'10',userId:'A',text:'A段评'}]}
  }
  await assert.rejects(sync(0), {code:'ACCOUNT'})
  await assert.rejects(store.updateProgress({bookId:id,scope,chapterIndex:1,percent:.8}), {code:'ACCOUNT'})
  assert.deepEqual(calls,[])
  assert.deepEqual((await get('notes')).notes,[])
  assert.equal((await store.book(id)).progress.updatedAt,0)
})

test('分页截断只合并已加载内容，完整空快照才删除对应章节', async t => {
  const {provider,sync,get} = await fixture(t)
  await sync()
  provider.comments = async () => ({items:[],hasMore:true,cursor:'more'})
  assert.equal((await sync(0)).partial,true)
  assert.equal((await get('notes')).notes.length,2)
  provider.commentStats = async () => ({})
  await sync(0)
  assert.deepEqual((await get('notes')).notes.map(n => n.note),['云端11'])
})

test('B 移除共享书籍后 A 重启仍能读取自己的进度和段评', async t => {
  const {store,root,id,change,sync,get} = await fixture(t)
  await store.updateProgress({bookId:id,chapterIndex:1,percent:.6})
  await sync()
  await change('B')
  const api = createApi({config:{root}})
  const response = await api.handle(new Request('http://localhost/lamplit/api/book/'+id,{method:'DELETE'}))
  assert.ok((await response.json()).ok)
  assert.equal((await get('state')).shelf.length,0)
  const reopened = new Store({root})
  await reopened.patchProvider('fanqie',{owner:'A',userId:'A'})
  assert.equal((await reopened.book(id)).progress.percent,.6)
  assert.equal((await reopened.readBook(id)).chapters.length,2)
  assert.equal((await get('notes')).notes.length,2)
})

test('段评超时后重新拉到同项只建立关联，不再发布', async t => {
  const {provider,sync,add,notes,id} = await fixture(t)
  const parent = await add('刚发布')
  let attempts = 0
  provider.addComment = async () => { attempts++; throw Error('timeout') }
  await sync()
  provider.comments = async () => ({items:[{id:'88',userId:'A',text:'刚发布'}]})
  const result = await sync(0)
  assert.equal(result.reconciled,1)
  assert.equal(attempts,1)
  assert.equal((await notes.list({bookId:id,copies:true})).find(n => n.id === parent.id).remoteCommentId,'88')
})
