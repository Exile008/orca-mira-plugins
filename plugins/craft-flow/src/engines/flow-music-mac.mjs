// Adapted from ZSeven-W/craft-flow (MIT License, Copyright (c) 2026 Fini Yang)
// Host permission message updated for Orca.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import os from 'node:os'

export function musicSession(q, ui) {
  const { attr, name, children, key, href, pause } = ui
  function stop(code) {
    throw Object.assign(new Error(code), { code, preflight: code !== 'UNCERTAIN' })
  }
  function one(rows, code) {
    if (rows.length !== 1) stop(code || 'PAGE')
    return rows[0]
  }
  if (!['inspect', 'locate', 'draft', 'confirmSend', 'find', 'download'].includes(q.op)) stop('ACTION')
  const draft = q.op === 'draft'
  const confirming = q.op === 'confirmSend'
  const lookup = q.op === 'find' || q.op === 'download'
  const pinned = draft || confirming || lookup
  function consent() {
    if (q.approvedOnce !== true || typeof q.grantPending !== 'boolean' || !['MEMBER', 'PLUS', 'STARTER', 'FREE'].includes(q.plan)) {
      stop('APPROVAL')
    }
    if (!Number.isSafeInteger(q.credits) || q.credits < 1) stop('BALANCE')
    if (!Number.isSafeInteger(q.expiresAt) || Date.now() >= q.expiresAt) stop('EXPIRED')
    if (typeof q.prompt !== 'string' || !q.prompt.trim() || q.prompt !== q.prompt.trim()) stop('PROMPT')
  }
  if (confirming) consent()
  const session = /^https:\/\/www\.flowmusic\.app\/session\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/?$/i
  const producer = /^(?:Producer settings|制作人设置|製作人設定)$/i
  const settings = /^(?:Settings menu|设置菜单|設定選單)$/i
  const close = /^(?:Close|关闭|關閉)$/i
  const chat = /^(?:Chat message|聊天消息|聊天訊息)$/i
  const send = /^(?:Send message|发送消息|傳送訊息)$/i
  const repeat = /^Make another with your last prompt$/i
  const grant = /^(?:Grant access|授予访问权限|授予存取權)$/i
  const add = /^(?:Add audio or image|添加音频或图片|新增音訊或圖片)$/i
  const voice = /^(?:Voice mode|语音模式|語音模式)$/i
  const modelName = /^(?:Music model|音乐模型|音樂模型)\s*[,，:：]\s*Lyria\s+(4|3\.5)$/i

  const start = ui.front()
  if (!session.test(start.ref.url)) stop('CONNECT')
  const ref = start.ref
  function same(a, b) {
    return a && b && a.pid === b.pid && a.window === b.window && a.doc === b.doc && a.url === b.url
  }
  if (pinned && !same(ref, q.ref)) stop('CHANGED')
  function guard() {
    const current = ui.front()
    if (!same(ref, current.ref) || href(start.doc) !== ref.url) stop('CHANGED')
  }

  function collect(root, checkBusy, trace) {
    const rows = []
    let count = 0
    function walk(e, depth, parent, outer, path) {
      if (++count > 2400 || depth > 54) stop('PAGE')
      const role = attr(e, 'AXRole')
      if (checkBusy && (!role || ['AXProgressIndicator', 'AXBusyIndicator'].includes(role))) stop('PENDING')
      if (trace && role === 'AXStaticText') rows.push({ e, role, path })
      if (!role || ['AXWebArea', 'AXStaticText', 'AXImage', 'AXTextField', 'AXToolbar'].includes(role)) return
      if (checkBusy && (attr(e, 'AXElementBusy') === true || attr(e, 'AXBusy') === true)) stop('PENDING')
      const panel =
        ['AXDialog', 'AXSheet', 'AXMenu', 'AXPopover', 'AXAlert'].includes(role) ||
        (role === 'AXGroup' &&
          (['AXApplicationDialog', 'AXApplicationAlertDialog'].includes(attr(e, 'AXSubrole')) || attr(e, 'AXModal') === true))
      if (panel || ['AXLink', 'AXButton', 'AXPopUpButton', 'AXComboBox', 'AXTextArea', 'AXMenuItem'].includes(role)) {
        rows.push({ e, role, label: name(e), panel, parent, outer, path })
        if (role !== 'AXMenuItem' && !(trace && role === 'AXButton' && /^(Play|Pause) /.test(rows[rows.length - 1].label))) return
      }
      const next = trace ? path.concat([e]) : null
      for (const c of children(e)) walk(c, depth + 1, e, parent, next)
    }
    for (const c of children(root)) walk(c, 0, root, null, trace ? [root] : null)
    return rows
  }
  function find(rows, roles, re) {
    return rows.filter((r) => roles.includes(r.role) && re.test(r.label))
  }
  const button = (rows, re) => find(rows, ['AXButton', 'AXPopUpButton'], re)
  let profile
  function page() {
    guard()
    const rows = collect(start.doc, confirming, pinned)
    if (rows.some((r) => r.panel)) stop('MENU')
    const link = one(find(rows, ['AXLink'], /^(?:Profile|个人资料|個人資料)$/i), 'PROFILE')
    const match = /^https:\/\/www\.flowmusic\.app\/([a-z0-9_][a-z0-9_.-]{0,63})\/?$/i.exec(href(link.e))
    if (!match) stop('PROFILE')
    if ((profile && profile !== match[1]) || (pinned && q.profile !== match[1])) stop('CHANGED')
    profile = match[1]
    return rows
  }
  function editor(rows, empty) {
    const field = one(find(rows, ['AXTextArea'], chat), 'INPUT')
    const input = field.e
    const senders = button(rows, send)
    const repeats = button(rows, repeat)
    const placeholder = !senders.length && (empty || !pinned)
    if (!placeholder && repeats.length) stop('INPUT')
    const sender = one(placeholder ? repeats : senders, 'INPUT').e
    if (attr(sender, 'AXRole') !== 'AXButton') stop('INPUT')
    if (attr(input, 'AXEnabled') !== true) stop('INPUT')
    if ((placeholder || empty) && (attr(input, 'AXValue') !== '' || (!placeholder && attr(sender, 'AXEnabled') !== false))) stop('DRAFT')
    if (confirming) {
      if (
        attr(start.doc, 'AXElementBusy') === true ||
        attr(start.doc, 'AXBusy') === true ||
        button(
          rows,
          /^(?:Stop (?:generating|generation|response|streaming)|Cancel (?:generation|upload)|Generating[.…]*|Sending[.…]*|停止生成|取消生成|生成中[.…]*|发送中[.…]*)$/i,
        ).length
      ) {
        stop('PENDING')
      }
      const grants = button(rows, grant)
      if (grants.length !== Number(q.grantPending)) stop('CHANGED')
      if (attr(input, 'AXValue') !== q.prompt || attr(sender, 'AXEnabled') !== true) stop('INPUT')
      const box = field.parent
      if (attr(box, 'AXRole') !== 'AXGroup') stop('ATTACHMENT')
      if (field.outer && attr(field.outer, 'AXRole') === 'AXGroup') {
        const other = children(field.outer).filter((e) => key(e) !== key(box))
        if (other.length > 1 || other.some((e) => attr(e, 'AXRole') !== 'AXButton' || name(e))) stop('ATTACHMENT')
      }
      const audio = one(find(rows, ['AXPopUpButton'], add), 'ATTACHMENT').e
      const speech = find(rows, ['AXButton'], voice)
      if (
        speech.length > 1 ||
        attr(audio, 'AXExpanded') !== false ||
        button(rows, /^(?:Remove (?:attachment|audio|image|file)|移除(?:附件|音频|图片|文件))/i).length
      ) {
        stop('ATTACHMENT')
      }
      const known = [input, audio, sender].concat(speech.map((r) => r.e)).map(key)
      const actual = children(box).map(key)
      if (
        known.length !== actual.length ||
        known.some((k) => actual.filter((n) => n === k).length !== 1) ||
        children(input).some((e) => attr(e, 'AXRole') !== 'AXStaticText')
      ) {
        stop('ATTACHMENT')
      }
    }
    return { input, sender, placeholder }
  }
  function press(node, re) {
    guard()
    if (!re.test(name(node)) || attr(node, 'AXEnabled') !== true || !ui.press(node)) stop('MENU')
  }
  function waitPanel(wanted) {
    for (let i = 0; i < 6; i++) {
      pause(i === 0 ? 0.25 : 0.15)
      guard()
      const panels = collect(start.doc).filter((r) => r.panel)
      if (!wanted && !panels.length) return null
      if (wanted && panels.length) {
        const panel = one(panels, 'MENU')
        if (!wanted.test(panel.label)) stop('MENU')
        return panel
      }
    }
    stop('MENU')
  }
  function readModel(rows) {
    const triggers = button(rows, producer)
    if (triggers.length !== 1) return null
    press(triggers[0].e, producer)
    const dialog = waitPanel(producer)
    if (dialog.role === 'AXMenu') stop('MENU')
    const inner = collect(dialog.e)
    const models = find(inner, ['AXComboBox', 'AXPopUpButton', 'AXButton'], modelName)
    const model = models.length === 1 ? 'Lyria ' + modelName.exec(models[0].label)[1] : null
    press(one(button(inner, close), 'MENU').e, close)
    waitPanel(null)
    return model
  }
  function readBalance(rows) {
    const triggers = button(rows, settings)
    if (triggers.length !== 1) return { credits: null, plan: null }
    const trigger = triggers[0].e
    press(trigger, settings)
    const menu = waitPanel(settings)
    if (menu.role !== 'AXMenu') stop('MENU')
    const inner = collect(menu.e)
    const amounts = []
    const tiers = []
    for (const row of inner) {
      if (row.role !== 'AXLink' && row.role !== 'AXMenuItem') continue
      const amount = /^(\d{1,3}(?:,\d{3})+|\d+)\s*(?:credits?|积分|点数|點數)$/i.exec(row.label)
      if (amount) amounts.push({ role: row.role, value: Number(amount[1].replace(/,/g, '')) })
      const plan = /^(?:avatar\s+)?(\S+)\s+(MEMBER|PLUS|STARTER|FREE)$/i.exec(row.label)
      if (plan) tiers.push({ role: row.role, value: plan[1] === profile ? plan[2].toUpperCase() : null })
    }
    guard()
    if (!ui.cancelMenu(menu.e)) press(trigger, settings)
    waitPanel(null)
    function unique(entries) {
      if (entries.length === 1 || (entries.length === 2 && entries[0].role !== entries[1].role && entries[0].value === entries[1].value)) {
        return entries[0].value
      }
      return null
    }
    const credits = unique(amounts)
    return { credits: Number.isSafeInteger(credits) ? credits : null, plan: unique(tiers) }
  }
  function textOf(e) {
    const value = attr(e, 'AXValue')
    if (typeof value === 'string' && value) return value
    return attr(e, 'AXDescription') || attr(e, 'AXTitle') || name(e)
  }
  const contains = (rows, group) => rows.filter((r) => r.path.includes(group))
  const copy = /^(?:Copy message|复制消息|複製訊息)$/i
  const more = /^(?:More actions|更多操作)$/i
  function history(rows) {
    const copies = button(rows, copy)
    if (!copies.length) return { messages: [], reply: [] }
    const first = one(button(rows, producer), 'HISTORY')
    const startIdx = rows.indexOf(first) + 1
    const endIdx = rows.findIndex((r, i) => i >= startIdx && r.role === 'AXStaticText' && textOf(r.e) === 'Producer is AI and can make mistakes.')
    if (endIdx < startIdx) stop('HISTORY')
    const thread = rows.slice(startIdx, endIdx)
    const messages = []
    let last = -1
    for (const control of copies) {
      if (!thread.includes(control)) stop('HISTORY')
      let found = false
      for (let n = control.path.length - 1; n > 0; n--) {
        const scope = contains(thread, control.path[n])
        const text = scope.filter((r) => r.role === 'AXStaticText')
        if (!text.length) continue
        if (
          text.length !== 1 ||
          button(scope, copy).length !== 1 ||
          button(scope, more).length !== 1 ||
          thread.indexOf(text[0]) >= thread.indexOf(control) ||
          thread.indexOf(text[0]) <= last
        ) {
          stop('HISTORY')
        }
        const prompt = textOf(text[0].e)
        if (!prompt || prompt.length > 4000) stop('HISTORY')
        messages.push({ prompt, control })
        last = thread.indexOf(scope[scope.length - 1])
        found = true
        break
      }
      if (!found) stop('HISTORY')
    }
    return { messages, reply: thread.slice(last + 1) }
  }
  function skipDuplicate(rows) {
    if (history(rows).messages.some((m) => m.prompt === q.prompt)) stop('DUPLICATE')
  }
  function songUrl(e) {
    const url = href(e)
    if (url) return url
    const visible = attr(e, 'AXValue')
    return typeof visible === 'string' ? visible : ''
  }
  function song(rows) {
    const { messages, reply } = history(rows)
    if (!messages.length) return null
    const last = messages[messages.length - 1]
    if (messages.filter((m) => m.prompt === last.prompt).length !== 1) return null
    const links = reply.filter((r) => r.role === 'AXLink' && /^https:\/\/www\.flowmusic\.app\/song\//i.test(songUrl(r.e)))
    const menus = button(reply, /^More options for /i)
    if (links.length !== 1 || menus.length !== 1) return null
    const link = links[0]
    const title = link.label
    const match = /^https:\/\/www\.flowmusic\.app\/song\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i.exec(songUrl(link.e))
    if (!match || !title || menus[0].label !== 'More options for ' + title || menus[0].role !== 'AXPopUpButton') return null
    const id = match[1]
    const card = link.path.filter(
      (g) => attr(g, 'AXRole') === 'AXGroup' && [name(g), attr(g, 'AXDOMIdentifier'), attr(g, 'AXIdentifier')].includes('song-' + id),
    )
    if (card.length !== 1 || !menus[0].path.includes(card[0]) || last.control.path.includes(card[0])) return null
    const inside = contains(reply, card[0])
    let actions = inside
    if (!button(inside, /^(React|Reply to message)$/i).length) {
      const wrapper = link.path[link.path.indexOf(card[0]) - 1]
      if (!wrapper || last.control.path.includes(wrapper)) return null
      actions = contains(reply, wrapper).filter((r) => !r.path.includes(card[0]))
      if (actions.length !== 2) return null
    }
    if (button(actions, /^Reply to message$/i).length !== 1 || button(actions, /^React$/i).length !== 1) return null
    const play = inside.filter((r) => r.role === 'AXButton' && (r.label === 'Play ' + title || r.label === 'Pause ' + title))
    const remix = inside.filter((r) => r.role === 'AXButton' && r.label === 'Remix ' + title)
    const duration = inside
      .filter((r) => r.role === 'AXStaticText')
      .map((r) => /^(\d{1,2}):([0-5]\d)\s*•\s*\S/.exec(textOf(r.e)))
      .filter(Boolean)
    if (play.length !== 1 || !link.path.includes(play[0].e) || !menus[0].path.includes(play[0].e) || remix.length !== 1 || duration.length !== 1) {
      return null
    }
    const durationSec = Number(duration[0][1]) * 60 + Number(duration[0][2])
    if (!durationSec) return null
    return { candidate: { id, title, durationSec }, prompt: last.prompt, menu: menus[0].e }
  }
  function verifySong(rows) {
    const found = song(rows)
    if (
      !found ||
      found.prompt !== q.prompt ||
      !q.candidate ||
      found.candidate.id !== q.candidate.id ||
      found.candidate.title !== q.candidate.title ||
      found.candidate.durationSec !== q.candidate.durationSec
    ) {
      stop('RESULT')
    }
    return found.menu
  }
  function isMenuItem(e, labelText) {
    if (!['AXMenuItem', 'AXButton', 'AXPopUpButton'].includes(attr(e, 'AXRole'))) return false
    const title = name(e)
    const labels = children(e).filter((c) => attr(c, 'AXRole') === 'AXStaticText').map(textOf)
    if (title !== labelText && !labels.includes(labelText)) return false
    if ((title && title !== labelText) || labels.length > 1 || labels.some((t) => t !== labelText)) stop('DOWNLOAD')
    return true
  }
  function menuItem(rows, labelText) {
    const matches = rows.filter((r) => isMenuItem(r.e, labelText))
    const item = one(matches, 'DOWNLOAD').e
    if (attr(item, 'AXEnabled') !== true) stop('DOWNLOAD')
    return item
  }
  function download(rows) {
    const trigger = verifySong(rows)
    const labelText = 'More options for ' + q.candidate.title
    guard()
    if (name(trigger) !== labelText || attr(trigger, 'AXEnabled') !== true || attr(trigger, 'AXExpanded') !== false || !ui.press(trigger)) {
      stop('DOWNLOAD')
    }
    function menu(opened) {
      for (let i = 0; i < 6; i++) {
        pause(i ? 0.15 : 0.25)
        guard()
        const panels = collect(start.doc).filter((r) => r.panel)
        if (!panels.length && !opened) continue
        const outer = one(panels, 'DOWNLOAD')
        if (outer.role !== 'AXMenu' || outer.label !== labelText || (opened && key(outer.e) !== key(opened.root))) stop('DOWNLOAD')
        const inside = collect(outer.e)
        const item = menuItem(inside, 'Download')
        const sub = inside.filter((r) => r.panel)
        if (!opened) {
          if (sub.length || attr(item, 'AXExpanded') !== false) stop('DOWNLOAD')
          return { root: outer.e, item }
        }
        if (key(item) !== key(opened.item)) stop('DOWNLOAD')
        if (!sub.length) continue
        const submenu = one(sub, 'DOWNLOAD')
        if (attr(item, 'AXExpanded') !== true || submenu.role !== 'AXMenu' || submenu.label !== 'Download') stop('DOWNLOAD')
        const formats = collect(submenu.e)
        if (formats.some((r) => r.panel)) stop('DOWNLOAD')
        menuItem(formats, 'WAV')
        return menuItem(formats, 'MP3')
      }
      stop('DOWNLOAD')
    }
    const opened = menu(null)
    guard()
    if (!isMenuItem(opened.item, 'Download') || attr(opened.item, 'AXExpanded') !== false || !ui.expand(opened.item)) stop('DOWNLOAD')
    const mp3 = menu(opened)
    guard()
    if (name(opened.root) !== labelText || attr(opened.item, 'AXExpanded') !== true || !isMenuItem(mp3, 'MP3') || attr(mp3, 'AXEnabled') !== true) {
      stop('DOWNLOAD')
    }
    if (ui.beforeDownload() !== true) stop('DOWNLOAD')
    guard()
    if (name(opened.root) !== labelText || attr(opened.item, 'AXExpanded') !== true || !isMenuItem(mp3, 'MP3') || attr(mp3, 'AXEnabled') !== true) {
      stop('DOWNLOAD')
    }
    let clicked = false
    try {
      clicked = ui.press(mp3)
    } catch (_) {
      stop('DOWNLOAD')
    }
    if (clicked !== true) stop('DOWNLOAD')
    return { ref, profile, downloaded: true }
  }
  const first = page()
  if (q.op === 'locate') return { ref, profile }
  if (lookup) {
    if (q.op === 'download') return download(first)
    let found
    try {
      found = song(first)
    } catch (e) {
      if (e.code !== 'HISTORY') throw e
    }
    guard()
    return found ? { ref, profile, candidate: found.candidate, prompt: found.prompt } : { ref, profile, candidate: null }
  }
  if (pinned) skipDuplicate(first)
  const before = editor(first, draft)
  let balance
  let model
  if (confirming) {
    model = readModel(first)
    if (!model || model !== q.model) stop('MODEL')
    balance = readBalance(page())
    if (balance.credits !== q.credits) stop('BALANCE')
    if (balance.plan !== q.plan) stop('CHANGED')
  } else {
    balance = readBalance(first)
    model = readModel(page())
  }
  const after = page()
  const grantPending = button(after, grant).length > 0
  const result = { ref, profile, model, credits: balance.credits, plan: balance.plan, grantPending }
  guard()
  if (!pinned) return result
  if (!model || model !== q.model) stop('MODEL')
  skipDuplicate(after)
  const ready = editor(after, draft)
  if (key(ready.input) !== key(before.input) || key(ready.sender) !== key(before.sender) || ready.placeholder !== before.placeholder) stop('CHANGED')
  guard()
  if (confirming) {
    if (
      attr(ready.sender, 'AXRole') !== 'AXButton' ||
      !send.test(name(ready.sender)) ||
      attr(ready.sender, 'AXEnabled') !== true ||
      attr(ready.input, 'AXValue') !== q.prompt
    ) {
      stop('INPUT')
    }
    consent()
    let accepted = false
    try {
      accepted = ui.press(ready.sender)
    } catch (_) {
      stop('UNCERTAIN')
    }
    if (accepted !== true) stop('UNCERTAIN')
    result.sent = true
    return result
  }
  if (attr(ready.input, 'AXValue') !== '' || (ready.placeholder ? !repeat.test(name(ready.sender)) : attr(ready.sender, 'AXEnabled') !== false)) {
    stop('DRAFT')
  }
  if (!ui.setDraft(ready.input, q.prompt)) stop('INPUT')
  pause(0.5)
  const check = editor(page(), false)
  if (
    key(check.input) !== key(ready.input) ||
    (!ready.placeholder && key(check.sender) !== key(ready.sender)) ||
    attr(check.input, 'AXValue') !== q.prompt ||
    attr(check.sender, 'AXEnabled') !== true
  ) {
    stop('INPUT')
  }
  guard()
  result.drafted = true
  return result
}

export const musicMacScript = String.raw`
ObjC.import("AppKit");
ObjC.import("ApplicationServices");
function bridge() {
  function stop(code) { throw Object.assign(new Error(code), {code, preflight:true}); }
  function get(e,k) {
    const r=Ref();
    if ($.AXUIElementCopyAttributeValue(e,$(k),r)===0) return ObjC.castRefToObject(r[0]);
  }
  function attr(e,k) {
    const v=get(e,k);
    return v===undefined ? null : ObjC.unwrap(v);
  }
  function items(e,k) {
    const a=get(e,k), result=[];
    if (a) for(let i=0;i<a.count;i++) result.push(a.objectAtIndex(i));
    return result;
  }
  const children=e=>items(e,"AXChildren");
  const name=e=>String(attr(e,"AXDescription")||attr(e,"AXTitle")||"").trim();
  const key=e=>String($.CFHash(e));
  function href(e) {
    const url=get(e,"AXURL");
    return url ? ObjC.unwrap(url.absoluteString) : "";
  }
  if (!$.AXIsProcessTrusted()) stop("PERMISSION");
  const id="com.google.Chrome";
  const url=$.NSWorkspace.sharedWorkspace.URLForApplicationWithBundleIdentifier(id);
  if (!url || url.isNil()) stop("CONNECT");
  const apps=$.NSRunningApplication.runningApplicationsWithBundleIdentifier(id);
  const regular=[];
  for (let n=0;n<apps.count;n++) {
    const a=apps.objectAtIndex(n);
    if (Number(a.activationPolicy)===0 && ObjC.unwrap(a.bundleURL.path)===ObjC.unwrap(url.path)) regular.push(a);
  }
  if (regular.length!==1) stop("CONNECT");
  const pid=Number(regular[0].processIdentifier);
  const app=$.AXUIElementCreateApplication(pid);
  function ensureChromeWebAx(app, pid) {
    if (attr(app, "AXEnhancedUserInterface") === true) return;
    try {
      const se = Application("System Events");
      const p = se.applicationProcesses.whose({ unixId: pid })[0];
      p.attributes.byName("AXEnhancedUserInterface").value = true;
      delay(0.25);
    } catch {}
  }
  ensureChromeWebAx(app, pid);
  function front() {
    const win=items(app,"AXWindows")[0];
    const title=win && attr(win,"AXTitle");
    if (!title || attr(win,"AXMinimized") || !/^Google Flow Music(?:\s*[-–·]|$)/i.test(title) ||
        /Incognito|无痕|無痕/i.test(title)) stop("CONNECT");
    if (attr(win,"AXModal")===true) stop("MENU");
    const docs=[];
    let count=0;
    function visit(node,depth) {
      if (++count>400 || depth>24) stop("PAGE");
      const role=attr(node,"AXRole");
      if (role==="AXWebArea") { docs.push(node); return; }
      if (["AXDialog","AXSheet","AXPopover","AXAlert"].includes(role)) stop("MENU");
      if (["AXToolbar","AXTabGroup","AXMenuBar","AXTextField","AXButton","AXStaticText","AXRadioButton","AXMenu"].includes(role)) return;
      for (const child of children(node)) visit(child,depth+1);
    }
    visit(win,0);
    if (docs.length!==1) stop("CONNECT");
    const doc=docs[0];
    return {doc,ref:{pid,window:key(win),doc:key(doc),url:href(doc)}};
  }
  return {
    front, children, name, attr, key, href, pause:seconds=>delay(seconds),
    beforeDownload:()=>{
      $.NSFileHandle.fileHandleWithStandardError.writeData($("CF_MP3_READY\n").dataUsingEncoding($.NSUTF8StringEncoding));
      const ack=$.NSFileHandle.fileHandleWithStandardInput.readDataOfLength(1);
      return ObjC.unwrap($.NSString.alloc.initWithDataEncoding(ack,$.NSUTF8StringEncoding))==="1";
    },
    press:e=>$.AXUIElementPerformAction(e,$("AXPress"))===0,
    expand:e=>{
      const actions=Ref();
      if ($.AXUIElementCopyActionNames(e,actions)!==0) return false;
      const list=ObjC.deepUnwrap(ObjC.castRefToObject(actions[0]));
      const action=["AXExpand","AXPress","AXShowMenu"].find(a=>list.includes(a));
      return !!action && $.AXUIElementPerformAction(e,$(action))===0;
    },
    cancelMenu:e=>$.AXUIElementPerformAction(e,$("AXCancel"))===0,
    setDraft:(e,prompt)=>$.AXUIElementSetAttributeValue(e,$("AXValue"),$(prompt))===0
  };
}
function run() {
  try {
    const input=$.NSFileHandle.fileHandleWithStandardInput;
    const raw=typeof downloadBytes==="number" ? input.readDataOfLength(downloadBytes) : input.readDataToEndOfFile;
    const q=JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(raw,$.NSUTF8StringEncoding)));
    return JSON.stringify((${musicSession.toString()})(q,bridge()));
  } catch (err) { return JSON.stringify({error:err.code || "PAGE", preflight:err.preflight === true}); }
}
`

export const MUSIC_MESSAGES = {
  PLATFORM: '音乐对话连接目前支持 Mac 上的 Google Chrome。其他平台可导入本地音乐。',
  PERMISSION: '请在 Mac 系统设置的「隐私与安全性 → 辅助功能」中确认 Orca 已获授权。',
  CONNECT: '请在常用 Chrome 中登录 Flow Music (flowmusic.app)，选中「对话」页，保持窗口未最小化。',
  CHANGED: '音乐账号、对话或窗口已变化。请重新检查连接，未发送消息。',
  PROFILE: '无法确认 Flow Music 个人资料。请核对账号后重新连接。',
  MODEL: '未能确认相同的音乐模型。请在制作人设置中核对后重新连接。',
  MENU: '无法确认音乐站的菜单状态。请关闭弹窗或菜单后再检查，未发送消息。',
  DRAFT: '对话中已有草稿或附件，请先在官网处理。未覆盖现有内容。',
  DUPLICATE: '原对话已有相同的音乐描述。请先核对已有歌曲，或更换描述后再试。',
  HISTORY: '无法核对原对话中的已有歌曲，请在 Flow Music 检查消息后再试。',
  RESULT: '未能确认同一首歌曲。请检查原账号和对话，避免重复生成。',
  DOWNLOAD: '无法确认 MP3 下载状态。请先查看 Chrome 下载情况，避免重复下载。',
  PROMPT: '请填写 1–4000 个字符的音乐描述。',
  INPUT: '未能核实音乐草稿。请在原对话检查输入框，未发送消息。',
  ACTION: '不支持这项音乐对话操作。',
  APPROVAL: '需要你在 Craft Flow 核对账号、模型和积分并确认本次发送。',
  EXPIRED: '这次发送确认已过期，请检查音乐草稿后重新确认。',
  BALANCE: '无法核实一致且大于零的积分余额。请重新检查当前账号的可用积分。',
  ATTACHMENT: '请在 Flow Music 检查附件和输入区。目前仅支持发送纯文字草稿。',
  PENDING: '音乐页面仍在处理中，请等待当前任务结束并检查原对话。',
  UNCERTAIN: '无法确认 Flow Music 是否已收到消息。请先查看原对话，避免重复扣点。',
  BUSY: '正在检查 Flow Music 对话，请稍候。',
  PAGE: '未能识别 Flow Music 对话。请查看原页面，未发送消息。',
}

function fail(code) {
  const safe = Object.hasOwn(MUSIC_MESSAGES, code) ? code : 'PAGE'
  throw Object.assign(new Error(MUSIC_MESSAGES[safe]), {
    macCode: safe,
    ...(safe === 'UNCERTAIN' ? { uncertain: true } : { beforeSend: true }),
  })
}

function runMac(request, signal, arm) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(request)
    const download = request.op === 'download'
    if (download && typeof arm !== 'function') fail('DOWNLOAD')
    const script = (download ? 'const downloadBytes=' + Buffer.byteLength(payload) + ';\n' : '') + musicMacScript
    const child = execFile(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', script],
      { signal, timeout: 35_000, maxBuffer: 16384, env: { PATH: '/usr/bin:/bin', HOME: os.homedir() } },
      (error, stdout) => {
        try {
          signal?.throwIfAborted()
          if (error) fail('PAGE')
          resolve(JSON.parse(stdout))
        } catch (err) {
          reject(err)
        }
      },
    )
    child.stdin.on('error', () => {})
    if (!download) return child.stdin.end(payload)
    let observed = ''
    let answered = false
    child.stderr.on('data', (data) => {
      if (answered) return
      observed += String(data)
      if (!/(^|\n)CF_MP3_READY\n/.test(observed)) return
      answered = true
      try {
        signal?.throwIfAborted()
        arm()
        child.stdin.end('1')
      } catch (error) {
        child.stdin.end('0')
        reject(error)
      }
    })
    child.stdin.write(payload)
  })
}

