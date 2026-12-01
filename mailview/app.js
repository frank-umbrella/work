/*
 * Mail Viewer
 *
 * Why this exists: technicians get suspicious or client-forwarded emails as
 * .eml and .msg files and need to read them, check where they came from, and
 * look at links and attachments without Outlook and without the email being
 * able to run anything or phone home. This page reads the file in the browser
 * tab, shows it in a reading pane, and keeps the email locked down: no
 * scripts, no remote pictures until asked, links that only open after you
 * have seen where they really go.
 *
 * Nothing is uploaded and nothing is stored. Opened messages live in memory
 * and are gone on refresh. Only display preferences (theme, list width, sort)
 * are remembered in this browser.
 *
 * Changelog
 * 0.1.0  First version. Opens .eml and .msg (including RTF-only Outlook
 *        messages), shows headers, the delivery route and the SPF/DKIM/DMARC
 *        results the receiving server recorded, blocks remote pictures by
 *        default, and checks every link before it opens.
 */

import PostalMime, { addressParser, decodeWords } from './vendor/postal-mime.js';
import { MsgReader, decompressRTF } from './vendor/msgreader.js';
import DOMPurify from './vendor/purify.js';

const APP_VERSION = '0.1.0';
const MAX_BYTES = 50 * 1024 * 1024;
const SOURCE_LIMIT = 2 * 1024 * 1024;
const LS_THEME = 'mailview.theme';
const LS_WIDTH = 'mailview.listWidth';
const LS_SORT = 'mailview.sort';

const $ = (id) => document.getElementById(id);
const els = {};
const state = {
  msgs: [],
  selectedId: null,
  filter: '',
  sort: { field: 'date', dir: 'desc' },
  nextId: 1,
  view: { tab: 'message', mode: null, allowRemote: false, showAllRecips: false },
};
const phoneMq = window.matchMedia('(max-width: 767.98px)');
const darkMq = window.matchMedia('(prefers-color-scheme: dark)');

/* ---------- small helpers ---------- */

function lsGet(k) { try { return localStorage.getItem(k); } catch (_) { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (_) { /* private mode */ } }

// Bidi override, embedding and isolate controls in a name or file name can
// reverse the text after them, including the tool's own text next to it
// ("invoice<RLO>fdp.exe" shows as "invoiceexe.pdf"). They are shown as a
// visible replacement character instead.
const BIDI_CTRL = /[‪-‮⁦-⁩]/g;
function noBidi(s) { return String(s).replace(BIDI_CTRL, '�'); }

// Build DOM without ever parsing email data as HTML: strings become text nodes.
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = noBidi(v);
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : noBidi(v));
    }
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(noBidi(kid)));
  }
  return el;
}
function icon(name, cls) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'ic' + (cls ? ' ' + cls : ''));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}
function srOnly(text) { return h('span', { class: 'sr-only' }, text); }

function fmtSize(n) {
  if (!Number.isFinite(n)) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}
const fullFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' });
const hopFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short' });
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const yearFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
function validDate(d) { return d instanceof Date && !isNaN(d.getTime()) ? d : null; }
function parseDate(s) {
  if (!s) return null;
  return validDate(new Date(String(s).replace(/\([^)]*\)/g, '').trim()));
}
function fmtListDate(d) {
  if (!d) return '';
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return timeFmt.format(d);
  if (d.getFullYear() === now.getFullYear()) return dayFmt.format(d);
  return yearFmt.format(d);
}
function fmtDelay(ms) {
  if (ms === null || !Number.isFinite(ms)) return '';
  const neg = ms < 0;
  let s = Math.round(Math.abs(ms) / 1000);
  let out;
  if (s < 60) out = s + ' s';
  else if (s < 3600) out = Math.floor(s / 60) + ' min ' + (s % 60) + ' s';
  else if (s < 86400) out = Math.floor(s / 3600) + ' h ' + Math.floor((s % 3600) / 60) + ' min';
  else out = Math.floor(s / 86400) + ' d ' + Math.floor((s % 86400) / 3600) + ' h';
  return neg ? '-' + out + ' (clocks differ)' : '+' + out;
}

