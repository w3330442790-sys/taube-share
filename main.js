const { Plugin, PluginSettingTab, Modal, Setting, Notice, TFile, MarkdownView, MarkdownRenderer, Component, normalizePath, requestUrl,
  arrayBufferToBase64, base64ToArrayBuffer } = require('obsidian')

const format = 'taube-share/1'
const imageType = /^(png|jpe?g|gif|webp|bmp|avif)$/i
const outbox = 'Taube 分享/发件箱'
const inbox = 'Taube 分享/收到的笔记'
const shareCodePrefix = 'TBS1'
const shareCodePurpose = 'share-code'
const shareCodeLimit = 2000000
const shareCodeWarn = 30000
const shareCodeMaxPlain = 64 * 1024 * 1024
const shareCodeGuide = '在 Obsidian「设置 → Taube 笔记分享 → 一键接收」整段粘贴并导入（若看不到「一键接收」，请先把插件更新到最新版）：\n'

function taube(app) {
  const tool = app.plugins.getPlugin?.('taube-markdown-tool') || app.plugins.plugins?.['taube-markdown-tool']
  if (!tool) throw Error('请先安装并启用 Taube Markdown Tool。')
  if (!Array.isArray(tool.comments) || !tool.commentManager?.applyMatch ||
      !tool.enqueueMutation || !tool.saveCommentsForSingleFile || !tool.activateView ||
      !tool.getCommentsJsonPath) throw Error('批注接口不兼容，请使用 Taube Markdown Tool 2.5.32。')
  return tool
}

function titleFor(name) {
  const clean = name.replace(/[\\/:*?"<>|#^[\]\x00-\x1f]/g, '_').slice(0, 90).trim().replace(/[. ]+$/, '')
  return !clean || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(clean) ? '分享笔记' : clean
}

async function unused(vault, base, extension) {
  for (let i = 1; ; i++) {
    const path = normalizePath(base + (i === 1 ? '' : ' (' + i + ')') + extension)
    if (!await vault.adapter.exists(path)) return path
  }
}

async function prepareFolder(vault, path) {
  if (!await vault.adapter.exists(path)) await vault.createFolder(path)
}

function referencesPattern() {
  return /!\[\[([^|\]#\n]+)(?:[|#][^\]\n]*)?\]\]|!\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:\s+"[^"]*")?\s*\)/g
}

async function buildPackage(app, file, body) {
  const tool = taube(app)
  const comments = tool.comments.filter(c => c.filePath === file.path).map(c => ({
    selectedText: c.selectedText, comment: c.comment || '', markType: c.markType,
    color: c.color, timestamp: c.timestamp, selectedTextHash: c.selectedTextHash,
    absoluteFrom: c.absoluteFrom, contextBefore: c.contextBefore || '', contextAfter: c.contextAfter || ''
  }))
  const images = []
  const skipped = new Set()
  const seen = new Map()
  for (const text of [body, ...comments.map(c => c.comment)]) {
    for (const match of text.matchAll(referencesPattern())) {
      const raw = match[1] || match[2] || match[3]
      if (/^(https?:|data:)/i.test(raw)) continue
      let target = raw
      if (!match[1]) {
        try { target = decodeURIComponent(raw) } catch { skipped.add(raw); continue }
      }
      const image = app.metadataCache.getFirstLinkpathDest(target, file.path)
      if (!image || !imageType.test(image.extension)) {
        skipped.add(raw)
        continue
      }
      if (!seen.has(image.path)) {
        const item = { ext: image.extension, refs: [], data: arrayBufferToBase64(await app.vault.readBinary(image)) }
        seen.set(image.path, item)
        images.push(item)
      }
      const refs = seen.get(image.path).refs
      if (!refs.includes(raw)) refs.push(raw)
    }
  }
  return { format, title: file.basename, body, comments, images, skipped: [...skipped] }
}

function validate(data) {
  const string = value => typeof value === 'string'
  if (data?.format !== format || !string(data.title) || !string(data.body) ||
      !Array.isArray(data.images) || !Array.isArray(data.comments) ||
      !Array.isArray(data.skipped) || !data.skipped.every(string) ||
      data.images.some(img => !string(img.ext) || !imageType.test(img.ext) ||
        !string(img.data) || !Array.isArray(img.refs) || !img.refs.every(string)) ||
      data.comments.some(c => !string(c.selectedText) || !c.selectedText || !string(c.comment) ||
        !string(c.contextBefore) || !string(c.contextAfter) || !Number.isSafeInteger(c.timestamp) ||
        c.timestamp < 0 || c.timestamp > 8640000000000000 ||
        [c.markType, c.color, c.selectedTextHash].some(v => v != null && !string(v)))) {
    throw Error('文件格式有误，请选择完整的 .taubeshare 分享包。')
  }
  return data
}

function rewrite(text, names) {
  return text.replace(referencesPattern(), (full, wiki, angle, plain) => {
    const raw = wiki || angle || plain
    const path = names.get(raw)
    if (!path) return full
    const start = wiki ? 3 : full.indexOf('](') + 2
    const dest = wiki ? path : encodeURI(path).replaceAll('(', '%28').replaceAll(')', '%29')
    return full.slice(0, start) + full.slice(start).replace(raw, () => dest)
  })
}

// Compare both sides so identical excerpts in different chapters stay distinct.
function locate(body, c) {
  const from = c.absoluteFrom
  const endOffset = from + c.selectedText.length
  if (Number.isSafeInteger(from) && from >= 0 && body.slice(from, endOffset) === c.selectedText &&
      body.slice(Math.max(0, from - c.contextBefore.length), from) === c.contextBefore &&
      body.slice(endOffset, endOffset + c.contextAfter.length) === c.contextAfter) return from
  const compact = text => text.replace(/[\s>*=_#]/g, '')
  const before = compact(c.contextBefore)
  const after = compact(c.contextAfter)
  let best = -1
  let high = -1
  let second = -1
  let count = 0
  for (let pos = body.indexOf(c.selectedText); pos >= 0; pos = body.indexOf(c.selectedText, pos + 1)) {
    const end = pos + c.selectedText.length
    const left = compact(body.slice(Math.max(0, pos - 100), pos))
    const right = compact(body.slice(end, end + 100))
    let a = 0
    let b = 0
    while (a < before.length && left.at(-1 - a) === before.at(-1 - a)) a++
    while (b < after.length && right[b] === after[b]) b++
    const score = a + b
    count++
    if (score > high) {
      second = high
      high = score
      best = pos
    } else second = Math.max(second, score)
  }
  if (count === 1 || (high >= 8 && high - second >= 4)) return best
  return -1
}

async function restore(app, data) {
  validate(data)
  const tool = taube(app)
  const vault = app.vault
  const title = titleFor(data.title)
  await prepareFolder(vault, inbox)
  const dir = await unused(vault, inbox + '/' + title, '')
  const path = dir + '/' + title + '.md'
  const created = []
  const names = new Map()
  let file
  try {
    created.push(await vault.createFolder(dir))
    for (const [index, img] of data.images.entries()) {
      const dest = dir + '/image-' + (index + 1) + '.' + img.ext
      created.push(await vault.createBinary(dest, base64ToArrayBuffer(img.data)))
      for (const ref of img.refs) names.set(ref, dest)
    }
    const body = rewrite(data.body, names)
    file = await vault.create(path, body)
    created.push(file)
    await tool.enqueueMutation(async () => {
      if (tool.comments.some(c => c.filePath === path) || await vault.adapter.exists(tool.getCommentsJsonPath(path))) {
        throw Error('此路径已有关联批注，请更换笔记名称。')
      }
      const used = new Set(tool.comments.map(c => c.timestamp))
      const batch = data.comments.map(c => {
        let timestamp = c.timestamp
        while (used.has(timestamp)) timestamp++
        used.add(timestamp)
        const record = {
          filePath: path, timestamp, comment: rewrite(c.comment, names), selectedText: c.selectedText,
          selectedTextHash: c.selectedTextHash, color: c.color, markType: c.markType,
          contextBefore: c.contextBefore, contextAfter: c.contextAfter, headingPath: [],
          startLine: 0, startChar: 0, endLine: 0, endChar: 0, isOrphaned: true
        }
        const pos = locate(data.body, c)
        if (pos >= 0) {
          const offset = rewrite(data.body.slice(0, pos), names).length
          const excerpt = rewrite(c.selectedText, names)
          if (body.slice(offset, offset + excerpt.length) === excerpt) {
            if (excerpt !== c.selectedText) delete record.selectedTextHash
            tool.commentManager.applyMatch(record, body, offset, excerpt)
          }
        }
        return record
      })
      if (!batch.length) return
      for (const c of batch) tool.comments.push(c)
      try {
        await tool.saveCommentsForSingleFile(path)
      } catch (error) {
        for (const c of batch) {
          const index = tool.comments.indexOf(c)
          if (index >= 0) tool.comments.splice(index, 1)
        }
        throw error
      }
    })
  } catch (error) {
    for (const item of created.reverse()) {
      if (item.children?.length) continue
      await vault.delete(item).catch(console.error)
    }
    throw error
  }
  try {
    await app.workspace.getLeaf('tab').openFile(file)
    tool.refreshViews()
    tool.refreshEditorDecorations()
    await tool.activateView(file)
  } catch {
    new Notice('已导入，请手动打开笔记和 Taube 批注侧栏。')
  }
  const pending = tool.comments.filter(c => c.filePath === path && c.isOrphaned).length
  new Notice('已导入 ' + data.comments.length + ' 条批注' + (pending ? '，其中 ' + pending + ' 条待定位' : ''))
  return file
}

const landing = 'https://w3330442790-sys.github.io/taube-share/#'
const protocol = 'obsidian://taube-share?code='
const storage = id => 'https://filebin.net/' + id + '/note.bin'
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')

async function filebinUpload(packet) {
  const id = hex(crypto.getRandomValues(new Uint8Array(16)))
  const response = await requestUrl({ url: storage(id), method: 'POST', contentType: 'application/octet-stream',
    body: packet.buffer, throw: false })
  if (response.status === 507) throw Error('存储空间不足（507）')
  if (response.status < 200 || response.status >= 300 || response.json?.file?.bytes !== packet.length) {
    throw Error('上传失败（' + response.status + '）')
  }
  return { id, expires: response.json.bin.expired_at, provider: 'Filebin' }
}

async function temporaryUpload(packet) {
  const form = new FormData()
  form.append('expire', '172800')
  form.append('file', new Blob([packet], { type: 'application/octet-stream' }), 'note.bin')
  const post = new Request('https://tmpfiles.org/api/v1/upload', { method: 'POST', body: form })
  const response = await requestUrl({ url: post.url, method: 'POST', body: await post.arrayBuffer(),
    contentType: post.headers.get('content-type'), throw: false })
  if (response.status < 200 || response.status >= 300) throw Error('上传失败（' + response.status + '）')
  const match = /^https?:\/\/tmpfiles\.org\/([a-zA-Z0-9_-]{1,64})\/note\.bin$/.exec(response.json?.data?.url)
  if (!match) throw Error('服务未返回有效文件地址')
  return { id: 'tmp-' + match[1], expires: Date.now() + 172800000, provider: 'Tmpfiles' }
}

async function temporaryDownload(id) {
  const page = await requestUrl({ url: 'https://tmpfiles.org/' + id + '/note.bin', throw: false })
  if (page.status !== 200) throw Error('临时文件已过期或无法读取（' + page.status + '）')
  const link = page.text.match(/href=["'](https:\/\/tmpfiles\.org\/dl\/[a-zA-Z0-9._-]+\/([a-zA-Z0-9_-]+)\/note\.bin)["']/)
  if (!link || link[2] !== id) throw Error('未找到临时文件，请确认链接仍有效。')
  return requestUrl({ url: link[1], throw: false })
}

async function upload(data, onFallback) {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const bytes = new TextEncoder().encode(JSON.stringify(data))
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes)
  const packet = new Uint8Array(12 + encrypted.byteLength)
  packet.set(iv)
  packet.set(new Uint8Array(encrypted), 12)
  const secret = hex(new Uint8Array(await crypto.subtle.exportKey('raw', key)))
  let result
  try {
    result = await filebinUpload(packet)
  } catch (first) {
    onFallback()
    try {
      result = await temporaryUpload(packet)
    } catch (second) {
      throw Error('Filebin：' + first.message + '。Tmpfiles：' + second.message + '。可先保存分享包发送。')
    }
  }
  return { ...result, link: landing + result.id + '.' + secret }
}

async function download(input) {
  const value = input.trim()
  const prefix = [landing, protocol].find(p => value.startsWith(p))
  const code = prefix && value.slice(prefix.length)
  if (!code || !/^(?:[0-9a-f]{32}|tmp-[a-zA-Z0-9_-]{1,64})\.[0-9a-f]{64}$/.test(code)) throw Error('请复制完整的 Taube 分享链接，包括 # 后的密钥。')
  const [id, secret] = code.split('.')
  const bytes = Uint8Array.from(secret.match(/../g), pair => parseInt(pair, 16))
  const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['decrypt'])
  const response = id.startsWith('tmp-') ? await temporaryDownload(id.slice(4)) : await requestUrl({ url: storage(id), throw: false,
    headers: { Accept: 'application/octet-stream', Cookie: 'verified=2024-05-24' } })
  if (response.status !== 200) throw Error('无法下载，链接可能已过期（' + response.status + '）。')
  const packet = response.arrayBuffer
  if (response.headers['content-type']?.includes('text/html')) throw Error('临时存储返回网页，请稍后重试。')
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: packet.slice(0, 12) }, key, packet.slice(12))
    return new TextDecoder().decode(plain)
  } catch (error) {
    throw Error('解密失败，请核对完整链接（' + packet.byteLength + ' 字节，' + error.name + '）。')
  }
}

async function showLink(app, result) {
  const dialog = new Modal(app)
  dialog.setTitle('把链接发到微信或 QQ')
  const box = dialog.contentEl
  const status = box.createEl('p', { text: '点击复制，再粘贴到聊天窗口。' })
  const field = box.createEl('textarea')
  field.readOnly = true
  field.value = result.link
  field.rows = 4
  field.style.width = '100%'
  field.onclick = () => field.select()
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(result.link)
      status.setText('链接已复制，去聊天窗口粘贴发送即可。')
    } catch {
      field.select()
      status.setText('请手动复制下方完整链接。')
    }
  }
  box.createEl('p', { text: result.provider + ' · 预计有效至 ' + new Date(result.expires).toLocaleString() + '。拿到链接的人均可解密。' })
  if (result.provider === 'Tmpfiles') box.createEl('p', { text: '请提醒对方将 Taube 笔记分享更新到 1.1.1 或更高版本。' })
  box.createEl('p', { text: '对方打开链接 → 在 Obsidian 中接收 → 点「粘贴并导入」→ 导入并阅读。无法跳转时，在「一键接收」里粘贴链接。' })
  new Setting(box).addButton(b => b.setCta().setButtonText('复制链接').onClick(copy))
  dialog.open()
  await copy()
}

function base64UrlEncode(bytes) {
  const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer
  return arrayBufferToBase64(buffer).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlDecode(value) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw Error('分享码格式有误。')
  const base = value.replace(/-/g, '+').replace(/_/g, '/')
  return new Uint8Array(base64ToArrayBuffer(base + '='.repeat((4 - base.length % 4) % 4)))
}

async function compressShareBytes(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function decompressShareBytes(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
  const reader = stream.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > shareCodeMaxPlain) {
      await reader.cancel()
      throw Error('分享码解压后的内容过大。')
    }
    chunks.push(value)
  }
  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  return result
}

async function encryptShareBytes(secret, bytes, purpose) {
  const key = await crypto.subtle.importKey('raw', secret, 'AES-GCM', false, ['encrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(purpose) },
    key, bytes)
  const result = new Uint8Array(12 + cipher.byteLength)
  result.set(iv)
  result.set(new Uint8Array(cipher), 12)
  return result
}

async function decryptShareBytes(secret, packet, purpose) {
  const key = await crypto.subtle.importKey('raw', secret, 'AES-GCM', false, ['decrypt'])
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: packet.slice(0, 12),
    additionalData: new TextEncoder().encode(purpose) }, key, packet.slice(12))
  return new Uint8Array(plain)
}

