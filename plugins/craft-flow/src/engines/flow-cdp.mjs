// Google Flow domain automation over native Chrome CDP (isolated profiles).
// Enforces:
// - Zero CAPTCHA / 2FA bypass: returns NEED_VERIFICATION / NEED_LOGIN and guides user to visible popup
// - Strict two-step quote -> confirmed submit once (never auto-retries credit spend)
// - 30-min tracking + 7-day read-only recovery receipt
// - Direct CDP Browser.setDownloadBehavior downloads into outputDir (no ~/Downloads guessing)
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { accountKey, maskEmail } from './flow-account-book.mjs'
import { FLOW_HOME_URL, FLOW_MUSIC_URL, FLOW_ORIGIN } from './flow-cdp-browser.mjs'
import { canonicalProject } from './flow-mac-start.mjs'
import { reviewDeadline, trackingLifetime } from './flow-receipt.mjs'
import { normalizeProjectTitle } from '../lib/outputs.mjs'

export const CDP_FLOW_ERRORS = {
  NEED_LOGIN:
    '当前后台 Profile 尚未登录 Google Flow（或登录状态已过期）。请点击「弹窗登录 Google Flow」在真实 Chrome 中登录后再切入后台静默。',
  NEED_VERIFICATION:
    'Google 触发了安全验证或人机校验（CAPTCHA / 两步验证）。插件绝不自动绕过验证，请点击「弹窗完成验证」亲自处理后再切回后台。',
  NO_PROJECT:
    '当前已在 Google Flow 首页，请先从项目列表选择一个项目，或点击「新建空白项目」。',
  BUSY: '当前后台静默引擎正在处理另一个请求，请稍候。',
  DRAFT: '当前项目输入框已有未清空草稿或已开启 Flow Agent，请先处理后再查价。',
  COST: '未能读取到稳定的单份积分报价，未提交生成。',
  MODEL: '当前账号未显示目标模型，请检查模型选项或切换账号。',
  CHANGED: '项目、提示词、账号或报价已过期变化，请重新查价后再确认。',
  CONTROL: '未在当前 Google Flow 项目页定位到提示词输入框或「开始生成」按钮，请刷新状态后重试。',
  INPUT: '未能将提示词写入 Google Flow 输入框或「开始生成」按钮仍处于禁用状态，未提交生成。',
  SUBMIT_NOT_ACCEPTED:
    '点击「开始生成」后 6 秒内页面未确认入队（提示词仍停留在输入框且未检测到排队/进度或新作品），已取消排队状态，请重试或检查页面状态。',
  ITEM: '未能唯一识别本次新作品，请在原项目中查看或刷新作品列表，绝不重复提交。',
  UNCERTAIN: '提交状态未能确认，已记录待找回回执。请先刷新项目作品列表，绝不重复提交扣点。',
}

export function cdpError(code, extra = {}) {
  return Object.assign(new Error(CDP_FLOW_ERRORS[code] || 'Google Flow 后台引擎操作失败。'), {
    code,
    ...extra,
  })
}

const digest = (text) => createHash('sha256').update(text).digest('hex')
const projectHash = (id) => digest(JSON.stringify(['project', id ?? null]))
const titleHash = (title) => digest(JSON.stringify(['title', title]))
const itemHash = (item) => digest(JSON.stringify([item.mode, item.title]))
const hashes = (items) => items.map(itemHash).sort()

/**
 * Classifies a probed Flow / Google page for auth or human verification walls.
 * Compliance invariant: NEVER attempts to bypass CAPTCHA / 2FA; only reports status.
 * Returns 'verification' | 'login' | 'ready'.
 */