function latin1(bytes, max) {
  const n = Math.min(bytes.length, max || bytes.length);
  let s = '';
  for (let i = 0; i < n; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(n, i + 8192)));
  return s;
}
function toBase64(bytes) { return btoa(latin1(bytes)); }
function decodeBytes(bytes, label) {
  try { return new TextDecoder(label || 'utf-8').decode(bytes); }
  catch (_) { return new TextDecoder('utf-8').decode(bytes); }
}
function cpLabel(cp) {
  const n = Number(cp);
  const map = { 65001: 'utf-8', 1200: 'utf-16le', 20127: 'us-ascii', 28591: 'iso-8859-1', 28592: 'iso-8859-2', 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5', 50220: 'iso-2022-jp', 51932: 'euc-jp', 20866: 'koi8-r' };
  if (map[n]) return map[n];
  if ((n >= 1250 && n <= 1258) || n === 874) return 'windows-' + n;
  return 'windows-1252';
}

function domainOf(addr) {
  const s = String(addr || '').trim().replace(/^<|>$/g, '');
  const i = s.lastIndexOf('@');
  return i >= 0 ? s.slice(i + 1).toLowerCase().replace(/\.$/, '') : '';
}
const TWO_LEVEL = new Set(['co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'co.nz', 'org.nz', 'co.jp', 'ne.jp', 'or.jp', 'com.br', 'com.mx', 'co.za', 'com.cn', 'co.in', 'com.sg', 'com.tr', 'co.kr', 'com.hk', 'com.tw', 'com.ar', 'co.il']);
function orgDomain(d) {
  const labels = String(d || '').toLowerCase().replace(/\.$/, '').split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const last2 = labels.slice(-2).join('.');
  return TWO_LEVEL.has(last2) ? labels.slice(-3).join('.') : last2;
}
function sameOrg(a, b) { return !!a && !!b && orgDomain(a) === orgDomain(b); }

function displayAddr(a) {
  if (!a) return '';
  if (a.name && a.address && a.name !== a.address) return a.name + ' <' + a.address + '>';
  return a.address || a.name || '';
}
function initials(a) {
  const src = (a && (a.name || a.address)) || '';
  const words = src.replace(/<[^>]*>/g, '').replace(/@.*/, '').split(/[\s._-]+/).filter(w => /\p{L}/u.test(w));
  if (!words.length) return '?';
  const first = [...words[0]].find(c => /\p{L}/u.test(c)) || '';
  const last = words.length > 1 ? ([...words[words.length - 1]].find(c => /\p{L}/u.test(c)) || '') : '';
  return (first + last).toUpperCase();
}
function normCid(v) {
  let s = String(v || '').trim().replace(/^cid:/i, '');
  try { s = decodeURIComponent(s); } catch (_) { /* keep as is */ }
  return s.replace(/^<|>$/g, '').trim().toLowerCase();
}

/* ---------- attachment risk ---------- */

const RISK_EXEC = new Set(['exe', 'scr', 'com', 'bat', 'cmd', 'ps1', 'psm1', 'ps1xml', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'hta', 'lnk', 'msi', 'msp', 'jar', 'pif', 'cpl', 'msc', 'reg', 'dll', 'sys', 'gadget', 'appx', 'appxbundle', 'msix', 'msixbundle', 'application', 'appref-ms', 'jnlp']);
const RISK_DISK = new Set(['iso', 'img', 'vhd', 'vhdx']);
const RISK_HTML = new Set(['htm', 'html', 'svg', 'shtml', 'mht', 'mhtml', 'xhtml']);
const RISK_MACRO = new Set(['docm', 'dotm', 'xlsm', 'xltm', 'xlsb', 'xlam', 'xll', 'pptm', 'potm', 'ppsm', 'one', 'onepkg']);
// Shortcut-style files that open a program, a network share or a web query when opened.
const RISK_LAUNCH = new Set(['url', 'website', 'scf', 'iqy', 'slk', 'chm', 'settingcontent-ms', 'library-ms', 'search-ms', 'searchconnector-ms']);
const DOC_EXT = new Set(['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'rtf', 'jpg', 'jpeg', 'png', 'gif', 'zip', 'csv', 'odt', 'mp3', 'mp4', 'wav']);
function extOf(name) {
  const s = String(name || '').trim().replace(/[.\s]+$/, '').toLowerCase();
  const i = s.lastIndexOf('.');
  return i > 0 ? s.slice(i + 1) : '';
}
function riskOf(name) {
  const s = String(name || '').trim().replace(/[.\s]+$/, '').toLowerCase();
  const parts = s.split('.');
  const ext = parts.length > 1 ? parts[parts.length - 1] : '';
  const prev = parts.length > 2 ? parts[parts.length - 2].trim() : '';
  const dbl = prev && DOC_EXT.has(prev) && prev !== ext;
  if (RISK_EXEC.has(ext)) {
    return dbl ? 'Named to look like a .' + prev + ' file, but it is a .' + ext + ' program or script. Opening it can run code on this computer.'
      : 'Program or script file. Opening it can run code on this computer.';
  }
  if (RISK_DISK.has(ext)) return 'Disk image. These are often used to carry programs past mail filters.';
  if (RISK_HTML.has(ext)) return 'Web page or SVG file. It can hold scripts or a fake sign-in page.';
  if (RISK_MACRO.has(ext)) return 'Office file that can carry macros or embedded programs. They can run code when the file is opened.';
  if (RISK_LAUNCH.has(ext)) return 'Shortcut or query file. Opening it can start a program or connect to another computer.';
  if (dbl) return 'This file has two extensions (.' + prev + '.' + ext + '). The real type is .' + ext + '.';
  return '';
}
function iconFor(att) {
  const ext = extOf(att.name);
  if (att.isMessage || ext === 'eml' || ext === 'msg') return 'mail';
  if (/^image\//.test(att.mime || '') || ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'tif', 'tiff', 'heic'].includes(ext)) return 'image';
  if (['zip', 'rar', '7z', 'gz', 'tar', 'iso', 'img', 'vhd', 'vhdx', 'cab'].includes(ext)) return 'archive';
  if (RISK_EXEC.has(ext) || RISK_HTML.has(ext) || RISK_LAUNCH.has(ext)) return 'code';
  return 'file';
}

/* ---------- file intake ---------- */

const CFB_SIG = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
function isCfb(b) { return b.length >= 8 && CFB_SIG.every((v, i) => b[i] === v); }
function looksRfc822(b) {
  const s = latin1(b, 4096).replace(/^(\uFEFF|\xEF\xBB\xBF)/, '').replace(/^(\r?\n)+/, '');
  const first = s.split(/\r?\n/, 1)[0] || '';
  if (!/^[!-9;-~]+:/.test(first) && !/^From /.test(first)) return false;
  return /^(from|to|subject|date|received|message-id|mime-version|return-path|delivered-to|x-[a-z0-9-]+|content-type|reply-to|sender|dkim-signature|arc-seal):/im.test(s);
}
function sniffKind(head, ext) {
  if (ext === 'msg') return isCfb(head) ? 'msg' : (looksRfc822(head) ? 'eml' : 'msg');
  if (ext === 'eml') return isCfb(head) ? 'msg' : 'eml';
  if (!ext) {
    if (isCfb(head)) return 'msg';
    if (looksRfc822(head)) return 'eml';
  }
  return null;
}

function newMsg(name, size, kind) {
  const m = {
    id: state.nextId++, name, size, kind, status: 'parsing', error: '',
    subject: '', from: null, sender: null, replyTo: [], to: [], cc: [], bcc: [],
    returnPath: '', messageId: '', date: null, dateRaw: '',
    html: '', text: '', rtfNote: false, headers: [], headerText: '', raw: null,
    attachments: [], preview: '', search: name.toLowerCase(),
  };
  state.msgs.push(m);
  return m;
}

async function addFiles(files, extraSkipped) {
  let skipped = extraSkipped || 0;
  const jobs = [];
  for (const f of files) {
    if (!f) continue;
    const ext = extOf(f.name);
    if (ext && ext !== 'eml' && ext !== 'msg') { skipped++; continue; }
    if (f.size > MAX_BYTES) {
      const m = newMsg(f.name, f.size, ext || 'eml');
      m.status = 'error';
      m.error = 'This file is ' + fmtSize(f.size) + '. Mail Viewer opens files up to 50 MB so the tab does not freeze.';
      continue;
    }
    let head;
    try { head = new Uint8Array(await f.slice(0, 4096).arrayBuffer()); }
    catch (_) { skipped++; continue; }
    const kind = sniffKind(head, ext);
    if (!kind) { skipped++; continue; }
    jobs.push([newMsg(f.name, f.size, kind), f]);
  }
  if (skipped) toast('Skipped ' + skipped + (skipped === 1 ? ' file that is' : ' files that are') + ' not .eml or .msg.');
  afterAdd(jobs.map(j => j[0]));
  for (const [m, f] of jobs) {
    await new Promise(r => setTimeout(r, 0));
    let bytes;
    try { bytes = new Uint8Array(await f.arrayBuffer()); }
    catch (_) { m.status = 'error'; m.error = 'The browser could not read this file.'; refreshMsg(m); continue; }
    await parseInto(m, bytes);
    refreshMsg(m);
  }
}

async function addBytes(name, bytes) {
  const kind = isCfb(bytes) ? 'msg' : 'eml';
  const m = newMsg(name, bytes.length, kind);
  afterAdd([m], true);
  await new Promise(r => setTimeout(r, 0));
  await parseInto(m, bytes);
  refreshMsg(m);
}

function afterAdd(added, forceSelect) {
  if (!added.length) { renderAll(); return; }
  if (forceSelect || state.selectedId === null || !state.msgs.some(m => m.id === state.selectedId)) {
    state.selectedId = added[0].id;
    resetView();
  }
  if (phoneMq.matches) setView(forceSelect ? 'read' : 'list');
  renderAll();
}
function refreshMsg(m) {
  renderList();
  if (m.id === state.selectedId) renderReader();
}

async function parseInto(m, bytes) {
  try {
    if (m.kind === 'msg') fillFromMsg(m, bytes);
    else await fillFromEml(m, bytes);
    finishMsg(m);
    m.status = 'ok';
  } catch (e) {
    m.status = 'error';
    const detail = e && e.message ? String(e.message).slice(0, 200) : '';
    m.error = (m.kind === 'msg'
      ? 'This file could not be read as an Outlook message. It may be damaged, or it may be a different kind of Office file.'
      : 'This file could not be read as an email message. It may be damaged or not an email.') + (detail ? ' Parser message: ' + detail : '');
  }
}

/* ---------- .eml ---------- */

function mailbox(a) {
  if (!a) return null;
  if (a.group) return a.group[0] ? { name: a.group[0].name || '', address: a.group[0].address || '' } : { name: a.name || '', address: '' };
  return { name: a.name || '', address: a.address || '' };
}
function flatList(list) {
  const out = [];
  for (const a of list || []) {
    if (a.group) a.group.forEach(g => out.push({ name: g.name || '', address: g.address || '' }));
    else out.push({ name: a.name || '', address: a.address || '' });
  }
  return out;
}

async function fillFromEml(m, bytes) {
  // postal-mime fills in whichever of text/html the sender left out (text from
  // HTML, HTML from text). Its textTypes set records which parts really exist,
  // so a plain-text email stays plain and the switch only shows for real parts.
  const parser = new PostalMime({ forceRfc822Attachments: true, attachmentEncoding: 'arraybuffer' });
  const email = await parser.parse(bytes);
  const types = parser.textTypes || new Set(['plain', 'html']);
  m.raw = bytes;
  m.headers = (email.headers || []).map(x => ({ name: x.originalKey || x.key, key: x.key, value: x.value || '' }));
  m.headerText = (email.headerLines || []).map(x => x.line).join('\r\n');
  if (!m.headers.length) throw new Error('No email headers found.');
  m.subject = email.subject || '';
  m.from = mailbox(email.from);
  m.sender = mailbox(email.sender);
  m.replyTo = flatList(email.replyTo);
  m.to = flatList(email.to);
  m.cc = flatList(email.cc);
  m.bcc = flatList(email.bcc);
  m.returnPath = email.returnPath || '';
  m.messageId = email.messageId || '';
  m.dateRaw = headerValue(m, 'date');
  m.date = parseDate(email.date) || parseDate(m.dateRaw);
  m.html = types.has('html') ? (email.html || '') : '';
  m.text = email.text || '';
  m.textFromHtml = !!m.html && !types.has('plain');
  for (const a of email.attachments || []) {
    const content = a.content instanceof ArrayBuffer ? new Uint8Array(a.content) : (a.content instanceof Uint8Array ? a.content : new TextEncoder().encode(String(a.content || '')));
    const isMessage = a.mimeType === 'message/rfc822' || /\.(eml|msg)$/i.test(a.filename || '');
    m.attachments.push({
      name: a.filename || (isMessage ? 'attached-message.eml' : (a.mimeType && a.mimeType.startsWith('image/') ? 'image.' + a.mimeType.split('/')[1].replace(/[^a-z0-9]/g, '') : 'attachment')),
      mime: a.mimeType || 'application/octet-stream',
      bytes: content,
      size: content.length,
      contentId: a.contentId ? normCid(a.contentId) : '',
      related: !!a.related,
      hidden: false,
      isMessage,
    });
  }
}
/* ---------- .msg ---------- */

function parseHeaderBlock(text) {
  const out = [];
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  let started = false;
  for (const line of lines) {
    if (!line.trim()) { if (started) break; continue; }
    if (/^[ \t]/.test(line) && out.length) { out[out.length - 1].value += ' ' + line.trim(); continue; }
    const i = line.indexOf(':');
    if (i > 0) { out.push({ name: line.slice(0, i).trim(), key: line.slice(0, i).trim().toLowerCase(), value: line.slice(i + 1).trim() }); started = true; }
  }
  return out;
}
function parseAddrList(v) {
  if (!v) return [];
  try {
    return addressParser(v, { flatten: true }).map(a => ({ name: decodeWords(a.name || ''), address: a.address || '' }));
  } catch (_) { return []; }
}
function smtpOf(...vals) {
  for (const v of vals) if (v && /@/.test(v) && !/^\/o=/i.test(v)) return String(v).trim();
  return '';
}

function fillFromMsg(m, bytes) {
  const reader = new MsgReader(bytes);
  const d = reader.getFileData();
  if (!d || d.error) throw new Error(d && d.error ? d.error : 'Unreadable .msg file.');
  m.subject = d.subject || '';
  m.from = { name: d.senderName || '', address: smtpOf(d.senderSmtpAddress, d.sentRepresentingSmtpAddress, d.senderEmail, d.creatorSMTPAddress, d.lastModifierSMTPAddress) };
  if (!m.from.name && !m.from.address) m.from = null;
  for (const r of d.recipients || []) {
    const a = { name: r.name || '', address: smtpOf(r.smtpAddress, r.email) };
    if (r.recipType === 'cc') m.cc.push(a);
    else if (r.recipType === 'bcc') m.bcc.push(a);
    else m.to.push(a);
  }
  m.headerText = d.headers || '';
  m.headers = parseHeaderBlock(m.headerText);
  if (m.headers.length) {
    const rt = headerValue(m, 'reply-to');
    if (rt) m.replyTo = parseAddrList(rt);
    const snd = headerValue(m, 'sender');
    if (snd) m.sender = parseAddrList(snd)[0] || null;
    m.returnPath = headerValue(m, 'return-path').replace(/^<|>$/g, '');
    m.messageId = headerValue(m, 'message-id');
    if (!m.from || !m.from.address) {
      const f = parseAddrList(headerValue(m, 'from'))[0];
      if (f) m.from = { name: (m.from && m.from.name) || f.name, address: f.address };
    }
  }
  m.dateRaw = headerValue(m, 'date') || d.messageDeliveryTime || d.clientSubmitTime || d.creationTime || '';
  m.date = parseDate(d.messageDeliveryTime) || parseDate(d.clientSubmitTime) || parseDate(headerValue(m, 'date')) || parseDate(d.creationTime);
  m.text = d.body || '';

  // HTML body: string property, else the binary one, else de-encapsulated RTF.
  if (d.bodyHtml) m.html = d.bodyHtml;
  else if (d.html && d.html.length) {
    const head = latin1(d.html, 4096);
    const cs = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head);
    m.html = decodeBytes(d.html, cs ? cs[1] : (d.internetCodepage ? cpLabel(d.internetCodepage) : 'utf-8'));
  } else if (d.compressedRtf && d.compressedRtf.length) {
    let res = null;
    try {
      const rtf = Uint8Array.from(decompressRTF(Array.from(d.compressedRtf)));
      res = rtfToHtml(rtf);
    } catch (_) { res = { kind: 'error' }; }
    if (res && res.kind === 'html' && res.html.trim()) m.html = res.html;
    else if (!res || res.kind !== 'text') m.rtfNote = true;
  }
  m.textFromHtml = false;

  (d.attachments || []).forEach((a, i) => {
    let data = null;
    try { data = reader.getAttachment(a); } catch (_) { data = null; }
    const isMessage = !!a.innerMsgContent;
    const name = isMessage ? ((a.name || (a.innerMsgContentFields && a.innerMsgContentFields.subject) || 'attached-message') + '.msg')
      : (a.fileName || a.fileNameShort || a.name || (data && data.fileName) || 'attachment-' + (i + 1));
    const content = data && data.content ? (data.content instanceof Uint8Array ? data.content : Uint8Array.from(data.content)) : new Uint8Array(0);
    m.attachments.push({
      name: name.replace(/\.msg\.msg$/i, '.msg'),
      mime: a.attachMimeTag || '',
      bytes: content,
      size: content.length,
      contentId: a.pidContentId ? normCid(a.pidContentId) : '',
      related: false,
      hidden: !!a.attachmentHidden,
      isMessage,
    });
  });
}

/* RTF de-encapsulation (MS-OXRTFEX): Outlook stores some HTML mail only as
   compressed RTF with the HTML wrapped in \*\htmltag groups and the RTF-only
   parts fenced by \htmlrtf ... \htmlrtf0. */
const RTF_SKIP_DEST = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'pntext', 'listtable', 'listoverridetable', 'rsidtbl', 'generator', 'xmlnstbl', 'themedata', 'colorschememapping', 'latentstyles', 'datastore', 'header', 'footer', 'object', 'fldinst']);
const RTF_CHARSET_CP = { 0: 0, 1: 0, 2: 1252, 77: 10000, 128: 932, 129: 949, 130: 1361, 134: 936, 136: 950, 161: 1253, 162: 1254, 163: 1258, 177: 1255, 178: 1256, 186: 1257, 204: 1251, 222: 874, 238: 1250, 255: 437 };
function rtfToHtml(bytes) {
  const s = latin1(bytes);
  const head = s.slice(0, 4096);
  if (!/\\fromhtml/.test(head)) return { kind: /\\fromtext/.test(head) ? 'text' : 'rtf' };
  const ansiMatch = /\\ansicpg(\d+)/.exec(head);
  const ansiCp = ansiMatch ? +ansiMatch[1] : 1252;
  const fontCp = {};
  const out = [];
  let pend = [];
  let pendCp = ansiCp;
  let st = { htmlrtf: false, inTag: false, ignorable: false, skip: false, fonttbl: false, uc: 1, font: -1 };
  const stack = [];
  let groupStart = false;
  let starNext = false;
  let skipChars = 0;
  let curFont = null;
  const quiet = () => st.htmlrtf || (!st.inTag && (st.ignorable || st.skip || st.fonttbl));
  const flush = () => { if (pend.length) { out.push(decodeBytes(Uint8Array.from(pend), cpLabel(pendCp))); pend = []; } };
  const text = (t) => { if (skipChars > 0) { skipChars--; return; } if (quiet()) return; flush(); out.push(t); };
  const byte = (b) => {
    if (skipChars > 0) { skipChars--; return; }
    if (quiet()) return;
    const cp = st.font >= 0 && fontCp[st.font] ? fontCp[st.font] : ansiCp;
    if (cp !== pendCp) { flush(); pendCp = cp; }
    pend.push(b);
  };
  const n = s.length;
  let i = 0;
  while (i < n) {
    const c = s[i];
    if (c === '{') { stack.push(st); st = Object.assign({}, st); groupStart = true; starNext = false; i++; continue; }
    if (c === '}') { flush(); st = stack.pop() || st; groupStart = false; i++; continue; }
    if (c === '\r' || c === '\n') { i++; continue; }
    if (c !== '\\') {
      groupStart = false;
      let j = i;
      while (j < n && s[j] !== '\\' && s[j] !== '{' && s[j] !== '}' && s[j] !== '\r' && s[j] !== '\n') j++;
      const run = s.slice(i, j);
      if (st.fonttbl) { i = j; continue; }
      for (const ch of run) text(ch);
      i = j;
      continue;
    }
    // backslash
    const nx = s[i + 1];
    if (nx === undefined) break;
    if (/[a-zA-Z]/.test(nx)) {
      let j = i + 1;
      while (j < n && /[a-zA-Z]/.test(s[j])) j++;
      const word = s.slice(i + 1, j);
      let param = null;
      const pm = /^-?\d+/.exec(s.slice(j, j + 12));
      if (pm) { param = +pm[0]; j += pm[0].length; }
      if (s[j] === ' ') j++;
      i = j;
      const first = groupStart;
      groupStart = false;
      if (first || starNext) {
        if (starNext) {
          starNext = false;
          if (word === 'htmltag') { st.inTag = true; st.ignorable = false; st.skip = false; flush(); continue; }
          st.ignorable = true;
          continue;
        }
        if (word === 'fonttbl') { st.fonttbl = true; continue; }
        if (RTF_SKIP_DEST.has(word)) { st.skip = true; continue; }
      }
      if (st.fonttbl) {
        if (word === 'f') curFont = param;
        else if (word === 'fcharset' && curFont !== null && RTF_CHARSET_CP[param]) fontCp[curFont] = RTF_CHARSET_CP[param];
        else if (word === 'cpg' && curFont !== null && param) fontCp[curFont] = param;
        continue;
      }
      switch (word) {
        case 'htmlrtf': flush(); st.htmlrtf = param !== 0; break;
        case 'f': st.font = param === null ? -1 : param; break;
        case 'uc': st.uc = param === null ? 1 : param; break;
        case 'u': {
          if (skipChars > 0) skipChars = 0;
          const code = param < 0 ? param + 65536 : param;
          if (!quiet()) { flush(); out.push(String.fromCharCode(code)); }
          skipChars = st.uc;
          break;
        }
        case 'par': case 'line': text('\r\n'); break;
        case 'tab': text('\t'); break;
        case 'lquote': text(String.fromCharCode(0x2018)); break;
        case 'rquote': text(String.fromCharCode(0x2019)); break;
        case 'ldblquote': text(String.fromCharCode(0x201C)); break;
        case 'rdblquote': text(String.fromCharCode(0x201D)); break;
        case 'emdash': text(String.fromCharCode(0x2014)); break;
        case 'endash': text(String.fromCharCode(0x2013)); break;
        case 'bullet': text(String.fromCharCode(0x2022)); break;
        case 'emspace': case 'enspace': text(' '); break;
        default: break;
      }
      continue;
    }
    // control symbols
    groupStart = false;
    if (nx === '*') { starNext = true; i += 2; continue; }
    if (nx === "'") {
      const hex = s.slice(i + 2, i + 4);
      i += 4;
      if (st.fonttbl) continue;
      if (/^[0-9a-fA-F]{2}$/.test(hex)) byte(parseInt(hex, 16));
      continue;
    }
    i += 2;
    if (st.fonttbl) continue;
    if (nx === '\\' || nx === '{' || nx === '}') text(nx);
    else if (nx === '~') text(String.fromCharCode(0xA0));
    else if (nx === '_') text(String.fromCharCode(0x2011));
    else if (nx === '\r' || nx === '\n') text('\r\n');
  }
  flush();
  return { kind: 'html', html: out.join('') };
}

/* ---------- after parse ---------- */

function headerValue(m, key) {
  const x = m.headers.find(hd => hd.key === key);
  return x ? x.value : '';
}
function headerValues(m, key) { return m.headers.filter(hd => hd.key === key).map(hd => hd.value); }

// Chrome reports a CSP violation for every inline handler or <base> it meets,
// even while parsing into an inert document where nothing can run. Renaming
// them first keeps the console clean; DOMPurify still does the real
// sanitising (and drops these renamed data- attributes and unknown tags).
function defang(html) {
  return String(html || '')
    .replace(/<[a-zA-Z][^>]*>/g, (tag) => tag.replace(/([\s"'/])on([a-z0-9_-]+\s*=)/gi, '$1data-mv-off-on$2'))
    .replace(/<(\/?)base\b/gi, '<$1mv-base');
}

function htmlToText(html) {
  try {
    const doc = new DOMParser().parseFromString(defang(html), 'text/html');
    doc.querySelectorAll('style,script,head,title').forEach(n => n.remove());
    return (doc.body ? doc.body.textContent : '') || '';
  } catch (_) { return ''; }
}

function finishMsg(m) {
  // Attachments referenced from the HTML by content-id are inline pictures,
  // not files in the strip.
  const refs = new Set();
  if (m.html) {
    const re = /cid:([^"'\s)>]+)/gi;
    let mm;
    while ((mm = re.exec(m.html))) refs.add(normCid(mm[1]));
  }
  for (const a of m.attachments) {
    a.inline = !!(a.contentId && refs.has(a.contentId));
    a.risk = riskOf(a.name);
  }
  const plain = (m.text && !m.textFromHtml ? m.text : htmlToText(m.html)) || m.text || '';
  m.preview = plain.replace(/\s+/g, ' ').trim().slice(0, 220);
  m.search = [m.name, m.from && m.from.name, m.from && m.from.address, m.subject, plain.slice(0, 200000)].filter(Boolean).join('\n').toLowerCase();
}

/* ---------- list ---------- */

function fromLabel(m) {
  if (m.status !== 'ok') return m.name;
  return (m.from && (m.from.name || m.from.address)) || '(no sender)';
}
function subjLabel(m) {
  if (m.status === 'parsing') return m.name;
  if (m.status === 'error') return m.name;
  return m.subject || '(no subject)';
}
function visibleMsgs() {
  const q = state.filter.trim().toLowerCase();
  const words = q ? q.split(/\s+/) : [];
  const list = state.msgs.filter(m => words.every(w => m.search.includes(w)));
  const { field, dir } = state.sort;
  const mul = dir === 'asc' ? 1 : -1;
  const key = (m) => field === 'date' ? (m.date ? m.date.getTime() : null) : (field === 'from' ? fromLabel(m) : subjLabel(m).replace(/^((re|fw|fwd|aw|sv)\s*:\s*)+/i, '')).toString().toLowerCase();
  return list.slice().sort((a, b) => {
    const ka = key(a), kb = key(b);
    if (ka === kb) return a.id - b.id;
    if (ka === null) return 1;
    if (kb === null) return -1;
    if (field === 'date') return (ka - kb) * mul;
    return ka.localeCompare(kb) * mul;
  });
}

function renderList() {
  const list = els.msgList;
  const had = document.activeElement && list.contains(document.activeElement);
  const focusId = had ? Number(document.activeElement.closest('li') && document.activeElement.closest('li').dataset.id) : null;
  const focusX = had && document.activeElement.classList.contains('rowx');
  const vis = visibleMsgs();
  list.textContent = '';
  const tabId = vis.some(m => m.id === state.selectedId) ? state.selectedId : (vis[0] && vis[0].id);
  for (const m of vis) {
    const sel = m.id === state.selectedId;
    const iconsSpan = h('span', { class: 'r-icons' });
    if (m.status === 'ok' && m.attachments.some(a => !a.inline)) iconsSpan.append(icon('clip'), srOnly('Has attachments.'));
    if (m.status === 'error') iconsSpan.append(icon('caution', 'caution'), srOnly('Could not be read.'));
    const third = m.status === 'parsing'
      ? h('div', { class: 'r-prev' }, h('span', { class: 'spin', 'aria-hidden': 'true' }), 'Reading the file')
      : m.status === 'error'
        ? h('div', { class: 'r-prev err' }, 'Could not be read')
        : h('div', { class: 'r-prev' }, m.preview || ' ');
    const main = h('button', {
      type: 'button', class: 'rowmain', tabindex: m.id === tabId ? '0' : '-1',
      'aria-current': sel ? 'true' : null,
      onclick: () => { select(m.id); if (phoneMq.matches) openReaderView(); },
    },
    h('div', { class: 'r1' }, h('span', { class: 'r-from' }, fromLabel(m)), iconsSpan, h('span', { class: 'r-date' }, m.status === 'ok' ? fmtListDate(m.date) : '')),
    h('div', { class: 'r-subj' }, m.status === 'ok' ? subjLabel(m) : (m.status === 'parsing' ? '' : m.error.split('. ')[0] + '.')),
    third);
    const x = h('button', {
      type: 'button', class: 'rowx', tabindex: m.id === tabId ? '0' : '-1',
      'aria-label': 'Remove ' + (m.status === 'ok' ? subjLabel(m) : m.name) + ' from the list',
      title: 'Remove from the list (Delete)',
      onclick: (e) => { e.stopPropagation(); removeMsg(m.id); },
    }, icon('x'));
    list.append(h('li', { 'data-id': m.id, class: sel ? 'selected' : null }, main, x));
  }
  const any = state.msgs.length > 0;
  els.listEmpty.hidden = any;
  els.listTools.hidden = !any;
  els.noMatch.hidden = !(any && vis.length === 0);
  els.clearBtn.hidden = !any;
  if (focusId !== null) {
    const li = list.querySelector('li[data-id="' + focusId + '"]');
    if (li) li.querySelector(focusX ? '.rowx' : '.rowmain').focus();
    else { const f = list.querySelector('.rowmain[tabindex="0"]'); if (f) f.focus(); }
  }
}

function select(id, opts) {
  if (state.selectedId !== id) { state.selectedId = id; resetView(); }
  renderList();
  renderReader();
  if (opts && opts.focus) {
    const li = els.msgList.querySelector('li[data-id="' + id + '"]');
    if (li) { const b = li.querySelector('.rowmain'); b.focus(); b.scrollIntoView({ block: 'nearest' }); }
  }
}
function resetView() { state.view = { tab: 'message', mode: null, allowRemote: false, showAllRecips: false }; }

function removeMsg(id) {
  const vis = visibleMsgs();
  const idx = vis.findIndex(m => m.id === id);
  const wasFocusInList = els.msgList.contains(document.activeElement);
  state.msgs = state.msgs.filter(m => m.id !== id);
  if (state.selectedId === id) {
    const rest = vis.filter(m => m.id !== id);
    const next = rest[Math.min(idx, rest.length - 1)];
    state.selectedId = next ? next.id : (state.msgs[0] ? state.msgs[0].id : null);
    resetView();
  }
  renderAll();
  if (wasFocusInList || document.activeElement === document.body) {
    const f = els.msgList.querySelector('.rowmain[tabindex="0"]');
    if (f) f.focus(); else els.openBtn.focus();
  }
}

function clearAll() {
  state.msgs = [];
  state.selectedId = null;
  resetView();
  renderAll();
  els.openBtn.focus();
}

function setView(v) { els.panes.dataset.view = v; }
function openReaderView() {
  setView('read');
  const t = els.reader.querySelector('.subject, .errorview h1, .loading');
  if (t) t.focus({ preventScroll: true });
  els.readPane.scrollTop = 0;
}

function renderAll() {
  renderList();
  renderReader();
  if (!state.msgs.length && phoneMq.matches) setView('read');
}

/* ---------- reader ---------- */

function currentMsg() { return state.msgs.find(m => m.id === state.selectedId) || null; }

function renderReader() {
  const m = currentMsg();
  const r = els.reader;
  const keepScroll = r.dataset.id === String(m && m.id) ? els.readPane.scrollTop : 0;
  r.textContent = '';
  if (!m) {
    r.hidden = true;
    r.dataset.id = '';
    els.dropEmpty.hidden = false;
    return;
  }
  els.dropEmpty.hidden = true;
  r.hidden = false;
  r.dataset.id = String(m.id);
  r.append(h('div', { class: 'backbar' },
    h('button', { type: 'button', class: 'btn', onclick: backToList }, icon('back'), 'Back to list')));

  if (m.status === 'parsing') {
    r.append(h('p', { class: 'loading', tabindex: '-1' }, h('span', { class: 'spin', 'aria-hidden': 'true' }), 'Reading ' + m.name));
    return;
  }
  if (m.status === 'error') {
    r.append(h('div', { class: 'errorview' },
      h('h1', { tabindex: '-1' }, m.name),
      h('div', { class: 'errline' }, icon('caution'), h('p', null, m.error))));
    return;
  }

  r.append(h('h1', { class: 'subject', tabindex: '-1' }, m.subject || '(no subject)'));
  r.append(senderBlock(m));
  const bars = warningBars(m);
  if (bars.length) r.append(h('div', { class: 'bars' }, bars));
  const strip = attachmentStrip(m);
  if (strip) r.append(strip);
  r.append(tabsBlock(m));
  els.readPane.scrollTop = keepScroll;
}

function backToList() {
  setView('list');
  const li = els.msgList.querySelector('li[data-id="' + state.selectedId + '"] .rowmain');
  if (li) li.focus();
}

function senderBlock(m) {
  const f = m.from;
  const fromLine = h('div', { class: 'fromline' });
  if (f && (f.name || f.address)) {
    fromLine.append(h('span', { class: 'fromname' }, f.name || f.address));
    if (f.name && f.address) fromLine.append(' ', h('span', { class: 'fromaddr' }, '<' + f.address + '>'));
  } else fromLine.append(h('span', { class: 'fromname' }, '(no sender)'));

  const recips = h('div', { class: 'recips' });
  const groups = [['To', m.to], ['Cc', m.cc], ['Bcc', m.bcc]].filter(g => g[1].length);
  const total = groups.reduce((n, g) => n + g[1].length, 0);
  const longList = total > 4 || groups.some(g => g[1].map(displayAddr).join(', ').length > 160);
  const collapsed = longList && !state.view.showAllRecips;
  for (const [lab, list] of groups) {
    recips.append(h('div', { class: 'recipline' + (collapsed ? ' collapsed' : '') }, h('span', { class: 'lab' }, lab + ':'), list.map(displayAddr).join('; ')));
  }
  if (longList) {
    recips.append(h('button', {
      type: 'button', class: 'linkbtn',
      'aria-expanded': state.view.showAllRecips ? 'true' : 'false',
      onclick: () => { state.view.showAllRecips = !state.view.showAllRecips; renderReader(); const b = els.reader.querySelector('.recips .linkbtn'); if (b) b.focus(); },
    }, state.view.showAllRecips ? 'show fewer' : 'show all ' + total + ' recipients'));
  }
  const when = m.date ? fullFmt.format(m.date) : (m.dateRaw || 'No date in this message');
  const avatarSrc = f || { name: '', address: '' };
  return h('div', { class: 'senderblock' },
    h('div', { class: 'avatar', 'aria-hidden': 'true' }, initials(avatarSrc)),
    h('div', { class: 'who' }, fromLine, recips, h('div', { class: 'when' }, when)),
    h('div', { class: 'readactions' },
      h('button', { type: 'button', class: 'btn btn-small', title: 'Print this message: the header block and the body', onclick: printMessage }, icon('print'), 'Print')));
}

function authResults(m) {
  const v = headerValue(m, 'authentication-results');
  if (!v) return null;
  const clean = v.replace(/\([^()]*\)/g, ' ');
  const server = (clean.split(';')[0] || '').trim().split(/\s+/)[0] || 'the receiving server';
  const res = { server };
  const re = /(?:^|;)\s*(spf|dkim|dmarc)\s*=\s*([a-z]+)/gi;
  let mm;
  while ((mm = re.exec(clean))) {
    const k = mm[1].toLowerCase();
    if (!res[k]) res[k] = mm[2].toLowerCase();
  }
  return res;
}
const ADDR_IN_TEXT = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+/i;

function warningBars(m) {
  const out = [];
  const bar = (text) => h('div', { class: 'bar', role: 'note' }, icon('caution'), h('span', null, text));
  const fromDom = m.from ? domainOf(m.from.address) : '';
  const other = m.replyTo.map(a => domainOf(a.address)).find(d => d && fromDom && !sameOrg(d, fromDom));
  if (other) out.push(bar('Replies go to a different domain than the sender (' + other + ', not ' + fromDom + ').'));
  const ar = authResults(m);
  if (ar && ar.dmarc === 'fail') out.push(bar('The receiving server recorded a DMARC failure for this message.'));
  if (m.from && m.from.name) {
    const hit = ADDR_IN_TEXT.exec(m.from.name);
    if (hit && hit[0].toLowerCase() !== String(m.from.address || '').toLowerCase()) {
      out.push(bar('The sender\'s display name contains a different email address than the one it was sent from (' + hit[0] + ' in the name, sent from ' + (m.from.address || 'no address') + ').'));
    }
  }
  return out;
}

function attachmentStrip(m) {
  const list = m.attachments.filter(a => !a.inline && !(a.hidden && a.contentId));
  if (!list.length) return null;
  const wrap = h('div', { class: 'atts', role: 'group', 'aria-label': 'Attachments' });
  for (const a of list) {
    const tip = a.risk ? 'Caution: ' + a.risk + ' Click to save it.' : 'Save this file to your computer.';
    const main = h('button', { type: 'button', class: 'att-main', title: tip, onclick: () => saveAttachment(a) },
      icon(iconFor(a)),
      a.risk ? icon('caution', 'caution') : null,
      h('span', { class: 'att-name' }, a.name),
      h('span', { class: 'att-size' }, fmtSize(a.size)),
      a.risk ? srOnly('Caution: ' + a.risk) : null);
    const box = h('div', { class: 'att' + (a.risk ? ' risky' : '') }, main);
    if (a.isMessage) {
      box.append(h('button', {
        type: 'button', class: 'att-open', title: 'Add this attached email to the message list and read it here',
        'aria-label': 'Open ' + a.name + ' here',
        onclick: () => addBytes(a.name, a.bytes),
      }, 'Open here'));
    }
    wrap.append(box);
  }
  if (list.length > 1) {
    wrap.append(h('button', { type: 'button', class: 'btn btn-small', title: 'Save every attachment. Your browser may ask once to allow several downloads.', onclick: () => saveAll(list) }, 'Save all'));
  }
  return wrap;
}
// Long names are cut in the middle so the saved file keeps the extension that
// was shown and risk-checked (cutting the end could turn "x.exe.txt" into "x.exe").
function safeName(n) {
  const s = String(n || 'attachment').replace(/[\\/:*?"<>|\x00-\x1f\x7f]+/g, '_').replace(BIDI_CTRL, '_');
  return (s.length > 200 ? s.slice(0, 150) + '_' + s.slice(-49) : s) || 'attachment';
}
function saveAttachment(a) {
  const blob = new Blob([a.bytes], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = safeName(a.name);
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
async function saveAll(list) {
  for (const a of list) { saveAttachment(a); await new Promise(r => setTimeout(r, 350)); }
}

/* ---------- tabs ---------- */

const TABS = [['message', 'Message'], ['headers', 'Headers'], ['source', 'Source']];
function tabsBlock(m) {
  const frag = document.createDocumentFragment();
  const list = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Message views' });
  for (const [key, label] of TABS) {
    const on = state.view.tab === key;
    list.append(h('button', {
      type: 'button', role: 'tab', class: 'tab', id: 'tab-' + key,
      'aria-selected': on ? 'true' : 'false', 'aria-controls': 'panel-' + key, tabindex: on ? '0' : '-1',
      onclick: () => switchTab(key, false),
    }, label));
  }
  list.addEventListener('keydown', (e) => {
    const i = TABS.findIndex(t => t[0] === state.view.tab);
    let n = null;
    if (e.key === 'ArrowRight') n = (i + 1) % TABS.length;
    else if (e.key === 'ArrowLeft') n = (i + TABS.length - 1) % TABS.length;
    else if (e.key === 'Home') n = 0;
    else if (e.key === 'End') n = TABS.length - 1;
    if (n !== null) { e.preventDefault(); switchTab(TABS[n][0], true); }
  });
  frag.append(list);
  for (const [key] of TABS) {
    const p = h('div', { class: 'panel', role: 'tabpanel', id: 'panel-' + key, 'data-tab': key, 'aria-labelledby': 'tab-' + key, tabindex: '0' });
    p.hidden = state.view.tab !== key;
    if (!p.hidden) fillPanel(p, key, m);
    frag.append(p);
  }
  return frag;
}
function switchTab(key, focusTab) {
  const m = currentMsg();
  if (!m) return;
  state.view.tab = key;
  for (const [k] of TABS) {
    const t = $('tab-' + k), p = $('panel-' + k);
    if (!t || !p) continue;
    const on = k === key;
    t.setAttribute('aria-selected', on ? 'true' : 'false');
    t.tabIndex = on ? 0 : -1;
    p.hidden = !on;
    p.textContent = '';
    if (on) fillPanel(p, k, m);
  }
  if (focusTab) { const t = $('tab-' + key); if (t) t.focus(); }
}
function fillPanel(p, key, m) {
  if (key === 'message') messagePanel(p, m);
  else if (key === 'headers') headersPanel(p, m);
  else sourcePanel(p, m);
}

/* ---------- message body ---------- */

function messagePanel(p, m) {
  const hasHtml = !!m.html;
  const hasText = !!m.text && !m.textFromHtml;
  const mode = state.view.mode || (hasHtml ? 'html' : 'text');
  if (hasHtml && hasText) {
    const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Body format' });
    for (const [k, lab] of [['html', 'HTML'], ['text', 'Plain text']]) {
      seg.append(h('button', {
        type: 'button', 'aria-pressed': mode === k ? 'true' : 'false',
        title: k === 'html' ? 'Show the formatted version the sender wrote' : 'Show the plain text version the sender included',
        onclick: () => { state.view.mode = k; p.textContent = ''; messagePanel(p, m); const b = p.querySelector('.seg button[aria-pressed="true"]'); if (b) b.focus(); },
      }, lab));
    }
    p.append(h('div', { class: 'bodytools' }, seg));
  }
  if (m.rtfNote) p.append(h('p', { class: 'note' }, 'The formatted version of this message could not be read, so the plain text is shown.'));
  if (mode === 'html' && hasHtml) {
    const built = buildSrcdoc(m, state.view.allowRemote);
    if (!state.view.allowRemote && built.blocked > 0) {
      p.append(h('div', { class: 'infobar', role: 'note' },
        h('span', null, 'Pictures in this message were not downloaded, to keep the sender from knowing you opened it.'),
        h('button', {
          type: 'button', class: 'btn btn-small', title: 'Load the pictures for this message only. This tells the sender the message was opened.',
          onclick: () => { state.view.allowRemote = true; p.textContent = ''; messagePanel(p, m); const f = p.querySelector('iframe'); if (f) f.focus(); },
        }, 'Download pictures')));
    }
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-same-origin');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.setAttribute('title', 'Message body');
    frame.setAttribute('scrolling', 'no');
    frame.addEventListener('load', () => wireFrame(frame));
    frame.srcdoc = built.html;
    p.append(h('div', { class: 'paper' }, frame));
  } else {
    p.append(h('pre', { class: 'plainbody' }, m.text || (hasHtml ? htmlToText(m.html) : '') || '(This message has no text.)'));
  }
}

const DOMPURIFY_CFG = {
  WHOLE_DOCUMENT: true,
  USE_PROFILES: { html: true },
  FORBID_TAGS: ['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'form', 'input', 'button', 'textarea', 'select', 'option', 'optgroup', 'datalist', 'keygen', 'link', 'meta', 'base', 'svg', 'math', 'video', 'audio', 'source', 'track', 'picture', 'portal', 'dialog', 'map', 'area', 'noscript', 'template', 'slot'],
  FORBID_ATTR: ['srcset', 'ping', 'action', 'formaction', 'poster', 'autofocus', 'target', 'srcdoc', 'xmlns', 'lowsrc', 'dynsrc'],
  ALLOW_DATA_ATTR: false,
  ALLOW_UNKNOWN_PROTOCOLS: false,
};
const FRAME_CSS = 'html{overflow:hidden;background:#fff;color:#1a1f2b}' +
  'body{margin:0;padding:16px 20px;font-family:"Segoe UI",system-ui,-apple-system,Arial,sans-serif;font-size:14.5px;line-height:1.45;overflow-wrap:break-word;word-wrap:break-word}' +
  'img{max-width:100%;height:auto}pre{white-space:pre-wrap}' +
  '[data-mv-href]{color:#0b57d0;text-decoration:underline;cursor:pointer}' +
  '[data-mv-href]:focus-visible{outline:2px solid #0c5e9c;outline-offset:2px}';

function cidMap(m) {
  if (m._cid) return m._cid;
  const map = new Map();
  for (const a of m.attachments) {
    if (!a.contentId) continue;
    let mime = /^image\//.test(a.mime) ? a.mime : sniffImage(a.bytes, a.name);
    if (!mime) continue;
    map.set(a.contentId, 'data:' + mime + ';base64,' + toBase64(a.bytes));
  }
  m._cid = map;
  return map;
}
function sniffImage(b, name) {
  if (b[0] === 0x89 && b[1] === 0x50) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b[0] === 0x47 && b[1] === 0x49) return 'image/gif';
  if (b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';
  if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57) return 'image/webp';
  const e = extOf(name);
  return { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp' }[e] || '';
}
const REMOTE = /^\s*(https?:)?\/\//i;
function imageRef(v, ctx) {
  const s = String(v || '').trim();
  if (/^cid:/i.test(s)) return ctx.cid.get(normCid(s)) || null;
  if (/^data:image\/(png|jpe?g|gif|bmp|webp)[;,]/i.test(s)) return s;
  if (REMOTE.test(s)) {
    if (ctx.allowRemote) return s.startsWith('//') ? 'https:' + s : s;
    ctx.blocked++;
    return null;
  }
  return null;
}
function unescapeCss(css) {
  return css.replace(/\\([0-9a-f]{1,6})\s?/gi, (_, hx) => { const c = parseInt(hx, 16); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''; })
    .replace(/\\(.)/g, '$1');
}
function cleanCss(css, ctx) {
  let s = unescapeCss(String(css || ''));
  s = s.replace(/@import[^;]*;?/gi, '');
  s = s.replace(/@font-face\s*\{[^}]*\}/gi, '');
  // These load a whole SVG document, not a picture, so they stay blocked even
  // after "Download pictures".
  s = s.replace(/((?:-webkit-)?(?:clip-path|filter|marker(?:-start|-mid|-end)?)\s*:)([^;}]*)/gi, (mm, p, v) => /url\(/i.test(v) ? p + 'none' : mm);
  s = s.replace(/(?:-webkit-)?image-set\([^)]*\)/gi, (mm) => {
    if (REMOTE.test(mm.replace(/^[^"']*["']?/, '')) || /https?:/i.test(mm)) { if (ctx.allowRemote) return mm; ctx.blocked++; return 'none'; }
    return mm;
  });
  // One pass per url(: each alternative stops at its own closing character,
  // so a long run of unclosed "url(" cannot make the regex backtrack.
  s = s.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)?/gi, (mm, dq, sq, bare) => {
    const r = imageRef(dq !== undefined ? dq : (sq !== undefined ? sq : bare), ctx);
    return r ? 'url("' + r.replace(/["\\\n\r]/g, '') + '")' : 'none';
  });
  s = s.replace(/expression\s*\(/gi, 'x(').replace(/behavior\s*:/gi, 'x:').replace(/-moz-binding\s*:/gi, 'x:');
  // unescapeCss can turn "\3c /style\3e" into a real "</style>"; the frame
  // document is rebuilt from outerHTML, where that would end the <style>
  // element and turn the rest into live markup. "</" never survives as raw
  // text (inside CSS strings the escape decodes back to "<").
  return s.replace(/<\//g, '\\3c /');
}

function buildSrcdoc(m, allowRemote) {
  const clean = DOMPurify.sanitize(defang(m.html), DOMPURIFY_CFG);
  const doc = new DOMParser().parseFromString(String(clean), 'text/html');
  const ctx = { allowRemote, blocked: 0, cid: cidMap(m) };
  doc.querySelectorAll('[href]').forEach(el => {
    const v = el.getAttribute('href');
    el.removeAttribute('href');
    if (el.tagName === 'A' && v && v.trim() && !/^\s*#/.test(v)) {
      el.setAttribute('data-mv-href', v.trim());
      el.setAttribute('tabindex', '0');
      el.setAttribute('role', 'link');
    }
  });
  doc.querySelectorAll('img').forEach(img => {
    const r = imageRef(img.getAttribute('src'), ctx);
    if (r) img.setAttribute('src', r);
    else img.removeAttribute('src');
  });
  doc.querySelectorAll('[background]').forEach(el => {
    const r = imageRef(el.getAttribute('background'), ctx);
    if (r) el.setAttribute('background', r); else el.removeAttribute('background');
  });
  doc.querySelectorAll('[style]').forEach(el => el.setAttribute('style', cleanCss(el.getAttribute('style'), ctx)));
  doc.querySelectorAll('style').forEach(el => { el.textContent = cleanCss(el.textContent, ctx); });
  doc.querySelectorAll('[target],[formaction],[action]').forEach(el => { el.removeAttribute('target'); el.removeAttribute('formaction'); el.removeAttribute('action'); });

  const head = doc.head || doc.documentElement.insertBefore(doc.createElement('head'), doc.body);
  const csp = doc.createElement('meta');
  csp.setAttribute('http-equiv', 'Content-Security-Policy');
  csp.setAttribute('content', "default-src 'none'; style-src 'unsafe-inline'; img-src data:" + (allowRemote ? ' https: http:' : ''));
  const ref = doc.createElement('meta');
  ref.setAttribute('name', 'referrer');
  ref.setAttribute('content', 'no-referrer');
  const base = doc.createElement('style');
  base.textContent = FRAME_CSS;
  head.prepend(csp, ref, base);
  return { html: '<!DOCTYPE html>' + doc.documentElement.outerHTML, blocked: ctx.blocked };
}

function wireFrame(frame) {
  const doc = frame.contentDocument;
  if (!doc || !doc.documentElement) return;
  const fit = () => {
    if (!frame.isConnected || !doc.body) return;
    doc.body.style.zoom = '';
    frame.style.height = '0px';
    const avail = frame.clientWidth;
    const need = Math.max(doc.documentElement.scrollWidth, doc.body.scrollWidth);
    if (avail > 0 && need > avail + 1) doc.body.style.zoom = String(Math.max(0.2, avail / need));
    frame.style.height = Math.ceil(doc.documentElement.scrollHeight) + 'px';
  };
  fit();
  doc.addEventListener('load', fit, true);
  if ('ResizeObserver' in window) {
    let lastW = frame.clientWidth;
    const ro = new ResizeObserver(() => { if (frame.clientWidth !== lastW) { lastW = frame.clientWidth; fit(); } });
    ro.observe(frame);
  }
  const linkFrom = (t) => (t && t.closest ? t.closest('[data-mv-href]') : null);
  doc.addEventListener('click', (e) => {
    e.preventDefault();
    const a = linkFrom(e.target);
    if (a) openLinkDialog(a, frame);
  });
  doc.addEventListener('auxclick', (e) => e.preventDefault());
  doc.addEventListener('submit', (e) => e.preventDefault(), true);
  doc.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const a = linkFrom(e.target);
    if (a) { e.preventDefault(); openLinkDialog(a, frame); }
  });
}

/* ---------- link dialog ---------- */

const TLDS = 'com|net|org|edu|gov|mil|int|io|co|us|uk|ca|au|de|fr|it|es|nl|be|ch|at|se|no|dk|fi|ie|pl|ru|cn|jp|kr|in|br|mx|info|biz|me|app|dev|xyz|online|site|shop|top|live|cloud|ai|tv';
const TEXT_DOMAIN = new RegExp('(?:https?:\\/\\/)?((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+(?:' + TLDS + '))(?![a-z0-9-])', 'i');
// First domain-like word in the link text. Checked word by word (and only the
// last 253 characters of a word, the longest a host name can be) so a huge
// link text cannot make TEXT_DOMAIN backtrack for seconds.
function shownDomain(text) {
  for (let w of String(text).toLowerCase().split(/[^a-z0-9.-]+/)) {
    if (w.length > 253) w = w.slice(-253);
    const m = TEXT_DOMAIN.exec(w);
    if (m) return m[1];
  }
  return '';
}
let lastLink = null;
let linkTarget = '';
function openLinkDialog(a, frame) {
  const raw = a.getAttribute('data-mv-href') || '';
  const visible = (a.textContent || '').replace(/\s+/g, ' ').trim();
  lastLink = { el: a, frame };
  linkTarget = '';
  let url = null;
  try { url = new URL(raw); } catch (_) { url = null; }
  const hostEl = els.linkHost, urlEl = els.linkUrl, warn = els.linkWarn, note = els.linkNote;
  hostEl.textContent = '';
  urlEl.textContent = '';
  warn.hidden = true;
  note.hidden = true;
  let canOpen = false;
  if (url && (url.protocol === 'http:' || url.protocol === 'https:')) {
    canOpen = true;
    linkTarget = url.href;
    hostEl.textContent = url.hostname;
    const at = url.href.indexOf(url.host);
    if (at >= 0) urlEl.append(url.href.slice(0, at), h('strong', null, url.host), url.href.slice(at + url.host.length));
    else urlEl.textContent = url.href;
    const shown = shownDomain(visible);
    if (shown) {
      if (!sameOrg(shown, url.hostname)) {
        warn.textContent = 'The link text shows ' + shown + ', but the link goes to ' + url.hostname + '.';
        warn.hidden = false;
      }
    }
    if (url.username || url.password) {
      note.textContent = 'This address has text before an @ sign. Browsers ignore that part, and it is a common way to disguise the real site.';
      note.hidden = false;
    }
  } else if (url && url.protocol === 'mailto:') {
    canOpen = true;
    linkTarget = url.href;
    let to = url.pathname || '';
    try { to = decodeURIComponent(to); } catch (_) { /* malformed %-escape: show it as written */ }
    hostEl.textContent = noBidi(to) || 'an email address';
    urlEl.textContent = url.href;
    note.textContent = 'This opens your email program with a new message to this address.';
    note.hidden = false;
  } else {
    hostEl.textContent = url ? url.protocol.replace(/:$/, '') + ' link' : 'an incomplete address';
    urlEl.textContent = noBidi(raw);
    note.textContent = url ? 'This page only opens web and email links.' : 'This link has no full address, so it cannot be opened.';
    note.hidden = false;
  }
  els.linkCopy.dataset.url = url ? url.href : raw;
  els.linkOpen.disabled = !canOpen;
  els.linkDlg.showModal();
  (canOpen ? els.linkCancel : els.linkCopy).focus();
}
function closeLinkDialog() {
  if (els.linkDlg.open) els.linkDlg.close();
}
function restoreLinkFocus() {
  if (lastLink && lastLink.frame && lastLink.frame.isConnected) {
    try { lastLink.el.focus(); } catch (_) { lastLink.frame.focus(); }
  }
}

async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMsg);
  } catch (_) {
    const ta = h('textarea', { class: 'sr-only', readonly: true });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (__) { ok = false; }
    ta.remove();
    toast(ok ? okMsg : 'Copy did not work in this browser. Select the text and copy it by hand.');
  }
}

/* ---------- headers tab ---------- */

const AUTH_TIPS = {
  spf: 'SPF: whether the server that handed over this message is allowed to send mail for the sender\'s domain.',
  dkim: 'DKIM: whether the message carries a valid signature from the sending domain, showing it was not changed on the way.',
  dmarc: 'DMARC: whether the From address domain lines up with a domain that passed SPF or DKIM, and what the domain owner asks receivers to do if not.',
};
function parseReceived(v) {
  const s = String(v || '').replace(/\s+/g, ' ').trim();
  const semi = s.lastIndexOf(';');
  const body = semi >= 0 ? s.slice(0, semi) : s;
  const dateStr = semi >= 0 ? s.slice(semi + 1).trim() : '';
  const from = (/\bfrom\s+(.+?)(?=\s+(?:by|via|with|id|for)\s|$)/i.exec(body) || [])[1] || '';
  const by = (/\bby\s+(.+?)(?=\s+(?:via|with|id|for)\s|$)/i.exec(body) || [])[1] || '';
  return { from, by, time: parseDate(dateStr), timeRaw: dateStr };
}
const IP_RE = /\[(\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f]*:[0-9a-f:.]+)\]/i;

function headersPanel(p, m) {
  if (m.kind === 'msg' && !m.headers.length) {
    p.append(h('p', { class: 'note' }, 'This .msg file has no internet headers. Outlook keeps them only on messages it received, so a sent item or a draft has none.'));
    const kv = h('dl', { class: 'kv' });
    kvRow(kv, 'From', displayAddr(m.from) || '(none)');
    p.append(h('h3', { class: 'sect-title' }, 'Sender'), kv);
    return;
  }
  // (a) authentication
  p.append(h('h3', { class: 'sect-title' }, 'Authentication'));
  const ar = authResults(m);
  if (!ar) {
    p.append(h('p', { class: 'note' }, 'This message has no Authentication-Results header, so there is no SPF, DKIM or DMARC result to show.'));
  } else {
    const chips = h('div', { class: 'chips' });
    for (const k of ['spf', 'dkim', 'dmarc']) {
      const r = ar[k] || '';
      const cls = r === 'pass' ? 'pass' : (r === 'fail' || r === 'softfail' || r === 'permerror' ? 'fail' : 'other');
      chips.append(h('span', { class: 'chip ' + cls, tabindex: '0', title: AUTH_TIPS[k] + (r ? ' Recorded result: ' + r + '.' : ' No result was recorded.') },
        h('b', null, k.toUpperCase()), r || 'not recorded'));
    }
    chips.append(h('span', { class: 'recorded', title: 'Mail Viewer does not check these itself. It shows what the server that received the message wrote into the topmost Authentication-Results header.' }, 'as recorded by ' + ar.server));
    p.append(chips);
  }
  // (b) identity
  p.append(h('h3', { class: 'sect-title' }, 'Sender identity'));
  const fromDom = m.from ? domainOf(m.from.address) : '';
  const kv = h('dl', { class: 'kv' });
  kvRow(kv, 'From', displayAddr(m.from) || '(none)');
  const diff = (addr) => { const d = domainOf(addr); return d && fromDom && !sameOrg(d, fromDom) ? 'differs from the From domain' : ''; };
  if (m.replyTo.length) kvRow(kv, 'Reply-To', m.replyTo.map(displayAddr).join(', '), m.replyTo.map(a => diff(a.address)).find(Boolean));
  if (m.returnPath) kvRow(kv, 'Return-Path', m.returnPath, diff(m.returnPath));
  if (m.sender && (m.sender.address || m.sender.name)) kvRow(kv, 'Sender', displayAddr(m.sender), diff(m.sender.address));
  if (m.messageId) kvRow(kv, 'Message-ID', m.messageId);
  const received = headerValues(m, 'received');
  const hops = received.map(parseReceived).reverse();
  const xip = headerValue(m, 'x-originating-ip') || headerValue(m, 'x-sender-ip');
  if (xip) kvRow(kv, 'Originating IP', xip.replace(/[[\]]/g, ''));
  else if (hops.length) {
    const ipm = IP_RE.exec(hops[0].from);
    if (ipm) kvRow(kv, 'Originating IP', ipm[1], 'from the oldest Received hop');
  }
  p.append(kv);
  // (c) route
  p.append(h('h3', { class: 'sect-title' }, 'Route'));
  if (!hops.length) p.append(h('p', { class: 'note' }, 'No Received headers in this message.'));
  else {
    const tbody = h('tbody');
    let prev = null;
    hops.forEach((hp, i) => {
      const delay = i === 0 ? 'first hop' : (hp.time && prev ? fmtDelay(hp.time - prev) : '');
      tbody.append(h('tr', null,
        h('td', { 'data-label': 'Hop' }, String(i + 1)),
        h('td', { class: 'mono', 'data-label': 'From' }, hp.from || '(not stated)'),
        h('td', { class: 'mono', 'data-label': 'By' }, hp.by || '(not stated)'),
        h('td', { 'data-label': 'Time' }, hp.time ? hopFmt.format(hp.time) : (hp.timeRaw || '(no time)')),
        h('td', { 'data-label': 'Delay' }, delay)));
      if (hp.time) prev = hp.time;
    });
    p.append(h('table', { class: 'route' },
      h('caption', { class: 'sr-only' }, 'Received hops, oldest first'),
      h('colgroup', null, h('col', { class: 'c-n' }), h('col'), h('col'), h('col', { class: 'c-t' }), h('col', { class: 'c-d' })),
      h('thead', null, h('tr', null, h('th', { scope: 'col' }, '#'), h('th', { scope: 'col' }, 'From'), h('th', { scope: 'col' }, 'By'), h('th', { scope: 'col' }, 'Time'), h('th', { scope: 'col', title: 'Time since the previous hop' }, 'Delay'))),
      tbody));
  }
  // (d) all headers
  p.append(h('div', { class: 'allhead-tools' },
    h('h3', { class: 'sect-title' }, 'All headers (' + m.headers.length + ')'),
    h('button', { type: 'button', class: 'btn btn-small', title: 'Copy every header line as text, for a ticket or a header analyser', onclick: () => copyText(m.headerText || m.headers.map(x => x.name + ': ' + x.value).join('\r\n'), 'Headers copied') }, 'Copy headers')));
  const all = h('dl', { class: 'kv all' });
  for (const x of m.headers) kvRow(all, x.name, x.value);
  p.append(all);
}
function kvRow(dl, k, v, quiet) {
  dl.append(h('dt', null, k), h('dd', null, v, quiet ? h('span', { class: 'quiet' }, quiet) : null));
}

/* ---------- source tab ---------- */

function sourcePanel(p, m) {
  if (m.kind === 'msg') {
    p.append(h('p', { class: 'note' }, 'A .msg file is a binary Outlook file, so only its internet headers are shown here as text.'));
    p.append(h('pre', { class: 'source' }, m.headerText || 'This .msg file has no internet headers.'));
    return;
  }
  const raw = m.raw || new Uint8Array(0);
  const cut = raw.length > SOURCE_LIMIT;
  if (cut) p.append(h('p', { class: 'note' }, 'Showing the first 2 MB of ' + fmtSize(raw.length) + '.'));
  p.append(h('pre', { class: 'source' }, decodeBytes(cut ? raw.subarray(0, SOURCE_LIMIT) : raw, 'utf-8')));
}

/* ---------- print ---------- */

function printMessage() {
  if (state.view.tab !== 'message') {
    switchTab('message', false);
    const f = els.reader.querySelector('iframe');
    if (f) { f.addEventListener('load', () => setTimeout(() => window.print(), 100), { once: true }); return; }
  }
  window.print();
}

/* ---------- toasts ---------- */

function toast(text) {
  const t = h('div', { class: 'toast' }, text);
  els.toasts.append(t);
  setTimeout(() => t.remove(), 4500);
}

/* ---------- theme ---------- */

function currentTheme() {
  const t = document.documentElement.dataset.theme;
  return t || (darkMq.matches ? 'dark' : 'light');
}
function themeLabel() {
  const label = currentTheme() === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
  els.themeBtn.setAttribute('aria-label', label);
  els.themeBtn.title = label;
}

/* ---------- divider ---------- */

function clampWidth(w) {
  const total = els.panes.clientWidth || window.innerWidth;
  return Math.round(Math.max(240, Math.min(w, Math.max(260, total * 0.6))));
}
function setListWidth(w, save) {
  const v = clampWidth(w);
  document.documentElement.style.setProperty('--list-w', v + 'px');
  const total = els.panes.clientWidth || window.innerWidth;
  els.divider.setAttribute('aria-valuenow', String(Math.round(v / total * 100)));
  els.divider.setAttribute('aria-valuetext', v + ' pixels');
  if (save) lsSet(LS_WIDTH, String(v));
}
function listWidth() { return els.listPane.getBoundingClientRect().width; }

/* ---------- drag and drop ---------- */

async function entriesToFiles(entries) {
  const files = [];
  let skipped = 0;
  const walk = async (entry) => {
    if (!entry) return;
    if (entry.isFile) {
      const ext = extOf(entry.name);
      if (ext && ext !== 'eml' && ext !== 'msg') { skipped++; return; }
      const f = await new Promise(res => entry.file(res, () => res(null)));
      if (f) files.push(f);
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise(res => reader.readEntries(res, () => res([])));
        if (!batch.length) break;
        for (const e of batch) await walk(e);
      }
    }
  };
  for (const e of entries) await walk(e);
  return { files, skipped };
}

/* ---------- init ---------- */

function init() {
  ['panes', 'listPane', 'listTools', 'msgList', 'noMatch', 'listEmpty', 'clearFilter', 'filterInput', 'sortField', 'sortDir', 'sortReset',
    'divider', 'readPane', 'dropEmpty', 'reader', 'dropOverlay', 'toasts', 'linkDlg', 'linkDlgX', 'linkHost', 'linkUrl', 'linkWarn', 'linkNote',
    'linkCopy', 'linkOpen', 'linkCancel', 'filePick', 'openBtn', 'chooseBtn', 'clearBtn', 'themeBtn', 'verLabel'].forEach(id => { els[id] = $(id); });

  document.title = 'Mail Viewer v' + APP_VERSION;
  const vm = document.querySelector('meta[name="version"]');
  if (vm) vm.setAttribute('content', APP_VERSION);
  els.verLabel.textContent = 'v' + APP_VERSION;

  const savedTheme = lsGet(LS_THEME);
  if (savedTheme === 'light' || savedTheme === 'dark') document.documentElement.dataset.theme = savedTheme;
  themeLabel();
  darkMq.addEventListener('change', themeLabel);
  els.themeBtn.addEventListener('click', () => {
    const next = currentTheme() === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    lsSet(LS_THEME, next);
    themeLabel();
  });

  try {
    const s = JSON.parse(lsGet(LS_SORT) || 'null');
    if (s && ['date', 'from', 'subject'].includes(s.field) && ['asc', 'desc'].includes(s.dir)) state.sort = s;
  } catch (_) { /* default sort */ }
  const sortUi = () => {
    const { field, dir } = state.sort;
    els.sortField.value = field;
    els.sortDir.textContent = field === 'date' ? (dir === 'desc' ? 'Newest first' : 'Oldest first') : (dir === 'asc' ? 'A to Z' : 'Z to A');
    els.sortDir.title = 'Reverse the order';
    els.sortReset.hidden = field === 'date' && dir === 'desc';
    lsSet(LS_SORT, JSON.stringify(state.sort));
  };
  sortUi();
  els.sortField.addEventListener('change', () => { state.sort = { field: els.sortField.value, dir: els.sortField.value === 'date' ? 'desc' : 'asc' }; sortUi(); renderList(); });
  els.sortDir.addEventListener('click', () => { state.sort.dir = state.sort.dir === 'asc' ? 'desc' : 'asc'; sortUi(); renderList(); });
  els.sortReset.addEventListener('click', () => { state.sort = { field: 'date', dir: 'desc' }; sortUi(); renderList(); els.sortField.focus(); });

  els.filterInput.addEventListener('input', () => { state.filter = els.filterInput.value; renderList(); });
  els.clearFilter.addEventListener('click', () => { els.filterInput.value = ''; state.filter = ''; renderList(); els.filterInput.focus(); });

  const pick = () => els.filePick.click();
  els.openBtn.addEventListener('click', pick);
  els.chooseBtn.addEventListener('click', pick);
  els.filePick.addEventListener('change', () => { const f = [...els.filePick.files]; els.filePick.value = ''; if (f.length) addFiles(f); });
  els.clearBtn.addEventListener('click', clearAll);
  $('clearBtn2').addEventListener('click', clearAll);

  // list keyboard: Up/Down/Home/End move, Delete removes
  els.msgList.addEventListener('keydown', (e) => {
    const vis = visibleMsgs();
    if (!vis.length) return;
    const li = e.target.closest('li');
    const cur = li ? vis.findIndex(m => m.id === Number(li.dataset.id)) : -1;
    let n = null;
    if (e.key === 'ArrowDown') n = Math.min(vis.length - 1, cur + 1);
    else if (e.key === 'ArrowUp') n = Math.max(0, cur - 1);
    else if (e.key === 'Home') n = 0;
    else if (e.key === 'End') n = vis.length - 1;
    else if (e.key === 'Delete' && li) { e.preventDefault(); removeMsg(Number(li.dataset.id)); return; }
    if (n !== null) { e.preventDefault(); select(vis[n].id, { focus: true }); }
  });

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'o' || e.key === 'O')) { e.preventDefault(); pick(); return; }
    if (e.key === 'Delete' && document.activeElement === document.body && state.selectedId !== null) { e.preventDefault(); removeMsg(state.selectedId); }
  });

  // link dialog
  els.linkDlgX.addEventListener('click', closeLinkDialog);
  els.linkCancel.addEventListener('click', closeLinkDialog);
  els.linkDlg.addEventListener('close', restoreLinkFocus);
  els.linkCopy.addEventListener('click', () => copyText(els.linkCopy.dataset.url || '', 'Link copied'));
  els.linkOpen.addEventListener('click', () => {
    if (!linkTarget) return;
    window.open(linkTarget, '_blank', 'noopener,noreferrer');
    closeLinkDialog();
  });

  // divider
  const savedW = Number(lsGet(LS_WIDTH));
  if (savedW > 0) setListWidth(savedW, false); else setListWidth(listWidth() || 340, false);
  els.divider.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    els.divider.setPointerCapture(e.pointerId);
    els.divider.classList.add('dragging');
    const left = els.panes.getBoundingClientRect().left;
    const move = (ev) => setListWidth(ev.clientX - left, false);
    const up = () => {
      els.divider.classList.remove('dragging');
      els.divider.removeEventListener('pointermove', move);
      els.divider.removeEventListener('pointerup', up);
      els.divider.removeEventListener('pointercancel', up);
      setListWidth(listWidth(), true);
    };
    els.divider.addEventListener('pointermove', move);
    els.divider.addEventListener('pointerup', up);
    els.divider.addEventListener('pointercancel', up);
  });
  els.divider.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 64 : 24;
    if (e.key === 'ArrowLeft') { e.preventDefault(); setListWidth(listWidth() - step, true); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); setListWidth(listWidth() + step, true); }
    else if (e.key === 'Home') { e.preventDefault(); setListWidth(240, true); }
    else if (e.key === 'End') { e.preventDefault(); setListWidth(99999, true); }
  });
  let rz = null;
  window.addEventListener('resize', () => {
    clearTimeout(rz);
    rz = setTimeout(() => { setListWidth(listWidth(), false); }, 120);
  });
  phoneMq.addEventListener('change', () => {
    if (!phoneMq.matches) setView('list');
    else setView(state.msgs.length ? 'list' : 'read');
  });

  // drag and drop anywhere, with a full-page overlay while dragging
  let depth = 0;
  const hasFiles = (e) => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
  window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; els.dropOverlay.hidden = false; });
  window.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  window.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) els.dropOverlay.hidden = true; });
  window.addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    els.dropOverlay.hidden = true;
    const dt = e.dataTransfer;
    const entries = [...(dt.items || [])].filter(i => i.kind === 'file').map(i => (i.webkitGetAsEntry ? i.webkitGetAsEntry() : null));
    if (entries.length && entries.every(Boolean)) {
      const { files, skipped } = await entriesToFiles(entries);
      addFiles(files, skipped);
    } else addFiles([...dt.files]);
  });

  // paste a file
  document.addEventListener('paste', (e) => {
    const files = e.clipboardData && e.clipboardData.files;
    if (files && files.length) { e.preventDefault(); addFiles([...files]); }
  });

  if (phoneMq.matches) setView('read');
  renderAll();
}

init();