function extractShareCode(value) {
  const compact = value.trim().replace(/\s+/g, '')
  const match = /TBS1\.[a-f0-9]{32}\.[A-Za-z0-9_-]+/i.exec(compact)
  return match ? match[0] : ''
}

async function createShareCode(data) {
  let bytes = new TextEncoder().encode(JSON.stringify(data))
  if (typeof CompressionStream === 'function' && typeof DecompressionStream === 'function') {
    try { bytes = await compressShareBytes(bytes) } catch {}
  }
  const secret = randomSecret()
  const packet = await encryptShareBytes(secret, bytes, shareCodePurpose)
  const code = shareCodePrefix + '.' + hex(secret) + '.' + base64UrlEncode(packet)
  if (code.length > shareCodeLimit) {
    throw Error('分享码约 ' + Math.ceil(code.length / 1024) + ' KB，超过单次复制上限。请改用「普通链接」或离线文件。')
  }
  return code
}

async function decodeShareCode(value) {
  const code = extractShareCode(value)
  if (!code) throw Error('没有识别到 Taube 分享码。')
  if (code.length > shareCodeLimit) throw Error('分享码过长，无法读取。')
  const parts = code.split('.')
  if (parts.length !== 3) throw Error('分享码格式有误。')
  const secret = Uint8Array.from(parts[1].match(/../g), pair => parseInt(pair, 16))
  let packet
  try { packet = base64UrlDecode(parts[2]) } catch { throw Error('分享码格式有误。') }
  let plain
  try { plain = await decryptShareBytes(secret, packet, shareCodePurpose) } catch {
    throw Error('分享码不完整或已损坏。请确认复制了完整内容；如果是聊天软件截断了消息，请让发送方改用「普通链接」或离线文件。')
  }
  let raw = plain
  if (plain.length >= 2 && plain[0] === 0x1f && plain[1] === 0x8b) {
    if (typeof DecompressionStream !== 'function') throw Error('这份分享码需要更新版本的 Obsidian 才能解压。')
    try { raw = await decompressShareBytes(plain) } catch (error) {
      if (error.message === '分享码解压后的内容过大。') throw error
      throw Error('分享码解压失败，请更新 Obsidian 后重试。')
    }
  }
  let parsed
  try { parsed = JSON.parse(new TextDecoder().decode(raw)) } catch { throw Error('分享码内容无法解析。') }
  try { return validate(parsed) } catch { throw Error('分享码内容格式不正确。') }
}

async function inputOrClipboard(field) {
  const typed = field.value.trim()
  if (typed) return typed
  let text = ''
  try { text = (await navigator.clipboard.readText()).trim() } catch {
    throw Error('无法读取剪贴板，请先把分享码粘贴到输入框。')
  }
  if (!text) throw Error('剪贴板里没有内容，请先把分享码粘贴到输入框。')
  field.value = text
  return text
}

