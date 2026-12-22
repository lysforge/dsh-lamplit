import {qrSvg} from '../lib/vendor/weread/qr-login.js'
/**
 * 在本机 Chrome 中挂载真实客户端和临时书架。拦截外部请求，不需要微信读书账号。
 * 从仓库根目录执行 npm i --no-save --package-lock=false react@18 react-dom@18 playwright-core
 * 然后 node tools/reader-check.mjs，截图写入 .tmp/reader-check/。
 * 设 LAMPLIT_FANQIE_LIVE=1 单独运行番茄公开网页实测，使用临时书架，不登录。
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import os from 'node:os'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { createApi } from '../lib/api.js'
import { Store } from '../lib/store.js'

const require = createRequire(import.meta.url)
const { chromium } = require('playwright-core')
const output = path.resolve(process.env.LAMPLIT_SHOTS || '.tmp/reader-check')
await mkdir(output, { recursive: true })
const root = await mkdtemp(path.join(os.tmpdir(), 'lamplit-preview-'))
const store = new Store({ root })
const titles = ['山中一日', '湖上来信', '等一场雨', '清晨的渡口', '灯下札记', '白露与霜', '长街小景', '最后一班车']
const chapters = ['沿溪而上', '老茶馆', '山口的风', '归途'].map((title) => ({
  title,
  blocks: Array.from({ length: 40 }, (_, j) => ({
    t: 'p',
    x: [
      '清晨的雾还没散，石阶上湿得很。我数到第七十三级时，听见了钟声。山道转了一个弯，溪流又出现在松林的另一边。',
      '走到桥头，才看清水面上浮着一片金黄的叶子。它绕过石缝，打了两个旋儿，便顺着晨光往下游去了。',
      '店主把茶端来，在对面坐下。他说山里的时间是用水声算的。春天听得见雪融，秋天听得见落叶。',
    ][j % 3],
  })),
}))
for (const title of titles.reverse()) {
  const b = await store.putBook({ title, author: '林清', source: 'local', format: 'txt', chapters })
  await store.updateProgress({ bookId: b.id, chapterIndex: 0, percent: title === '山中一日' ? 0 : 0.6, seconds: 270 })
}
const cloudBook = await store.putBook({
  title: '云端游记',
  author: '林清',
  source: 'weread',
  sourceId: 'fixture',
  format: 'online',
  chapters: chapters.map((chapter, index) => ({ ...chapter, chapterId: String(21 + index) })),
})
const prompts = []
let readingTool
const api = createApi({ ctx: {get: name=>name==='agentDefaultModel' ? {currentSelection:()=>({provider:'mock',model:'mock'})} :
  name==='tools' ? {register(def){readingTool=def;return ()=>{readingTool=null}}} : name==='llm' ? {async *stream({messages}) {
    const prompt = messages[0].content[0].text
    prompts.push(prompt)
    yield {type:'text-delta',text:prompt.includes('JSON 数组') ?
      '[{"from":"我","to":"山","label":"沿山而行","ref":1}]' : '清晨，沿溪出发，听见了钟声。[1]'}
  }} : undefined}, config: { root } })
let browser
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const p = await browser.newPage({ hasTouch: true, locale: 'zh-CN', viewport: { width: 1100, height: 800 } })
  const fanqieLive = process.env.LAMPLIT_FANQIE_LIVE === '1'
  p.setDefaultTimeout(fanqieLive ? 18000 : 3500)
  const errors = []
  p.on('pageerror', (e) => errors.push(e.message))
  p.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text().slice(0, 180))
  })
  let polls = 0
  let simulateExpiry = false
  let refreshed = false
  let linked = false
  let sampleImage
  let basicRequests = 0
  let conflict = false
  let fqPreview = false
  let pulls = 0
  const latePull = Promise.withResolvers()
  const demo = { ...cloudBook, title:'番茄续读样书', source:'fanqie', scope:'demo', id:'fq_demo' }
  const progressPosts = []
  await p.route('**/*', async (r) => {
    const req = r.request(),
      url = req.url()
    if (url === 'http://localhost/')
      return r.fulfill({
        contentType: 'text/html',
        body: '<style>body{margin:0;--dsw-alias-bg-base:#faf9f6;--dsw-alias-bg-layer-1:white;--dsw-alias-bg-layer-2:#eeece7;--dsw-alias-label-primary:#2b2825;--dsw-alias-label-secondary:#544d48;--dsw-alias-label-tertiary:#736d67;--dsw-alias-brand-primary:#ac502f;--dsw-alias-label-primary-foreground:white;--dsw-alias-border-l1:#e9e6df;--dsw-alias-border-l2:#ddd9d4;--dsw-alias-interactive-bg-hover:#eeeae3;--dsw-alias-bg-mask-1:#251c143d}#root{height:100dvh}</style><div id="root"></div>',
      })
    if (fanqieLive && /^https:\/\/[\w-]+\.(?:bytetos|byteimg)\.com\//.test(url)) return r.continue()
    if (!url.startsWith('http://localhost/lamplit/')) return r.abort()
    if (fqPreview && url.endsWith('/book/fq_demo')) {
      return r.fulfill({json:{ok:true,book:demo,toc:chapters.map((c,i)=>({title:c.title,chapterId:String(i+21)}))}})
    }
    if (fqPreview && url.includes('/book/fq_demo/chapter/')) {
      const index = Number(url.split('/').pop())
      return r.fulfill({json:{ok:true,book:demo,total:4,prev:index?index-1:null,next:index<3?index+1:null,
        chapter:{...chapters[index],index,chapterUid:String(index+21)}}})
    }
    if (fqPreview && url.endsWith('/sync/books/fq_demo')) {
      assert.deepEqual(req.postDataJSON(),{scope:'demo',direction:'pull'})
      pulls++
      if (pulls === 2) await latePull.promise
      const progress = {chapterIndex:1,percent:0.3,anchor:{chapterUid:'22',block:12,fraction:0}}
      return r.fulfill({json:{ok:true,adopted:'remote',status:'confirmed',book:{...demo,progress},
        remote:{chapterUid:'22',paragraphIndex:12,wholePercent:33}}})
    }
    if (url.endsWith('/reading/key')) {
      assert.equal(req.postDataJSON().key, '')
      linked = false
      return r.fulfill({ json: { ok: true } })
    }
    if (url.includes('/reading/')) {
      const quote = '我数到第七十三级时，听见了钟声。'
      const remote = { percent: 41, chapterUid: 22, chapterOffset: 530, updatedAt: Date.now(), syncedAt: Date.now() }
      const base = {
        origin: 'weread',
        chapterIndex: 0,
        chapterTitle: '沿溪而上',
        quote,
        createdAt: Date.now(),
        bookId: cloudBook.id,
      }
      const fixtures = {
        sync: {
          book: { ...cloudBook, remote },
          notes: [
            { ...base, id: 'fixture1', mode: 'highlight' },
            { ...base, id: 'fixture2', mode: 'thought', note: '山间的声音，让人记住了时间。', reviewId: 'thought' },
          ],
        },
        popular: { items: [{ quote, range: '15-31', count: 42 }] },
        thoughts: {
          highlights: [{ quote: '山道转了一个弯，溪流又出现在松林的另一边。', range: '31-51', count: 19, thoughtCount: 2 }],
          items: [{ id: 'rv-hot-1', author: '青崖', quote: '山道转了一个弯，溪流又出现在松林的另一边。', range: '31-51', text: '山道转弯这一句特别有余味。', likes: 9, createdAt: Date.now() }],
        },
        reviews: { items: [{ id: 'rv-book-1', author: '远山', text: '读到老茶馆的时候，我也想停下来歇一歇。', createdAt: Date.now() }] },
        replies: { items: [{ author: '山客', text: '我也听见了。' }] },
      }
      if (url.endsWith('/basic')) {
        basicRequests++
        return r.fulfill({ json: { ok: true, book: { ...cloudBook, remote }, marksFailed:basicRequests===2,marksIssue:'incomplete', notes: fixtures.sync.notes.slice(0, 1) } })
      }
      return r.fulfill({ json: { ok: true, ...fixtures[url.split('/').pop()] } })
    }
    if (url.endsWith('/fanqie/qr-start')) return r.fulfill({json:{ok:true,uid:'sample',qrImage:sampleImage}})
    if (url.includes('/fanqie/qr-status?')) return r.fulfill({json:{ok:true,status:'waiting'}})
    if (url.endsWith('/qr-start')) return r.fulfill({ json: { ok: true, uid: 'fixture', qrSvg: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"></svg>' } })
    if (url.includes('/qr-status?')) {
      polls++
      return r.fulfill({
        json: { ok: true, status: polls === 1 ? 'expired' : 'done', shelfFailed: polls === 2, added: 0 },
      })
    }
    if (url.endsWith('/status') && !url.endsWith('/sync/status')) return r.fulfill({ json: { ok: true, valid: null } })
    if (url.endsWith('/version')) return r.fulfill({ json: { ok: true, current: 'test' } })
    if (url.endsWith('/browse') && !url.includes('/fanqie/')) return r.fulfill({ json: { ok: true, books: [] } })
    if (conflict && url.endsWith('/progress')) progressPosts.push(req.postDataJSON())
    if (url.includes('/sync/books/')) {
      if (conflict) {
        const resolved = url.endsWith('/resolve')
        if (resolved) assert.equal(req.postDataJSON().choice, 'remote')
        const status = resolved ? 'confirmed' : 'conflict'
        const progress = { chapterIndex: 2, percent: 0.45, updatedAt: Date.now() }
        return r.fulfill({ json: { ok: true, status, choice: resolved ? 'remote' : undefined,
          remote: {chapterUid: '23', chapterOffset: 200},
          book: { ...cloudBook, progress, sync: { progress: { status } } } } })
      }
      if (url.endsWith('/notes')) return r.fulfill({ json: { ok: true, confirmed: 0, failed: 0, localOnly: 0, errors: [] } })
      return r.fulfill({ json: { ok: true, status: 'confirmed', confirmedBy: 'readback', remote: null } })
    }
    const res = await api.handle(
      new Request(url, { method: req.method(), headers: req.headers(), body: req.postDataBuffer() ?? undefined }),
    )
    if (simulateExpiry && url.endsWith('/state')) {
      const data = await res.json()
      if (fqPreview) {
        data.shelf.push(demo)
        Object.assign(data.providers.find(item=>item.id==='fanqie'),{connected:true,sessionValid:true})
      }
      refreshed = polls === 2
      Object.assign(data.providers[0], { connected: true, sessionValid: refreshed, readingSync: linked })
      return r.fulfill({ json: data })
    }
    return r.fulfill({ status: res.status, contentType: 'application/json', body: await res.text() })
  })
  await p.goto('http://localhost/')
  for (const file of ['react/umd/react.development.js', 'react-dom/umd/react-dom.development.js'])
    await p.addScriptTag({
      path: path.join(path.dirname(require.resolve(file.split('/')[0] + '/package.json')), ...file.split('/').slice(1)),
    })
  await p.evaluate(() => (window.__ModuleLoader__ = { load: (entry) => (window.plugin = entry.factory(() => React)) }))
  await p.addScriptTag({ path: 'client.js' })
  await p.evaluate(() => {
    let page, zh
    plugin.apply({
      locale: {
        register: (ns, l, d) => {
          if (l === 'zh') zh = d
          return () => {}
        },
        bind: () => (k, args) => (zh[k] || k).replace(/\{(\w+)\}/g, (_, key) => args?.[key] ?? ''),
        getLocale: () => ({ id: 'zh' }),
      },
      slots: {
        inject: (n, f) => f(),
        register: (o, c) => {
          if (o.name === 'main') page = c
          return () => {}
        },
      },
      effect: (f) => f(),
      on: () => () => {},
    })
    ReactDOM.createRoot(document.querySelector('#root')).render(React.createElement(page))
  })
  const shot = async (name) => {
    await p.waitForTimeout(320)
    await p.screenshot({ path: path.join(output, name + '.png') })
  }
  const click = async (s) => p.locator(s).first().click()
  await p.waitForSelector('.pb-continue')
  if (fanqieLive) {
    await p.setViewportSize({ width: 390, height: 800 })
    await p.getByRole('button', { name: '广场', exact: true }).click()
    await click('.pb-srcchip:has-text("番茄小说")')
    await p.waitForSelector('.pb-fanqie .pb-item')
    await shot('fanqie')
    await p.fill('.pb-fanqie input', 'https://fanqienovel.com/page/7293430237977644094')
    await click('.pb-fanqie button[type="submit"]')
    await p.waitForSelector('.pb-prose .pb-p')
    await p.evaluate(() => document.fonts.ready)
    await shot('fanqieRead')
    const fonts = await p.evaluate(() => Array.from(document.fonts).map((f) => [f.family, f.status]))
    console.log('fonts', fonts, 'console', errors.slice(0, 3))
    assert.ok(fonts.some(([family, status]) => family.startsWith('pbFq') && status === 'loaded'))
    await p
      .locator('.pb-p')
      .first()
      .evaluate((el) => {
        window.getSelection().selectAllChildren(el)
        el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      })
    await p.locator('.pb-selectbar').getByText('写段评', { exact: true }).click()
    await p.fill('.pb-compose textarea', '记下这一段')
    await click('.pb-compose button[type=submit]')
    await click('.pb-note-dot')
    await click('.pb-fq-replies button')
    await p.fill('.pb-fq-replies textarea', '重读时再看')
    await click('.pb-fq-replies button[type=submit]')
    await p.waitForSelector('.pb-fq-replies p')
    await click('.pb-fq-target button')
    await p.fill('.pb-fq-replies textarea', '第二次阅读的补充')
    await click('.pb-fq-replies button[type=submit]')
    await p.waitForSelector('.pb-fq-replies p:has-text("第二次阅读的补充")')
    await shot('fanqieReplies')
    await p.keyboard.press('Escape')
    await p.keyboard.press('Escape')
    await p.waitForSelector('.pb-reader', { state: 'detached' })
    await p.getByRole('button', { name: '书架', exact: true }).click()
    await click('.pb-chip:has-text("番茄小说")')
    await click('.pb-book-menu')
    await click('.pb-pop-item:has-text("检查连载更新")')
    await p.waitForSelector('.pb-toast:has-text("已是最新")')
    await click('.pb-book')
    await click('.pb-note-dot')
    await p.waitForSelector('.pb-fq-replies p:has-text("第二次阅读的补充"):has-text("回复 #1")')
    await p.keyboard.press('Escape')
    await p.evaluate(() => window.getSelection().removeAllRanges())
    await click('.pb-paragraph-comment')
    await p.waitForSelector('.pb-compose textarea')
    await p.keyboard.press('Escape')
    await p.waitForSelector('.pb-compose', { state: 'detached' })
    await p.keyboard.press('ArrowRight')
    await p.waitForSelector('.pb-chapter-heading:has-text("第2章")')
    await p.locator('.pb-scroll-paper').evaluate((el) => {
      el.scrollTop = (el.scrollHeight - el.clientHeight) * 0.46
    })
    await p.waitForTimeout(250)
    const readingLine = () =>
      p.locator('.pb-scroll-paper').evaluate((el) => {
        const line = el.getBoundingClientRect().top + 86
        return Array.from(el.querySelectorAll('[data-block]')).find((n) => n.getBoundingClientRect().bottom >= line)
          ?.dataset.block
      })
    const paragraph = await readingLine()
    await click('.pb-topbar button')
    await p.waitForSelector('.pb-reader', { state: 'detached' })
    await click('.pb-book')
    await p.waitForSelector('.pb-chapter-heading:has-text("第2章")')
    await p.waitForFunction(() => {
      const e = document.querySelector('.pb-scroll-paper')
      return e && Math.abs(e.scrollTop / (e.scrollHeight - e.clientHeight) - 0.46) < 0.05
    })
    assert.equal(await readingLine(), paragraph)
    await click('.pb-topbar button')
    await p.waitForSelector('.pb-reader', { state: 'detached' })
    await p.setViewportSize({ width: 960, height: 780 })
    await click('.pb-book')
    await p.waitForSelector('.pb-chapter-heading:has-text("第2章")')
    await p.evaluate(() => document.fonts.ready)
    assert.equal(await readingLine(), paragraph)
    assert.equal(p.url(), 'http://localhost/')
    console.log('OK Fanqie', output)
  } else {
    await shot('home')
    await click('.pb-continue')
    await shot('read')
    await p.keyboard.press('a')
    await p.getByRole('button', { name: '前情回顾', exact: true }).click()
    await p.waitForSelector('.pb-study-result article')
    await shot('guide')
    assert.equal(prompts.length, 1)
    await p.getByRole('button', { name: '前情回顾', exact: true }).click()
    await p.waitForSelector('.pb-usage:has-text("本机缓存")')
    assert.equal(prompts.length, 1)
    await click('.pb-desk summary')
    await p.waitForSelector('.pb-desk:has-text("复用 1 次")')
    await shot('memory')
    await click('.pb-desk .pb-btn')
    await p.waitForSelector('.pb-desk:has-text("撤销授权")')
    assert.equal(readingTool.name,'lamplit_read')
    await click('.pb-desk .pb-btn')
    await p.waitForSelector('.pb-desk:has-text("授权 Agent")')
    assert.equal(readingTool,null)
    await click('.pb-desk summary')
    await p.fill('.pb-study form input', '听见了什么？')
    await click('.pb-study form button')
    await p.waitForSelector('.pb-study-result:has-text("提问")')
    await p.getByRole('button', { name: '人物关系', exact: true }).click()
    await p.waitForSelector('.pb-edge')
    await shot('graph')
    await click('.pb-edge')
    await p.waitForSelector('.pb-block[data-focus="1"]')
    await p.getByRole('button', { name: '返回上次位置' }).click()
    await p.waitForSelector('.pb-prose')
    await p.keyboard.press('/')
    await p.fill('.pb-study form input', '石阶')
    await click('.pb-study form button')
    await p.waitForSelector('.pb-tool-row mark')
    await shot('search')
    await p.locator('.pb-study .pb-tool-row').nth(15).click()
    await p.waitForSelector('.pb-chapter-heading:has-text("老茶馆")')
    await p.waitForSelector('.pb-prose mark:has-text("石阶")')
    await p.getByRole('button', { name: '返回上次位置' }).click()
    await p.waitForSelector('.pb-chapter-heading:has-text("沿溪而上")')
    await p.keyboard.press('b')
    await p.getByRole('button', { name: '标记当前段落' }).click()
    await p.waitForSelector('.pb-study .pb-tool-row')
    await p.getByRole('button', { name: '移除', exact: true }).click()
    await p.waitForSelector('.pb-study .pb-tool-row', { state: 'detached' })
    assert.equal(await p.locator('.pb-tool-tabs button').count(), 3)
    await p.keyboard.press('Escape')
    await p.locator('.pb-scroll-paper').evaluate((el) => {
      el.scrollTop = el.scrollHeight
    })
    await p.waitForSelector('.pb-seam')
    await p.locator('.pb-seam').evaluate((el) => el.scrollIntoView({ block: 'start' }))
    await p.waitForSelector('.pb-chapter-heading:has-text("老茶馆")')
    await p.locator('.pb-scroll-paper').evaluate((el) => {
      el.scrollTop = 0
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }))
    })
    await p.waitForSelector('.pb-chapter-heading:has-text("沿溪而上")')
    await p.locator('.pb-scroll-paper').evaluate((el) => {
      el.scrollTop = 0
    })
    await p.waitForTimeout(120)
    await p
      .locator('.pb-p')
      .first()
      .evaluate((el) => {
        const selection = window.getSelection()
        selection.selectAllChildren(el)
        el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      })
    await click('.pb-swatch[aria-label="薄荷"]')
    await click('.pb-selectbar button:nth-child(3)')
    await p.waitForSelector('mark[data-color="mint"]')
    await p.waitForSelector('.pb-note-dot')
    await p.keyboard.press('n')
    await p.waitForSelector('.pb-notes .pb-note-quote')
    await p.keyboard.press('Escape')
    await p.evaluate(() => window.getSelection().removeAllRanges())
    await p.setViewportSize({ width: 375, height: 740 })
    await shot('phone')
    await click('.pb-tools-trigger')
    await shot('phoneGuide')
    assert.ok(await p.locator('.pb-study').evaluate(el=>el.scrollWidth<=el.clientWidth+1))
    await p.keyboard.press('Escape')
    await p.keyboard.press('t')
    await p.fill('.pb-toc-search', '茶馆')
    await shot('toc')
    await p.keyboard.press('Enter')
    await p.waitForSelector('.pb-chapter-heading:has-text("老茶馆")')
    assert.equal(await p.locator('.pb-drawer').count(), 0)
    const position = () =>
      p.locator('.pb-scroll-paper').evaluate((el) => el.scrollTop / (el.scrollHeight - el.clientHeight))
    const pageInfo = async () => p.locator('.pb-foot-meta').innerText()
    const rail = await p.locator('.pb-foot-track').boundingBox()
    await p.mouse.click(rail.x + rail.width * 0.375, rail.y + 5)
    await p.waitForTimeout(150)
    assert.ok(Math.abs((await position()) - 0.5) < 0.02)
    await p.keyboard.press('s')
    await shot('config')
    await click('.pb-cfg-swatch:nth-child(3)')
    await p.getByText('分页', { exact: true }).click()
    await p.keyboard.press('Escape')
    await shot('paged')
    console.log('paged', await pageInfo())
    const pageNumber = async () => Number((await pageInfo()).match(/(\d+) \/ \d+ 页/)[1])
    const before = await pageNumber()
    assert.ok(before > 1)
    await p.keyboard.press('PageDown')
    assert.equal(await pageNumber(), before + 1)
    await p.keyboard.press('Shift+Space')
    assert.equal(await pageNumber(), before)
    const cdp = await p.context().newCDPSession(p)
    for (const [type, x] of [
      ['touchStart', 290],
      ['touchMove', 130],
      ['touchEnd', 0],
    ]) {
      await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: x ? [{ x, y: 350 }] : [] })
    }
    await p.waitForTimeout(350)
    assert.equal(await pageNumber(), before + 1)
    await p.keyboard.press('Escape')
    await shot('mobilehome')
    await click('.pb-continue')
    await p.waitForSelector('.pb-columns')
    await p.waitForTimeout(400)
    console.log('resume', await pageInfo())
    assert.equal(await pageNumber(), before + 1)
    await p.setViewportSize({ width: 1100, height: 800 })
    await shot('desktopPaged')
    await click('.pb-turn-next')
    await p.keyboard.press('s')
    await p.getByText('滚动', { exact: true }).click()
    await p.keyboard.press('Escape')
    await shot('desktopScroll')
    console.log('restored', await position())
    await p.keyboard.press('Escape')
    await p.getByRole('button', { name: '书架', exact: true }).click()
    await shot('shelf')
    await p.getByRole('button', { name: '首页', exact: true }).click()
    await click('.pb-reading-list .pb-note')
    await p.waitForSelector('.pb-block[data-focus="1"]')
    assert.equal(await p.locator('.pb-chapter-heading').innerText(), '沿溪而上')
    await p.keyboard.press('Escape')
    await p.getByRole('button', { name: '书架', exact: true }).click()
    await p.setViewportSize({ width: 360, height: 720 })
    await p.fill('.pb-mobile-search', '山中')
    await shot('mshelf')
    assert.equal(await p.locator('.pb-book').count(), 1)
    await click('.pb-book-menu')
    await shot('menu')
    await p.keyboard.press('Escape')
    await p.getByRole('button', { name: '设置', exact: true }).click()
    assert.equal(await p.locator('.pb-metric input').count(),3)
    await shot('accounts')
    await click('.pb-source-row:has-text("番茄小说") button')
    await p.waitForSelector('.pb-prov h3:has-text("番茄小说")')
    await p.waitForSelector('.pb-prov:has-text("番茄作家助手")')
    assert.equal(await p.locator('.pb-prov').getByText(/抖音/).count(), 0)
    await shot('accountSheet')
    sampleImage=await p.evaluate(async(svg)=>{
      const img=new Image()
      img.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg)
      await img.decode()
      const c=document.createElement('canvas')
      c.width=c.height=300
      c.getContext('2d').drawImage(img,0,0,300,300)
      return c.toDataURL()
    },qrSvg('lamplit-display-test'))
    await click('.pb-sheet .pb-btn-wide')
    await p.waitForFunction(()=>document.querySelector('.pb-qr-art img')?.naturalWidth===300)
    await p.waitForSelector('.pb-qr-note:has-text("番茄作家助手")')
    await shot('qrSample')
    await p.keyboard.press('Escape')
    await p.getByRole('button',{name:'精简 1000'}).click()
    await shot('settings')
    const download=p.waitForEvent('download')
    await click('.pb-center button:has-text("导出备份")')
    const file=await download
    await p.locator('.pb-center input[type=file]').setInputFiles(await file.path())
    await click('.pb-center button:has-text("确认恢复")')
    await p.waitForSelector('.pb-center:has-text("恢复 0 条笔记")')
    await p.getByRole('button', { name: '广场', exact: true }).click()
    await shot('plaza')
    await p.getByRole('button', { name: '首页', exact: true }).click()
    await click('.pb-connect button')
    await p.waitForSelector('.pb-sheet')
    await p.keyboard.press('Escape')
    await p.setInputFiles('input[type=file]', {
      name: '夜雨.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('天快亮时，雨终于停了。'),
    })
    await p.waitForSelector('.pb-prose:has-text("天快亮时")')
    await p.keyboard.press('Escape')
    await p.waitForSelector('.pb-continue:has-text("夜雨")')
    simulateExpiry = true
    await p.locator('.pb-continue').click()
    await p.waitForSelector('.pb-prose')
    await p.keyboard.press('Escape')
    await p.waitForSelector('.pb-prov-state', { state: 'hidden' })
    await p.waitForFunction(() => document.querySelector('.pb-connect')?.innerText.includes('重新扫码'))
    await click('.pb-connect button')
    await click('.pb-sheet .pb-btn-wide')
    await p.waitForSelector('.pb-sheet .pb-note-msg')
    await click('.pb-sheet .pb-btn-wide')
    await p.waitForSelector('.pb-sheet', { state: 'detached' })
    await p.getByText('已登录，请重新同步书架', { exact: true }).first().waitFor()
    assert.equal(polls, 2)
    assert.equal(refreshed, true)
    await p.setViewportSize({ width: 1060, height: 800 })
    await p.getByRole('button', { name: '书架', exact: true }).click()
    await p.fill('.pb-search input', '云端游记')
    await click('.pb-book')
    await p.waitForSelector('.pb-cloud-offer')
    await p.waitForSelector('.pb-prose .pb-wr-hot')
    await p.waitForSelector('.pb-hot-dot:has-text("2")')
    assert.equal(await p.locator('.pb-prose mark').first().innerText(), '我数到第七十三级时，听见了钟声。')
    await click('.pb-note-dot')
    await p.locator('.pb-sync-status').getByText('刷新', { exact: true }).click()
    await p.waitForSelector('.pb-sync-actions summary')
    assert.equal(await p.locator('.pb-sync-actions details[open]').count(),0)
    await p.waitForSelector('.pb-sync-status [role=alert]:has-text("划线数据不完整")')
    await shot('basic')
    assert.equal(basicRequests, 2)
    assert.equal(linked, false)
    await p.waitForSelector('.pb-sync-status button:enabled')
    await p.evaluate(() => window.dispatchEvent(new Event('online')))
    await p.waitForSelector('.pb-sync-status button:enabled')
    assert.equal(basicRequests, 3)
    await p.waitForSelector('.pb-sync-status [role=alert]',{state:'detached'})
    await shot('synced')
    await p.getByText('大家想法', { exact: true }).click()
    await p.waitForSelector('.pb-notes:has-text("青崖")')
    await p.getByText('查看回复', { exact: true }).click()
    await p.waitForSelector('.pb-notes:has-text("我也听见了")')
    await p.getByText('热门划线', { exact: true }).click()
    await p.waitForSelector('.pb-notes:has-text("42 人划线")')
    await p.getByText('书评', { exact: true }).click()
    await p.waitForSelector('.pb-notes:has-text("远山")')
    await p.keyboard.press('Escape')
    await p.waitForSelector('.pb-prose .pb-wr-hot')
    await p.waitForSelector('.pb-hot-dot:has-text("2")')
    await click('.pb-hot-dot')
    await p.waitForSelector('.pb-notes:has-text("山道转弯这一句特别有余味")')
    await p.keyboard.press('Escape')
    await p.keyboard.press('Escape')
    await p.waitForSelector('.pb-reader', { state: 'detached' })
    await p.getByRole('button', { name: '设置', exact: true }).click()
    await p.waitForSelector('.pb-source-row:has-text("微信读书"):has-text("已连接")')
    assert.equal(await p.locator('.pb-sync-settings input, .pb-sync-settings a').count(), 0)
    // 模拟已存在独立授权的旧版用户，重新挂载后恢复阅读。
    linked = true
    await p.getByRole('button', { name: '书架', exact: true }).click()
    await p.fill('.pb-search input', '云端游记')
    await click('.pb-book')
    await p.waitForSelector('.pb-prose')
    await p.keyboard.press('Escape')
    await p.waitForSelector('.pb-reader', { state: 'detached' })
    await p.getByRole('button', { name: '书架', exact: true }).click()
    await p.fill('.pb-search input', '云端游记')
    await click('.pb-book')
    await p.waitForSelector('.pb-cloud-offer')
    await shot('sync')
    assert.equal(await p.locator('.pb-prose mark').first().innerText(), '我数到第七十三级时，听见了钟声。')
    await click('.pb-note-dot')
    await p.getByText('查看回复', { exact: true }).click()
    await p.waitForSelector('.pb-notes:has-text("我也听见了")')
    await shot('cloudNotes')
    await p.getByText('热门划线', { exact: true }).click()
    await p.waitForSelector('.pb-notes:has-text("42 人划线")')
    await p.getByText('书评', { exact: true }).click()
    await p.waitForSelector('.pb-notes:has-text("远山")')
    await shot('comments')
    await p.keyboard.press('Escape')
    await click('.pb-cloud-offer button')
    await p.waitForSelector('.pb-chapter-heading:has-text("老茶馆")')
    await p.waitForFunction(() => document.querySelector('.pb-scroll-paper')?.scrollTop > 0)
    await p.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    await p.locator('.pb-p').evaluateAll((nodes) => {
      const el = nodes.find((n) => {
        const r = n.getBoundingClientRect()
        return r.top > 160 && r.bottom < 550
      })
      window.getSelection().selectAllChildren(el)
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    })
    await p.getByText('写想法', { exact: true }).click()
    await p.fill('.pb-compose textarea', '这段文字值得再读。')
    await shot('thought')
    await click('.pb-compose button[type=submit]')
    await p.waitForSelector('.pb-note-dot')
    await p.keyboard.press('n')
    await p.waitForSelector('.pb-notes:has-text("这段文字值得再读")')
    await click('.pb-sync-actions summary')
    conflict = true
    await p.getByRole('button', { name: '同步进度', exact: true }).click()
    await p.getByRole('button', { name: '使用云端位置', exact: true }).click()
    await p.waitForSelector('.pb-chapter-heading:has-text("山口的风")')
    await p.waitForFunction(() => document.querySelector('.pb-scroll-paper')?.scrollTop > 0)
    fqPreview = true
    await p.evaluate(() => window.dispatchEvent(new Event('blur')))
    await p.keyboard.press('Escape')
    await p.waitForSelector('.pb-reader', {state:'detached'})
    assert.ok(progressPosts.every(post => post.chapterIndex === 2), JSON.stringify(progressPosts))
    conflict = false
    await p.getByRole('button', {name:'首页',exact:true}).click()
    await p.getByRole('button', {name:'书架',exact:true}).click()
    await p.fill('.pb-search input',demo.title)
    await click('.pb-book:has-text("番茄续读样书")')
    await p.waitForSelector('.pb-chapter-heading:has-text("老茶馆")')
    await p.waitForFunction(() => {
      const paper=document.querySelector('.pb-scroll-paper')
      const block=paper?.querySelector('[data-block="12"]')
      return block && Math.abs(block.getBoundingClientRect().top-paper.getBoundingClientRect().top-86)<3
    })
    assert.equal(pulls,1)
    await p.keyboard.press('Escape')
    await p.waitForSelector('.pb-reader', { state:'detached' })
    await p.fill('.pb-search input',demo.title)
    await click('.pb-book:has-text("番茄续读样书")')
    await p.waitForSelector('.pb-chapter-heading:has-text("沿溪而上")')
    await p.locator('.pb-scroll-paper').evaluate(el => { el.scrollTop=500 })
    await p.waitForTimeout(200)
    assert.equal(pulls,2)
    latePull.resolve()
    await p.waitForSelector('.pb-cloud-offer')
    assert.equal(await p.locator('.pb-chapter-heading').first().innerText(),'沿溪而上')
    await click('.pb-cloud-offer button')
    await p.waitForSelector('.pb-chapter-heading:has-text("老茶馆")')
    await p.waitForFunction(() => {
      const paper=document.querySelector('.pb-scroll-paper')
      const block=paper?.querySelector('[data-block="12"]')
      return block && Math.abs(block.getBoundingClientRect().top-paper.getBoundingClientRect().top-86)<3
    })
    assert.deepEqual(errors, [])
    console.log('OK', output)
  }
} catch (error) {
  const page = browser?.contexts()[0]?.pages()[0]
  if (page) await page.screenshot({ path: path.join(output, 'error.png') })
  if(page) console.log((await page.locator('body').innerText()).slice(0,280))
  throw error
} finally {
  await browser?.close()
  await rm(root, { recursive: true, force: true })
}
