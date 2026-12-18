// 仅读取公开页面展示的书目、目录和段落，不请求登录态，不补齐受限正文。
import { ProviderError } from '../http.js'

function text(html = '') {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(
      /&(amp|lt|gt|quot|#39|nbsp);/g,
      (_, key) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' })[key],
    )
    .trim()
}

function cover(html) {
  const src = /<img\b[^>]*class="book-cover-img[^"]*"[^>]*src="((?:https:)?\/\/[\w.-]+\.byteimg\.com\/[^"]+)"/.exec(
    html,
  )?.[1]
  // 官网首屏的统一灰色加载图不是书籍封面。
  if (src?.endsWith('/5cb03bd354145bc7815a5e09d4b15cfc')) return null
  return src ? text(src).replace(/^\/\//, 'https://') : null
}

export function fanqieId(input) {
  const id = /^(?:https:\/\/(?:www\.)?fanqienovel\.com\/page\/)?(\d{6,22})\/?(?:[?#].*)?$/.exec(
    String(input).trim(),
  )?.[1]
  if (!id) throw new ProviderError('BADREQ', '请粘贴番茄作品页链接（/page/）或数字书号。')
  return id
}

async function page(path) {
  let response
  try {
    response = await fetch('https://fanqienovel.com/' + path, { redirect: 'error', signal: AbortSignal.timeout(15000) })
    if (!response.ok) throw new Error()
    return await response.text()
  } catch {
    throw new ProviderError('NET', '暂时无法读取番茄公开页面，请稍后重试。')
  }
}

export function catalogue(html) {
  const books = new Map()
  for (const [, bookId, body] of html.matchAll(/<a\b[^>]*href="\/page\/(\d+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const title = text(/<h3[^>]*>(.*?)<\/h3>/.exec(body)?.[1] ?? body)
    const author = text(/<h4[^>]*>(.*?)<\/h4>/.exec(body)?.[1])
    if (title && !books.has(bookId)) books.set(bookId, { bookId, title, author, cover: cover(body) })
  }
  for (const [row] of html.matchAll(/<tr\b[^>]*class="update-list-item[^"]*">[\s\S]*?<\/tr>/g)) {
    const book = books.get(/href="\/page\/(\d+)"/.exec(row)?.[1])
    if (!book) continue
    book.author ||= text(/class="update-item-author"[^>]*>(.*?)<\/a>/.exec(row)?.[1])
    book.latest = text(/class="update-item-chapter"[^>]*>(.*?)<\/a>/.exec(row)?.[1])
  }
  if (!books.size) throw new ProviderError('UPSTREAM', '暂时没有可用的番茄公开书目。')
  return [...books.values()]
}

export function directory(html, bookId) {
  const title = text(/<h1[^>]*>([^<]+)<\/h1>/.exec(html)?.[1])
  const author = text(/class="author-name-text">([^<]+)</.exec(html)?.[1])
  const body = html.split('class="page-directory-content"')[1] || ''
  const chapters = new Map()
  for (const [, chapterId, label] of body.matchAll(
    /<a\b[^>]*href="\/reader\/(\d+)"[^>]*class="chapter-item-title"[^>]*>([\s\S]*?)<\/a>/g,
  )) {
    chapters.set(chapterId, { chapterId, title: text(label) })
  }
  const count = Number(/class="directory-dot"><\/span>(\d+)/.exec(html)?.[1])
  if (!title || !chapters.size || (count && count !== chapters.size))
    throw new ProviderError('UPSTREAM', '未取得完整目录，已保留本机原有数据。')
  return { bookId, title, author, cover: cover(html), chapters: [...chapters.values()] }
}

export function publicChapter(html) {
  const body = /<div class="muye-reader-content(?: [^"]*)?">([\s\S]*?)<\/div>/.exec(html)?.[1] || ''
  const blocks = Array.from(body.matchAll(/<p(?: [^>]*)?>([\s\S]*?)<\/p>/g), (m) => ({ t: 'p', x: text(m[1]) })).filter(
    (p) => p.x,
  )
  if (!blocks.length) throw new ProviderError('LIMITED', '本章没有公开试读内容，可从目录选择其他章节。')
  const preview = html.includes('muye-to-vip') || html.includes('scan-gradient')
  // 仅使用网页自身声明的公开字体，交给浏览器正常排版。
  const font = /https:\/\/lf\d+-awef\.bytetos\.com\/obj\/awesome-font\/c\/([a-f0-9]{8,64})\.woff2/.exec(html)?.[1]
  if (!font && /[\ue000-\uf8ff]/u.test(body)) throw new ProviderError('LIMITED', '本章缺少公开显示字体，暂时无法阅读。')
  return { blocks, preview, font }
}

export const fanqie = {
  async browse() {
    return catalogue(await page(''))
  },
  async toc({ bookId }) {
    const id = fanqieId(bookId)
    return directory(await page('page/' + id), id)
  },
  async chapter({ chapter }) {
    return publicChapter(await page('reader/' + fanqieId(chapter.chapterId)))
  },
}