async function importSharedText(plugin, value) {
  const text = value.trim()
  if (!text) throw Error('请先粘贴分享码或加密链接。')
  if (text.startsWith(oncePrefix) || /^[a-f0-9]{64}$/.test(text)) {
    if (!supportsLocalTickets()) throw Error('旧版一次性密钥仅支持本机桌面端。')
    redeemDialog(plugin, text)
    return
  }
  taube(plugin.app)
  if (extractShareCode(text)) {
    const data = await decodeShareCode(text)
    await restore(plugin.app, data)
    return
  }
  if (text.startsWith(landing) || text.startsWith(protocol)) {
    const downloaded = await download(text)
    plugin.preview(downloaded)
    return
  }
  const keyText = text.replace(/[\s-]/g, '').replace(/^TB/i, '')
  if (/^[a-f0-9]{32}$/i.test(keyText)) {
    throw Error('这是离线密钥，不是分享码。请在「接收笔记」窗口里用「使用密钥」或「选择文件」导入对应的密钥版分享包。')
  }
  throw Error('没有识别到 Taube 分享码或加密链接。请确认复制了完整内容。')
}

async function copyShareText(app, code) {
  const text = shareCodeGuide + code
  const kb = Math.max(1, Math.ceil(code.length / 1024))
  const large = code.length > shareCodeWarn
  try {
    await navigator.clipboard.writeText(text)
    new Notice('分享码已复制（约 ' + kb + ' KB）' + (large
      ? '。内容较长，聊天软件可能截断；粘贴不完整时请改用加密链接或离线文件。' : ''), large ? 12000 : 6000)
    return
  } catch {}
  const dialog = new Modal(app)
  dialog.setTitle('分享码已生成')
  dialog.contentEl.createEl('p', { text: '无法自动写入剪贴板。请全选下面的内容手动复制，整段发给对方。' })
  const field = dialog.contentEl.createEl('textarea')
  field.readOnly = true
  field.value = text
  field.rows = 6
  field.style.width = '100%'
  const status = dialog.contentEl.createEl('p')
  new Setting(dialog.contentEl).addButton(b => b.setButtonText('复制').setCta().onClick(async () => {
    try {
      await navigator.clipboard.writeText(text)
      status.setText('已复制，可以关闭此窗口。')
    } catch {
      field.select()
      status.setText('自动复制失败，请按 Ctrl+C 手动复制。')
    }
  })).addButton(b => b.setButtonText('关闭').onClick(() => dialog.close()))
  dialog.open()
}

async function copyNoteShareCode(app, file, body) {
  const data = validate(await buildPackage(app, file, body))
  const code = await createShareCode(data)
  await copyShareText(app, code)
}

class FileReady extends Modal {
  constructor(app, path, text) {
    super(app)
    this.setTitle('发给同学')
    const box = this.contentEl
    const name = path.split('/').pop()
    box.createEl('strong', { text: name })
    const full = app.vault.adapter.getFullPath?.(path)
    const file = new File([text], name, { type: 'application/octet-stream' })
    if (navigator.canShare?.({ files: [file] })) {
      new Setting(box).addButton(b => b.setCta().setButtonText('系统分享').onClick(() =>
        run(() => navigator.share({ files: [file] }))))
    }
    if (full && window.require) {
      new Setting(box).setName('微信或 QQ').setDesc('打开文件夹后，把选中的文件拖到聊天窗口发送。')
        .addButton(b => b.setCta().setButtonText('定位文件').onClick(() =>
          window.require('electron').shell.showItemInFolder(full)))
    }
    box.createEl('p', { text: path })
    const help = '请先下载附件。在 Obsidian 启用 Taube Markdown Tool 和 Taube 笔记分享，点击左侧打开的箱子图标，选择「接收文件」，选中附件后点击「导入并阅读」。安装说明：https://github.com/w3330442790-sys/taube-share'
    new Setting(box).setName('对方怎么接收').setDesc(help).addButton(b =>
      b.setButtonText('复制接收说明').onClick(() => run(async () => {
        await navigator.clipboard.writeText(help)
        b.setButtonText('已复制')
      })))
  }
}

// Local prototype: all desktop vaults of this OS user share one SQLite ledger.
// Only the issuing vault lists a batch. No HTTP port or remote service is used.
const oncePrefix = protocol + 'once-'
const minute = 60000

function supportsLocalTickets() {
  try {
    return typeof window.require?.('node:sqlite')?.DatabaseSync === 'function'
  } catch {
    return false
  }
}

function onceCode(input) {
  const raw = input.trim()
  const token = raw.startsWith(oncePrefix) ? raw.slice(oncePrefix.length) : raw
  if (!/^[a-f0-9]{64}$/.test(token)) throw Error('请粘贴完整的一次性链接或 64 位密钥。')
  return token
}