function binding(ref) {
  const id = (value) => typeof value === 'string' && /^[a-z0-9_.-]{1,80}$/i.test(value)
  if (
    !Number.isSafeInteger(ref?.pid) ||
    ref.pid < 1 ||
    !id(ref.window) ||
    !id(ref.doc) ||
    typeof ref.url !== 'string' ||
    !/^https:\/\/www\.flowmusic\.app\/session\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/?$/i.test(ref.url)
  ) {
    fail('CHANGED')
  }
  return { pid: ref.pid, window: ref.window, doc: ref.doc, url: ref.url }
}

function identity(profile) {
  if (typeof profile !== 'string' || !/^[a-z0-9_][a-z0-9_.-]{0,63}$/i.test(profile)) fail('PROFILE')
  return profile
}

function track(value) {
  const { id, title, durationSec } = value || {}
  if (
    typeof id !== 'string' ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ||
    typeof title !== 'string' ||
    !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} _'’&,()+-]{0,159}$/u.test(title) ||
    title !== title.trim() ||
    / \(\d+\)$/.test(title) ||
    !Number.isSafeInteger(durationSec) ||
    durationSec < 1 ||
    durationSec > 5999
  ) {
    return null
  }
  return { id, title, durationSec }
}

async function lookupSong(q, execute, signal, arm) {
  const { ref, profile } = q
  async function check(request) {
    const result = await execute(request, signal, request.op === 'download' ? arm : undefined)
    signal?.throwIfAborted()
    if (result?.error) fail(result.error)
    if (JSON.stringify(binding(result?.ref)) !== JSON.stringify(ref) || result.profile !== profile) fail('CHANGED')
    return result
  }
  const found = await check({ op: 'find', ref, profile })
  const prompt = found.prompt
  const candidate =
    typeof prompt === 'string' &&
    prompt.length <= 4000 &&
    prompt &&
    prompt === prompt.trim() &&
    createHash('sha256').update(prompt, 'utf8').digest('hex') === q.promptHash
      ? track(found.candidate)
      : null
  if (q.op === 'find') return { candidate }
  if (!candidate || JSON.stringify(candidate) !== JSON.stringify(q.candidate)) fail('RESULT')
  const reply = await check({ op: 'download', ref, profile, prompt, candidate })
  if (reply.downloaded !== true) fail('DOWNLOAD')
  return { downloaded: true }
}