export function classifyFlowPage(page = {}) {
  const href = String(page.href || '')
  const title = String(page.title || '')
  const bodySample = String(page.bodySample || '')
  const combined = `${title}\n${bodySample}`

  // 1. Human verification / CAPTCHA / 2FA challenge checks (highest priority)
  const verificationUrl =
    /accounts\.google\.com\/(?:v\d+\/)?signin\/(?:v\d+\/)?challenge/i.test(href) ||
    /google\.com\/sorry\b/i.test(href) ||
    /[/?&](?:recaptcha|captcha|challenge|turnstile)\b/i.test(href)
  const verificationText =
    /(?:verify it['’]?s you|confirm you['’]?re not a robot|i['’]?m not a robot|2-step verification|two-step verification|unusual traffic|complete the security check|验证您的身份|验证这是您本人|人机身份验证|两步验证|异常流量|安全验证)/i.test(
      combined,
    )
  if (page.hasRecaptchaIframe || page.hasTurnstile || verificationUrl || verificationText) {
    return 'verification'
  }

  // 2. Login wall checks
  if (/^https?:\/\/accounts\.google\.com\b/i.test(href)) {
    return 'login'
  }
  const onFlow = href.startsWith(FLOW_ORIGIN)
  if (onFlow) {
    if (
      !page.hasSignInBtn &&
      (page.hasAccountBtn ||
        Boolean(page.detectedEmail) ||
        page.hasCreateBtn ||
        page.hasPromptInput ||
        page.hasStartGenBtn ||
        page.hasProjectsTab ||
        page.isProject)
    ) {
      return 'ready'
    }
    if (page.hasSignInBtn || /(?:^|\b)(?:sign in|log in|登录|登入)(?:\b|$)/i.test(combined)) {
      return 'login'
    }
  }
  return onFlow ? 'ready' : 'login'
}

function selectable(items, mode) {
  const same = items.filter((i) => i.mode === mode)
  const out = []
  same.forEach(({ title }, index) => {
    const normalized = typeof title === 'string' ? title.normalize('NFC').trim() : ''
    if (!normalized || normalized.length > 240) return
    out.push({ title, index })
  })
  return out
}

function sameTitleOccurrenceIndex(items, mode, title, modeIndex) {
  const same = items.filter((i) => i.mode === mode)
  let occ = 0
  for (let i = 0; i < same.length; i++) {
    if (i === modeIndex) return occ
    if (same[i].title === title) occ++
  }
  return 0
}

function reviewChoices(job, items) {
  const before = new Set(job.beforeHashes)
  const pinned = job.mediaHash || job.candidateHash
  return selectable(items, job.mode).filter(({ title }) => {
    const h = itemHash({ mode: job.mode, title })
    return !before.has(h) && (!pinned || pinned === h)
  })
}

function recoveredTitle(job, items) {
  const addedCount = items.length - job.beforeHashes.length
  if (addedCount < 1) return ''
  if (addedCount === 1) {
    const firstItem = selectable(items, job.mode).find((item) => item.index === 0)?.title || ''
    if (firstItem) {
      const candidate = itemHash({ mode: job.mode, title: firstItem })
      if (
        !job.beforeHashes.includes(candidate) &&
        (!job.mediaHash || job.mediaHash === candidate) &&
        (!job.candidateHash || job.candidateHash === candidate)
      ) {
        const remaining = hashes(items.filter((i) => itemHash(i) !== candidate))
        if (remaining.length === job.beforeHashes.length && remaining.every((v, idx) => v === job.beforeHashes[idx])) {
          return firstItem
        }
      }
    }
    // Support regenerating the exact same prompt (items grew by exactly 1 and newest same-mode tile is at index 0).
    const same = items.filter((i) => i.mode === job.mode)
    const newest = same[0]
    if (newest?.title && !job.mediaHash && !job.candidateHash) {
      const idxInAll = items.findIndex((i) => i === newest)
      if (idxInAll >= 0) {
        const remaining = hashes(items.filter((_, idx) => idx !== idxInAll))
        if (remaining.length === job.beforeHashes.length && remaining.every((v, idx) => v === job.beforeHashes[idx])) {
          return newest.title
        }
      }
    }
    return ''
  }
  // Multi-variant batch match (Google Flow 12-14 outputs 2 or 4 variants with identical prompt title)
  const added = items.slice(0, addedCount)
  const firstTitle = typeof added[0]?.title === 'string' ? added[0].title.normalize('NFC').trim() : ''
  if (!firstTitle || firstTitle.length > 240) return ''
  const allSameBatch = added.every(
    (it) => it.mode === job.mode && typeof it.title === 'string' && it.title.normalize('NFC').trim() === firstTitle,
  )
  if (!allSameBatch) return ''
  const candidate = itemHash({ mode: job.mode, title: firstTitle })
  if ((job.mediaHash && job.mediaHash !== candidate) || (job.candidateHash && job.candidateHash !== candidate)) {
    return ''
  }
  const remaining = hashes(items.slice(addedCount))
  if (remaining.length === job.beforeHashes.length && remaining.every((v, idx) => v === job.beforeHashes[idx])) {
    return added[0].title
  }
  return ''
}

// --- Browser Page Expressions (run inside headless/visible Chrome via CDP Runtime.evaluate) ---

export const GOOGLE_ACCOUNT_EMAIL_RE = /Google\s*(?:Account|账号|帳號|帳戶)[\s\S]*?\(([^()\s@]+@[^()\s@]+\.[^()\s@]+)\)/i

export function extractGoogleAccountEmail(text) {
  const m = GOOGLE_ACCOUNT_EMAIL_RE.exec(String(text || ''))
  return m ? m[1].trim() : ''
}

export const PROMPT_INPUT_LABEL_RE =
  /^(?:What do you want to create\?|[你您](?:想|希望)创作什么[？?])|(?:描述您的目标|Describe your goal|撰写提示词|write a prompt|请?描述(?:您的)?(?:图片|视频)内容|Describe (?:your )?(?:image|video))/i

const FIND_PROMPT_EL_SNIPPET = `
  const promptLabelRe = ${PROMPT_INPUT_LABEL_RE.toString()};
  const findPromptEl = (allFn, visibleFn) => {
    const candidates = allFn('textarea, [role="textbox"]');
    const labelOfPrompt = (el) => clean(el?.getAttribute?.('aria-label') || el?.getAttribute?.('placeholder') || '');
    const visibleMatched = candidates.find((el) => visibleFn(el) && promptLabelRe.test(labelOfPrompt(el)));
    if (visibleMatched) return visibleMatched;
    const visibleProse = candidates.filter((el) => {
      if (!visibleFn(el)) return false;
      const isTextbox = String(el?.getAttribute?.('role') || '').toLowerCase() === 'textbox';
      const cls = String(el?.className || '');
      const isPm = /\\bProseMirror\\b/.test(cls) || Boolean(el?.classList?.contains?.('ProseMirror'));
      return isTextbox && isPm;
    });
    if (visibleProse.length === 1) return visibleProse[0];
    return candidates.find((el) => promptLabelRe.test(labelOfPrompt(el))) || null;
  };
`

export const DISMISS_CHANGELOG_EXPRESSION = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clean = (s) => String(s || '').replace(/[\\u200b\\ufeff]/g, '').trim();
  const textsOf = (el) => [
    clean(el?.getAttribute?.('aria-label')),
    clean(el?.getAttribute?.('title')),
    clean(el?.innerText),
    clean(el?.textContent),
  ].filter(Boolean);
  const isVisible = (el) => {
    if (!el) return false;
    if (el.hidden === true || el.hasAttribute?.('hidden')) return false;
    try {
      const st = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
      if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) return false;
      const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      if (r && (r.width <= 0 || r.height <= 0)) return false;
    } catch {}
    return true;
  };
  const unsafeRe = /(?:recaptcha|captcha|turnstile|verify it['’]?s you|not a robot|2-step verification|two-step verification|sign in|log in|人机身份验证|人机验证|安全验证|两步验证|验证您的身份|验证这是您本人|异常流量|登录|登入)/i;
  const changelogTextRe = /(?:更新日志|更新日誌|What['’]?s new|Release notes|查看所有更新日志|View all changelogs)/i;
  const walkthroughSkipRe = /^(?:跳过|跳過|Skip)$/i;
  const walkthroughBtnRe = /^(?:跳过|跳過|Skip|完成|Done|知道了|Got it|关闭|關閉|Close)$/i;
  const dismissBtnRe = /^(?:开始使用|開始使用|Get started|Got it|知道了|关闭|關閉|Close)$/i;

  const isSafeDialog = (dlg) => {
    const iframes = Array.from(dlg.querySelectorAll?.('iframe') || []);
    const hasUnsafeIframe = iframes.some((f) => {
      const src = String(f.getAttribute?.('src') || '');
      const title = String(f.getAttribute?.('title') || '');
      return /(?:recaptcha|captcha|challenges\\.cloudflare\\.com|turnstile|accounts\\.google\\.com)/i.test(src + ' ' + title);
    });
    const hasUnsafeNode = Boolean(dlg.querySelector?.('.g-recaptcha, #recaptcha, .cf-turnstile'));
    const dlgText = clean(dlg.innerText || dlg.textContent || '');
    return !(hasUnsafeIframe || hasUnsafeNode || unsafeRe.test(dlgText));
  };

  let dismissed = false;
  let lastButtonText = '';
  const dismissedKinds = [];

  for (let round = 0; round < 3; round++) {
    let acted = false;

    // 1. Safe walkthrough guide overlay (.walkthrough-dialog)
    const walkthroughs = Array.from(document.querySelectorAll('.walkthrough-dialog')).filter(isVisible);
    for (const dlg of walkthroughs) {
      if (!isSafeDialog(dlg)) continue;
      const btns = Array.from(dlg.querySelectorAll?.('button, [role="button"]') || []).filter(isVisible);
      const btn =
        btns.find((b) => textsOf(b).some((t) => walkthroughSkipRe.test(t))) ||
        btns.find((b) => textsOf(b).some((t) => walkthroughBtnRe.test(t)));
      if (!btn) continue;
      lastButtonText = clean(btn.innerText || btn.textContent || btn.getAttribute?.('aria-label') || '');
      btn.click();
      dismissed = true;
      dismissedKinds.push('walkthrough');
      acted = true;
      await sleep(300);
      break;
    }
    if (acted) continue;

    // 2. Safe changelog dialog (mat-dialog-container / [role="dialog"])
    const dialogs = Array.from(document.querySelectorAll('mat-dialog-container, [role="dialog"]')).filter(isVisible);
    for (const dialog of dialogs) {
      if (!isSafeDialog(dialog)) continue;
      const iframes = Array.from(dialog.querySelectorAll?.('iframe') || []);
      const dialogText = clean(dialog.innerText || dialog.textContent || '');
      const hasChangelogIframe = iframes.some((f) => /changelogs\\//i.test(String(f.getAttribute?.('src') || '')));
      if (!hasChangelogIframe && !changelogTextRe.test(dialogText)) continue;
      const btns = Array.from(dialog.querySelectorAll?.('button, [role="button"]') || []).filter(isVisible);
      const btn = btns.find((b) => textsOf(b).some((t) => dismissBtnRe.test(t)));
      if (!btn) continue;
      lastButtonText = clean(btn.innerText || btn.textContent || btn.getAttribute?.('aria-label') || '');
      btn.click();
      dismissed = true;
      dismissedKinds.push('changelog');
      acted = true;
      await sleep(300);
      break;
    }
    if (!acted) break;
  }

  const stillWalkthrough = Array.from(document.querySelectorAll('.walkthrough-dialog')).filter(isVisible).some(isSafeDialog);
  const stillChangelog = Array.from(document.querySelectorAll('mat-dialog-container, [role="dialog"]'))
    .filter(isVisible)
    .some((d) => {
      if (!isSafeDialog(d)) return false;
      const iframes = Array.from(d.querySelectorAll?.('iframe') || []);
      const dText = clean(d.innerText || d.textContent || '');
      return iframes.some((f) => /changelogs\\//i.test(String(f.getAttribute?.('src') || ''))) || changelogTextRe.test(dText);
    });

  return {
    dismissed,
    confirmedGone: !stillWalkthrough && !stillChangelog,
    ...(lastButtonText ? { buttonText: lastButtonText } : {}),
    dismissedKinds,
  };
})()`

export const INSPECT_PAGE_EXPRESSION = `(() => {
  const clean = (s) => String(s || '').replace(/[\\u200b\\ufeff]/g, '').trim();
  const labelOf = (el) => clean(el?.getAttribute?.('aria-label') || el?.getAttribute?.('title') || el?.textContent || '');
  const textsOf = (el) => [
    clean(el?.getAttribute?.('aria-label')),
    clean(el?.getAttribute?.('title')),
    clean(el?.innerText),
    clean(el?.textContent),
  ].filter(Boolean);
  const href = String(location.href || '');
  const title = clean(document.title || '');
  const isProject = /^https:\\/\\/flow\\.google\\.com\\/(?:u\\/(?:0|[1-9]\\d?)\\/)?project\\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\\/?$/.test(href);
  const isHome = /^https:\\/\\/flow\\.google\\.com\\/(?:u\\/(?:0|[1-9]\\d?)\\/)?(?:\\?[^#]*)?$/.test(href);

  const isVisibleEl = (el) => {
    if (!el) return false;
    if (el.hidden === true || el.hasAttribute?.('hidden')) return false;
    try {
      const st = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
      if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) return false;
      const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      if (rect && (rect.width <= 0 || rect.height <= 0)) return false;
    } catch {}
    return true;
  };
  const hasRecaptchaIframe = Array.from(
    document.querySelectorAll('iframe[src*="recaptcha"], iframe[title*="reCAPTCHA"], .g-recaptcha, #recaptcha')
  ).some((el) => {
    const src = String(el.getAttribute?.('src') || '');
    if (/\\/recaptcha\\/(?:api2|enterprise)\\/anchor\\b/i.test(src) && (!isVisibleEl(el) || el.closest?.('.grecaptcha-badge'))) {
      return false;
    }
    return isVisibleEl(el);
  });
  const hasTurnstile = Array.from(
    document.querySelectorAll('iframe[src*="challenges.cloudflare.com"], .cf-turnstile')
  ).some((el) => isVisibleEl(el));
  const unsafeDialogRe = /(?:recaptcha|captcha|turnstile|verify it['’]?s you|not a robot|2-step verification|two-step verification|sign in|log in|人机身份验证|人机验证|安全验证|两步验证|验证您的身份|验证这是您本人|异常流量|登录|登入)/i;
  const changelogDialogRe = /(?:更新日志|更新日誌|What['’]?s new|Release notes|查看所有更新日志|View all changelogs)/i;
  const isSafeDialogEl = (dialog) => {
    const iframes = Array.from(dialog.querySelectorAll?.('iframe') || []);
    const hasUnsafeIframe = iframes.some((f) =>
      /(?:recaptcha|captcha|challenges\\.cloudflare\\.com|turnstile|accounts\\.google\\.com)/i.test(
        String(f.getAttribute?.('src') || '') + ' ' + String(f.getAttribute?.('title') || '')
      )
    );
    const hasUnsafeNode = Boolean(dialog.querySelector?.('.g-recaptcha, #recaptcha, .cf-turnstile'));
    const dText = clean(dialog.innerText || dialog.textContent || '');
    return !(hasUnsafeIframe || hasUnsafeNode || unsafeDialogRe.test(dText));
  };
  const hasChangelogDialog = Array.from(document.querySelectorAll('mat-dialog-container, [role="dialog"]'))
    .filter(isVisibleEl)
    .some((dialog) => {
      if (!isSafeDialogEl(dialog)) return false;
      const iframes = Array.from(dialog.querySelectorAll?.('iframe') || []);
      const dText = clean(dialog.innerText || dialog.textContent || '');
      return iframes.some((f) => /changelogs\\//i.test(String(f.getAttribute?.('src') || ''))) || changelogDialogRe.test(dText);
    });
  const hasWalkthroughDialog = Array.from(document.querySelectorAll('.walkthrough-dialog'))
    .filter(isVisibleEl)
    .some(isSafeDialogEl);
  const bodySample = clean(document.body?.innerText || '').slice(0, 1500);

  const buttons = Array.from(document.querySelectorAll('button, [role="button"], a[role="button"]'));
  const accountEls = Array.from(document.querySelectorAll('button, [role="button"], a[role="button"], a[aria-label], a[title]'));
  const accountDetailsRe = /^(Account details|账号详情|帳號詳細資料|帳戶詳細資料)$/i;
  const googleAcctEmailRe = /Google\\s*(?:Account|账号|帳號|帳戶)[\\s\\S]*?\\(([^()\\s@]+@[^()\\s@]+\\.[^()\\s@]+)\\)/i;
  const googleAcctLabelRe = /^Google\\s*(?:Account|账号|帳號|帳戶)(?:[:：\\s]|$)/i;

  let detectedEmail = '';
  let hasAccountBtn = false;
  for (const el of accountEls) {
    for (const txt of textsOf(el)) {
      if (accountDetailsRe.test(txt) || googleAcctLabelRe.test(txt)) {
        hasAccountBtn = true;
      }
      if (!detectedEmail) {
        const m = googleAcctEmailRe.exec(txt);
        if (m) {
          detectedEmail = m[1].trim();
          hasAccountBtn = true;
        }
      }
    }
  }

  const createBtnRe = /(?:^|\\n|add(?:_[a-z0-9_]+)?\\s*)(?:New project|新建项目|创建项目|新项目|新增專案|建立專案)$/i;
  const signInBtnRe = /^(Sign in|Sign in with Google|Log in|登录|登入|使用 Google 账号登录)$/i;
  const startGenBtnRe = /(?:^|\\n|arrow_forward\\s*)(?:Start generation|开始生成|開始生成)$/i;
  const projectsTabRe = /(?:^|\\n|grid_view\\s*)(?:Projects|项目|專案)$/i;

  const hasCreateBtn = buttons.some((b) => textsOf(b).some((t) => createBtnRe.test(t)));
  const hasSignInBtn = buttons.some((b) => textsOf(b).some((t) => signInBtnRe.test(t)));
  const hasStartGenBtn = buttons.some((b) => isVisibleEl(b) && textsOf(b).some((t) => startGenBtnRe.test(t)));
  const tabEls = Array.from(document.querySelectorAll('button, [role="tab"], [role="radio"], [role="button"]'));
  const hasProjectsTab = tabEls.some((el) => textsOf(el).some((t) => projectsTabRe.test(t)));

${FIND_PROMPT_EL_SNIPPET}
  const promptEl = findPromptEl((sel) => Array.from(document.querySelectorAll(sel)), isVisibleEl);
  const hasPromptInput = Boolean(promptEl);

  const flowAgentEl = Array.from(document.querySelectorAll('input[type="checkbox"], [role="checkbox"], [role="switch"]')).find((el) =>
    /^Flow (?:Agent|智能体)$/i.test(labelOf(el))
  );
  const flowAgentChecked = Boolean(
    flowAgentEl && (flowAgentEl.checked === true || flowAgentEl.getAttribute('aria-checked') === 'true')
  );

  // Strict h1 preference (skip date-group h2 headings)
  const h1Els = Array.from(document.querySelectorAll('h1, [role="heading"][aria-level="1"]'));
  const visibleH1List = h1Els
    .filter(isVisibleEl)
    .map((el) => clean(el.textContent || el.getAttribute('aria-label') || ''))
    .filter((t) => t.length > 0 && t.length <= 160);
  const h1List = visibleH1List.length
    ? visibleH1List
    : h1Els
        .map((el) => clean(el.textContent || el.getAttribute('aria-label') || ''))
        .filter((t) => t.length > 0 && t.length <= 160);
  const h1Title = h1List[0] || '';

  // Projects list when on Flow home
  const seenUrls = new Set();
  const projects = [];
  const isIconEl = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'MAT-ICON' || tag === 'SVG') return true;
    if (el.getAttribute?.('aria-hidden') === 'true') return true;
    const cls = String(el.className || '');
    return /\\b(?:mat-icon|google-symbols|material-icons|material-symbols-\\w+)\\b/.test(cls);
  };
  const collectCleanTextParts = (root) => {
    const parts = [];
    if (!root || !root.childNodes || !root.childNodes.length) return parts;
    const walk = (n) => {
      if (!n) return;
      if (n.nodeType === 3) {
        const t = clean(n.nodeValue);
        if (t) parts.push(t);
        return;
      }
      if (n.nodeType === 1) {
        if (isIconEl(n)) return;
        for (const c of Array.from(n.childNodes || [])) walk(c);
      }
    };
    walk(root);
    return parts;
  };
  const genericLinkRe = /^(?:Open project|打开项目|開啟專案|打开|Open|edit|delete|more_vert|folder|folder_open|grid_view|add|arrow_drop_down|image|videocam|movie|spark|库|庫|Library|Assets|素材库|修改项目标题|删除项目|Rename project|Delete project)$/i;
  const iconWordRe = /^[a-z][a-z0-9_]{1,30}$/;
  const stripIconPrefix = (s) =>
    clean(s).replace(/^(?:folder|folder_open|grid_view|add|more_vert|arrow_drop_down|image|videocam|movie|spark)\\s+/i, '').trim();
  const isValidProjectTitle = (s) => {
    const t = clean(s);
    if (!t || t.length > 120) return false;
    if (genericLinkRe.test(t) || iconWordRe.test(t)) return false;
    return true;
  };
  const pickValidLine = (raw) => {
    for (const part of String(raw || '').split('\\n')) {
      const candidate = stripIconPrefix(part);
      if (isValidProjectTitle(candidate)) return candidate.slice(0, 120);
    }
    return '';
  };
  const resolveProjectTitle = (a) => {
    const directHeading = a.querySelector?.('h2,h3,h4,[role="heading"]');
    const directParts = [
      clean(a.getAttribute('aria-label') || ''),
      ...(directHeading ? collectCleanTextParts(directHeading) : []),
      clean(directHeading?.innerText || directHeading?.textContent || ''),
      ...collectCleanTextParts(a),
      clean(a.innerText || a.textContent || ''),
    ];
    for (const c of directParts) {
      const line = pickValidLine(c);
      if (line) return line;
    }
    let cur = a.parentElement;
    for (let depth = 0; depth < 4 && cur; depth++) {
      const headingEl = cur.querySelector?.('h2,h3,h4,[role="heading"]');
      if (headingEl) {
        for (const hPart of [...collectCleanTextParts(headingEl), clean(headingEl.innerText || headingEl.textContent || '')]) {
          const line = pickValidLine(hPart);
          if (line) return line;
        }
      }
      for (const cleanPart of collectCleanTextParts(cur)) {
        const line = pickValidLine(cleanPart);
        if (line) return line;
      }
      const raw = clean(cur.innerText || '');
      if (raw && raw.length <= 400) {
        const line = pickValidLine(raw);
        if (line) return line;
      }
      cur = cur.parentElement;
    }
    return '未命名项目';
  };
  if (isHome) {
    for (const a of Array.from(document.querySelectorAll('a[href*="/project/"]'))) {
      let full = '';
      try { full = new URL(a.getAttribute('href'), location.origin).href.replace(/\\/$/, ''); } catch {}
      if (!full || seenUrls.has(full)) continue;
      if (!/^https:\\/\\/flow\\.google\\.com\\/(?:u\\/(?:0|[1-9]\\d?)\\/)?project\\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(full)) continue;
      seenUrls.add(full);
      projects.push({ url: full, title: resolveProjectTitle(a) });
    }
  }

  // Media items on project page (same accessible labels as flow-mac-ui + Flow 12-14 video tiles)
  const items = [];
  const seenTiles = new Set();
  const videoMarkerRe = /^(?:Generated video|生成的视频|Generated video thumbnail|生成的视频缩略图|Tile displaying a user's video|显示用户视频的图块|Video thumbnail|视频缩略图)$/i;
  const imageMarkerRe = /^(?:Tile displaying a user's image|显示用户图片的图块)$/i;
  const findTileTitle = (node) => {
    let cur = node?.parentElement;
    let fallback = null;
    for (let i = 0; i < 8 && cur; i++) {
      const aria = clean(cur.getAttribute?.('aria-label') || '');
      if (aria && !videoMarkerRe.test(aria) && !imageMarkerRe.test(aria)) {
        if (String(cur.tagName || '').toUpperCase() === 'FLOW-GRID-TILE-CONTAINER') {
          return { tile: cur, title: aria };
        }
        if (!fallback) fallback = { tile: cur, title: aria };
      }
      cur = cur.parentElement;
    }
    return fallback;
  };
  for (const el of Array.from(document.querySelectorAll('[aria-label], img[alt]'))) {
    const lbl = clean(el.getAttribute('aria-label') || el.getAttribute('alt') || '');
    let mode = null;
    if (videoMarkerRe.test(lbl)) mode = 'video';
    else if (imageMarkerRe.test(lbl)) mode = 'image';
    if (!mode) continue;
    const found = findTileTitle(el);
    if (!found || seenTiles.has(found.tile)) continue;
    seenTiles.add(found.tile);
    items.push({ title: found.title, mode });
  }
  for (const tile of Array.from(document.querySelectorAll('flow-grid-tile-container'))) {
    if (seenTiles.has(tile)) continue;
    const aria = clean(tile.getAttribute?.('aria-label') || '');
    if (!aria || videoMarkerRe.test(aria) || imageMarkerRe.test(aria)) continue;
    const hasVideoEl = Boolean(tile.querySelector?.('video'));
    if (hasVideoEl) {
      seenTiles.add(tile);
      items.push({ title: aria, mode: 'video' });
    }
  }

  // Queue & progress detection
  let pending = 0;
  let queued = false;
  let percent = null;
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const txt = clean(node.nodeValue);
    if (!txt || txt.length > 40) continue;
    if (/^(?:Queued|In queue|排队中|正在排队|已排队|已加入队列)$/i.test(txt)) {
      queued = true;
      pending = Math.max(pending, 1);
    } else if (/^(?:100|[1-9]?\\d)%$/.test(txt)) {
      percent = parseInt(txt, 10);
      pending = Math.max(pending, 1);
    }
  }

  return {
    href,
    title,
    isProject,
    isHome,
    h1Title,
    projects,
    items,
    pending,
    queued,
    percent,
    hasRecaptchaIframe,
    hasTurnstile,
    hasChangelogDialog,
    hasWalkthroughDialog,
    bodySample,
    hasAccountBtn,
    detectedEmail,
    hasCreateBtn,
    hasSignInBtn,
    hasPromptInput,
    hasStartGenBtn,
    hasProjectsTab,
    flowAgentChecked,
  };
})()`

export const CLICK_PROJECTS_TAB_EXPRESSION = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clean = (s) => String(s || '').replace(/[\\u200b\\ufeff]/g, '').trim();
  const textsOf = (el) => [
    clean(el?.getAttribute?.('aria-label')),
    clean(el?.getAttribute?.('title')),
    clean(el?.innerText),
    clean(el?.textContent),
  ].filter(Boolean);
  const tabRe = /(?:^|\\n|grid_view\\s*)(?:Projects|项目|專案)$/i;
  const tab = Array.from(document.querySelectorAll('button, [role="tab"], [role="radio"], [role="button"]'))
    .find((el) => textsOf(el).some((t) => tabRe.test(t)));
  if (!tab) return { clicked: false, reason: 'no_projects_tab' };
  tab.click();
  await sleep(1100);
  return { clicked: true };
})()`

export const READ_ACCOUNT_EXPRESSION = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clean = (s) => String(s || '').replace(/[\\u200b\\ufeff]/g, '').trim();
  const labelOf = (el) => clean(el?.getAttribute?.('aria-label') || el?.getAttribute?.('title') || el?.textContent || '');
  const textsOf = (el) => [
    clean(el?.getAttribute?.('aria-label')),
    clean(el?.getAttribute?.('title')),
    clean(el?.textContent),
  ].filter(Boolean);
  const findBtn = (re) => Array.from(document.querySelectorAll('button, [role="button"]')).find((b) => re.test(labelOf(b)));

  const openBtn = findBtn(/^(Account details|账号详情|帳號詳細資料|帳戶詳細資料)$/i);
  if (!openBtn) {
    const googleAcctEmailRe = /Google\\s*(?:Account|账号|帳號|帳戶)[\\s\\S]*?\\(([^()\\s@]+@[^()\\s@]+\\.[^()\\s@]+)\\)/i;
    let email = '';
    for (const el of Array.from(document.querySelectorAll('button, [role="button"], a[role="button"], a[aria-label], a[title]'))) {
      for (const txt of textsOf(el)) {
        const m = googleAcctEmailRe.exec(txt);
        if (m) {
          email = m[1].trim();
          break;
        }
      }
      if (email) break;
    }
    return { ok: Boolean(email), email, credits: null, reason: email ? 'home_account_button' : 'no_account_button' };
  }
  openBtn.click();

  let email = '';
  let credits = null;
  for (let i = 0; i < 12; i++) {
    await sleep(i === 0 ? 300 : 180);
    const panel = Array.from(document.querySelectorAll('[role="dialog"], [role="region"], [aria-label]')).find((el) =>
      /^(Account settings|账号设置|帳戶設定|帳號設定)$/i.test(clean(el.getAttribute('aria-label') || ''))
    );
    const scope = panel || document.body;
    const text = clean(scope?.innerText || '');
    const emailMatch = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}/);
    if (emailMatch) email = emailMatch[0];
    const linksAndText = [
      ...Array.from(scope.querySelectorAll('a, [role="link"]')).map((el) => labelOf(el)),
      ...text.split(/\\n+/),
    ];
    for (const line of linksAndText) {
      const m = /^(\\d{1,3}(?:,\\d{3})+|\\d+)\\s*(?:个\\s*|個\\s*)?Google Flow\\s*(?:credits?|点数|點數|积分|積分)$/i.exec(clean(line));
      if (m) {
        credits = Number(m[1].replace(/,/g, ''));
        break;
      }
    }
    if (email && (credits !== null || i >= 6)) break;
  }

  const closeBtn = findBtn(/^(Close account panel|关闭账号面板|關閉帳號面板|關閉帳戶面板)$/i);
  if (closeBtn) closeBtn.click();
  await sleep(160);
  return { ok: Boolean(email), email, credits };
})()`

export function matchesSlashTriggerMode(triggerText, mode, promptAria = '') {
  const txt = String(triggerText || '').trim()
  const aria = String(promptAria || '').trim()
  const isVideoSignal = /(?:omni|veo|视频|影片|video|\b\d+\s*(?:秒|sec|seconds?)\b)/i.test(txt) || /(?:视频|video)/i.test(aria)
  const isImageSignal = /(?:nano\s*banana|imagen|图片|图像|image)/i.test(txt) || /(?:图片|图像|image)/i.test(aria)
  if (mode === 'video') return isVideoSignal
  return isImageSignal && !isVideoSignal
}

export const INSPECT_SLASH_STATE_EXPRESSION = `(() => {
  const clean = (s) => String(s || '').replace(/[\\u200b\\ufeff]/g, '').trim();
  const all = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const isVisible = (el) => {
    if (!el) return false;
    if (el.hidden === true || el.hasAttribute?.('hidden')) return false;
    try {
      const st = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
      if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) return false;
      const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      if (r && (r.width <= 0 || r.height <= 0)) return false;
    } catch {}
    return true;
  };
  const rectOf = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return null;
    return {
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
      cx: Math.round(r.left + r.width / 2),
      cy: Math.round(r.top + r.height / 2),
    };
  };
  const trigRe = new RegExp('^(?:' + 'Settings' + '\\\\s+trigger|生成' + '设置|设置触发器)$', 'i');
  const removeCmdRe = /^(?:移除命令|Remove command)$/i;
  const buttons = all('button, [role="button"]');
  const triggerBtn = buttons.find((b) => isVisible(b) && trigRe.test(clean(b.getAttribute?.('aria-label') || b.getAttribute?.('title') || '')));
  const removeBtn = buttons.find((b) => isVisible(b) && removeCmdRe.test(clean(b.getAttribute?.('aria-label') || b.getAttribute?.('title') || '')));

${FIND_PROMPT_EL_SNIPPET}
  const promptEl = findPromptEl(all, isVisible);
  const promptText = clean(
    promptEl
      ? ('value' in promptEl && typeof promptEl.value === 'string'
          ? promptEl.value
          : (promptEl.innerText || promptEl.textContent || ''))
      : ''
  );
  const promptAria = clean(promptEl?.getAttribute?.('aria-label') || promptEl?.getAttribute?.('placeholder') || '');

  return {
    slashState: true,
    hasVisibleTrigger: Boolean(triggerBtn),
    triggerText: triggerBtn ? clean(triggerBtn.innerText || triggerBtn.textContent || '') : '',
    triggerRect: rectOf(triggerBtn),
    hasRemoveCommandBtn: Boolean(removeBtn),
    removeCommandRect: rectOf(removeBtn),
    hasPromptInput: Boolean(promptEl),
    promptRect: rectOf(promptEl),
    promptText,
    promptAria,
  };
})()`

export function buildFindSlashMenuItemExpression(mode) {
  const cmd = mode === 'video' ? '/video' : '/image'
  return `(() => {
    const targetCmd = ${JSON.stringify(cmd)};
    const clean = (s) => String(s || '').replace(/[\\u200b\\ufeff]/g, '').trim();
    const isVisible = (el) => {
      if (!el) return false;
      if (el.hidden === true || el.hasAttribute?.('hidden')) return false;
      try {
        const st = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
        if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) return false;
        const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        if (r && (r.width <= 0 || r.height <= 0)) return false;
      } catch {}
      return true;
    };
    const rectOf = (el) => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return null;
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return null;
      return {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
        cx: Math.round(r.left + r.width / 2),
        cy: Math.round(r.top + r.height / 2),
      };
    };
    const candidates = Array.from(
      document.querySelectorAll('[role="option"], [role="menuitem"], .cdk-overlay-container button, .cdk-overlay-container li, [role="listbox"] > *')
    ).filter(isVisible);
    const cmdRe = new RegExp('(?:^|\\\\s)' + targetCmd.replace('/', '\\\\/') + '(?:\\\\s|$)', 'i');
    let match = candidates.find((el) => cmdRe.test(clean(el.innerText || el.textContent || '')));
    if (!match) {
      match = candidates.find((el) => clean(el.innerText || el.textContent || '').toLowerCase().includes(targetCmd));
    }
    if (!match) return { ok: false };
    const rect = rectOf(match);
    if (!rect) return { ok: false };
    return {
      ok: true,
      cmd: targetCmd,
      text: clean(match.innerText || match.textContent || ''),
      rect,
    };
  })()`
}

/**
 * Ensures Google Flow 12-14 is switched into direct `/image` or `/video` slash mode
 * (bypassing the default Agent chat composer) so visible `设置触发器` + `移除命令` are active.
 * Safe no-op on legacy Flow UI or unit-test mocks that already expose a visible trigger without slash commands.
 */
export async function ensureDirectSlashMode(
  cdp,
  mode,
  { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), dismissDialogs = true } = {},
) {
  const targetMode = mode === 'video' ? 'video' : 'image'
  const targetCmd = `/${targetMode}`

  // 1. Dismiss safe changelog / walkthrough dialogs first (never touches CAPTCHA/login)
  if (dismissDialogs) {
    try {
      await cdp.evaluate(DISMISS_CHANGELOG_EXPRESSION, { timeoutMs: 8000, allowSpawn: false })
    } catch {}
  }

  const readState = async () => {
    const res = await cdp.evaluate(INSPECT_SLASH_STATE_EXPRESSION, { timeoutMs: 10_000, allowSpawn: false })
    return res?.value || null
  }

  let st = await readState()
  if (!st || st.slashState !== true) {
    return { ok: true, skipped: true }
  }

  // Already in exact direct slash mode
  if (st.hasVisibleTrigger && matchesSlashTriggerMode(st.triggerText, targetMode, st.promptAria)) {
    return { ok: true, alreadyActive: true, mode: targetMode, triggerText: st.triggerText }
  }

  // Legacy Flow UI (has visible trigger without a slash command remove button -> popover handles Image/Video radio)
  if (st.hasVisibleTrigger && !st.hasRemoveCommandBtn) {
    return { ok: true, legacyUi: true, mode: targetMode, triggerText: st.triggerText }
  }

  // 2. If another slash command is active (e.g. switching /image <-> /video), click Remove command first
  if (st.hasRemoveCommandBtn && st.removeCommandRect && typeof cdp.clickPoint === 'function') {
    await cdp.clickPoint(st.removeCommandRect.cx, st.removeCommandRect.cy, { button: 'left' })
    await sleep(250)
    st = await readState()
    if (!st || st.slashState !== true) {
      return { ok: true, skipped: true }
    }
  }

  // 3. Click visible .ProseMirror composer, clear any residual text, and type /image or /video
  if (!st.promptRect || typeof cdp.clickPoint !== 'function') {
    return { ok: false, error: 'CONTROL' }
  }

  if (typeof cdp.clearAndInsertText === 'function') {
    await cdp.clearAndInsertText(st.promptRect.cx, st.promptRect.cy, targetCmd, { skipClear: !st.promptText })
  } else if (typeof cdp.insertText === 'function') {
    await cdp.clickPoint(st.promptRect.cx, st.promptRect.cy, { button: 'left' })
    await sleep(80)
    await cdp.insertText(targetCmd)
  } else {
    return { ok: true, skipped: true }
  }

  // 4. Wait for "Direct generation · skips agent" slash popup and click matching /image or /video option
  let menuHit = null
  for (let i = 0; i < 4; i++) {
    await sleep(i === 0 ? 400 : 200)
    const found = await cdp.evaluate(buildFindSlashMenuItemExpression(targetMode), {
      timeoutMs: 8000,
      allowSpawn: false,
    })
    if (found?.value?.ok && found.value.rect) {
      menuHit = found.value
      break
    }
  }

  if (!menuHit?.rect) {
    // Clean up residual "/video" or "/image" text so we don't leave a dirty draft
    if (typeof cdp.clearAndInsertText === 'function') {
      await cdp.clearAndInsertText(st.promptRect.cx, st.promptRect.cy, '', { skipClear: false }).catch(() => {})
    }
    return { ok: false, error: 'CONTROL', reason: 'slash_menu_not_found' }
  }

  await cdp.clickPoint(menuHit.rect.cx, menuHit.rect.cy, { button: 'left' })
  await sleep(450)

  // 5. Verify visible Settings trigger & Remove command appeared
  let finalSt = await readState()
  for (let i = 0; i < 3; i++) {
    if (finalSt?.hasVisibleTrigger && matchesSlashTriggerMode(finalSt.triggerText, targetMode, finalSt.promptAria)) {
      return {
        ok: true,
        switched: true,
        mode: targetMode,
        triggerText: finalSt.triggerText,
        hasRemoveCommandBtn: Boolean(finalSt.hasRemoveCommandBtn),
      }
    }
    await sleep(200)
    finalSt = await readState()
  }

  return {
    ok: Boolean(finalSt?.hasVisibleTrigger),
    switched: Boolean(finalSt?.hasVisibleTrigger),
    mode: targetMode,
    triggerText: finalSt?.triggerText || '',
    hasRemoveCommandBtn: Boolean(finalSt?.hasRemoveCommandBtn),
  }
}

export function buildQuoteExpression(mode) {
  const modeStr = mode === 'video' ? 'video' : 'image'
  return `(async () => {
    const mode = ${JSON.stringify(modeStr)};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const clean = (s) => String(s || '').replace(/[\\u200b\\ufeff]/g, '').trim();
    const isVisible = (el) => {
      if (!el) return false;
      if (el.hidden === true || el.hasAttribute?.('hidden')) return false;
      try {
        const st = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
        if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) return false;
        const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        if (r && (r.width <= 0 || r.height <= 0)) return false;
      } catch {}
      return true;
    };
    const isIconEl = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const tag = String(el.tagName || '').toUpperCase();
      if (tag === 'MAT-ICON' || tag === 'SVG') return true;
      if (el.getAttribute?.('aria-hidden') === 'true') return true;
      const cls = String(el.className || '');
      return /\\b(?:mat-icon|google-symbols|material-icons|material-symbols-\\w+)\\b/.test(cls);
    };
    const visibleTextOf = (el) => {
      if (!el) return '';
      const parts = [];
      if (el.childNodes && el.childNodes.length > 0) {
        const walk = (n) => {
          if (!n) return;
          if (n.nodeType === 3) {
            const t = clean(n.nodeValue);
            if (t) parts.push(t);
            return;
          }
          if (n.nodeType === 1) {
            if (isIconEl(n)) return;
            for (const c of Array.from(n.childNodes || [])) walk(c);
          }
        };
        walk(el);
      }
      if (parts.length) return clean(parts.join(' '));
      return clean(el.innerText || el.textContent || '');
    };
    const cleanUiText = (el) => {
      if (!el) return '';
      const aria = clean(el.getAttribute?.('aria-label') || el.getAttribute?.('title') || '');
      if (aria) return aria;
      return visibleTextOf(el);
    };
    const all = (sel, root = document) => Array.from(root.querySelectorAll(sel));
    const findVisibleEl = (sel, re, root = document) => all(sel, root).find((el) => isVisible(el) && re.test(cleanUiText(el)));
    const findAnyEl = (sel, re, root = document) => findVisibleEl(sel, re, root) || all(sel, root).find((el) => re.test(cleanUiText(el)));
    const isChecked = (el) => Boolean(el && (el.getAttribute('aria-checked') === 'true' || el.getAttribute('data-state') === 'checked' || el.checked === true));

    // Inline safe changelog & walkthrough dismiss guard (NEVER touches CAPTCHA / login / verification dialogs)
    const unsafeDlgRe = /(?:recaptcha|captcha|turnstile|verify it['’]?s you|not a robot|2-step verification|two-step verification|sign in|log in|人机身份验证|人机验证|安全验证|两步验证|验证您的身份|验证这是您本人|异常流量|登录|登入)/i;
    const changelogDlgRe = /(?:更新日志|更新日誌|What['’]?s new|Release notes|查看所有更新日志|View all changelogs)/i;
    const walkthroughSkipRe = /^(?:跳过|跳過|Skip)$/i;
    const walkthroughBtnRe = /^(?:跳过|跳過|Skip|完成|Done|知道了|Got it|关闭|關閉|Close)$/i;
    const dismissBtnRe = /^(?:开始使用|開始使用|Get started|Got it|知道了|关闭|關閉|Close)$/i;
    const btnTextsOf = (el) => [
      clean(el?.getAttribute?.('aria-label')),
      clean(el?.getAttribute?.('title')),
      clean(el?.innerText),
      clean(el?.textContent),
    ].filter(Boolean);
    const isSafeDlg = (dlg) => {
      const iframes = Array.from(dlg.querySelectorAll?.('iframe') || []);
      const unsafeIframe = iframes.some((f) => /(?:recaptcha|captcha|challenges\\.cloudflare\\.com|turnstile|accounts\\.google\\.com)/i.test(String(f.getAttribute?.('src') || '') + ' ' + String(f.getAttribute?.('title') || '')));
      const unsafeNode = Boolean(dlg.querySelector?.('.g-recaptcha, #recaptcha, .cf-turnstile'));
      const dTxt = clean(dlg.innerText || dlg.textContent || '');
      return !(unsafeIframe || unsafeNode || unsafeDlgRe.test(dTxt));
    };
    for (let round = 0; round < 3; round++) {
      let acted = false;
      for (const dlg of all('.walkthrough-dialog').filter(isVisible)) {
        if (!isSafeDlg(dlg)) continue;
        const wBtns = Array.from(dlg.querySelectorAll?.('button, [role="button"]') || []).filter(isVisible);
        const wBtn =
          wBtns.find((b) => btnTextsOf(b).some((t) => walkthroughSkipRe.test(t))) ||
          wBtns.find((b) => btnTextsOf(b).some((t) => walkthroughBtnRe.test(t)));
        if (wBtn) {
          wBtn.click();
          acted = true;
          await sleep(300);
          break;
        }
      }
      if (acted) continue;
      for (const dlg of all('mat-dialog-container, [role="dialog"]').filter(isVisible)) {
        if (!isSafeDlg(dlg)) continue;
        const iframes = Array.from(dlg.querySelectorAll?.('iframe') || []);
        const dTxt = clean(dlg.innerText || dlg.textContent || '');
        if (!iframes.some((f) => /changelogs\\//i.test(String(f.getAttribute?.('src') || ''))) && !changelogDlgRe.test(dTxt)) continue;
        const dBtn = Array.from(dlg.querySelectorAll?.('button, [role="button"]') || []).find((b) => isVisible(b) && btnTextsOf(b).some((t) => dismissBtnRe.test(t)));
        if (dBtn) {
          dBtn.click();
          acted = true;
          await sleep(300);
          break;
        }
      }
      if (!acted) break;
    }

${FIND_PROMPT_EL_SNIPPET}
    const promptEl = findPromptEl(all, isVisible);
    const existingText = clean(promptEl ? ('value' in promptEl && typeof promptEl.value === 'string' ? promptEl.value : promptEl.textContent) : '');
    if (existingText) return { error: 'DRAFT' };

    const agentEl = findVisibleEl('input[type="checkbox"], [role="checkbox"], [role="switch"]', /^Flow (?:Agent|智能体)$/i);
    if (agentEl && isChecked(agentEl)) return { error: 'DRAFT' };

    const triggerRe = /^(Settings trigger|生成设置|设置触发器)$/i;
    const modeRe = mode === 'video' ? /^(?:videocam\\s*)?(?:Video|视频|影片|視頻)$/i : /^(?:image\\s*)?(?:Image|图片|图像|圖片|圖像)$/i;
    const oneRe = /^[×x]\\s*1$/i;
    const modelBtnRe = /^(Select model family|选择模型系列|选择模型)$/i;
    const aspectBtnRe = /^(Aspect ratio|宽高比|画幅)[：:]/i;
    const creditRe = /(?:生成将消耗|将消耗|消耗|costs?|uses?|will\\s+use)?\\s*(\\d+(?:,\\d{3})*)\\s*(?:个\\s*|個\\s*)?(?:AI\\s*)?(?:credits?|积分|積分|点数|點數)/i;
    const accountBalanceRe = /Google\\s+Flow\\s*(?:credits?|点数|點數|积分|積分)/i;
    const modelName = mode === 'video' ? 'Omni 1.2 Flash' : 'Nano Banana 3';
    const normalizeModelText = (s) =>
      clean(s)
        .replace(/^(?:(?:🍌|✨|🎬|🖼️)\\s*)+/u, '')
        .replace(/^(?:spark|auto_awesome|image|videocam|movie)\\s+/i, '')
        .replace(/\\s*(?:arrow_drop_down|expand_more|keyboard_arrow_down)\\s*$/i, '')
        .trim();

    const extractCreditMatch = () => {
      const overlayRoots = all('flow-prompt-box-settings, .settings-content-overlay, flow-credit-cost-label, .cdk-overlay-pane').filter(isVisible);
      const searchIn = (roots, sels) => {
        for (const root of roots) {
          for (const sel of sels) {
            for (const el of all(sel, root)) {
              if (!isVisible(el)) continue;
              const txt = cleanUiText(el);
              if (!txt || txt.length > 80 || accountBalanceRe.test(txt)) continue;
              const m = creditRe.exec(txt);
              if (m) return { text: txt, credits: Number(m[1].replace(/,/g, '')) };
            }
          }
        }
        return null;
      };
      if (overlayRoots.length) {
        const direct = searchIn(overlayRoots, ['flow-credit-cost-label, .credit-cost-label, a, [role="link"]', 'span, div, p, button']);
        if (direct) return direct;
      }
      const docDirect = searchIn([document], ['flow-credit-cost-label, .credit-cost-label, a, [role="link"]', 'button, span, div']);
      return docDirect;
    };

    const isPopoverOpen = () =>
      Boolean(
        findVisibleEl('[role="radio"]', oneRe) ||
        findVisibleEl('button, [role="combobox"], [aria-haspopup]', modelBtnRe) ||
        findVisibleEl('button, [role="combobox"]', aspectBtnRe) ||
        all('flow-prompt-box-settings, .settings-content-overlay, flow-credit-cost-label').some(isVisible) ||
        extractCreditMatch()
      );

    const visibleTriggerBtn = findVisibleEl('button, [role="button"]', triggerRe);
    const fallbackTriggerBtn = visibleTriggerBtn || findAnyEl('button, [role="button"]', triggerRe);
    if (!isPopoverOpen()) {
      if (!fallbackTriggerBtn) return { error: 'CONTROL' };
      fallbackTriggerBtn.click();
    }

    try {
      let modeRadio = null;
      let popoverReady = false;
      for (let i = 0; i < 10; i++) {
        await sleep(220);
        modeRadio = findVisibleEl('[role="radio"]', modeRe);
        if (modeRadio) {
          popoverReady = true;
          break;
        }
        if (i >= 2 && isPopoverOpen()) {
          popoverReady = true;
          break;
        }
      }
      if (modeRadio) {
        if (!isChecked(modeRadio)) {
          modeRadio.click();
          await sleep(450);
        }
      } else if (!popoverReady) {
        return { error: 'COST' };
      }

      let activeModelName = modelName;
      const modelBtn = findVisibleEl('button, [role="combobox"], [aria-haspopup]', modelBtnRe);
      if (modelBtn) {
        const currentModelText = normalizeModelText(visibleTextOf(modelBtn));
        if (currentModelText) activeModelName = currentModelText;
        if (currentModelText !== modelName && !currentModelText.includes(modelName)) {
          modelBtn.click();
          let menuItems = [];
          for (let i = 0; i < 6; i++) {
            await sleep(i === 0 ? 300 : 150);
            menuItems = all('[role="menuitem"], [role="option"]').filter(isVisible);
            if (menuItems.length) break;
          }
          const parsedItems = menuItems.map((x) => {
            const raw = cleanUiText(x);
            const full = normalizeModelText(raw);
            const firstLine = normalizeModelText(raw.split(/\\n/)[0] || '');
            return { x, full, firstLine };
          });
          const item =
            parsedItems.find((p) => p.full === modelName || p.firstLine === modelName)?.x ||
            parsedItems.find((p) => p.full.includes(modelName))?.x ||
            (mode === 'video'
              ? parsedItems.find((p) => /(?:Omni|Veo)/i.test(p.firstLine || p.full))?.x || null
              : null);
          if (item) {
            const chosenParsed = parsedItems.find((p) => p.x === item);
            if (chosenParsed?.firstLine || chosenParsed?.full) {
              activeModelName = chosenParsed.firstLine || chosenParsed.full;
            }
            item.click();
            await sleep(450);
            // If selecting a nested model menu item dismissed the parent Settings popover, reopen it once.
            if (!isPopoverOpen()) {
              const reopenTrigger = findVisibleEl('button, [role="button"]', triggerRe) || findAnyEl('button, [role="button"]', triggerRe);
              if (reopenTrigger) {
                reopenTrigger.click();
                for (let j = 0; j < 6; j++) {
                  await sleep(200);
                  if (isPopoverOpen()) break;
                }
              }
            }
          } else if (mode === 'video' && /(?:Omni|Veo)/i.test(currentModelText)) {
            // Keep currently visible video model if preferred name isn't listed
            try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch {}
            await sleep(150);
          } else {
            return { error: 'MODEL' };
          }
        }
      } else if (!modeRadio) {
        // Neither mode radio nor model dropdown is visible -> verify credit quote at least exists
        if (!extractCreditMatch()) return { error: 'COST' };
      }

      const oneRadio = findVisibleEl('[role="radio"]', oneRe);
      if (oneRadio && !isChecked(oneRadio)) {
        oneRadio.click();
        await sleep(400);
      }

      await sleep(250);
      let foundQuote = null;
      for (let i = 0; i < 4; i++) {
        foundQuote = extractCreditMatch();
        if (foundQuote && Number.isSafeInteger(foundQuote.credits)) break;
        await sleep(200);
      }
      if (!foundQuote || !Number.isSafeInteger(foundQuote.credits)) return { error: 'COST' };
      const credits = foundQuote.credits;
      const stripUiIconTokens = (s) =>
        clean(s)
          .replace(/(?:^|\\s)(?:crop_16_9|crop_9_16|crop_square|crop_portrait|crop_landscape|info|schedule|timer|image|videocam|movie|spark|auto_awesome)(?=\\s|$)/gi, ' ')
          .replace(/\\s+/g, ' ')
          .trim();
      const radios = all('[role="radio"]')
        .filter((el) => isVisible(el) && isChecked(el))
        .map((el) => stripUiIconTokens(cleanUiText(el)))
        .filter((v) => v && !oneRe.test(v) && !modeRe.test(v));
      const aspectEl = findVisibleEl('button, [role="combobox"]', aspectBtnRe);
      const settings = [...radios];
      if (aspectEl) {
        const aspectVal = stripUiIconTokens(cleanUiText(aspectEl).split(/[：:]\\s*/).slice(1).join(':'));
        if (aspectVal && !settings.includes(aspectVal)) settings.push(aspectVal);
      }
      if (mode === 'video') {
        const durRe = /(\\d+\\s*(?:秒|sec|seconds?|s\\b))/i;
        const overlayTexts = all('flow-prompt-box-settings, .settings-content-overlay, .cdk-overlay-pane')
          .filter(isVisible)
          .map((el) => clean(el.innerText || el.textContent || ''))
          .join('\\n');
        const trigNow = findVisibleEl('button, [role="button"]', triggerRe);
        const trigTxt = trigNow ? clean(trigNow.innerText || trigNow.textContent || '') : '';
        const durMatch = durRe.exec(overlayTexts) || durRe.exec(trigTxt);
        if (durMatch) {
          const durStr = clean(durMatch[1]);
          if (durStr && !settings.includes(durStr)) settings.push(durStr);
        }
      }
      const details = [activeModelName || modelName, ...settings].filter(Boolean).join(' · ');
      return { ok: true, credits, details, settings };
    } finally {
      if (all('[role="menuitem"], [role="option"]').some(isVisible)) {
        try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch {}
        await sleep(120);
      }
      if (isPopoverOpen()) {
        const closeTrigger = findVisibleEl('button, [role="button"]', triggerRe);
        if (closeTrigger) {
          closeTrigger.click();
          await sleep(160);
        }
        if (isPopoverOpen()) {
          try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); } catch {}
          const backdrop = all('.cdk-overlay-backdrop').find(isVisible);
          if (backdrop) backdrop.click();
          await sleep(140);
        }
        if (isPopoverOpen() && fallbackTriggerBtn && fallbackTriggerBtn !== closeTrigger) {
          fallbackTriggerBtn.click();
          await sleep(140);
        }
      }
    }
  })()`
}

export function buildSubmitExpression(prompt) {
  return `(async () => {
    const promptText = ${JSON.stringify(String(prompt || ''))};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const clean = (s) => String(s || '').replace(/[\\u200b\\ufeff]/g, '').trim();
    const normMatch = (s) => clean(s).replace(/\\s+/g, '');
    const labelOf = (el) => clean(el?.getAttribute?.('aria-label') || el?.getAttribute?.('title') || el?.innerText || el?.textContent || '');
    const all = (sel) => Array.from(document.querySelectorAll(sel));
    const isVisible = (el) => {
      if (!el) return false;
      if (el.hidden === true || el.hasAttribute?.('hidden')) return false;
      try {
        const st = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
        if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) return false;
        const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        if (r && (r.width <= 0 || r.height <= 0)) return false;
      } catch {}
      return true;
    };
${FIND_PROMPT_EL_SNIPPET}
    const promptEl = findPromptEl(all, isVisible);
    const submitRe = /(?:^|\\n|arrow_forward\\s*)(?:Start generation|开始生成|開始生成)$/i;
    const submitBtn =
      all('button, [role="button"]').find((el) => isVisible(el) && submitRe.test(labelOf(el))) ||
      all('button, [role="button"]').find((el) => submitRe.test(labelOf(el)));
    if (!promptEl || !submitBtn) return { error: 'CONTROL' };

    const agentEl = all('input[type="checkbox"], [role="checkbox"], [role="switch"]').find((el) => /^Flow (?:Agent|智能体)$/i.test(labelOf(el)));
    if (agentEl && (agentEl.checked === true || agentEl.getAttribute('aria-checked') === 'true')) return { error: 'DRAFT' };

    const isEditable = Boolean(
      promptEl.isContentEditable ||
      String(promptEl.getAttribute?.('contenteditable') || '').toLowerCase() === 'true'
    );
    const readPromptVal = () =>
      clean('value' in promptEl && typeof promptEl.value === 'string' ? promptEl.value : (promptEl.innerText || promptEl.textContent || ''));
    const isSubmitDisabled = () => Boolean(submitBtn.disabled || submitBtn.getAttribute?.('aria-disabled') === 'true');

    promptEl.focus();
    if (promptEl.tagName === 'TEXTAREA' || promptEl.tagName === 'INPUT') {
      const proto = promptEl.tagName === 'INPUT' ? window.HTMLInputElement?.prototype : window.HTMLTextAreaElement?.prototype;
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
      if (setter) setter.call(promptEl, promptText);
      else promptEl.value = promptText;
      promptEl.dispatchEvent(new Event('input', { bubbles: true }));
      promptEl.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (isEditable) {
      try {
        const sel = typeof window.getSelection === 'function' ? window.getSelection() : null;
        if (sel && typeof document.createRange === 'function') {
          const range = document.createRange();
          range.selectNodeContents(promptEl);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      } catch {}
      let inserted = false;
      try {
        if (typeof document.execCommand === 'function') {
          document.execCommand('selectAll', false);
          inserted = document.execCommand('insertText', false, promptText);
        }
      } catch {}
      if (!inserted || normMatch(readPromptVal()) !== normMatch(promptText)) {
        try {
          promptEl.dispatchEvent(new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertText',
            data: promptText,
          }));
        } catch {}
      }
      if (normMatch(readPromptVal()) !== normMatch(promptText)) {
        // Leave promptEl focused & selected so caller can cleanly use CDP Input.insertText
        promptEl.focus();
        try {
          if (typeof document.execCommand === 'function') document.execCommand('selectAll', false);
        } catch {}
        return { needCdpInsert: true };
      }
    } else {
      promptEl.textContent = promptText;
      promptEl.dispatchEvent(new Event('input', { bubbles: true }));
      promptEl.dispatchEvent(new Event('change', { bubbles: true }));
    }

    await sleep(450);

    const curVal = readPromptVal();
    if (!curVal || normMatch(curVal) !== normMatch(promptText)) {
      if (isEditable) {
        promptEl.focus();
        try {
          if (typeof document.execCommand === 'function') document.execCommand('selectAll', false);
        } catch {}
        return { needCdpInsert: true };
      }
      return { error: 'INPUT' };
    }
    if (isSubmitDisabled()) {
      if (isEditable) {
        promptEl.focus();
        try {
          if (typeof document.execCommand === 'function') document.execCommand('selectAll', false);
        } catch {}
        return { needCdpInsert: true };
      }
      return { error: 'INPUT' };
    }

    submitBtn.click();
    await sleep(300);
    return { submitted: true };
  })()`
}

export function buildClickSubmitExpression(prompt) {
  return `(async () => {
    const promptText = ${JSON.stringify(String(prompt || ''))};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const clean = (s) => String(s || '').replace(/[\\u200b\\ufeff]/g, '').trim();
    const normMatch = (s) => clean(s).replace(/\\s+/g, '');
    const labelOf = (el) => clean(el?.getAttribute?.('aria-label') || el?.getAttribute?.('title') || el?.innerText || el?.textContent || '');
    const all = (sel) => Array.from(document.querySelectorAll(sel));
    const isVisible = (el) => {
      if (!el) return false;
      if (el.hidden === true || el.hasAttribute?.('hidden')) return false;
      try {
        const st = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
        if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) return false;
        const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        if (r && (r.width <= 0 || r.height <= 0)) return false;
      } catch {}
      return true;
    };
${FIND_PROMPT_EL_SNIPPET}
    const promptEl = findPromptEl(all, isVisible);
    const submitRe = /(?:^|\\n|arrow_forward\\s*)(?:Start generation|开始生成|開始生成)$/i;
    const submitBtn =
      all('button, [role="button"]').find((el) => isVisible(el) && submitRe.test(labelOf(el))) ||
      all('button, [role="button"]').find((el) => submitRe.test(labelOf(el)));
    if (!promptEl || !submitBtn) return { error: 'CONTROL' };

    await sleep(400);
    const curVal = clean('value' in promptEl && typeof promptEl.value === 'string' ? promptEl.value : (promptEl.innerText || promptEl.textContent || ''));
    if (!curVal || normMatch(curVal) !== normMatch(promptText)) return { error: 'INPUT' };
    if (submitBtn.disabled || submitBtn.getAttribute?.('aria-disabled') === 'true') return { error: 'INPUT' };

    submitBtn.click();
    await sleep(300);
    return { submitted: true };
  })()`
}

export const LOCATE_SUBMIT_CONTROLS_EXPRESSION = `(() => {
  const clean = (s) => String(s || '').replace(/[\\u200b\\ufeff]/g, '').trim();
  const labelOf = (el) => clean(el?.getAttribute?.('aria-label') || el?.getAttribute?.('title') || el?.innerText || el?.textContent || '');
  const all = (sel) => Array.from(document.querySelectorAll(sel));
  const rectOf = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return null;
    return {
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
      cx: Math.round(r.left + r.width / 2),
      cy: Math.round(r.top + r.height / 2),
    };
  };

  const isVisible = (el) => {
    if (!el) return false;
    if (el.hidden === true || el.hasAttribute?.('hidden')) return false;
    try {
      const st = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
      if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) return false;
      const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      if (r && (r.width <= 0 || r.height <= 0)) return false;
    } catch {}
    return true;
  };
${FIND_PROMPT_EL_SNIPPET}
  const promptEl = findPromptEl(all, isVisible);
  const submitRe = /(?:^|\\n|arrow_forward\\s*)(?:Start generation|开始生成|開始生成)$/i;
  const submitBtn =
    all('button, [role="button"]').find((el) => isVisible(el) && submitRe.test(labelOf(el))) ||
    all('button, [role="button"]').find((el) => submitRe.test(labelOf(el)));
  if (!promptEl || !submitBtn) return { ok: false, error: 'CONTROL' };

  const agentEl = all('input[type="checkbox"], [role="checkbox"], [role="switch"]').find((el) =>
    /^Flow (?:Agent|智能体)$/i.test(labelOf(el))
  );
  const flowAgentChecked = Boolean(
    agentEl && (agentEl.checked === true || agentEl.getAttribute?.('aria-checked') === 'true')
  );
  if (flowAgentChecked) return { ok: false, error: 'DRAFT', flowAgentChecked: true };

  try { promptEl.scrollIntoView?.({ block: 'center', inline: 'nearest' }); } catch {}
  try { submitBtn.scrollIntoView?.({ block: 'center', inline: 'nearest' }); } catch {}

  const promptText = clean(
    'value' in promptEl && typeof promptEl.value === 'string'
      ? promptEl.value
      : (promptEl.innerText || promptEl.textContent || '')
  );
  const submitDisabled = Boolean(submitBtn.disabled || submitBtn.getAttribute?.('aria-disabled') === 'true');
  const promptRect = rectOf(promptEl);
  const submitRect = rectOf(submitBtn);
  if (!promptRect || !submitRect) return { ok: false, error: 'CONTROL' };

  return {
    ok: true,
    flowAgentChecked: false,
    promptText,
    submitDisabled,
    promptRect,
    submitRect,
  };
})()`

export const CHECK_ENQUEUE_EXPRESSION = `(() => {
  const clean = (s) => String(s || '').replace(/[\\u200b\\ufeff]/g, '').trim();
  const all = (sel) => Array.from(document.querySelectorAll(sel));

  const isVisiblePrompt = (el) => {
    if (!el) return false;
    if (el.hidden === true || el.hasAttribute?.('hidden')) return false;
    try {
      const st = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
      if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) return false;
      const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      if (r && (r.width <= 0 || r.height <= 0)) return false;
    } catch {}
    return true;
  };
${FIND_PROMPT_EL_SNIPPET}
  const promptEl = findPromptEl(all, isVisiblePrompt);
  const promptText = clean(
    promptEl
      ? ('value' in promptEl && typeof promptEl.value === 'string'
          ? promptEl.value
          : (promptEl.innerText || promptEl.textContent || ''))
      : ''
  );

  let pending = 0;
  let queued = false;
  let percent = null;
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const txt = clean(node.nodeValue);
    if (!txt || txt.length > 40) continue;
    if (/^(?:Queued|In queue|排队中|正在排队|已排队|已加入队列)$/i.test(txt)) {
      queued = true;
      pending = Math.max(pending, 1);
    } else if (/^(?:100|[1-9]?\\d)%$/.test(txt)) {
      percent = parseInt(txt, 10);
      pending = Math.max(pending, 1);
    }
  }

  const seenTiles = new Set();
  const videoMarkerRe = /^(?:Generated video|生成的视频|Generated video thumbnail|生成的视频缩略图|Tile displaying a user's video|显示用户视频的图块|Video thumbnail|视频缩略图)$/i;
  const imageMarkerRe = /^(?:Tile displaying a user's image|显示用户图片的图块)$/i;
  const findTileTitle = (n) => {
    let cur = n?.parentElement;
    let fallback = null;
    for (let i = 0; i < 8 && cur; i++) {
      const aria = clean(cur.getAttribute?.('aria-label') || '');
      if (aria && !videoMarkerRe.test(aria) && !imageMarkerRe.test(aria)) {
        if (String(cur.tagName || '').toUpperCase() === 'FLOW-GRID-TILE-CONTAINER') return cur;
        if (!fallback) fallback = cur;
      }
      cur = cur.parentElement;
    }
    return fallback;
  };
  let itemCount = 0;
  for (const el of all('[aria-label], img[alt]')) {
    const lbl = clean(el.getAttribute('aria-label') || el.getAttribute('alt') || '');
    if (!videoMarkerRe.test(lbl) && !imageMarkerRe.test(lbl)) continue;
    const tile = findTileTitle(el);
    if (!tile || seenTiles.has(tile)) continue;
    seenTiles.add(tile);
    itemCount++;
  }
  for (const tile of all('flow-grid-tile-container')) {
    if (seenTiles.has(tile)) continue;
    const aria = clean(tile.getAttribute?.('aria-label') || '');
    if (!aria || videoMarkerRe.test(aria) || imageMarkerRe.test(aria)) continue;
    if (tile.querySelector?.('video')) {
      seenTiles.add(tile);
      itemCount++;
    }
  }

  const isVisibleEl = (el) => {
    if (!el) return false;
    try {
      const st = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
      if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) return false;
      const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      if (rect && (rect.width <= 0 || rect.height <= 0)) return false;
    } catch {}
    return true;
  };
  const hasRecaptchaIframe = all('iframe[src*="recaptcha"], iframe[title*="reCAPTCHA"], .g-recaptcha, #recaptcha').some((el) => {
    const src = String(el.getAttribute?.('src') || '');
    if (/\\/recaptcha\\/(?:api2|enterprise)\\/anchor\\b/i.test(src) && (!isVisibleEl(el) || el.closest?.('.grecaptcha-badge'))) {
      return false;
    }
    return isVisibleEl(el);
  });
  const hasTurnstile = all('iframe[src*="challenges.cloudflare.com"], .cf-turnstile').some((el) => isVisibleEl(el));

  return {
    href: String(location.href || ''),
    title: clean(document.title || ''),
    bodySample: clean(document.body?.innerText || '').slice(0, 800),
    hasRecaptchaIframe,
    hasTurnstile,
    promptText,
    queued,
    percent,
    pending,
    itemCount,
  };
})()`

export function buildLocateTileDownloadExpression(title, mode = 'image', mediaIndex = 0) {
  return `(() => {
    const targetTitle = ${JSON.stringify(String(title || ''))};
    const targetMode = ${JSON.stringify(mode === 'video' ? 'video' : 'image')};
    const targetIndex = ${Number.isInteger(mediaIndex) && mediaIndex >= 0 ? mediaIndex : 0};
    const clean = (s) => String(s || '').replace(/[\\u200b\\ufeff]/g, '').trim();
    const all = (sel, root = document) => Array.from(root.querySelectorAll(sel));
    const rectOf = (el) => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return null;
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return null;
      return {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
        cx: Math.round(r.left + r.width / 2),
        cy: Math.round(r.top + r.height / 2),
      };
    };

    const matchesMode = (el) => {
      const markers = all('[aria-label], img[alt]', el);
      let sawImage = false;
      let sawVideo = Boolean(el.querySelector?.('video'));
      for (const m of markers) {
        const lbl = clean(m.getAttribute('aria-label') || m.getAttribute('alt') || '');
        if (/^(?:Generated video|生成的视频|Generated video thumbnail|生成的视频缩略图|Tile displaying a user's video|显示用户视频的图块|Video thumbnail|视频缩略图)$/i.test(lbl)) sawVideo = true;
        else if (/^(?:Tile displaying a user's image|显示用户图片的图块)$/i.test(lbl)) sawImage = true;
      }
      if (!sawImage && !sawVideo) return true;
      return targetMode === 'video' ? sawVideo : sawImage;
    };

    const flowContainers = all('flow-grid-tile-container').filter(
      (el) => clean(el.getAttribute('aria-label')) === targetTitle && matchesMode(el)
    );
    const groupContainers = flowContainers.length
      ? flowContainers
      : all('[role="group"][aria-label]').filter(
          (el) => clean(el.getAttribute('aria-label')) === targetTitle && matchesMode(el)
        );
    const fallbackContainers = groupContainers.length
      ? groupContainers
      : all('[aria-label]').filter(
          (el) =>
            clean(el.getAttribute('aria-label')) === targetTitle &&
            String(el.tagName || '').toUpperCase() !== 'BUTTON' &&
            matchesMode(el)
        );
    const anyContainers = fallbackContainers.length
      ? fallbackContainers
      : all('[aria-label]').filter((el) => clean(el.getAttribute('aria-label')) === targetTitle);

    const tile = anyContainers[targetIndex] || anyContainers[0] || null;
    if (!tile) return { ok: false, error: 'ITEM' };

    try { tile.scrollIntoView?.({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
    const tileRect = rectOf(tile);
    if (!tileRect) return { ok: false, error: 'ITEM' };

    const directDlBtn =
      tile.querySelector?.('button[aria-label="下载"], button[aria-label="Download"]') ||
      all('button, [role="button"]', tile).find((b) =>
        /^(?:下载|Download)$/i.test(clean(b.getAttribute('aria-label') || b.getAttribute('title') || ''))
      ) ||
      null;
    const downloadBtnRect = rectOf(directDlBtn);

    return {
      ok: true,
      tileTag: String(tile.tagName || '').toUpperCase(),
      tileRect,
      hasDownloadBtn: Boolean(downloadBtnRect),
      downloadBtnRect,
    };
  })()`
}

export const FIND_DOWNLOAD_MENU_ITEM_EXPRESSION = `(() => {
  const clean = (s) => String(s || '').replace(/[\\u200b\\ufeff]/g, '').trim();
  const labelOf = (el) => clean(el?.getAttribute?.('aria-label') || el?.getAttribute?.('title') || el?.innerText || el?.textContent || '');
  const rectOf = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return null;
    return {
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
      cx: Math.round(r.left + r.width / 2),
      cy: Math.round(r.top + r.height / 2),
    };
  };
  const menuItems = Array.from(document.querySelectorAll('[role="menuitem"], [role="option"]'));
  for (const el of menuItems) {
    const lbl = labelOf(el);
    if (/^(?:download\\s+)?(?:Download|下载)$/i.test(lbl)) {
      const rect = rectOf(el);
      if (rect) return { ok: true, rect, label: lbl };
    }
  }
  const overlayBtns = Array.from(document.querySelectorAll('.cdk-overlay-container button, [role="menu"] button'));
  for (const el of overlayBtns) {
    const lbl = labelOf(el);
    if (/^(?:download\\s+)?(?:Download|下载)$/i.test(lbl)) {
      const rect = rectOf(el);
      if (rect) return { ok: true, rect, label: lbl };
    }
  }
  return { ok: false };
})()`

export const FIND_ORIGINAL_SIZE_OPTION_EXPRESSION = `(() => {
  const clean = (s) => String(s || '').replace(/[\\u200b\\ufeff]/g, '').trim();
  const labelOf = (el) => clean(el?.getAttribute?.('aria-label') || el?.getAttribute?.('title') || el?.innerText || el?.textContent || '');
  const rectOf = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return null;
    return {
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
      cx: Math.round(r.left + r.width / 2),
      cy: Math.round(r.top + r.height / 2),
    };
  };
  const exactRe = /^(?:(?:\\d{3,4}p|[1248]K|MP4)\\s*)?(?:Original size|原始尺寸|原始大小|原始分辨率|原片)(?:\\s*[（(][^）)]+[)）])?$/i;
  const fallbackRe = /^(?:(?:2K|4K|1K|1080p|720p|360p|MP4)(?:\\s*[（(][^）)]+[)）])?|(?:高质量|高清|标准|普通)\\s*[（(]?(?:2K|1K|1080p|720p|360p)[)）]?|(?:1080p|720p|2K|4K)\\s+(?:原始尺寸|高清|标准|Original|MP4))$/i;

  const candidates = Array.from(
    document.querySelectorAll('[role="menuitem"], [role="option"], [role="menu"] button, .cdk-overlay-container button')
  );
  let fallback = null;
  for (const el of candidates) {
    const rect = rectOf(el);
    if (!rect) continue;
    const lbl = labelOf(el);
    const firstLine = clean(lbl.split(/\\n/)[0] || lbl);
    if (exactRe.test(lbl) || exactRe.test(firstLine)) {
      return { ok: true, kind: 'original', rect, label: firstLine };
    }
    if (!fallback && (fallbackRe.test(lbl) || fallbackRe.test(firstLine))) {
      fallback = { ok: true, kind: 'fallback', rect, label: firstLine };
    }
  }
  return fallback || { ok: false };
})()`

function buildTriggerDownloadExpression(title, mode) {
  return `(async () => {
    const targetTitle = ${JSON.stringify(String(title || ''))};
    const targetMode = ${JSON.stringify(mode === 'video' ? 'video' : 'image')};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const clean = (s) => String(s || '').replace(/[\\u200b\\ufeff]/g, '').trim();
    const labelOf = (el) => clean(el?.getAttribute?.('aria-label') || el?.getAttribute?.('title') || el?.textContent || '');
    const all = (sel) => Array.from(document.querySelectorAll(sel));

    const tile = all('[aria-label]').find((el) => clean(el.getAttribute('aria-label')) === targetTitle);
    if (!tile) return { error: 'ITEM' };

    const rect = tile.getBoundingClientRect();
    tile.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      button: 2,
      clientX: rect.left + Math.max(8, rect.width / 2),
      clientY: rect.top + Math.max(8, rect.height / 2),
    }));

    let dlItem = null;
    for (let i = 0; i < 8; i++) {
      await sleep(220);
      dlItem = all('[role="menuitem"], button').find((el) => /^(Download|下载)$/i.test(labelOf(el)));
      if (dlItem) break;
    }
    if (!dlItem) return { error: 'MENU' };
    dlItem.click();

    const exactRe = /^(?:(?:\\d{3,4}p|[1248]K)\\s*)?(?:Original size|原始尺寸|原始大小|原始分辨率)(?:\\s*[（(](?:\\d{3,4}p|[1248]K)[)）])?$/i;
    let origItem = null;
    for (let i = 0; i < 8; i++) {
      await sleep(220);
      origItem = all('[role="menuitem"], button').find((el) => exactRe.test(labelOf(el)));
      if (origItem) break;
    }
    if (!origItem) return { error: 'ORIGINAL' };
    origItem.click();
    return { triggered: true, mode: targetMode };
  })()`
}

export const CREATE_PROJECT_EXPRESSION = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clean = (s) => String(s || '').replace(/[\\u200b\\ufeff]/g, '').trim();
  const textsOf = (el) => [
    clean(el?.getAttribute?.('aria-label')),
    clean(el?.getAttribute?.('title')),
    clean(el?.innerText),
    clean(el?.textContent),
  ].filter(Boolean);
  const createRe = /(?:^|\\n|add(?:_[a-z0-9_]+)?\\s*)(?:New project|新建项目|创建项目|新项目|新增專案|建立專案)$/i;
  const btn = Array.from(document.querySelectorAll('button, [role="button"]')).find(
    (b) => !b.disabled && textsOf(b).some((t) => createRe.test(t))
  );
  if (!btn) return { ok: false, reason: 'no_create_button' };
  btn.click();
  for (let i = 0; i < 20; i++) {
    await sleep(400);
    if (/^https:\\/\\/flow\\.google\\.com\\/(?:u\\/(?:0|[1-9]\\d?)\\/)?project\\/[0-9a-f-]{36}/.test(location.href)) {
      return { ok: true, url: location.href };
    }
  }
  return { ok: false, reason: 'timeout', url: location.href };
})()`