class LocalShares {
  constructor(app) {
    if (!window.require || !app.vault.adapter.getBasePath) throw Error('一次性分享仅支持本机桌面端。')
    const fs = window.require('node:fs')
    const path = window.require('node:path')
    const os = window.require('node:os')
    this.crypto = window.require('node:crypto')
    const folder = path.join(process.env.LOCALAPPDATA || os.homedir(), 'TaubeShareLocal')
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
    this.owner = this.hash(app.vault.adapter.getBasePath())
    const { DatabaseSync } = window.require('node:sqlite')
    this.db = new DatabaseSync(path.join(folder, 'shares.sqlite'))
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      PRAGMA foreign_keys=ON;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS packages(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL,
        created INTEGER NOT NULL, packet BLOB
      );
      CREATE TABLE IF NOT EXISTS tickets(
        id TEXT PRIMARY KEY, batch TEXT NOT NULL REFERENCES packages(id),
        label TEXT NOT NULL, token TEXT, wrapped BLOB, expires INTEGER NOT NULL,
        revoked INTEGER, claimed INTEGER, nickname TEXT, saved INTEGER
      );
      CREATE INDEX IF NOT EXISTS batch_tickets ON tickets(batch);
    `)
  }

  hash(value) {
    return this.crypto.createHash('sha256').update(value).digest('hex')
  }

  transaction(action) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = action()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  seal(value, key) {
    const iv = this.crypto.randomBytes(12)
    const cipher = this.crypto.createCipheriv('aes-256-gcm', key, iv)
    const body = Buffer.concat([cipher.update(value), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), body])
  }

  unseal(packet, key) {
    const cipher = this.crypto.createDecipheriv('aes-256-gcm', key, packet.subarray(0, 12))
    cipher.setAuthTag(packet.subarray(12, 28))
    return Buffer.concat([cipher.update(packet.subarray(28)), cipher.final()])
  }

  issue(data, labels, expires) {
    const names = labels.split(/[\n,，、]/).map(s => s.trim()).filter(Boolean)
    if (!names.length || names.length > 100 || names.some(name => name.length > 60)) {
      throw Error('请输入 1 到 100 位收件人，每个备注最多 60 字。')
    }
    if (new Set(names).size !== names.length) throw Error('收件人备注重复，请加上区分信息。')
    if (!Number.isSafeInteger(expires) || expires <= Date.now()) throw Error('请选择未来的截止时间。')
    const id = this.crypto.randomUUID()
    const key = this.crypto.randomBytes(32)
    const packet = this.seal(JSON.stringify(data), key)
    return this.transaction(() => {
      this.db.prepare('INSERT INTO packages VALUES(?,?,?,?,?)').run(id, this.owner, data.title, Date.now(), packet)
      const add = this.db.prepare('INSERT INTO tickets(id,batch,label,token,wrapped,expires) VALUES(?,?,?,?,?,?)')
      for (const name of names) {
        const secret = this.crypto.randomBytes(32)
        const token = secret.toString('hex')
        add.run(this.hash(token), id, name, token, this.seal(key, secret), expires)
      }
      return id
    })
  }

  list() {
    return this.db.prepare(`SELECT p.title,p.created,t.id,t.batch,t.label,t.token,t.expires,
      t.revoked,t.claimed,t.nickname,t.saved FROM packages p JOIN tickets t ON t.batch=p.id
      WHERE p.owner=? ORDER BY p.created DESC,p.id,t.rowid`).all(this.owner)
  }

  available(token) {
    const row = this.db.prepare(`SELECT t.id,p.title,t.expires,t.revoked,t.claimed
      FROM tickets t JOIN packages p ON p.id=t.batch WHERE t.id=?`).get(this.hash(token))
    if (!row) throw Error('这台电脑上未找到该密钥。请使用生成密钥的电脑和系统账号。')
    if (row.revoked) throw Error('该密钥已撤销。')
    if (row.claimed) throw Error('该密钥已使用，每个密钥只能领取一次。')
    if (row.expires <= Date.now()) throw Error('密钥已过期，请联系发送者调整有效期。')
    return row
  }

  claim(token, nickname) {
    const name = nickname.trim()
    if (!name || name.length > 40) throw Error('请填写 1 到 40 字的接收昵称。')
    return this.transaction(() => {
      const { id } = this.available(token)
      const row = this.db.prepare(`SELECT t.wrapped,p.packet FROM tickets t
        JOIN packages p ON p.id=t.batch WHERE t.id=?`).get(id)
      const key = this.unseal(row.wrapped, Buffer.from(token, 'hex'))
      const data = validate(JSON.parse(this.unseal(row.packet, key).toString('utf8')))
      const now = Date.now()
      const result = this.db.prepare(`UPDATE tickets SET claimed=?,nickname=?,token=NULL,wrapped=NULL
        WHERE id=? AND claimed IS NULL AND revoked IS NULL AND expires>?`).run(now, name, id, now)
      if (!result.changes) throw Error('密钥已失效。')
      return { id, data }
    })
  }

  clearUnused(id) {
    this.db.prepare(`UPDATE packages SET packet=NULL WHERE id=(SELECT batch FROM tickets WHERE id=?)
      AND NOT EXISTS (SELECT 1 FROM tickets WHERE batch=packages.id AND token IS NOT NULL)`).run(id)
  }

  saved(id) {
    this.transaction(() => {
      this.db.prepare('UPDATE tickets SET saved=? WHERE id=? AND claimed IS NOT NULL AND saved IS NULL').run(Date.now(), id)
      this.clearUnused(id)
    })
  }

  change(id, expires) {
    if (expires !== null && (!Number.isSafeInteger(expires) || expires <= Date.now())) {
      throw Error('请选择未来的截止时间。')
    }
    this.transaction(() => {
      const update = expires === null ? 'revoked=?,token=NULL,wrapped=NULL' : 'expires=?'
      const row = this.db.prepare(`UPDATE tickets SET ${update} WHERE id=? AND claimed IS NULL
        AND revoked IS NULL AND batch IN (SELECT id FROM packages WHERE owner=?)`).run(expires ?? Date.now(), id, this.owner)
      if (!row.changes) throw Error('密钥状态已变更，请刷新列表。')
      if (expires === null) this.clearUnused(id)
    })
  }
}

function localDate(ms) {
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}

function expiryInput(box, value) {
  const input = box.createEl('input', { type: 'datetime-local' })
  input.value = new Date(value - new Date(value).getTimezoneOffset() * minute).toISOString().slice(0, 16)
  input.setAttribute('aria-label', '到期时间')
  return () => new Date(input.value).getTime()
}

function ticketState(row) {
  if (row.saved) return '已保存'
  if (row.claimed) return '已领取，待保存'
  if (row.revoked) return '已撤销'
  return row.expires <= Date.now() ? '已过期' : '未领取'
}

function manageTickets(plugin, box, batch = null) {
  const store = plugin.localShares()
  let query = ''
  let state = ''
  const controls = new Setting(box).setName('一次性分享记录（本机）')
    .addButton(b => b.setButtonText('刷新').onClick(() => render()))
  if (!batch) {
    const filter = new Setting(box).setName('筛选')
    filter.addSearch(s => s.setPlaceholder('笔记、备注或昵称').onChange(value => {
      query = value.trim().toLowerCase()
      render()
    }))
    filter.addDropdown(d => {
      d.addOption('', '全部状态')
      for (const label of ['未领取', '已领取，待保存', '已保存', '已过期', '已撤销']) d.addOption(label, label)
      d.onChange(value => { state = value; render() })
    })
  }
  const list = box.createDiv()
  function render() {
    list.empty()
    const all = store.list().filter(r => !batch || r.batch === batch)
    controls.setDesc('共 ' + all.length + ' 个密钥，已领取 ' + all.filter(r => r.claimed).length +
      ' 个，已保存 ' + all.filter(r => r.saved).length + ' 个。昵称由对方填写。')
    const rows = all.filter(r => (!state || ticketState(r) === state) &&
      [r.title, r.label, r.nickname].some(s => s?.toLowerCase().includes(query)))
    if (!rows.length) list.createEl('p', { text: all.length ? '没有匹配的记录。' : '打开笔记，在分享窗口选择「生成一次性密钥」。' })
    let group
    for (const row of rows) {
      if (group !== row.batch) {
        group = row.batch
        list.createEl('h4', { text: row.title + ' · ' + localDate(row.created) })
      }
      const setting = new Setting(list).setName(row.label + ' · ' + ticketState(row))
      const desc = setting.descEl
      desc.createDiv({ text: '到期 ' + localDate(row.expires) })
      if (row.claimed) desc.createDiv({ text: '昵称 ' + row.nickname + ' · 领取 ' + localDate(row.claimed) })
      if (row.saved) desc.createDiv({ text: '保存 ' + localDate(row.saved) })
      if (row.revoked) desc.createDiv({ text: '撤销 ' + localDate(row.revoked) })
      if (!row.token) continue
      if (row.expires > Date.now()) {
        const copy = async link => {
          store.available(row.token)
          await navigator.clipboard.writeText((link ? oncePrefix : '') + row.token)
          new Notice('已复制 ' + row.label + ' 的' + (link ? '专属链接' : '一次性密钥'))
        }
        setting.addButton(b => b.setButtonText('复制链接').setCta().onClick(() => run(() => copy(true))))
        setting.addButton(b => b.setButtonText('复制密钥').onClick(() => run(() => copy(false))))
      }
      setting.addButton(b => b.setButtonText('管理').onClick(() => {
        const edit = new Modal(plugin.app)
        edit.setTitle('管理密钥 · ' + row.label)
        const readDate = expiryInput(edit.contentEl, Math.max(row.expires, Date.now() + 60 * minute))
        function apply(value) {
          store.change(row.id, value)
          edit.close()
          render()
        }
        new Setting(edit.contentEl).setName('本机时间').addButton(btn =>
          btn.setButtonText('保存有效期').setCta().onClick(() => run(() => apply(readDate()))))
        new Setting(edit.contentEl).setName('永久撤销').setDesc('撤销后，此链接和密钥都无法再使用。')
          .addButton(btn => btn.setButtonText('确认撤销').setWarning().onClick(() => run(() => apply(null))))
        edit.open()
      }))
    }
  }
  render()
}

const offlineFormat = 'taube-offline/1'
const historyKey = 'taube-share-offline-v1'
const pendingKeys = new Set()

function historyFor(app) {
  return app.loadLocalStorage(historyKey) || { issued: [], uses: [] }
}

function randomSecret() {
  return crypto.getRandomValues(new Uint8Array(16))
}

function readSecret(value) {
  const key = value.trim().replace(/^TB-/i, '').replace(/[\s-]/g, '')
  if (!/^[a-f0-9]{32}$/i.test(key)) throw Error('请粘贴完整的 TB 密钥。')
  return Uint8Array.from(key.match(/../g), pair => parseInt(pair, 16))
}

async function keyId(bytes) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
}

async function encryptOffline(bytes, text, purpose) {
  const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const encoder = new TextEncoder()
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(purpose) },
    key, encoder.encode(text))
  const result = new Uint8Array(12 + cipher.byteLength)
  result.set(iv)
  result.set(new Uint8Array(cipher), 12)
  return arrayBufferToBase64(result.buffer)
}

async function decryptOffline(bytes, encoded, purpose) {
  const packet = base64ToArrayBuffer(encoded)
  const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['decrypt'])
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: packet.slice(0, 12),
      additionalData: new TextEncoder().encode(purpose) }, key, packet.slice(12))
    return JSON.parse(new TextDecoder().decode(plain))
  } catch {
    throw Error('密钥不匹配或文件损坏。')
  }
}

async function createOffline(app, data, labels, once, expires) {
  const names = labels.split(/[\n,，、]/).map(s => s.trim()).filter(Boolean)
  if (!names.length) names.push('通用密钥')
  if (names.length > 100 || new Set(names).size !== names.length || names.some(n => n.length > 60)) {
    throw Error('每次最多生成 100 个密钥，备注应互不重复且不超过 60 字。')
  }
  if (expires !== null && (!Number.isSafeInteger(expires) || expires <= Date.now())) throw Error('请选择未来的到期时间。')
  const contentKey = crypto.getRandomValues(new Uint8Array(32))
  const packet = { format: offlineFormat, keys: {}, body: await encryptOffline(contentKey, JSON.stringify(data), 'note') }
  const issued = []
  const created = Date.now()
  for (const label of names) {
    const secret = randomSecret()
    const id = await keyId(secret)
    const access = { key: arrayBufferToBase64(contentKey.buffer), once, expires }
    packet.keys[id] = await encryptOffline(secret, JSON.stringify(access), 'access')
    issued.push({ id, label, key: 'TB-' + hex(secret), created, title: data.title, once, expires })
  }
  await prepareFolder(app.vault, outbox)
  const path = await unused(app.vault, outbox + '/' + titleFor(data.title) + '-密钥版', '.taubeshare')
  const file = await app.vault.create(path, JSON.stringify(packet))
  try {
    const history = historyFor(app)
    history.issued.unshift(...issued.map(r => ({ ...r, path })))
    app.saveLocalStorage(historyKey, history)
  } catch (error) {
    await app.vault.delete(file)
    throw error
  }
  return path
}

async function unlockOffline(packet, value) {
  const secret = readSecret(value)
  const id = await keyId(secret)
  if (!packet.keys?.[id]) throw Error('密钥与这份分享包不匹配。')
  const access = await decryptOffline(secret, packet.keys[id], 'access')
  if (access.expires && Date.now() >= access.expires) throw Error('密钥已过期。')
  const data = validate(await decryptOffline(base64ToArrayBuffer(access.key), packet.body, 'note'))
  return { data, secret, id, once: access.once, expires: access.expires }
}

async function useOffline(app, packet, value, nickname) {
  const { data, secret, id, once, expires } = await unlockOffline(packet, value)
  if (pendingKeys.has(id)) throw Error('正在导入，请稍候。')
  pendingKeys.add(id)
  try {
    if (once && historyFor(app).uses.some(e => e.id === id && e.local)) throw Error('该密钥在本库已使用。')
    if (expires && Date.now() >= expires) throw Error('密钥已过期。')
    const event = { id, uid: hex(randomSecret()), nickname: nickname.trim().slice(0, 40) || '匿名', time: Date.now() }
    const proof = await encryptOffline(secret, JSON.stringify(event), 'receipt')
    const receipt = 'TBR1.' + id + '.' + proof
    await restore(app, data)
    const history = historyFor(app)
    history.uses.unshift({ ...event, receipt, title: data.title, local: true })
    app.saveLocalStorage(historyKey, history)
    return receipt
  } finally {
    pendingKeys.delete(id)
  }
}

async function recordReceipt(app, input) {
  const receipt = input.trim()
  const [prefix, id, proof, extra] = receipt.split('.')
  const issued = historyFor(app).issued.find(r => r.id === id)
  if (prefix !== 'TBR1' || !issued || !proof || extra !== undefined) throw Error('请粘贴本库签发密钥对应的完整回执。')
  const event = await decryptOffline(readSecret(issued.key), proof, 'receipt')
  if (event.id !== id || !/^[0-9a-f]{32}$/.test(event.uid) || typeof event.nickname !== 'string' ||
      !Number.isSafeInteger(event.time)) throw Error('回执格式错误。')
  const history = historyFor(app)
  if (history.uses.some(r => r.id === id && r.uid === event.uid)) return false
  history.uses.unshift({ id, uid: event.uid, nickname: event.nickname.slice(0, 40), time: event.time, local: false })
  app.saveLocalStorage(historyKey, history)
  return true
}

function copyOffline(button, value, label) {
  button.setButtonText(label).onClick(() => run(async () => {
    await navigator.clipboard.writeText(value)
    new Notice(label.replace('复制', '已复制'))
  }))
}

function offlineHistory(app, box, onlyPath) {
  box.empty()
  const history = historyFor(app)
  const issued = history.issued.filter(r => !onlyPath || r.path === onlyPath)
  if (!onlyPath) {
    box.createEl('h3', { text: '离线密钥 · 使用次数' })
    box.createEl('p', { text: '每次成功导入计一次。其他设备的次数需要手动录入回执，重复回执只计一次。记录保存在本设备的当前库。' })
    const field = box.createEl('textarea')
    field.placeholder = '粘贴对方发来的 TBR1 回执'
    field.style.width = '100%'
    new Setting(box).addButton(b => b.setButtonText('录入回执').onClick(() => run(async () => {
      const added = await recordReceipt(app, field.value)
      new Notice(added ? '已记录 1 次使用' : '这份回执已统计')
      offlineHistory(app, box)
    }))).addButton(b => b.setButtonText('刷新').onClick(() => offlineHistory(app, box)))
  }
  const groups = new Map()
  for (const row of issued) {
    if (!groups.has(row.path)) groups.set(row.path, [])
    groups.get(row.path).push(row)
  }
  for (const [path, rows] of groups) {
    const file = new Setting(box).setName(rows[0].title).setDesc(path)
    if (window.require && app.vault.adapter.getFullPath) {
      file.addButton(b => b.setButtonText('定位文件').onClick(() =>
        window.require('electron').shell.showItemInFolder(app.vault.adapter.getFullPath(path))))
    }
    for (const row of rows) {
      const uses = history.uses.filter(r => r.id === row.id)
      const local = uses.filter(r => r.local).length
      const limit = row.once ? '本设备每库限一次' : '可重复使用'
      const expiry = row.expires ? '到期 ' + localDate(row.expires) : '长期有效'
      const item = new Setting(box).setName(row.label + ' · 已记录 ' + uses.length + ' 次')
        .setDesc(limit + ' · ' + expiry + ' · 本库 ' + local + ' 次，外部回执 ' + (uses.length - local) + ' 次')
      item.addButton(b => copyOffline(b, row.key, '复制密钥'))
      if (uses.length) {
        const details = box.createEl('details')
        details.createEl('summary', { text: '使用明细' })
        for (const entry of uses) details.createDiv({ text: localDate(entry.time) + ' · ' + entry.nickname + (entry.local ? '（本库）' : '（回执）') })
      }
    }
  }
  if (!onlyPath) {
    const local = history.uses.filter(r => r.local)
    if (local.length) box.createEl('h4', { text: '本库已保存 · ' + local.length + ' 次' })
    const byKey = new Map()
    for (const entry of local) {
      if (!byKey.has(entry.id)) byKey.set(entry.id, [])
      byKey.get(entry.id).push(entry)
    }
    for (const entries of byKey.values()) {
      const details = box.createEl('details')
      details.createEl('summary', { text: entries[0].title + ' · 已使用 ' + entries.length + ' 次 · ' + entries[0].id.slice(0, 8) })
      for (const entry of entries) {
        new Setting(details).setName(localDate(entry.time) + ' · ' + entry.nickname)
          .addButton(b => copyOffline(b, entry.receipt, '复制回执'))
      }
    }
    if (!local.length && !issued.length) box.createEl('p', { text: '打开笔记，选择「分享笔记与批注 → 生成离线密钥」。' })
  }
}

function offlineIssue(app, data) {
  const dialog = new Modal(app)
  dialog.setTitle('离线密钥 · ' + data.title)
  const box = dialog.contentEl
  const names = box.createEl('textarea')
  names.placeholder = '每行一位收件人，留空生成一个通用密钥'
  names.style.width = '100%'
  names.rows = 3
  let once = false
  new Setting(box).setName('本设备每库限用一次').setDesc('关闭后可重复导入，每次成功保存都会计数。')
    .addToggle(toggle => toggle.setValue(false).onChange(v => { once = v }))
  const date = new Setting(box).setName('到期时间').setDesc('留空长期有效。离线发出后无法远程更改。')
  const field = date.controlEl.createEl('input', { type: 'datetime-local' })
  new Setting(box).addButton(b => b.setCta().setButtonText('生成加密文件和密钥').onClick(async () => {
    b.setDisabled(true)
    await run(async () => {
      const path = await createOffline(app, data, names.value, once, field.value ? new Date(field.value).getTime() : null)
      dialog.setTitle('把同一份文件和各自的密钥发给对方')
      box.empty()
      box.createEl('p', { text: '对方在「接收笔记」选择文件，输入密钥即可保存。密钥和次数可在插件设置中查看。' })
      offlineHistory(app, box.createDiv(), path)
    })
    b.setDisabled(false)
  }))
  dialog.open()
}

function offlineReceive(app, packet, value = '') {
  const dialog = new Modal(app)
  dialog.setTitle('输入离线密钥')
  const box = dialog.contentEl
  const key = box.createEl('input', { type: 'text' })
  key.placeholder = '粘贴 TB- 开头的密钥'
  key.style.width = '100%'
  key.value = value
  const nickname = box.createEl('input', { type: 'text' })
  nickname.placeholder = '回执昵称（可选）'
  nickname.maxLength = 40
  box.createEl('p', { text: '保存成功后自动记录本库次数。可手动复制回执给发送人。' })
  new Setting(box).addButton(b => b.setCta().setButtonText('解锁并保存').onClick(async () => {
    b.setDisabled(true)
    await run(async () => {
      const receipt = await useOffline(app, packet, key.value, nickname.value)
      const id = receipt.split('.')[1]
      const count = historyFor(app).uses.filter(row => row.local && row.id === id).length
      dialog.setTitle('已保存 · 此密钥在本库已使用 ' + count + ' 次')
      box.empty()
      new Setting(box).setName('需要发送人统计时，将回执发给对方。')
        .addButton(btn => copyOffline(btn, receipt, '复制回执'))
        .addButton(btn => btn.setButtonText('完成').onClick(() => dialog.close()))
    })
    b.setDisabled(false)
  }))
  dialog.open()
}

function clipboardReceiver(plugin, box) {
  box.createEl('h3', { text: '一键接收' })
  box.createEl('p', { text: '对方点「复制分享码」后，把整段内容粘贴到下面并点「粘贴并导入」，即可导入正文、图片和批注。分享码直接导入，加密链接会先显示预览。分享码包含解密密钥，不统计次数，只接收可信来源。' })
  const field = box.createEl('textarea')
  field.placeholder = '粘贴 Taube 分享码或加密链接'
  field.style.width = '100%'
  field.rows = 3
  new Setting(box)
    .addButton(b => b.setButtonText('粘贴并导入').setCta().onClick(() => run(async () => {
      const text = await inputOrClipboard(field)
      await importSharedText(plugin, text)
      field.value = ''
      try { plugin.app.setting?.close?.() } catch {}
    })))
    .addButton(b => b.setButtonText('打开完整接收窗口').onClick(() => {
      try { plugin.app.setting?.close?.() } catch {}
      plugin.receive()
    }))
  box.createEl('p', { text: '离线密钥文件、TB- 密钥和旧版一次性密钥请在完整接收窗口中使用。' })
}

class ShareSettings extends PluginSettingTab {
  constructor(plugin) {
    super(plugin.app, plugin)
    this.plugin = plugin
  }

  display() {
    this.containerEl.empty()
    clipboardReceiver(this.plugin, this.containerEl.createDiv())
    offlineHistory(this.plugin.app, this.containerEl.createDiv())
    if (supportsLocalTickets() && this.plugin.localShares().list().length) manageTickets(this.plugin, this.containerEl.createDiv())
  }
}

function issueDialog(plugin, data) {
  const box = new Modal(plugin.app)
  box.setTitle('一次性分享 · ' + data.title)
  const body = box.contentEl
  body.createEl('p', { text: '仅限本机测试。每位收件人生成一条专属链接和对应密钥，两者共用一次领取机会。' })
  const names = body.createEl('textarea')
  names.placeholder = '填写收件人备注，每行一人，例如小王、小李'
  names.rows = 4
  names.style.width = '100%'
  body.createEl('p', { text: '到期时间（本机时间）' })
  const expiry = expiryInput(body, Date.now() + 1440 * minute)
  new Setting(body).addButton(b => b.setCta().setButtonText('为每人生成密钥').onClick(() => run(() => {
    const id = plugin.localShares().issue(data, names.value, expiry())
    body.empty()
    box.setTitle('专属链接与密钥')
    body.createEl('p', { text: '链接仅能在本机使用。之后可从「设置 → Taube 笔记分享」查看领取和保存记录。' })
    manageTickets(plugin, body, id)
  })))
  box.open()
}

function redeemDialog(plugin, value) {
  const token = onceCode(value)
  const store = plugin.localShares()
  const info = store.available(token)
  const box = new Modal(plugin.app)
  box.setTitle('领取并保存 · ' + info.title)
  const body = box.contentEl
  body.createEl('p', { text: '有效至 ' + localDate(info.expires) + '。确认后密钥立即核销，发送者将看到你填写的昵称、领取时间及保存结果。' })
  const name = body.createEl('input', { type: 'text' })
  name.placeholder = '填写接收昵称'
  name.maxLength = 40
  const message = body.createEl('p')
  let claim
  let written = false
  new Setting(body).addButton(b => b.setCta().setButtonText('确认领取并保存').onClick(async () => {
    b.setDisabled(true)
    try {
      taube(plugin.app)
      if (!claim) claim = store.claim(token, name.value)
      name.disabled = true
      if (!written) {
        await restore(plugin.app, claim.data)
        written = true
      }
      store.saved(claim.id)
      box.close()
    } catch (error) {
      message.setText(error.message + (claim ? ' 请保留此窗口并重试。' : ''))
      if (claim) b.setButtonText(written ? '重试保存回执' : '重试写入笔记')
      b.setDisabled(false)
    }
  }))
  box.open()
}

// Build a standalone document from Obsidian's rendered Markdown. Copy only
// reading elements, never plugin controls, local file URLs or executable markup.
async function readingFragment(app, component, source, filePath, images) {
  const raw = document.createElement('div')
  const slots = []
  const markdown = source.replace(referencesPattern(), (all, wiki, angle, plain) => {
    const ref = wiki || angle || plain
    const index = slots.push({ ref, image: images.get(ref) }) - 1
    return '◈TAUBE' + index + '◈'
  })
  await MarkdownRenderer.render(app, markdown, raw, filePath, component)
  const result = document.createElement('div')
  const allowed = new Set('p br strong b em i s del u sup sub code pre hr ol ul li table thead tbody th tr td blockquote h1 h2 h3 h4 h5 h6 a mark div span details summary kbd'.split(' '))
  function copy(node, parent) {
    if (node.nodeType === 3) {
      for (const chunk of node.data.split(/(◈TAUBE\d+◈)/g)) {
        const slot = /^◈TAUBE(\d+)◈$/.exec(chunk)
        const item = slot && slots[Number(slot[1])]
        if (!item) parent.append(chunk)
        else if (item.image) {
          const img = document.createElement('img')
          img.src = 'data:image/' + item.image.ext.toLowerCase().replace(/^jpg$/, 'jpeg') + ';base64,' + item.image.data
          img.alt = '笔记插图'
          parent.append(img)
        } else parent.append('〔未嵌入附件〕')
      }
      return
    }
    if (node.nodeType !== 1 || node.matches('script,style,iframe,object,button,svg,.heading-collapse-indicator,.copy-code-button,.collapse-indicator')) return
    if (node.matches('input[type=checkbox]')) parent.append(node.checked ? '☑ ' : '☐ ')
    const tag = node.localName
    const out = allowed.has(tag) ? document.createElement(tag) : parent
    if (tag === 'a') {
      const href = node.getAttribute('data-href') || node.getAttribute('href') || ''
      if (href.startsWith('#')) out.dataset.jump = href.slice(1)
      else if (/^https?:\/\//i.test(href)) {
        out.href = href
        out.target = '_blank'
        out.rel = 'noopener noreferrer'
      }
    }
    if (node.classList.contains('callout')) out.className = 'callout'
    if (node.classList.contains('callout-title')) out.className = 'callout-title'
    if (out !== parent) parent.append(out)
    for (const child of node.childNodes) copy(child, out)
  }
  for (const child of raw.childNodes) copy(child, result)
  return result
}

function readingText(text) {
  return text.replace(/[\s*#>_=~`|\[\]!+-]/g, '')
}