const models = ['Lyria 4', 'Lyria 3.5']
const plans = ['MEMBER', 'PLUS', 'STARTER', 'FREE']

export function createMusicMac({ execute = runMac, platform = process.platform } = {}) {
  let busy = false
  return async function requestMusic(request, signal, arm) {
    if (signal?.aborted && request?.op === 'confirmSend') {
      throw Object.assign(new Error('已取消本次音乐发送。'), { name: 'AbortError', beforeSend: true })
    }
    signal?.throwIfAborted()
    if (platform !== 'darwin') fail('PLATFORM')
    if (!['inspect', 'locate', 'draft', 'confirmSend', 'find', 'download'].includes(request?.op)) fail('ACTION')
    if (busy) fail('BUSY')
    const q = { op: request.op }
    const confirming = q.op === 'confirmSend'
    const lookup = q.op === 'find' || q.op === 'download'
    if (q.op !== 'inspect' && q.op !== 'locate') {
      q.ref = binding(request.ref)
      q.profile = identity(request.profile)
    }
    if (lookup) {
      if (typeof request.promptHash !== 'string' || !/^[0-9a-f]{64}$/.test(request.promptHash)) fail('RESULT')
      q.promptHash = request.promptHash
      if (q.op === 'download') {
        q.candidate = track(request.candidate)
        if (!q.candidate) fail('RESULT')
      }
    }
    if (q.op === 'draft' || confirming) {
      if (!models.includes(request.model)) fail('MODEL')
      q.model = request.model
      if (
        typeof request.prompt !== 'string' ||
        !request.prompt.trim() ||
        request.prompt.length > 4000 ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(request.prompt)
      ) {
        fail('PROMPT')
      }
      q.prompt = request.prompt.trim()
      if (confirming) {
        if (request.approvedOnce !== true || typeof request.grantPending !== 'boolean' || !plans.includes(request.plan)) fail('APPROVAL')
        if (q.prompt !== request.prompt) fail('PROMPT')
        if (!Number.isSafeInteger(request.credits) || request.credits < 1) fail('BALANCE')
        if (!Number.isSafeInteger(request.expiresAt) || Date.now() >= request.expiresAt) fail('EXPIRED')
        Object.assign(q, {
          approvedOnce: true,
          expiresAt: request.expiresAt,
          grantPending: request.grantPending,
          credits: request.credits,
          plan: request.plan,
        })
      }
    }
    busy = true
    let uncertain = confirming
    try {
      if (lookup) return await lookupSong(q, execute, signal, arm)
      const result = await execute(q, signal)
      signal?.throwIfAborted()
      if (result?.error) {
        if (result.preflight === true && !result.sent) uncertain = false
        fail(result.error)
      }
      const ref = binding(result?.ref)
      const profile = identity(result.profile)
      if (q.op === 'locate') return { ref, profile }
      const model = models.includes(result.model) ? result.model : null
      if (q.op === 'draft' || confirming) {
        if (JSON.stringify(q.ref) !== JSON.stringify(ref) || profile !== q.profile) fail('CHANGED')
        if (model !== q.model) fail('MODEL')
        if (confirming) {
          if (result.sent !== true || result.plan !== q.plan || result.credits !== q.credits || result.grantPending !== q.grantPending) {
            fail('UNCERTAIN')
          }
        } else if (result.drafted !== true) fail('INPUT')
      }
      return {
        ref,
        profile,
        model,
        credits: Number.isSafeInteger(result.credits) && result.credits >= 0 ? result.credits : null,
        plan: plans.includes(result.plan) ? result.plan : null,
        grantPending: result.grantPending === true,
        ...(q.op === 'draft' ? { drafted: true } : {}),
        ...(confirming ? { sent: true } : {}),
      }
    } catch (err) {
      if (uncertain && err?.preflight !== true) fail('UNCERTAIN')
      signal?.throwIfAborted()
      if (err?.macCode) throw err
      fail(err?.code)
    } finally {
      busy = false
    }
  }
}