export function createCdpFlow({
  browser,
  profileStore,
  receiptFactory,
  resolveOutputDir,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  let busy = false
  let link = null // { id, profileId, url, title, account, library }
  let quote = null // { id, projectId, linkId, profileId, mode, hash, expected, before, expires }
  let selection = null // { id, profileId, items, until }
  let lastProjects = []
  let ensureReadyInFlight = null // { key, promise }

  function buildRecoveryFields(recovery, projectId) {
    if (!recovery || now() >= reviewDeadline(recovery)) return null
    return {
      expires: recovery.expires,
      reviewUntil: reviewDeadline(recovery),
      ...(recovery.mediaHash ? { attempted: true } : {}),
      ...(now() < recovery.expires && recovery.tracking && !recovery.uncertain && !recovery.mediaHash
        ? { canTrack: true }
        : {}),
      recovery: {
        mode: recovery.mode,
        uncertain: recovery.uncertain,
        otherProject: projectHash(projectId) !== recovery.projectHash,
      },
    }
  }

  function currentProfile() {
    return profileStore.getActiveProfile()
  }

  function receiptFor(profileId) {
    return typeof receiptFactory === 'function' ? receiptFactory(profileId) : null
  }

  function assertAuthReady(pageInfo, profileId) {
    const auth = classifyFlowPage(pageInfo)
    if (auth === 'verification') {
      throw cdpError('NEED_VERIFICATION', { profileId, href: pageInfo?.href || '' })
    }
    if (auth === 'login') {
      profileStore.updateProfile(profileId, { loggedIn: false })
      throw cdpError('NEED_LOGIN', { profileId, href: pageInfo?.href || '' })
    }
  }

  async function dismissChangelogIfPresent(profileId, { allowSpawn = false } = {}) {
    try {
      const { value } = await browser.evaluate(profileId, DISMISS_CHANGELOG_EXPRESSION, {
        timeoutMs: 8000,
        allowSpawn,
      })
      return value || { dismissed: false }
    } catch {
      return { dismissed: false }
    }
  }

  function makeProfileCdpAdapter(profileId) {
    return {
      evaluate: (expression, opts = {}) => browser.evaluate(profileId, expression, opts),
      ...(typeof browser.clickPoint === 'function'
        ? { clickPoint: (x, y, opts) => browser.clickPoint(profileId, x, y, opts) }
        : {}),
      ...(typeof browser.clearAndInsertText === 'function'
        ? { clearAndInsertText: (x, y, text, opts) => browser.clearAndInsertText(profileId, x, y, text, opts) }
        : {}),
      ...(typeof browser.insertText === 'function'
        ? { insertText: (text, opts) => browser.insertText(profileId, text, opts) }
        : {}),
    }
  }

  async function ensureSlashModeForProfile(profileId, mode, { dismissDialogs = false } = {}) {
    return await ensureDirectSlashMode(makeProfileCdpAdapter(profileId), mode, { sleep, dismissDialogs })
  }

  async function inspect(profileId, { allowSpawn = true, startUrl, dismissChangelog = true } = {}) {
    const profile = profileStore.getProfile(profileId) || currentProfile()
    const targetUrl = startUrl || profile.lastProjectUrl || FLOW_HOME_URL
    const { value } = await browser.evaluate(profileId, INSPECT_PAGE_EXPRESSION, {
      allowSpawn,
      startUrl: targetUrl,
    })
    const info = value || {}
    if (dismissChangelog && (info.hasChangelogDialog || info.hasWalkthroughDialog) && classifyFlowPage(info) === 'ready') {
      const dismissed = await dismissChangelogIfPresent(profileId, { allowSpawn: false })
      if (dismissed?.dismissed) {
        const refreshed = await browser
          .evaluate(profileId, INSPECT_PAGE_EXPRESSION, { allowSpawn: false, startUrl: targetUrl })
          .catch(() => null)
        if (refreshed?.value) {
          if ((refreshed.value.hasChangelogDialog || refreshed.value.hasWalkthroughDialog) && classifyFlowPage(refreshed.value) === 'ready') {
            await dismissChangelogIfPresent(profileId, { allowSpawn: false })
            const refreshed2 = await browser
              .evaluate(profileId, INSPECT_PAGE_EXPRESSION, { allowSpawn: false, startUrl: targetUrl })
              .catch(() => null)
            if (refreshed2?.value) return refreshed2.value
          }
          return refreshed.value
        }
      }
    }
    return info
  }

  function hasPositiveAuthSignal(pageInfo) {
    return Boolean(
      pageInfo?.hasAccountBtn ||
        pageInfo?.detectedEmail ||
        pageInfo?.hasCreateBtn ||
        pageInfo?.hasPromptInput ||
        pageInfo?.hasStartGenBtn ||
        pageInfo?.hasProjectsTab ||
        pageInfo?.isProject,
    )
  }

  function syncDetectedEmail(profileId, email) {
    const raw = typeof email === 'string' ? email.trim() : ''
    if (!raw) return null
    const masked = maskEmail(raw)
    const key = accountKey(raw)
    if (!masked) return null
    // profileStore.updateProfile strictly persists ONLY maskedEmail + sha256 accountKey (zero plaintext email on disk)
    profileStore.updateProfile(profileId, {
      email: raw,
      loggedIn: true,
    })
    return { email: masked, accountKey: key }
  }

  async function readAccountIfPossible(profileId, pageInfo = null) {
    const detected = syncDetectedEmail(profileId, pageInfo?.detectedEmail)
    try {
      const { value } = await browser.evaluate(profileId, READ_ACCOUNT_EXPRESSION, {
        timeoutMs: 15_000,
        allowSpawn: false,
      })
      if (value?.ok && value.email) {
        const masked = maskEmail(value.email)
        const key = accountKey(value.email)
        if (masked) {
          profileStore.updateProfile(profileId, {
            email: value.email,
            loggedIn: true,
          })
          return {
            email: masked,
            accountKey: key,
            ...(Number.isSafeInteger(value.credits) ? { credits: value.credits } : {}),
          }
        }
      }
      if (detected) {
        return {
          ...detected,
          ...(Number.isSafeInteger(value?.credits) ? { credits: value.credits } : {}),
        }
      }
    } catch {
      if (detected) return detected
    }
    const prof = profileStore.getProfile(profileId)
    if (prof?.maskedEmail) {
      return {
        email: prof.maskedEmail,
        accountKey: prof.accountKey || '',
      }
    }
    return undefined
  }

  async function ensureHomeProjectsTab(profileId, info, { needCreateBtn = false } = {}) {
    if (!info?.isHome) return info
    const hasProjects = Array.isArray(info.projects) && info.projects.length > 0
    const missingTarget = needCreateBtn ? !info.hasCreateBtn : !hasProjects
    if (!missingTarget) return info

    try {
      const { value } = await browser.evaluate(profileId, CLICK_PROJECTS_TAB_EXPRESSION, {
        timeoutMs: 12_000,
        allowSpawn: false,
      })
      if (!value?.clicked) return info
    } catch {
      return info
    }

    let fresh = await inspect(profileId, { allowSpawn: false }).catch(() => info)
    const freshHasProjects = Array.isArray(fresh?.projects) && fresh.projects.length > 0
    const stillMissing = needCreateBtn ? !fresh?.hasCreateBtn : !freshHasProjects
    if (stillMissing) {
      await sleep(700)
      fresh = await inspect(profileId, { allowSpawn: false }).catch(() => fresh)
    }
    return fresh || info
  }

  function buildConnectedView(profileId, pageInfo, account) {
    const items = Array.isArray(pageInfo.items) ? pageInfo.items : []
    const library = {
      image: selectable(items, 'image'),
      video: selectable(items, 'video'),
    }
    const url = canonicalProject(pageInfo.href || '')
    const matchedProj = url ? lastProjects.find((p) => p.url === url) : null
    const normalizedH1 = normalizeProjectTitle(pageInfo.h1Title || '')
    const normalizedDocTitle = normalizeProjectTitle(pageInfo.title || '')
    const matchedTitle = normalizeProjectTitle(matchedProj?.title || '')
    const title = normalizedH1 || matchedTitle || normalizedDocTitle || 'Google Flow 项目'
    if (url) {
      profileStore.updateProfile(profileId, {
        loggedIn: true,
        lastProjectUrl: url,
        lastProjectTitle: title,
      })
    }
    link = {
      id: link?.profileId === profileId && link?.url === url ? link.id : 'cdp-' + randomUUID(),
      profileId,
      url,
      title,
      account,
      library,
    }
    const projects = lastProjects.length
      ? lastProjects.map((p) => (p.url === url && title ? { ...p, title } : p))
      : url
        ? [{ url, title }]
        : []
    return {
      connected: true,
      engine: 'headless',
      profileId,
      direct: true,
      mac: 'ready',
      linkId: link.id,
      title,
      url,
      ...(account ? { account } : {}),
      images: items.filter((i) => i.mode === 'image').length,
      videos: items.filter((i) => i.mode === 'video').length,
      firstImage: library.image.find((i) => i.index === 0)?.title || '',
      firstVideo: library.video.find((i) => i.index === 0)?.title || '',
      library,
      projects,
    }
  }

  async function downloadViaCdp(profileId, title, mode, save, { mediaIndex = 0 } = {}) {
    const outputDir = typeof resolveOutputDir === 'function'
      ? resolveOutputDir()
      : path.join(os.homedir(), 'Downloads', 'CraftFlow', link?.title || 'Default')

    const useRealCdp = typeof browser.clickPoint === 'function' && typeof browser.moveMouse === 'function'

    const captured = await browser.captureDownload(
      profileId,
      outputDir,
      async (dlCtx) => {
        if (!useRealCdp) {
          const { value } = await browser.evaluate(profileId, buildTriggerDownloadExpression(title, mode), {
            timeoutMs: 25_000,
          })
          if (value?.error) {
            throw cdpError(value.error === 'ITEM' ? 'ITEM' : 'UNCERTAIN', { rawError: value.error })
          }
          if (!value?.triggered) {
            throw cdpError('ITEM')
          }
          return
        }

        // 1. Locate target <FLOW-GRID-TILE-CONTAINER> and scroll into view
        const { value: loc1 } = await browser.evaluate(
          profileId,
          buildLocateTileDownloadExpression(title, mode, mediaIndex),
          { timeoutMs: 15_000 },
        )
        if (!loc1?.ok || !loc1.tileRect) {
          throw cdpError('ITEM')
        }

        // 2. Real CDP mouse hover over the tile so overlay action buttons appear & stabilize
        await browser.moveMouse(profileId, loc1.tileRect.cx, loc1.tileRect.cy)
        await sleep(220)

        const { value: loc2 } = await browser.evaluate(
          profileId,
          buildLocateTileDownloadExpression(title, mode, mediaIndex),
          { timeoutMs: 15_000 },
        )
        const activeLoc = loc2?.ok ? loc2 : loc1
        let usedDirectButton = false

        // 3. Prefer tile's built-in `button[aria-label="下载" | "Download"]`; fallback to real CDP right-click
        if (activeLoc.hasDownloadBtn && activeLoc.downloadBtnRect) {
          usedDirectButton = true
          await browser.clickPoint(profileId, activeLoc.downloadBtnRect.cx, activeLoc.downloadBtnRect.cy, {
            button: 'left',
          })
        } else {
          await browser.clickPoint(profileId, activeLoc.tileRect.cx, activeLoc.tileRect.cy, { button: 'right' })
          let dlMenu = null
          for (let i = 0; i < 8; i++) {
            await sleep(220)
            if (dlCtx?.hasStarted?.()) return
            const { value: foundMenu } = await browser.evaluate(profileId, FIND_DOWNLOAD_MENU_ITEM_EXPRESSION, {
              timeoutMs: 8000,
            })
            if (foundMenu?.ok && foundMenu.rect) {
              dlMenu = foundMenu
              break
            }
          }
          if (!dlMenu) {
            throw cdpError('UNCERTAIN', { rawError: 'MENU' })
          }
          await browser.clickPoint(profileId, dlMenu.rect.cx, dlMenu.rect.cy, { button: 'left' })
        }

        // 4. Either download begins directly (e.g. Flow image direct blob download) OR size submenu opens
        let fallbackChoice = null
        for (let i = 0; i < 12; i++) {
          if (dlCtx?.hasStarted?.()) return
          await sleep(200)
          if (dlCtx?.hasStarted?.()) return
          const { value: sizeOpt } = await browser.evaluate(profileId, FIND_ORIGINAL_SIZE_OPTION_EXPRESSION, {
            timeoutMs: 8000,
          })
          if (sizeOpt?.ok && sizeOpt.kind === 'original' && sizeOpt.rect) {
            await browser.clickPoint(profileId, sizeOpt.rect.cx, sizeOpt.rect.cy, { button: 'left' })
            return
          }
          if (sizeOpt?.ok && sizeOpt.kind === 'fallback' && sizeOpt.rect) {
            fallbackChoice = sizeOpt
            if (i >= 5) {
              await browser.clickPoint(profileId, fallbackChoice.rect.cx, fallbackChoice.rect.cy, { button: 'left' })
              return
            }
          }
        }
        if (fallbackChoice?.rect && !dlCtx?.hasStarted?.()) {
          await browser.clickPoint(profileId, fallbackChoice.rect.cx, fallbackChoice.rect.cy, { button: 'left' })
          return
        }
        // If direct Download button (or context-menu Download) was clicked and no submenu opened,
        // allow captureDownload to finish waiting for Browser.downloadWillBegin/downloadProgress.
        if (!usedDirectButton && !dlCtx?.hasStarted?.()) {
          return
        }
      },
      { timeoutMs: 90_000, behavior: 'allow' },
    )

    let savedPath = ''
    try {
      const saved = await save(captured.downloadedPath, mode, title || captured.suggestedFilename)
      savedPath = saved?.output?.path || ''
      return {
        ...saved,
        downloadedViaCdp: true,
        downloadPath: savedPath || captured.downloadedPath,
      }
    } finally {
      // If saveOriginalFile wrote a distinct canonical copy in outputDir, clean up the raw Chrome temp file.
      if (captured.downloadedPath) {
        const isGuidTemp = captured.behavior === 'allowAndName'
        const isDistinctCopy = Boolean(savedPath && path.resolve(savedPath) !== path.resolve(captured.downloadedPath))
        if (isGuidTemp || isDistinctCopy) {
          fs.rmSync(captured.downloadedPath, { force: true })
        }
      }
    }
  }

  async function listProjects(profileId = currentProfile().id) {
    const prof = profileStore.getProfile(profileId)
    if (!prof?.loggedIn) throw cdpError('NEED_LOGIN', { profileId })
    await browser.navigate(profileId, FLOW_HOME_URL, { waitMs: 2000 })
    let info = await inspectWithHydration(profileId, { allowSpawn: false })
    assertAuthReady(info, profileId)
    info = await ensureHomeProjectsTab(profileId, info, { needCreateBtn: false })
    lastProjects = Array.isArray(info.projects) ? info.projects : []
    const account = await readAccountIfPossible(profileId, info)
    return {
      profileId,
      account,
      projects: lastProjects,
    }
  }

  async function openProject(url, profileId = currentProfile().id) {
    const target = canonicalProject(url)
    if (!target) throw new Error('无效的 Google Flow 项目 URL（需为 https://flow.google.com/project/<uuid>）。')
    await browser.navigate(profileId, target, { waitMs: 2200 })
    const info = await inspectWithHydration(profileId, { allowSpawn: false })
    assertAuthReady(info, profileId)
    const account = await readAccountIfPossible(profileId, info)
    return buildConnectedView(profileId, info, account)
  }

  async function createProject(profileId = currentProfile().id) {
    await browser.navigate(profileId, FLOW_HOME_URL, { waitMs: 2000 })
    let homeInfo = await inspectWithHydration(profileId, { allowSpawn: false })
    assertAuthReady(homeInfo, profileId)
    homeInfo = await ensureHomeProjectsTab(profileId, homeInfo, { needCreateBtn: true })
    const { value } = await browser.evaluate(profileId, CREATE_PROJECT_EXPRESSION, { timeoutMs: 20_000 })
    if (!value?.ok || !value.url) {
      throw new Error('未能在 Google Flow 首页自动创建新项目，请检查是否已登录或弹窗查看。')
    }
    return openProject(value.url, profileId)
  }

  async function probeVisibleLogin(profileId = currentProfile().id) {
    const running = await browser
      .getRunningStatus(profileId)
      .catch(() => ({ running: false, mode: 'stopped', port: null, profileId }))
    if (!running.running) {
      return { state: 'closed', running }
    }
    if (running.mode !== 'login') {
      return { state: 'not_login_mode', running }
    }
    const info = await inspect(profileId, { allowSpawn: false }).catch(() => null)
    if (!info) {
      const again = await browser
        .getRunningStatus(profileId)
        .catch(() => ({ running: false, mode: 'stopped', port: null, profileId }))
      return { state: again.running ? 'pending' : 'closed', running: again }
    }
    const auth = classifyFlowPage(info)
    if (auth === 'verification') {
      return { state: 'verification', info }
    }
    if (auth === 'ready' && !info.hasSignInBtn && hasPositiveAuthSignal(info)) {
      return { state: 'ready', info }
    }
    return { state: 'pending', info }
  }

  async function inspectWithHydration(profileId, { allowSpawn = false, startUrl, maxWaitMs = 15_000 } = {}) {
    const deadline = now() + maxWaitMs
    let info = await inspect(profileId, { allowSpawn, startUrl })
    for (let i = 0; i < 20; i++) {
      const auth = classifyFlowPage(info)
      const href = String(info?.href || '')
      if (auth === 'verification') return info
      if (auth === 'login' && /^https?:\/\/accounts\.google\.com\b/i.test(href)) return info
      if (info?.hasSignInBtn) return info
      const hydratedHome =
        info?.isHome &&
        (info.hasProjectsTab ||
          info.hasCreateBtn ||
          info.hasStartGenBtn ||
          (Array.isArray(info.projects) && info.projects.length > 0))
      const hydratedProject = info?.isProject && (info.hasPromptInput || Boolean(info.h1Title) || info.hasStartGenBtn)
      if (auth === 'ready' && (hydratedHome || hydratedProject)) return info
      if (auth === 'ready' && hasPositiveAuthSignal(info) && i >= 12) return info
      if (now() >= deadline) return info
      await sleep(750)
      info = await inspect(profileId, { allowSpawn: false })
    }
    return info
  }

  async function finishVisibleLogin(profileId = currentProfile().id) {
    // 1. Check current visible window state if still open (also supports user having closed the popup already).
    const preCheck = await inspect(profileId, { allowSpawn: false }).catch(() => null)
    if (preCheck) {
      const auth = classifyFlowPage(preCheck)
      if (auth === 'verification') {
        throw cdpError('NEED_VERIFICATION', { profileId })
      }
    }
    const preProjectUrl = canonicalProject(preCheck?.href || '')
    const preEmail = preCheck?.detectedEmail || ''

    // 2. Gracefully close visible window (if open) -> relaunch headless=new on the exact same isolated profile.
    const prof = profileStore.getProfile(profileId)
    await browser.switchToHeadless(profileId, { startUrl: FLOW_HOME_URL })

    let info = await inspectWithHydration(profileId)
    try {
      assertAuthReady(info, profileId)
    } catch (err) {
      // Stop temporary unlogged headless browser so we don't leak idle Chrome processes.
      await browser.stopProfileEngine(profileId).catch(() => {})
      throw err
    }

    // 3. Persist loggedIn + maskedEmail/accountKey (never plaintext email on disk).
    const emailToSync = info.detectedEmail || preEmail
    profileStore.updateProfile(profileId, {
      loggedIn: true,
      ...(emailToSync ? { email: emailToSync } : {}),
    })

    // 4. On Flow home, auto-click "Projects / 项目" tab if needed so we discover the project list.
    if (info.isHome) {
      info = await ensureHomeProjectsTab(profileId, info, { needCreateBtn: false })
    }
    if (Array.isArray(info.projects)) {
      lastProjects = info.projects
    }

    // 5. If already on a project page (e.g., redirected directly), build connected view immediately.
    if (info.isProject && canonicalProject(info.href)) {
      const account = await readAccountIfPossible(profileId, info)
      return buildConnectedView(profileId, info, account)
    }

    // 6. Auto-open remembered project or the most recent project if available.
    const projectCandidates = Array.from(
      new Set(
        [
          preProjectUrl,
          canonicalProject(prof?.lastProjectUrl || ''),
          canonicalProject(lastProjects[0]?.url || ''),
        ].filter(Boolean),
      ),
    )
    if (projectCandidates.length > 0 && typeof browser.navigate === 'function') {
      for (const candidateUrl of projectCandidates) {
        try {
          return await openProject(candidateUrl, profileId)
        } catch {
          // Try next candidate or fall back to connected home view.
        }
      }
    }

    const account = await readAccountIfPossible(profileId, info)
    return {
      connected: true,
      engine: 'headless',
      profileId,
      onHome: true,
      mac: 'ready',
      linkId: 'cdp-' + randomUUID(),
      title: 'Google Flow 首页',
      url: FLOW_HOME_URL,
      ...(account ? { account } : {}),
      images: 0,
      videos: 0,
      firstImage: '',
      firstVideo: '',
      library: { image: [], video: [] },
      projects: lastProjects,
    }
  }

  async function openFlowMusic(profileId = currentProfile().id) {
    const prof = profileStore.getProfile(profileId)
    if (!prof?.loggedIn) throw cdpError('NEED_LOGIN', { profileId })
    await browser.navigate(profileId, FLOW_MUSIC_URL, { waitMs: 2000 })
    const { value } = await browser.evaluate(
      profileId,
      `({ href: location.href, title: document.title, bodySample: String(document.body?.innerText || '').slice(0, 600) })`,
      { allowSpawn: false },
    )
    const auth = classifyFlowPage(value || {})
    if (auth === 'verification') throw cdpError('NEED_VERIFICATION', { profileId })
    if (auth === 'login') throw cdpError('NEED_LOGIN', { profileId })
    return { ok: true, engine: 'headless', profileId, url: value?.href || FLOW_MUSIC_URL, title: value?.title || 'Flow Music' }
  }

  async function ensureReady({
    profileId = currentProfile().id,
    projectId = 'orca_craft_flow_default',
    requireProject = true,
  } = {}) {
    const key = `${profileId}:${requireProject ? 'proj' : 'any'}`
    if (ensureReadyInFlight && ensureReadyInFlight.key === key) {
      return await ensureReadyInFlight.promise
    }
    const promise = (async () => {
      const prof = profileStore.getProfile(profileId) || currentProfile()
      if (!prof?.loggedIn) {
        throw cdpError('NEED_LOGIN', { profileId })
      }
      const receipt = receiptFor(profileId)
      const readPending = () => (receipt?.readForReview ? receipt.readForReview(now()) : receipt?.read?.(now())) || null
      const attachRecovery = (view) => {
        const recFields = buildRecoveryFields(readPending(), projectId)
        return recFields ? { ...view, ...recFields } : view
      }

      const rememberedUrl = canonicalProject(prof.lastProjectUrl || '')
      const startUrl = rememberedUrl || FLOW_HOME_URL
      let info = await inspectWithHydration(profileId, { allowSpawn: true, startUrl })
      assertAuthReady(info, profileId)

      // 1. Already on a valid project page -> refresh credits & build connected view immediately.
      if (info.isProject && canonicalProject(info.href)) {
        const account = await readAccountIfPossible(profileId, info)
        return attachRecovery(buildConnectedView(profileId, info, account))
      }

      // 2. Woke up on home / non-project tab -> open remembered lastProjectUrl first if available.
      if (rememberedUrl && typeof browser.navigate === 'function') {
        try {
          const opened = await openProject(rememberedUrl, profileId)
          if (opened?.connected && opened?.linkId && !opened?.onHome) {
            return attachRecovery(opened)
          }
        } catch (err) {
          if (err?.code === 'NEED_VERIFICATION' || err?.code === 'NEED_LOGIN') throw err
          // Fall through to project discovery if remembered project is no longer reachable.
        }
      }

      // 3. No remembered project (or unavailable) -> discover projects & auto-open the first project.
      let projects = []
      if (info.isHome) {
        info = await ensureHomeProjectsTab(profileId, info, { needCreateBtn: false })
        projects = Array.isArray(info.projects) ? info.projects : []
        lastProjects = projects
      } else if (typeof browser.navigate === 'function') {
        const listed = await listProjects(profileId)
        projects = Array.isArray(listed?.projects) ? listed.projects : []
      } else {
        projects = Array.isArray(lastProjects) ? [...lastProjects] : []
      }
      if (projects.length > 0 && typeof browser.navigate === 'function') {
        for (const proj of projects) {
          const candidateUrl = canonicalProject(proj?.url || '')
          if (!candidateUrl) continue
          try {
            const opened = await openProject(candidateUrl, profileId)
            if (opened?.connected && opened?.linkId && !opened?.onHome) {
              return attachRecovery(opened)
            }
          } catch (err) {
            if (err?.code === 'NEED_VERIFICATION' || err?.code === 'NEED_LOGIN') throw err
          }
        }
      }

      // 4. Truly zero projects in this Google Flow account.
      if (requireProject) {
        throw Object.assign(
          new Error('当前 Google Flow 账号下还没有项目，请先点击「+ 新建项目」创建一个空白项目后再操作。'),
          { code: 'NO_PROJECT', profileId },
        )
      }

      const account = await readAccountIfPossible(profileId, info)
      return attachRecovery({
        connected: true,
        engine: 'headless',
        profileId,
        onHome: true,
        mac: 'ready',
        linkId: 'cdp-' + randomUUID(),
        title: 'Google Flow 首页（请点击「+ 新建项目」）',
        url: FLOW_HOME_URL,
        ...(account ? { account } : {}),
        images: 0,
        videos: 0,
        firstImage: '',
        firstVideo: '',
        library: { image: [], video: [] },
        projects,
      })
    })().finally(() => {
      if (ensureReadyInFlight?.promise === promise) {
        ensureReadyInFlight = null
      }
    })
    ensureReadyInFlight = { key, promise }
    return await promise
  }

  async function request(args, { save, progress = () => {} } = {}) {
    if (busy) throw cdpError('BUSY')
    busy = true
    const profile = currentProfile()
    const profileId = profile.id
    const receipt = receiptFor(profileId)
    const readPending = () => (receipt?.readForReview ? receipt.readForReview(now()) : receipt?.read?.(now())) || null

    try {
      const { action, mode, projectId } = args
      const recovery = readPending()

      if (action === 'macEndRecovery') {
        receipt?.forget?.()
        quote = null
        selection = null
        return { ended: true }
      }

      if (action === 'status' || action === 'macConnect') {
        const recoveryFields = buildRecoveryFields(recovery, projectId)
        if (!profile.loggedIn) {
          return {
            connected: false,
            engine: 'headless',
            profileId,
            needsLogin: true,
            mac: 'ready',
            projects: [],
            ...(recoveryFields || {}),
          }
        }
        let info = await inspectWithHydration(profileId, { allowSpawn: true, startUrl: profile.lastProjectUrl || FLOW_HOME_URL })
        assertAuthReady(info, profileId)
        if (info.isHome && !(Array.isArray(info.projects) && info.projects.length)) {
          info = await ensureHomeProjectsTab(profileId, info, { needCreateBtn: false })
        }
        if (Array.isArray(info.projects) && info.projects.length) {
          lastProjects = info.projects
        }
        const account = await readAccountIfPossible(profileId, info)
        if (info.isProject && canonicalProject(info.href)) {
          return { ...buildConnectedView(profileId, info, account), ...(recoveryFields || {}) }
        }
        // On home page: return connected view with project list for quick select (preserving any recovery metadata).
        return {
          connected: true,
          engine: 'headless',
          profileId,
          onHome: true,
          mac: 'ready',
          linkId: 'cdp-' + randomUUID(),
          title: 'Google Flow 首页（请选择或新建项目）',
          url: FLOW_HOME_URL,
          ...(account ? { account } : {}),
          images: 0,
          videos: 0,
          firstImage: '',
          firstVideo: '',
          library: { image: [], video: [] },
          projects: lastProjects,
          ...(recoveryFields || {}),
        }
      }

      if (action === 'disconnect') {
        quote = null
        link = null
        await browser.stopProfileEngine(profileId)
        return { connected: false, engine: 'headless', profileId, mac: 'ready' }
      }

      if (action === 'quote') {
        quote = null
        const cleanPrompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
        if (!['image', 'video'].includes(mode) || !cleanPrompt || cleanPrompt.length > 5000) {
          throw cdpError('CHANGED')
        }
        const rememberedUrl = canonicalProject(profile.lastProjectUrl || '')
        let info = await inspectWithHydration(profileId, { allowSpawn: true, startUrl: rememberedUrl || FLOW_HOME_URL })
        assertAuthReady(info, profileId)
        if ((!info.isProject || !canonicalProject(info.href)) && typeof browser.navigate === 'function') {
          let targetUrl = rememberedUrl
          if (!targetUrl) {
            if (info.isHome) {
              info = await ensureHomeProjectsTab(profileId, info, { needCreateBtn: false })
              if (Array.isArray(info.projects) && info.projects.length) {
                lastProjects = info.projects
              }
            }
            targetUrl = canonicalProject(lastProjects[0]?.url || '')
          }
          if (targetUrl) {
            await browser.navigate(profileId, targetUrl, { waitMs: 2200 })
            info = await inspectWithHydration(profileId, { allowSpawn: false })
            assertAuthReady(info, profileId)
          }
        }
        if (!info.isProject || !canonicalProject(info.href)) {
          throw Object.assign(
            new Error('当前 Google Flow 账号下还没有打开项目，请先点击「+ 新建项目」或从项目列表选择一个项目。'),
            { code: 'NO_PROJECT', profileId },
          )
        }
        if (info.pending) throw cdpError('BUSY')

        const slashRes = await ensureSlashModeForProfile(profileId, mode)
        if (slashRes && slashRes.ok === false && !slashRes.skipped) {
          throw cdpError(slashRes.error || 'CONTROL')
        }

        const { value: quoted } = await browser.evaluate(profileId, buildQuoteExpression(mode), { timeoutMs: 25_000 })
        if (!quoted || quoted.error || !Number.isSafeInteger(quoted.credits)) {
          throw cdpError(quoted?.error || 'COST')
        }
        const account = await readAccountIfPossible(profileId, info)
        const statusView = buildConnectedView(profileId, info, account)
        const recoveryFields = buildRecoveryFields(recovery, projectId)
        const quoteId = randomUUID()
        const expiresAt = now() + 120_000
        quote = {
          id: quoteId,
          projectId,
          linkId: statusView.linkId,
          profileId,
          mode,
          hash: digest(cleanPrompt),
          expected: { credits: quoted.credits, details: quoted.details, settings: quoted.settings || [] },
          before: Array.isArray(info.items) ? info.items : [],
          expires: expiresAt,
        }
        return {
          ...statusView,
          ...(recoveryFields || {}),
          credits: quoted.credits,
          details: quoted.details,
          quoteId,
          expiresAt,
        }
      }

      if (action === 'generate') {
        const prior = quote
        quote = null
        const cleanPrompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
        if (
          !prior ||
          prior.id !== args.quoteId ||
          prior.profileId !== profileId ||
          prior.mode !== mode ||
          prior.hash !== digest(cleanPrompt) ||
          prior.expected.credits !== args.credits ||
          prior.expires <= now()
        ) {
          throw cdpError('CHANGED')
        }
        const info = await inspect(profileId, { allowSpawn: true })
        assertAuthReady(info, profileId)
        const url = canonicalProject(info.href || '')
        if (!url) throw cdpError('NO_PROJECT')

        const job = {
          id: 'cdp-' + randomUUID(),
          projectHash: projectHash(projectId),
          mode,
          url,
          ...(link?.account?.accountKey ? { accountHash: link.account.accountKey } : {}),
          titleHash: titleHash(info.h1Title || link?.title || 'Google Flow 项目'),
          beforeHashes: hashes(prior.before),
          uncertain: true,
          expires: now() + trackingLifetime,
        }
        receipt?.save?.(job, now())

        progress(5, 100, 'Google Flow (后台静默) · 正在提交生成')
        const normMatch = (s) => String(s || '').replace(/[\u200b\ufeff]/g, '').replace(/\s+/g, '')
        const useRealCdpSubmit =
          typeof browser.clearAndInsertText === 'function' && typeof browser.clickPoint === 'function'

        let initialStage = 'queued'
        let initialPercent = null

        if (useRealCdpSubmit) {
          const slashRes = await ensureSlashModeForProfile(profileId, mode)
          if (slashRes && slashRes.ok === false && !slashRes.skipped) {
            receipt?.forget?.()
            throw cdpError(slashRes.error || 'CONTROL')
          }

          const { value: controls } = await browser.evaluate(profileId, LOCATE_SUBMIT_CONTROLS_EXPRESSION, {
            timeoutMs: 15_000,
          })
          if (!controls?.ok) {
            receipt?.forget?.()
            throw cdpError(controls?.error || 'CONTROL')
          }

          // Preserve active /image or /video slash command chip: never send Backspace on an empty ProseMirror editor!
          const skipClear = !controls.promptText
          await browser.clearAndInsertText(
            profileId,
            controls.promptRect.cx,
            controls.promptRect.cy,
            cleanPrompt,
            { skipClear },
          )

          let readyControls = null
          for (let i = 0; i < 6; i++) {
            await sleep(i === 0 ? 300 : 250)
            const { value: cur } = await browser.evaluate(profileId, LOCATE_SUBMIT_CONTROLS_EXPRESSION, {
              timeoutMs: 15_000,
            })
            if (cur?.error === 'DRAFT') {
              receipt?.forget?.()
              throw cdpError('DRAFT')
            }
            if (cur?.ok && normMatch(cur.promptText) === normMatch(cleanPrompt) && !cur.submitDisabled && cur.submitRect) {
              readyControls = cur
              break
            }
          }
          if (!readyControls) {
            receipt?.forget?.()
            throw cdpError('INPUT')
          }

          // Real trusted (`isTrusted: true`) CDP click on the fresh Start generation button coordinates
          await browser.clickPoint(profileId, readyControls.submitRect.cx, readyControls.submitRect.cy, {
            button: 'left',
          })

          // 6-second real enqueue verification: never enter fake tracking if page didn't accept submit
          let enqueueConfirmed = false
          for (let i = 0; i < 15; i++) {
            await sleep(400)
            const { value: chk } = await browser.evaluate(profileId, CHECK_ENQUEUE_EXPRESSION, {
              timeoutMs: 10_000,
            })
            if (!chk) continue
            if (classifyFlowPage(chk) === 'verification') {
              receipt?.forget?.()
              throw cdpError('NEED_VERIFICATION', { profileId, href: chk.href || '' })
            }
            const promptCleared = !chk.promptText || normMatch(chk.promptText) !== normMatch(cleanPrompt)
            const hasQueueSignal = Boolean(chk.queued || Number.isInteger(chk.percent) || chk.pending > 0)
            const itemAdded = Number(chk.itemCount || 0) > prior.before.length
            if (promptCleared || hasQueueSignal || itemAdded) {
              enqueueConfirmed = true
              if (Number.isInteger(chk.percent)) {
                initialStage = 'rendering'
                initialPercent = chk.percent
              }
              break
            }
          }
          if (!enqueueConfirmed) {
            // Clear the prompt text we just typed so follow-up quotes don't hit DRAFT
            try {
              const latestLoc = await browser
                .evaluate(profileId, LOCATE_SUBMIT_CONTROLS_EXPRESSION, { timeoutMs: 8000 })
                .catch(() => null)
              const clearRect = latestLoc?.value?.promptRect || readyControls?.promptRect || controls?.promptRect
              if (clearRect && typeof browser.clearAndInsertText === 'function') {
                await browser.clearAndInsertText(profileId, clearRect.cx, clearRect.cy, '')
              }
            } catch {}
            receipt?.forget?.()
            throw cdpError('SUBMIT_NOT_ACCEPTED', { profileId })
          }
        } else {
          let { value: sub } = await browser.evaluate(profileId, buildSubmitExpression(cleanPrompt), { timeoutMs: 25_000 })
          if (sub?.needCdpInsert) {
            if (typeof browser.insertText === 'function') {
              await browser.insertText(profileId, cleanPrompt)
              const follow = await browser.evaluate(profileId, buildClickSubmitExpression(cleanPrompt), { timeoutMs: 25_000 })
              sub = follow?.value
            } else {
              sub = { error: 'INPUT' }
            }
          }
          if (sub?.error && ['CONTROL', 'DRAFT', 'INPUT'].includes(sub.error)) {
            receipt?.forget?.()
            throw cdpError(sub.error)
          }
          if (!sub?.submitted) {
            throw Object.assign(cdpError('UNCERTAIN'), { code: 'FLOW_UNCERTAIN' })
          }
        }

        job.uncertain = false
        job.tracking = true
        receipt?.save?.(job, now())

        return {
          tracking: true,
          engine: 'headless',
          profileId,
          linkId: job.id,
          mode,
          expires: job.expires,
          stage: initialStage,
          ...(Number.isInteger(initialPercent) ? { percent: initialPercent } : {}),
        }
      }

      const ensureOnProjectUrl = async (targetUrl, waitMs = 1200) => {
        const cur = await inspect(profileId, { allowSpawn: true, startUrl: targetUrl }).catch(() => null)
        if (cur && canonicalProject(cur.href || '') === canonicalProject(targetUrl)) {
          if (cur.hasPromptInput || cur.h1Title || (Array.isArray(cur.items) && cur.items.length)) {
            return cur
          }
          return await inspectWithHydration(profileId, { allowSpawn: false })
        }
        await browser.navigate(profileId, targetUrl, { waitMs })
        return await inspectWithHydration(profileId, { allowSpawn: false })
      }

      if (action === 'macTrack') {
        if (!recovery || now() >= recovery.expires) throw cdpError('CHANGED')
        const info = await ensureOnProjectUrl(recovery.url, 1200)
        assertAuthReady(info, profileId)
        const items = Array.isArray(info.items) ? info.items : []
        const doneTitle = !info.pending && recoveredTitle(recovery, items)
        if (!doneTitle && !info.pending && items.length > (recovery.beforeHashes || []).length) {
          const choices = reviewChoices(recovery, items)
          if (choices.length > 0) {
            recovery.tracking = false
            receipt?.save?.(recovery, now())
            return {
              tracking: false,
              engine: 'headless',
              profileId,
              linkId: recovery.id,
              mode: recovery.mode,
              expires: recovery.expires,
              stage: 'review_needed',
            }
          }
        }
        const stage = doneTitle ? 'ready' : info.queued ? 'queued' : info.pending ? 'rendering' : 'waiting'
        const view = {
          tracking: true,
          engine: 'headless',
          profileId,
          linkId: recovery.id,
          mode: recovery.mode,
          expires: recovery.expires,
          stage,
        }
        if (Number.isInteger(info.percent)) view.percent = info.percent
        return view
      }

      if (action === 'macImport') {
        if (!recovery || now() >= recovery.expires) throw cdpError('CHANGED')
        const info = await ensureOnProjectUrl(recovery.url, 1200)
        assertAuthReady(info, profileId)
        const doneTitle = !info.pending && recoveredTitle(recovery, info.items || [])
        if (!doneTitle) throw cdpError('ITEM')
        const saved = await downloadViaCdp(profileId, doneTitle, recovery.mode, save, { mediaIndex: 0 })
        receipt?.forget?.()
        return saved
      }

      if (action === 'macReview') {
        if (!recovery || now() >= reviewDeadline(recovery)) throw cdpError('CHANGED')
        const info = await ensureOnProjectUrl(recovery.url, 1500)
        assertAuthReady(info, profileId)
        const items = info.pending ? [] : reviewChoices(recovery, info.items || [])
        const taskId = items.length ? randomUUID() : ''
        selection = items.length
          ? { id: taskId, profileId, items, until: Math.min(now() + 5 * 60_000, reviewDeadline(recovery)) }
          : null
        return {
          review: {
            title: info.h1Title || '',
            items,
            taskId,
            pending: Boolean(info.pending),
            attempted: Boolean(recovery.mediaHash),
          },
        }
      }

      if (action === 'macCollect') {
        if (!recovery || now() >= reviewDeadline(recovery)) throw cdpError('CHANGED')
        if (!selection || selection.id !== args.taskId || now() >= selection.until) throw cdpError('CHANGED')
        const picked = selection.items.find((i) => i.title === args.mediaTitle && i.index === (args.mediaIndex ?? 0))
        if (!picked) throw cdpError('ITEM')
        const info = await ensureOnProjectUrl(recovery.url, 1200)
        const titleOccIdx = sameTitleOccurrenceIndex(info?.items || [], recovery.mode, picked.title, picked.index)
        const saved = await downloadViaCdp(profileId, picked.title, recovery.mode, save, { mediaIndex: titleOccIdx })
        receipt?.forget?.()
        selection = null
        return saved
      }

      if (action === 'latest') {
        const cleanMode = mode === 'video' ? 'video' : 'image'
        const info = await inspectWithHydration(profileId, {
          allowSpawn: true,
          startUrl: profile.lastProjectUrl || FLOW_HOME_URL,
        })
        assertAuthReady(info, profileId)
        const avail = selectable(info.items || [], cleanMode)
        const targetItem = args.mediaTitle
          ? avail.find((i) => i.title === args.mediaTitle && (args.mediaIndex == null || i.index === args.mediaIndex)) ||
            avail.find((i) => i.title === args.mediaTitle)
          : avail.find((i) => i.index === (args.mediaIndex ?? 0)) || avail[0]
        if (!targetItem?.title) throw cdpError('ITEM')
        const titleOccIdx = sameTitleOccurrenceIndex(info.items || [], cleanMode, targetItem.title, targetItem.index)
        return await downloadViaCdp(profileId, targetItem.title, cleanMode, save, { mediaIndex: titleOccIdx })
      }

      if (action === 'macOpenOriginal' && recovery?.url) {
        await browser.startVisibleLogin(profileId, { url: recovery.url })
        return { opened: true }
      }

      throw cdpError('CHANGED')
    } finally {
      busy = false
    }
  }

  return {
    request,
    ensureReady,
    listProjects,
    openProject,
    createProject,
    probeVisibleLogin,
    finishVisibleLogin,
    openFlowMusic,
    invalidateQuote() {
      quote = null
    },
    getCachedProjects: () => [...lastProjects],
  }
}