function readingPosition(text, row) {
  const original = locate(text, row)
  if (original >= 0 || !row.selectedText) return original
  // Recover a moved excerpt only if nearby text strongly distinguishes it.
  const compact = s => readingText(s.normalize('NFKC'))
  const matches = []
  for (let i = text.indexOf(row.selectedText); i >= 0; i = text.indexOf(row.selectedText, i + 1)) {
    const end = i + row.selectedText.length
    const sides = [
      [compact(row.contextBefore), compact(text.slice(Math.max(0, i - 80), i))],
      [compact(row.contextAfter), compact(text.slice(end, end + 80))]
    ]
    let score = 0
    for (const [old, current] of sides) {
      for (let j = 0; j + 4 <= old.length; j++) {
        if (current.includes(old.slice(j, j + 4))) score++
      }
    }
    matches.push({ i, score })
  }
  matches.sort((a, b) => b.score - a.score)
  return matches[0]?.score >= 8 && matches[0].score - (matches[1]?.score || 0) >= 6 ? matches[0].i : -1
}

function tagExcerpts(article, source, rows) {
  const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT)
  const positions = []
  let flat = ''
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    for (let offset = 0; offset < node.length; offset++) {
      const char = readingText(node.data[offset])
      if (!char) continue
      flat += char
      positions.push({ node, offset })
    }
  }
  const segments = new Map()
  for (const [id, row] of rows.entries()) {
    const needle = readingText(row.selectedText)
    if (!needle || row.pos < 0) continue
    const before = readingText(source.slice(Math.max(0, row.pos - 150), row.pos))
    const after = readingText(source.slice(row.pos + row.selectedText.length, row.pos + row.selectedText.length + 150))
    let best = -1
    let score = -1
    for (let pos = flat.indexOf(needle); pos !== -1; pos = flat.indexOf(needle, pos + 1)) {
      let left = 0
      let right = 0
      while (left < before.length && flat[pos - left - 1] === before.at(-1 - left)) left++
      while (right < after.length && flat[pos + needle.length + right] === after[right]) right++
      if (left + right > score) {
        score = left + right
        best = pos
      } else if (left + right === score) best = -1
    }
    if (best < 0) continue
    row.found = true
    for (let i = best; i < best + needle.length;) {
      const { node, offset } = positions[i]
      while (i + 1 < best + needle.length && positions[i + 1].node === node) i++
      if (!segments.has(node)) segments.set(node, [])
      segments.get(node).push({ from: offset, to: positions[i++].offset + 1, id })
    }
  }
  for (const [node, ranges] of segments) {
    const cuts = [...new Set([0, node.length, ...ranges.flatMap(r => [r.from, r.to])])].sort((a,b) => a-b)
    const fragment = document.createDocumentFragment()
    for (let i = 1; i < cuts.length; i++) {
      const start = cuts[i-1]
      let child = document.createTextNode(node.data.slice(start, cuts[i]))
      for (const range of ranges.filter(r => r.from <= start && r.to > start)) {
        const row = rows[range.id]
        const mark = document.createElement('span')
        mark.dataset.row = range.id
        mark.className = 'excerpt ' + row.markType
        mark.style.setProperty('--ink', row.tint)
        mark.append(child)
        child = mark
      }
      fragment.append(child)
    }
    node.replaceWith(fragment)
  }
}

