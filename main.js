const { Plugin, Modal, Setting, Notice, TFile, MarkdownView, normalizePath, requestUrl,
  arrayBufferToBase64, base64ToArrayBuffer } = require('obsidian')

const format = 'taube-share/1'
const imageType = /^(png|jpe?g|gif|webp|bmp|avif)$/i
const outbox = 'Taube 分享/发件箱'
const inbox = 'Taube 分享/收到的笔记'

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
  box.createEl('p', { text: '对方打开链接 → 在 Obsidian 中接收 → 导入并阅读。无法跳转时，在插件「接收笔记」中粘贴链接。' })
  new Setting(box).addButton(b => b.setCta().setButtonText('复制链接').onClick(copy))
  dialog.open()
  await copy()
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

class Preview extends Modal {
  constructor(app, data, exporting, action) {
    super(app)
    this.setTitle(exporting ? '分享当前笔记' : '导入分享包')
    const box = this.contentEl
    box.createEl('h3', { text: data.title })
    box.createEl('p', { text: data.comments.length + ' 条批注及标记 · ' + data.images.length + ' 张图片' })
    box.createEl('p', { text: exporting ? '本机加密后上传至 Filebin，失败时自动切换到 Tmpfiles（约 48 小时）。拿到链接的人均可解密。离线分享包未加密。' : '只导入可信来源的文件。将创建独立副本并打开批注侧栏。' })
    if (data.skipped.length) box.createEl('p', { text: '未打包的嵌入内容：' + data.skipped.join('、') })
    if (exporting) new Setting(box).setName('微信 / QQ 链接分享').addButton(b =>
      b.setCta().setButtonText('生成并复制加密链接').onClick(async () => {
        b.setDisabled(true).setButtonText('正在加密上传…')
        await run(async () => {
          const result = await upload(data, () => b.setButtonText('正在改用 Tmpfiles…'))
          this.close()
          await showLink(app, result)
        })
        b.setDisabled(false).setButtonText('生成并复制加密链接')
      }))
    new Setting(box).addButton(b => b.setButtonText('取消').onClick(() => this.close()))
      .addButton(b => b.setButtonText(exporting ? '保存分享包' : '导入并阅读').onClick(async () => {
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
  onload() {
    this.registerObsidianProtocolHandler('taube-share', params => this.receive(protocol + params.code))
    this.addCommand({ id: 'export', name: '分享当前笔记（含侧栏批注）',
      editorCallback: (editor, view) => run(() => this.share(view.file, editor.getValue())) })
    this.addCommand({ id: 'import', name: '接收笔记（导入分享包）', callback: () => this.receive() })
    this.addRibbonIcon('package-open', '接收 Taube 分享', () => this.receive())
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (!(file instanceof TFile)) return
      if (file.extension === 'md') menu.addItem(item => item.setTitle('分享笔记与批注').setIcon('share-2')
        .onClick(() => run(async () => {
          const view = this.app.workspace.getActiveViewOfType(MarkdownView)
          await this.share(file, view?.file === file ? view.editor.getValue() : await this.app.vault.read(file))
        })))
      if (file.extension === 'taubeshare') menu.addItem(item => item.setTitle('导入分享包').setIcon('package-open')
        .onClick(() => run(async () => this.preview(await this.app.vault.read(file)))))
    }))
  }

  receive(link = '') {
    const dialog = new Modal(this.app)
    dialog.setTitle('接收笔记')
    const field = dialog.contentEl.createEl('textarea')
    field.placeholder = '在这里粘贴对方发来的完整链接'
    field.style.width = '100%'
    field.value = link
    new Setting(dialog.contentEl).setName('加密分享链接')
      .setDesc('点击读取即确认从 Filebin 或 Tmpfiles 下载。请只接收来自可信发送者的链接。').addButton(b =>
      b.setCta().setButtonText('读取链接').onClick(async () => {
        b.setDisabled(true).setButtonText('下载解密中…')
        await run(async () => {
          taube(this.app)
          const text = await download(field.value)
          this.preview(text)
          dialog.close()
        })
        b.setDisabled(false).setButtonText('读取链接')
      }))
    new Setting(dialog.contentEl).setName('微信、QQ 或邮件附件')
      .setDesc('先把 .taubeshare 文件下载到设备，再选择它。')
      .addButton(b => b.setButtonText('接收文件').onClick(() => {
        dialog.close()
        this.pick()
      }))
    dialog.open()
  }

  pick() {
    const input = document.createElement('input')
    input.type = 'file'
    input.onchange = () => run(async () => {
      if (input.files[0]) this.preview(await input.files[0].text())
    })
    input.click()
  }

  preview(text) {
    taube(this.app)
    const data = validate(JSON.parse(text))
    new Preview(this.app, data, false, () => restore(this.app, data)).open()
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
    }).open()
  }
}
