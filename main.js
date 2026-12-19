const { Plugin, Modal, Setting, Notice, TFile, MarkdownView, normalizePath,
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

class Preview extends Modal {
  constructor(app, data, exporting, action) {
    super(app)
    this.setTitle(exporting ? '分享当前笔记' : '导入分享包')
    const box = this.contentEl
    box.createEl('h3', { text: data.title })
    box.createEl('p', { text: data.comments.length + ' 条批注及标记 · ' + data.images.length + ' 张图片' })
    box.createEl('p', { text: exporting ? '文件包含完整正文和批注，未加密。保存后可直接发给对方。' : '只导入可信来源的文件。将创建独立副本并打开批注侧栏。' })
    if (data.skipped.length) box.createEl('p', { text: '未打包的嵌入内容：' + data.skipped.join('、') })
    new Setting(box).addButton(b => b.setButtonText('取消').onClick(() => this.close()))
      .addButton(b => b.setCta().setButtonText(exporting ? '保存分享包' : '导入并阅读').onClick(async () => {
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
    this.addCommand({ id: 'export', name: '分享当前笔记（含侧栏批注）',
      editorCallback: (editor, view) => run(() => this.share(view.file, editor.getValue())) })
    this.addCommand({ id: 'import', name: '导入分享包', callback: () => this.pick() })
    this.addRibbonIcon('package-open', '导入 Taube 分享包', () => this.pick())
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
      await vault.create(path, JSON.stringify(data))
      new Notice('分享包已保存至 ' + path, 10000)
    }).open()
  }
}