async function makeReader(app, data, path) {
  const images = new Map()
  for (const img of data.images) for (const ref of img.refs) images.set(ref, img)
  const component = new Component()
  component.load()
  try {
    const body = data.body.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
    const article = await readingFragment(app, component, body, path, images)
    const rows = data.comments.map(c => ({
      ...c, pos: readingPosition(data.body, c),
      tint: /^#[0-9a-f]{6}$/i.test(c.color) ? c.color : '#9455a4'
    })).sort((a,b) => a.pos - b.pos)
    const headings = [...article.querySelectorAll('h1,h2,h3,h4,h5,h6')]
    const outline = document.createElement('div')
    for (const [index, heading] of headings.entries()) {
      heading.id = 'chapter-' + index
      const a = document.createElement('a')
      a.href = '#' + heading.id
      a.textContent = heading.textContent.trim()
      a.style.paddingLeft = Math.max(0, Number(heading.tagName[1]) - 2) * 12 + 10 + 'px'
      outline.append(a)
    }
    for (const link of article.querySelectorAll('[data-jump]')) {
      let name = link.dataset.jump
      try { name = decodeURIComponent(name) } catch {}
      // CJK radical forms can survive NFKC in headings copied from PDFs.
      const key = text => readingText(text.normalize('NFKC')).replaceAll('⻩', '黄')
      const candidates = headings.filter(h => key(h.textContent).startsWith(key(name)))
      const heading = candidates.find(h => key(h.textContent) === key(name)) ||
        (candidates.length === 1 ? candidates[0] : null)
      if (heading) link.href = '#' + heading.id
      delete link.dataset.jump
    }
    tagExcerpts(article, data.body, rows)
    const cards = document.createElement('div')
    for (const [index, row] of rows.entries()) {
      const card = document.createElement('section')
      card.dataset.card = index
      card.tabIndex = 0
      card.style.setProperty('--ink', row.tint)
      const excerpt = document.createElement('strong')
      excerpt.textContent = (row.found ? '' : '待定位 · ') + row.selectedText.replace(/\*\*|==|^#+\s*/g, '')
      card.append(excerpt)
      if (row.comment.trim()) card.append(await readingFragment(app, component, row.comment, path, images))
      else card.dataset.only = 'true'
      cards.append(card)
    }
    const title = document.createElement('div')
    title.textContent = data.title
    return { html: readerPage(title.innerHTML, article.innerHTML, outline.innerHTML, cards.innerHTML),
      missing: rows.filter(r => !r.found).length }
  } finally {
    component.unload()
  }
}

function startReader() {
  const find = selector => document.querySelector(selector)
  const all = selector => [...document.querySelectorAll(selector)]
  const cards = all('[data-card]')
  const mobile = () => matchMedia('(max-width: 800px)').matches
  const query = find('#query')
  const includeMarks = find('#marks')
  const sheet = find('aside')
  let visible = []
  let current
  function filter() {
    const term = query.value.trim().toLowerCase()
    visible = cards.filter(card => {
      card.hidden = (!includeMarks.checked && card.dataset.only) || !card.textContent.toLowerCase().includes(term)
      return !card.hidden
    })
    const index = visible.indexOf(current)
    find('#count').textContent = index < 0 ? visible.length + ' 条' : (index + 1) + ' / ' + visible.length
    find('#prev').disabled = find('#next').disabled = !visible.length
  }
  function select(card, fromText) {
    if (!card) return
    current = card
    all('.selected').forEach(el => el.classList.remove('selected'))
    if (fromText && card.hidden) {
      if (card.dataset.only) includeMarks.checked = true
      query.value = ''
    }
    filter()
    card.classList.add('selected')
    const marks = all('[data-row="' + card.dataset.card + '"]')
    for (const mark of marks) mark.classList.add('selected')
    if (marks.length && !fromText) {
      if (mobile()) sheet.classList.remove('opened')
      marks[0].scrollIntoView({ block: 'center' })
    }
    if (fromText) {
      document.body.classList.remove('wide')
      sheet.classList.add('opened')
    }
    card.scrollIntoView({ block: 'nearest' })
    find('#count').textContent = marks.length ? find('#count').textContent : '待定位'
  }
  query.oninput = includeMarks.onchange = filter
  includeMarks.checked = !cards.some(c => !c.dataset.only)
  for (const card of cards) {
    card.onclick = e => { if (!e.target.closest('a,img')) select(card, false) }
    card.onkeydown = e => { if (e.key === 'Enter') select(card, false) }
  }
  find('article').onclick = e => {
    const mark = e.target.closest('[data-row]')
    if (mark) {
      e.preventDefault()
      select(cards[Number(mark.dataset.row)], true)
    }
  }
  for (const step of [-1,1]) {
    find(step < 0 ? '#prev' : '#next').onclick = () => {
      const i = visible.indexOf(current)
      select(visible[(i < 0 ? (step > 0 ? 0 : visible.length - 1) : i + step + visible.length) % visible.length], false)
    }
  }
  const nav = find('nav')
  find('#toc').onclick = () => nav.hidden = !nav.hidden
  nav.onclick = () => nav.hidden = true
  find('#notes').onclick = () => {
    nav.hidden = true
    if (mobile()) sheet.classList.toggle('opened')
    else document.body.classList.toggle('wide')
  }
  find('#theme').onclick = () => document.body.classList.toggle('dark')
  const zoom = find('dialog')
  document.addEventListener('click', e => {
    if (!e.target.closest('nav,#toc')) nav.hidden = true
    if (e.target.matches('article img,aside img')) {
      zoom.querySelector('img').src = e.target.src
      zoom.showModal()
    }
  })
  zoom.onclick = () => zoom.close()
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      nav.hidden = true
      sheet.classList.remove('opened')
    }
  })
  filter()
}

function readerPage(title, article, outline, cards) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${title}</title>
<style>
*{box-sizing:border-box}
:root{font:15px/1.65 system-ui,"Microsoft YaHei",sans-serif;--bar:58px;--side:clamp(310px,27vw,430px)}
body{--bg:#fff;--panel:#f6f5f8;--line:#e3dfe7;--text:#28252e;--muted:#716a7b;--accent:#814897;--hover:#f2eafa;background:var(--bg);color:var(--text);margin:0}
body.dark{--bg:#212126;--panel:#29292f;--line:#41414a;--text:#ebe9ef;--muted:#b4aebe;--accent:#d1a5ec;--hover:#413350;color-scheme:dark}
header,aside,nav{position:fixed;background:var(--panel);z-index:2}
header,.tools{display:flex;align-items:center;gap:8px}
header{inset:0 0 auto;height:var(--bar);padding:0 18px;border-bottom:1px solid var(--line);z-index:4}
header b{flex:1;white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
button,input{font:inherit;color:inherit;border:1px solid var(--line);border-radius:7px;padding:5px 10px;background:var(--bg)}
button,section,label,.excerpt{cursor:pointer}
button:hover,section:hover,nav a:hover{background:var(--hover)}
button:disabled{opacity:.5}
a{color:var(--accent);text-underline-offset:3px}
nav{top:var(--bar);bottom:0;width:min(360px,90vw);overflow:auto;box-shadow:2px 8px 25px #0002;padding:12px;z-index:3}
nav a{display:block;padding:5px;text-decoration:none}
main{margin-right:var(--side);padding:calc(var(--bar) + 28px) 5vw 40vh}
article{font-size:17px;line-height:1.88;max-width:860px;margin:auto}
article,section{overflow-wrap:anywhere}
h1,h2,h3,h4,h5,h6{line-height:1.45;scroll-margin-top:78px;color:var(--accent);margin:1.5em 0 .55em}
h1{margin-top:0;font-size:1.95em}h2{font-size:1.45em}h3{font-size:1.22em}
p{margin:.55em 0}ul,ol{padding-left:1.45em;margin:.4em 0}
li::marker{color:var(--accent)}
hr{border:0;border-top:1px solid var(--line);margin:2em 0}
blockquote,.callout{padding:.25em 1em;margin:.8em 0;background:var(--panel);border-left:3px solid var(--accent)}
.callout-title{font-weight:700}
table{display:block;overflow:auto;border-collapse:collapse}td,th{border:1px solid var(--line);padding:5px}
pre{overflow:auto;background:var(--panel);padding:12px}
img{max-width:100%;cursor:zoom-in}dialog{padding:0;border:none;background:transparent}dialog::backdrop{background:#000b}dialog img{max-height:90vh;cursor:zoom-out}
mark{background:#ffcd4566;color:inherit}
.excerpt{background:color-mix(in srgb,var(--ink) 24%,transparent);border-radius:3px}
.underline{text-decoration:underline 2px var(--ink);text-underline-offset:4px;background:none}
.bold{font-weight:800;color:var(--ink);background:none}
.excerpt.selected{outline:2px solid var(--ink);background:color-mix(in srgb,var(--ink) 40%,transparent)}
aside{right:0;top:var(--bar);bottom:0;width:var(--side);border-left:1px solid var(--line);display:flex;flex-direction:column;padding:15px 13px 0}
#query{width:100%}.tools{justify-content:space-between;font-size:14px;margin:10px 0}
label{font-size:13px;color:var(--muted);margin-bottom:10px}
#cards{overflow:auto;overscroll-behavior:contain;padding:3px 4px 40px}
section{border:1px solid var(--line);border-left:4px solid var(--ink);background:var(--bg);border-radius:8px;padding:12px;margin-bottom:12px}
section>strong{font-size:14px;color:var(--muted);font-weight:500}
section.selected{outline:2px solid var(--ink)}
@media(min-width:801px){.wide aside{display:none}.wide main{margin:0}}
@media(max-width:800px){header{padding:0 8px;gap:5px}button{font-size:14px;padding:5px 8px}main{margin:0;padding:76px 16px 50vh}article{font-size:16px}aside{display:none;top:48%;width:100%;border-radius:18px 18px 0 0;box-shadow:0 -6px 24px #0002}aside.opened{display:flex}}
</style></head><body>
<header><button id="toc">目录</button><b>${title}</b><button id="theme">明暗</button><button id="notes">批注</button></header>
<nav hidden>${outline}</nav>
<main><article><h1>${title}</h1>${article}</article></main>
<aside><input id="query" type="search" placeholder="搜索原文摘录或批注" aria-label="搜索批注"><div class="tools"><button id="prev">上一条</button><span id="count"></span><button id="next">下一条</button></div>
<label><input type="checkbox" id="marks"> 包含纯标记</label><div id="cards">${cards}</div></aside>
<dialog><img alt="查看大图"></dialog>
<script>(${startReader.toString()})()</script></body></html>`
}

class Preview extends Modal {
  constructor(app, data, exporting, action, plugin, sourcePath) {
    super(app)
    this.setTitle(exporting ? '分享当前笔记' : '导入分享包')
    const box = this.contentEl
    box.createEl('h3', { text: data.title })
    box.createEl('p', { text: data.comments.length + ' 条批注及标记 · ' + data.images.length + ' 张图片' })
    box.createEl('p', { text: exporting ? '分享码和密钥版在本机生成，不上传。下方「保存普通文件」生成无需密钥的明文副本。' : '只导入可信来源的文件。将创建独立副本并打开批注侧栏。' })
    if (data.skipped.length) box.createEl('p', { text: '未打包的嵌入内容：' + data.skipped.join('、') })
    if (exporting) new Setting(box).setName('一键分享 · 复制分享码')
      .setDesc('复制后把整段内容发给对方；对方在「设置 → Taube 笔记分享 → 一键接收」粘贴即可。分享码含密钥，不统计次数；太长或含图片时聊天软件可能发不下，可改用普通链接或离线文件。')
      .addButton(b => b.setCta().setButtonText('复制分享码').onClick(async () => {
        b.setDisabled(true).setButtonText('正在生成…')
        let ok = false
        await run(async () => {
          const code = await createShareCode(data)
          await copyShareText(app, code)
          ok = true
        })
        if (ok) this.close()
        b.setDisabled(false).setButtonText('复制分享码')
      }))
    if (exporting) new Setting(box).setName('离线网页 · 浏览器直接阅读')
      .setDesc('网页含明文正文、图片及批注。发送 HTML 文件即可，支持双向跳转。')
      .addButton(b => b.setCta().setButtonText('导出离线网页').onClick(async () => {
        b.setDisabled(true).setButtonText('正在生成…')
        await run(async () => {
          await plugin.exportReader(data, sourcePath)
          this.close()
        })
        b.setDisabled(false).setButtonText('导出离线网页')
      }))
    if (exporting) new Setting(box).setName('离线加密分享').setDesc('一份文件，可给多人分别生成密钥。')
      .addButton(b => b.setCta().setButtonText('生成离线密钥').onClick(() => {
        this.close()
        offlineIssue(app, data)
      }))
    if (exporting && supportsLocalTickets()) new Setting(box).setName('旧版一次性密钥 · 仅本机')
      .setDesc('在本机设置收件人、有效期并查看保存记录。')
      .addButton(b => b.setButtonText('生成一次性密钥').onClick(() => run(() => {
        plugin.localShares()
        this.close()
        issueDialog(plugin, data)
      })))
    if (exporting) new Setting(box).setName('普通链接 · 需要联网').setDesc('上传密文到 Filebin 或 Tmpfiles 并复制链接；对方粘贴到「一键接收」即可导入，不统计次数。').addButton(b =>
      b.setButtonText('生成并复制加密链接').onClick(async () => {
        b.setDisabled(true).setButtonText('正在加密上传…')
        await run(async () => {
          const result = await upload(data, () => b.setButtonText('正在改用 Tmpfiles…'))
          this.close()
          await showLink(app, result)
        })
        b.setDisabled(false).setButtonText('生成并复制加密链接')
      }))
    new Setting(box).addButton(b => b.setButtonText('取消').onClick(() => this.close()))
      .addButton(b => b.setButtonText(exporting ? '保存普通文件' : '导入并阅读').onClick(async () => {
        b.setDisabled(true)
        this.close()
        await run(action)
      }))
  }
}

async function run(action) {
  try { await action() } catch (error) { new Notice('Taube 分享：' + error.message, 9000) }
}

module.exports = class TaubeShare extends Plugin {
  localShares() {
    if (!this.ledger) this.ledger = new LocalShares(this.app)
    return this.ledger
  }

  onload() {
    this.addSettingTab(new ShareSettings(this))
    this.addCommand({ id: 'offline-history', name: '查看密钥使用次数', callback: () => {
      const box = new Modal(this.app)
      box.setTitle('离线分享记录')
      offlineHistory(this.app, box.contentEl)
      box.open()
    } })
    this.register(() => this.ledger?.db.close())
    this.addCommand({ id: 'manage-local', name: '管理一次性分享（本机）', callback: () => run(() => {
      const box = new Modal(this.app)
      box.setTitle('分享管理')
      manageTickets(this, box.contentEl)
      box.open()
    }) })
    this.registerObsidianProtocolHandler('taube-share', params => this.receive(protocol + params.code))
    this.addCommand({ id: 'export', name: '分享当前笔记（含侧栏批注）',
      editorCallback: (editor, view) => run(() => this.share(view.file, editor.getValue())) })
    this.addCommand({ id: 'copy-share-code', name: '复制当前笔记分享码',
      editorCallback: (editor, view) => run(async () => {
        if (!view.file) throw Error('请先打开一篇 Markdown 笔记。')
        await copyNoteShareCode(this.app, view.file, editor.getValue())
      }) })
    this.addCommand({ id: 'import', name: '接收笔记（导入分享包）', callback: () => this.receive() })
    this.addCommand({ id: 'import-share-code', name: '从剪贴板导入分享码', callback: () => run(async () => {
      let text = ''
      try { text = await navigator.clipboard.readText() } catch {
        throw Error('无法读取剪贴板，请打开「设置 → Taube 笔记分享」粘贴分享码。')
      }
      await importSharedText(this, text)
    }) })
    this.addRibbonIcon('package-open', '接收 Taube 分享', () => this.receive())
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (!(file instanceof TFile)) return
      if (file.extension === 'md') menu.addItem(item => item.setTitle('分享笔记与批注').setIcon('share-2')
        .onClick(() => run(async () => {
          const view = this.app.workspace.getActiveViewOfType(MarkdownView)
          await this.share(file, view?.file === file ? view.editor.getValue() : await this.app.vault.read(file))
        })))
      if (file.extension === 'md') menu.addItem(item => item.setTitle('复制笔记分享码').setIcon('copy')
        .onClick(() => run(async () => {
          const view = this.app.workspace.getActiveViewOfType(MarkdownView)
          await copyNoteShareCode(this.app, file, view?.file === file ? view.editor.getValue() : await this.app.vault.read(file))
        })))
      if (file.extension === 'taubeshare') menu.addItem(item => item.setTitle('导入分享包').setIcon('package-open')
        .onClick(() => run(async () => this.preview(await this.app.vault.read(file)))))
    }))
  }

  receive(link = '') {
    if (link.startsWith(oncePrefix)) return run(() => redeemDialog(this, link))
    const dialog = new Modal(this.app)
    dialog.setTitle('接收笔记')
    const field = dialog.contentEl.createEl('textarea')
    field.placeholder = '粘贴分享码、加密链接或 TB 密钥'
    field.style.width = '100%'
    field.value = link
    new Setting(dialog.contentEl).setName('分享码或加密链接')
      .setDesc('粘贴分享码或加密链接后点此按钮；分享码直接导入，加密链接会先显示预览。输入框为空时读取剪贴板，只接收可信来源。')
      .addButton(b => b.setButtonText('粘贴并导入').setCta().onClick(async () => {
        b.setDisabled(true).setButtonText('正在读取…')
        await run(async () => {
          const text = await inputOrClipboard(field)
          await importSharedText(this, text)
          dialog.close()
        })
        b.setDisabled(false).setButtonText('粘贴并导入')
      }))
    new Setting(dialog.contentEl).setName('离线密钥版').setDesc('本库生成的文件可直接输入密钥。其他设备请先选择收到的 .taubeshare 文件。')
      .addButton(b => b.setButtonText('使用密钥').setCta().onClick(() => run(async () => {
        const id = await keyId(readSecret(field.value))
        const issued = historyFor(this.app).issued.find(row => row.id === id)
        const file = issued && this.app.vault.getFileByPath(issued.path)
        if (!file) throw Error('本库找不到对应文件，请点「选择文件」打开收到的密钥版分享包。')
        this.preview(await this.app.vault.read(file), field.value)
        dialog.close()
      })))
      .addButton(b => b.setButtonText('选择文件').onClick(() => {
        dialog.close()
        this.pick(field.value)
      }))
    if (supportsLocalTickets()) new Setting(dialog.contentEl).setName('一次性密钥或专属链接（本机）')
      .addButton(b => b.setButtonText('查看并领取').onClick(() => run(() => {
        redeemDialog(this, field.value)
        dialog.close()
      })))
    new Setting(dialog.contentEl).setName('微信、QQ 或邮件附件')
      .setDesc('先把 .taubeshare 文件下载到设备，再选择它。')
      .addButton(b => b.setButtonText('接收文件').onClick(() => {
        dialog.close()
        this.pick()
      }))
    dialog.open()
  }

  pick(key = '') {
    const input = document.createElement('input')
    input.type = 'file'
    input.onchange = () => run(async () => {
      if (input.files[0]) this.preview(await input.files[0].text(), key)
    })
    input.click()
  }

  preview(text, key = '') {
    taube(this.app)
    const parsed = JSON.parse(text)
    if (parsed?.format === offlineFormat) return offlineReceive(this.app, parsed, key)
    const data = validate(parsed)
    new Preview(this.app, data, false, () => restore(this.app, data)).open()
  }

  async exportReader(data, sourcePath) {
    const { html, missing } = await makeReader(this.app, data, sourcePath)
    const vault = this.app.vault
    await prepareFolder(vault, outbox)
    const path = await unused(vault, outbox + '/' + titleFor(data.title), '.html')
    await vault.create(path, html)
    const dialog = new Modal(this.app)
    dialog.setTitle('网页已生成')
    dialog.contentEl.createEl('p', { text: path })
    dialog.contentEl.createEl('p', { text: '发送这个文件。对方下载后用浏览器打开，聊天软件预览可能无法跳转。' })
    if (missing) dialog.contentEl.createEl('p', { text: missing + ' 条标记未能准确定位，已在侧栏注明。' })
    if (window.require && vault.adapter.getFullPath) {
      const full = vault.adapter.getFullPath(path)
      const shell = window.require('electron').shell
      new Setting(dialog.contentEl)
        .addButton(b => b.setButtonText('浏览器打开').onClick(() => shell.openPath(full)))
        .addButton(b => b.setCta().setButtonText('定位文件').onClick(() => shell.showItemInFolder(full)))
    }
    dialog.open()
  }

  async share(file, body) {
    const data = validate(await buildPackage(this.app, file, body))
    new Preview(this.app, data, true, async () => {
      const vault = this.app.vault
      await prepareFolder(vault, outbox)
      const path = await unused(vault, outbox + '/' + titleFor(data.title), '.taubeshare')
      const text = JSON.stringify(data)
      await vault.create(path, text)
      new FileReady(this.app, path, text).open()
    }, this, file.path).open()
  }
}
