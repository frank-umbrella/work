// ==UserScript==
// @name         Ticket Linker - Spiceworks ticket links in Gmail and Google Sheets
// @namespace    https://github.com/frank-umbrella/work
// @version      0.4.0
// @description  Lists the "Ticket #2112" mentions in a Gmail draft and turns them into links to those Spiceworks tickets, with Link all and Undo. In Google Sheets it lists the tickets on the current tab and links them on request, either the ticket words through a small Apps Script added to the workbook once, or whole cells with no setup.
// @author       Umbrella Automation
// @match        https://mail.google.com/*
// @match        https://docs.google.com/spreadsheets/d/*
// @match        https://script.google.com/*
// @run-at       document-idle
// @noframes
// @grant        none
// @homepageURL  https://frank-umbrella.github.io/work/ticketlink/
// @updateURL    https://frank-umbrella.github.io/work/ticketlink/ticketlink.user.js
// @downloadURL  https://frank-umbrella.github.io/work/ticketlink/ticketlink.user.js
// ==/UserScript==

/*
 * HOW THIS WORKS
 * --------------
 * One file, three pages. The script runs in the page itself (@grant none).
 *
 * Gmail (and any other page it is loaded into): finds "Ticket #2112" in the
 * draft being written and links it on request (Link all, Undo, auto mode).
 *
 * Sheets page (docs.google.com/spreadsheets): the grid is a canvas, so the
 * panel reads the current tab from Google's own read-only HTML view of it
 * (same origin, the signed-in session: /spreadsheets/d/<id>/htmlview/sheet
 * ?gid=<gid>). That view keeps the links inside cells, so the list can say
 * which ticket mentions are linked. Nothing changes until Link all is
 * clicked. Link all drives the "Ticket Linker" menu that the workbook's
 * script adds (onOpen), the same way a person would click it. A workbook
 * without the script gets a "Set up this workbook" button, which opens
 * Extensions > Apps Script and remembers, for about 3 minutes, that it did
 * so for this spreadsheet.
 * "Link whole cells (no setup)" needs no script: for each cell that
 * mentions one ticket it uses Google's own Insert > Link, as a person would
 * (Name box, Insert > Link, link box, Apply, Enter in the cell editor), and
 * checks each step before the next. The whole cell becomes the link.
 *
 * Apps Script editor (script.google.com), only for a project bound to a
 * spreadsheet: adds, updates or removes the marked Ticket Linker block and
 * clicks Save. The editor tab asks the Sheets tab that opened it
 * (window.opener, postMessage) whether the Ticket Linker button opened it
 * just now for the same spreadsheet. Only with that yes, and only when the
 * project has no onOpen of its own, is the block added without a click.
 * The block has no onEdit, so it never changes a cell by itself and never
 * meets Unlink's onEdit. Running its menu item needs a one-time Google
 * authorization per person.
 *
 * Google enforces Trusted Types on all three pages: every node here is built
 * with createElement and textContent, never with HTML strings.
 */

(function () {
  'use strict';

  const VERSION = '0.4.0';
  const IS_SHEETS = location.hostname === 'docs.google.com' && /^\/spreadsheets\/d\//.test(location.pathname);
  const IS_SCRIPT = location.hostname === 'script.google.com';
  // Gmail is the default path; the only other Google pages it acts on are
  // the two above.
  if (location.hostname === 'docs.google.com' && !IS_SHEETS) return;

  // One copy per page.
  if (window.__ticketlinkUserscript || document.querySelector('ticketlink-panel')) return;
  window.__ticketlinkUserscript = VERSION;

  // Spiceworks opens a ticket by its number whatever list the URL names
  // (checked with a closed ticket), so every link uses the "all" list.
  const TICKET_LIST = 'all';

  // Matches "Ticket #2112", "ticket #2112", "Ticket # 2112".
  const PATTERN = /\bTicket\s*#\s*(\d{1,7})\b/gi;

  // Recognises a link this script (or a person) already made to a ticket.
  const LINK_HREF = /on\.spiceworks\.com\/tickets\/[^?]*\?.*\bticket_number=(\d+)/;

  function ticketUrl(number) {
    return 'https://on.spiceworks.com/tickets/' + TICKET_LIST +
      '/1?sort=updated_at-desc&ticket_number=' + number;
  }

  // Panel position, size, collapsed state and the auto-link switch. Each site
  // (Gmail, Sheets, Apps Script) keeps its own copy, as localStorage does.
  const STORE_KEY = 'ticketlink.panel';
  function load() {
    try { const v = JSON.parse(localStorage.getItem(STORE_KEY) || '{}'); return v && typeof v === 'object' ? v : {}; } catch (_) { return {}; }
  }
  const state = load();
  function save() { try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (_) {} }

  // ---------- Small helpers ----------

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function visible(n) {
    if (!n || !n.getBoundingClientRect) return false;
    const r = n.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  function waitFor(fn, ms) {
    const until = Date.now() + ms;
    return new Promise(function (resolve) {
      (function tick() {
        let v = null;
        try { v = fn(); } catch (_) { v = null; }
        if (v) return resolve(v);
        if (Date.now() >= until) return resolve(null);
        setTimeout(tick, 80);
      })();
    });
  }
  // Synthetic mouse events at a point inside the node.
  function fire(node, types) {
    const r = node.getBoundingClientRect();
    const x = r.left + Math.min(10, r.width / 2);
    const y = r.top + Math.min(8, r.height / 2);
    types.forEach(function (t) {
      node.dispatchEvent(new MouseEvent(t, {
        bubbles: true, cancelable: true, view: window, clientX: x, clientY: y,
        button: 0, buttons: t === 'mousedown' ? 1 : 0
      }));
    });
  }
  function key(target, k, code, keyCode) {
    ['keydown', 'keypress', 'keyup'].forEach(function (t) {
      target.dispatchEvent(new KeyboardEvent(t, { key: k, code: code, keyCode: keyCode, which: keyCode, bubbles: true, cancelable: true }));
    });
  }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

  // ---------- Panel ----------
  // Same shell as the other Work Hub userscripts: a shadow-DOM panel that can
  // be dragged by its header, resized from the corner and collapsed, and that
  // remembers where it was left.

  // DOM builder. props: class, text, anything else is an attribute. Never takes HTML.
  function el(tag, props, kids) {
    const n = document.createElement(tag);
    if (props) Object.keys(props).forEach(function (k) {
      const v = props[k];
      if (v == null || v === false) return;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else n.setAttribute(k, v === true ? '' : v);
    });
    (kids || []).forEach(function (c) { if (c) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return n;
  }
  function chevron() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M6 15l6-6 6 6');
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '2.2');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(path);
    return svg;
  }

  const CSS = [
    ':host{all:initial}',
    '*{box-sizing:border-box}',
    '.tl{position:absolute;inset:0;pointer-events:none;font-family:Roboto,"Segoe UI",Arial,sans-serif;font-size:13px;line-height:1.45;color:#1F2430}',
    '.p{position:absolute;pointer-events:auto;display:flex;flex-direction:column;width:272px;min-width:220px;max-width:calc(100vw - 16px);',
    '  min-height:96px;max-height:calc(100vh - 16px);resize:both;overflow:hidden;background:#FFFFFF;border:1px solid #C3CCCA;border-radius:8px;',
    '  box-shadow:0 6px 20px rgba(31,36,48,.18)}',
    '.p.min{height:auto !important;min-height:0;resize:none}',
    '.p.min .bd{display:none}',
    '.p.busy{pointer-events:none}',
    '.hd{display:flex;align-items:center;gap:6px;min-height:44px;padding:2px 2px 2px 12px;background:#F3F6F5;border-bottom:1px solid #DDE3E1;',
    '  cursor:grab;user-select:none;touch-action:none;flex:none}',
    '.p.min .hd{border-bottom:0}',
    '.hd:active{cursor:grabbing}',
    '.t{flex:1;min-width:0;font-weight:600;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.t span{font-weight:400;color:#4B5563;margin-left:4px}',
    '.ic{flex:none;width:40px;height:40px;display:grid;place-items:center;border:0;border-radius:6px;background:transparent;color:#1F2430;cursor:pointer;padding:0}',
    '.ic:hover{background:#E3E9E7}',
    '.ic svg{width:18px;height:18px;transition:transform .15s}',
    '.p.min .ic svg{transform:rotate(180deg)}',
    '.bd{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;padding:12px;display:flex;flex-direction:column;gap:10px;overflow-wrap:anywhere}',
    '.ls{display:flex;flex-direction:column;gap:2px}',
    '.row{display:flex;justify-content:space-between;align-items:baseline;gap:8px}',
    '.row a{color:#0F6B62;font-weight:600;text-decoration:none}',
    '.row a:hover{text-decoration:underline}',
    '.todo{color:#B42318}',
    '.done{color:#0F6B62}',
    '.none{color:#4B5563}',
    '.acts{display:flex;gap:8px;flex:none}',
    'button.b{flex:1;min-height:44px;padding:8px 12px;border-radius:6px;font:inherit;font-weight:600;font-size:13px;line-height:1.3;cursor:pointer;text-align:center}',
    '.act button.b{display:block;width:100%}',
    'button.b.pri{background:#0F6B62;border:1px solid #0F6B62;color:#FFFFFF}',
    'button.b.pri:hover{background:#0B5750;border-color:#0B5750}',
    'button.b.sec{background:#FFFFFF;border:1px solid #0F6B62;color:#0F6B62}',
    'button.b.sec:hover{background:#E8F3F1}',
    'button.b[disabled]{cursor:default;opacity:.5}',
    'button:focus-visible,a:focus-visible,input:focus-visible{outline:2px solid #1F9D8F;outline-offset:2px}',
    '.auto{display:flex;align-items:center;gap:8px;color:#4B5563;font-size:12.5px;cursor:pointer;flex:none}',
    '.auto input{margin:0;width:16px;height:16px;accent-color:#0F6B62}',
    '.help{margin:4px 0 0;color:#4B5563;font-size:12px}',
    '.note{padding-top:10px;border-top:1px solid #DDE3E1;font-size:12.5px}',
    '.note:empty{display:none}',
    '.note p{margin:0 0 6px}',
    '.st{margin:0;font-weight:600}',
    '.err{color:#B42318}',
    '.code{display:flex;gap:6px;align-items:center;margin:6px 0 8px}',
    '.code code{flex:1;min-width:0;font-family:Consolas,"Roboto Mono",monospace;font-size:12.5px;background:#EEF2F1;color:#1F2430;border-radius:4px;padding:6px 8px;user-select:all;overflow-wrap:anywhere}',
    '.code button.b{flex:none;min-height:36px;padding:6px 12px}',
    '.toast{position:fixed;left:50%;top:16px;transform:translateX(-50%);max-width:min(480px,calc(100vw - 32px));background:#1F2430;color:#FFFFFF;',
    '  padding:9px 14px;border-radius:8px;font-size:13px;box-shadow:0 8px 24px rgba(0,0,0,.25);opacity:0;transition:opacity .2s;pointer-events:none;text-align:center}',
    '.toast.on{opacity:1}'
  ].join('\n');

  const host = document.createElement('ticketlink-panel');
  host.setAttribute('data-ticketlink-version', VERSION);
  const shadow = host.attachShadow({ mode: 'open' });
  let styled = false;
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    shadow.adoptedStyleSheets = [sheet];
    styled = true;
  } catch (_) {}
  if (!styled) shadow.appendChild(el('style', { text: CSS }));
  // The host covers the viewport but lets every click through; only the
  // panel takes pointer events. Inline !important beats the UA popover style,
  // which would otherwise center the host.
  const HOST_STYLE = { position: 'fixed', inset: '0', width: '100vw', height: '100vh', margin: '0', padding: '0', border: '0',
    background: 'transparent', overflow: 'visible', 'pointer-events': 'none', 'z-index': '2147483647' };
  Object.keys(HOST_STYLE).forEach(function (p) { host.style.setProperty(p, HOST_STYLE[p], 'important'); });
  host.style.setProperty('display', 'none', 'important');

  const root = el('div', { class: 'tl' });
  shadow.appendChild(root);
  // Keep the page's shortcut handlers from seeing clicks and keys in the panel.
  ['keydown', 'keyup', 'keypress', 'input', 'paste', 'copy', 'cut', 'mousedown', 'pointerdown', 'click', 'dblclick', 'contextmenu', 'wheel']
    .forEach(function (t) { root.addEventListener(t, function (e) { e.stopPropagation(); }, t === 'wheel' ? { passive: true } : false); });

  let popoverMode = false;
  function mount() {
    const parent = document.documentElement;
    if (host.parentElement !== parent) { try { parent.appendChild(host); } catch (_) {} }
    if (!popoverMode && typeof host.showPopover === 'function' && !host.hasAttribute('popover')) {
      try { host.setAttribute('popover', 'manual'); host.showPopover(); popoverMode = true; }
      catch (_) { popoverMode = false; try { host.removeAttribute('popover'); } catch (__) {} }
    } else if (popoverMode && host.isConnected && !host.matches(':popover-open')) {
      try { host.showPopover(); } catch (_) {}
    }
  }
  document.addEventListener('fullscreenchange', function () {
    if (!host.isConnected) return;
    if (popoverMode) { try { host.hidePopover(); } catch (_) {} }
    mount();
  });

  const toastEl = el('div', { class: 'toast', role: 'status', 'aria-live': 'polite' });
  root.appendChild(toastEl);
  let toastTimer;
  function toast(text) {
    toastEl.textContent = text;
    toastEl.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove('on'); }, 5000);
  }

  const title = el('div', { class: 't' }, ['Ticket Linker', el('span', { text: VERSION })]);
  const minBtn = el('button', { class: 'ic', type: 'button' }, [chevron()]);
  const head = el('div', { class: 'hd' }, [title, minBtn]);
  const body = el('div', { class: 'bd' });
  const panel = el('div', { class: 'p', role: 'region', 'aria-label': 'Ticket Linker' }, [head, body]);
  root.appendChild(panel);

  function setCollapsed(on) {
    panel.classList.toggle('min', on);
    if (on) panel.style.height = '';
    else if (state.h) panel.style.height = state.h + 'px';
    minBtn.setAttribute('aria-expanded', on ? 'false' : 'true');
    minBtn.setAttribute('aria-label', on ? 'Expand the Ticket Linker panel' : 'Collapse the Ticket Linker panel');
    minBtn.title = on ? 'Expand' : 'Collapse';
    clampIntoView();
  }
  minBtn.addEventListener('click', function () {
    state.collapsed = !panel.classList.contains('min');
    setCollapsed(state.collapsed);
    save();
  });

  // Keep the whole panel on screen (it grows as more is shown in it).
  function clampIntoView() {
    const w = panel.offsetWidth || 272, h = panel.offsetHeight || 44;
    const x = Math.max(0, Math.min(panel.offsetLeft, window.innerWidth - w));
    const y = Math.max(0, Math.min(panel.offsetTop, window.innerHeight - Math.min(h, window.innerHeight)));
    panel.style.left = x + 'px';
    panel.style.top = y + 'px';
  }
  function placeInitially() {
    if (state.w) panel.style.width = Math.max(220, state.w) + 'px';
    setCollapsed(!!state.collapsed);
    let x = state.x, y = state.y;
    if (x == null || y == null) {
      if (IS_SHEETS || IS_SCRIPT) {
        // Bottom left, clear of the row numbers and the sheet tab bar.
        // Unlink's panel sits bottom right, so the two do not overlap.
        x = 60;
        y = window.innerHeight - panel.offsetHeight - 64;
      } else {
        // Bottom left, clear of Gmail's compose window on the right.
        x = 16;
        y = window.innerHeight - panel.offsetHeight - 16;
      }
    }
    panel.style.left = x + 'px';
    panel.style.top = y + 'px';
    clampIntoView();
  }
  window.addEventListener('resize', clampIntoView);

  // Drag by the header (not by its button).
  head.addEventListener('pointerdown', function (e) {
    if (e.button !== 0 || e.target.closest('button')) return;
    const sx = e.clientX, sy = e.clientY, ox = panel.offsetLeft, oy = panel.offsetTop;
    let moved = false;
    try { head.setPointerCapture(e.pointerId); } catch (_) {}
    function mv(ev) {
      const nx = Math.max(0, Math.min(ox + ev.clientX - sx, window.innerWidth - panel.offsetWidth));
      const ny = Math.max(0, Math.min(oy + ev.clientY - sy, window.innerHeight - head.offsetHeight));
      panel.style.left = nx + 'px';
      panel.style.top = ny + 'px';
      moved = true;
    }
    function up() {
      head.removeEventListener('pointermove', mv);
      head.removeEventListener('pointerup', up);
      head.removeEventListener('pointercancel', up);
      if (moved) { state.x = panel.offsetLeft; state.y = panel.offsetTop; save(); }
    }
    head.addEventListener('pointermove', mv);
    head.addEventListener('pointerup', up);
    head.addEventListener('pointercancel', up);
    e.preventDefault();
  });

  // Remember the size the user drags it to. The collapsed height is never saved.
  let sizeTimer;
  function rememberSize() {
    if (panel.classList.contains('min') || !panel.isConnected) return;
    const w = Math.round(panel.offsetWidth), h = Math.round(panel.offsetHeight);
    if (w < 100 || h < 60) return;
    let changed = false;
    if (w !== state.w) { state.w = w; changed = true; }
    // Only keep an explicit height (set by the resize handle), not the auto one.
    if (panel.style.height && h !== state.h) { state.h = h; changed = true; }
    if (changed) save();
  }
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(function () {
      clearTimeout(sizeTimer);
      sizeTimer = setTimeout(function () { clampIntoView(); rememberSize(); }, 300);
    }).observe(panel);
  }
  panel.addEventListener('pointerup', function () { setTimeout(rememberSize, 0); });

  function showPanel() {
    host.style.setProperty('display', 'block', 'important');
    if (!host.isConnected) { mount(); placeInitially(); }
    mount();
  }
  function hidePanel() {
    host.style.setProperty('display', 'none', 'important');
  }

  // ======================================================== APPS SCRIPT BLOCK
  // Added to a workbook by the editor panel. Line 2 (onOpen) is left out when
  // the project has an onOpen of its own; the panel then shows the one line
  // to paste instead. There is deliberately no onEdit: cells only change when
  // someone runs the menu item.
  const BLOCK_VERSION = '0.3.0';
  const MENU_NAME = 'Ticket Linker';
  const MENU_ITEM = 'Link ticket numbers on this tab';
  const BLOCK = [
    '// >>> Ticket Linker 0.3.0 (begin). Adds a Ticket Linker menu that links ticket numbers on the current tab to Spiceworks. Added by the Ticket Linker userscript; edit above or below this block, not inside it.',
    'function onOpen(e) { ticketLinkOnOpen_(e); }',
    'function ticketLinkOnOpen_(e) {',
    '  try {',
    '    SpreadsheetApp.getUi().createMenu("' + MENU_NAME + '")',
    '      .addItem("' + MENU_ITEM + '", "ticketLinkerLinkThisTab")',
    '      .addToUi();',
    '  } catch (err) {',
    '    console.log("Ticket Linker: " + err);',
    '  }',
    '}',
    '// Run from the Ticket Linker menu (or the Link all button of the userscript). Google asks each person to allow it once.',
    'function ticketLinkerLinkThisTab() {',
    '  var sheet = SpreadsheetApp.getActiveSheet();',
    '  var rows = sheet.getLastRow(), cols = sheet.getLastColumn(), linked = 0, finished = true;',
    '  var stopAt = Date.now() + 270000;',
    '  for (var top = 1; top <= rows && cols > 0; top += 250) {',
    '    if (Date.now() > stopAt) { finished = false; break; }',
    '    linked += ticketLinkRange_(sheet.getRange(top, 1, Math.min(250, rows - top + 1), cols));',
    '  }',
    '  var msg = linked ? "Linked ticket numbers in " + linked + (linked === 1 ? " cell." : " cells.") : "No unlinked ticket numbers on this tab.";',
    '  if (!finished) msg += " Stopped early to stay inside Google\'s time limit. Run it again to carry on.";',
    '  SpreadsheetApp.getActiveSpreadsheet().toast(msg, "Ticket Linker", 8);',
    '}',
    '// Links each ticket mention in the text cells of range. Returns how many cells changed.',
    'function ticketLinkRange_(range) {',
    '  var values = range.getValues(), hits = [], r, c;',
    '  for (r = 0; r < values.length; r++) {',
    '    for (c = 0; c < values[r].length; c++) {',
    '      if (typeof values[r][c] === "string" && /\\bTicket\\s*#\\s*\\d{1,7}\\b/i.test(values[r][c])) hits.push([r, c]);',
    '    }',
    '  }',
    '  if (!hits.length) return 0;',
    '  var formulas = range.getFormulas(), rich = range.getRichTextValues(), changed = 0;',
    '  for (var i = 0; i < hits.length; i++) {',
    '    r = hits[i][0]; c = hits[i][1];',
    '    // Formula cells (such as =HYPERLINK) are left alone.',
    '    if (formulas[r][c] || !rich[r][c]) continue;',
    '    var next = ticketLinkRich_(rich[r][c]);',
    '    if (!next) continue;',
    '    range.getCell(r + 1, c + 1).setRichTextValue(next);',
    '    changed++;',
    '  }',
    '  return changed;',
    '}',
    '// Puts a link on the ticket words only. Other text, formatting and links stay as they are.',
    '// A mention already linked to the right ticket is skipped, and so is one inside a link to anything else.',
    'function ticketLinkRich_(rt) {',
    '  var text = rt.getText(), runs = rt.getRuns(), builder = null, m;',
    '  var re = /\\bTicket\\s*#\\s*(\\d{1,7})\\b/gi;',
    '  while ((m = re.exec(text)) !== null) {',
    '    var start = m.index, end = start + m[0].length, url = ticketLinkUrl_(m[1]);',
    '    var seen = false, right = true, other = false;',
    '    for (var k = 0; k < runs.length; k++) {',
    '      if (runs[k].getEndIndex() <= start || runs[k].getStartIndex() >= end) continue;',
    '      var link = runs[k].getLinkUrl();',
    '      seen = true;',
    '      if (link !== url) right = false;',
    '      if (link && !/^https?:\\/\\/on\\.spiceworks\\.com\\/tickets\\//i.test(link)) other = true;',
    '    }',
    '    if (other || (seen && right)) continue;',
    '    if (!builder) builder = rt.copy();',
    '    builder.setLinkUrl(start, end, url);',
    '  }',
    '  return builder ? builder.build() : null;',
    '}',
    'function ticketLinkUrl_(n) {',
    '  return "https://on.spiceworks.com/tickets/' + TICKET_LIST + '/1?sort=updated_at-desc&ticket_number=" + n;',
    '}',
    '// <<< Ticket Linker (end)'
  ];

  if (IS_SHEETS) { sheetsMode(); return; }
  if (IS_SCRIPT) { editorMode(); return; }
  gmailMode();

  // Counts per ticket number: Map number -> { unlinked, linked }. Shared by
  // the Gmail and Sheets lists.
  function addCount(found, number, key) {
    if (!found.has(number)) found.set(number, { unlinked: 0, linked: 0 });
    found.get(number)[key]++;
  }
  function renderList(list, found) {
    list.textContent = '';
    let unlinkedTotal = 0;
    const numbers = Array.from(found.keys()).sort(function (a, b) { return a - b; });
    for (const number of numbers) {
      const counts = found.get(number);
      unlinkedTotal += counts.unlinked;
      const name = el('a', { href: ticketUrl(number), target: '_blank', rel: 'noopener',
        title: 'Open this ticket in Spiceworks', text: 'Ticket #' + number });
      let text;
      if (!counts.unlinked) text = 'linked';
      else if (!counts.linked) text = counts.unlinked > 1 ? 'not linked (' + counts.unlinked + ')' : 'not linked';
      else text = counts.linked + ' of ' + (counts.linked + counts.unlinked) + ' linked';
      list.appendChild(el('div', { class: 'row' }, [name, el('span', { class: counts.unlinked ? 'todo' : 'done', text: text })]));
    }
    return { numbers: numbers.length, unlinked: unlinkedTotal };
  }

  // =================================================================== SHEETS
  function sheetsMode() {
    const INTENT_MS = 3 * 60 * 1000;
    const WHOLE_MAX = 100;          // cells per "Link whole cells" run
    const RECENT_MS = 60 * 1000;    // how long a fresh whole-cell link shows as linked before Google's view catches up
    const thisSheetId = (location.pathname.match(/^\/spreadsheets\/d\/([A-Za-z0-9_-]+)/) || [])[1] || '';

    const status = el('p', { class: 'st', 'aria-live': 'polite', text: 'Reading this tab...' });
    const list = el('div', { class: 'ls' });
    const linkAllButton = el('button', { class: 'b pri', type: 'button', 'data-act': 'link-all', text: 'Link all' });
    const refreshButton = el('button', { class: 'b sec', type: 'button', 'data-act': 'refresh', text: 'Refresh' });
    const setupBox = el('div', { class: 'act' });
    const setupButton = el('button', { class: 'b pri', type: 'button', 'data-act': 'setup', title: 'Opens Extensions > Apps Script for this workbook' }, ['Set up this workbook']);
    setupBox.appendChild(el('p', { class: 'help', text: 'Link all needs a small script in this workbook, set up once. Setting up adds a Ticket Linker menu. If you just did it, reload this page.' }));
    setupBox.appendChild(setupButton);
    const wholeButton = el('button', { class: 'b sec', type: 'button', 'data-act': 'link-whole',
      title: 'Uses Google\'s own Insert link on each cell. No script, no permission prompt.' }, ['Link whole cells (no setup)']);
    const wholeBox = el('div', { class: 'act' }, [wholeButton,
      el('p', { class: 'help', text: 'Makes the whole cell the link, for cells that mention one ticket. Slower. Ctrl+Z takes back one cell at a time.' })]);
    const sheetNote = el('div', { class: 'note', 'aria-live': 'polite' });
    body.appendChild(status);
    body.appendChild(list);
    body.appendChild(el('div', { class: 'acts' }, [linkAllButton, refreshButton]));
    body.appendChild(setupBox);
    body.appendChild(wholeBox);
    body.appendChild(sheetNote);
    setupBox.style.display = 'none';

    // ---------- Reading the current tab ----------

    function currentGid() {
      const m = (location.hash + '&' + location.search).match(/[#&?]gid=(\d+)/);
      return m ? m[1] : '0';
    }
    function decode(s) {
      return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp|#39);/gi, function (all, e) {
        const k = e.toLowerCase();
        if (k === 'amp') return '&';
        if (k === 'lt') return '<';
        if (k === 'gt') return '>';
        if (k === 'quot') return '"';
        if (k === 'apos' || k === '#39') return "'";
        if (k === 'nbsp') return ' ';
        const n = k.charAt(1) === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
        return isFinite(n) ? String.fromCharCode(n) : all;
      });
    }
    function textOf(html) {
      return decode(html.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, ''));
    }
    // Text with all white space taken out, for comparing what the HTML view
    // shows with what the formula bar shows.
    function squash(s) { return String(s || '').replace(/\s+/g, ''); }
    // The ticket number a link points at, if it is a Spiceworks ticket link.
    // Google wraps cell links in its own redirect, so the address may be
    // percent-encoded once or twice.
    function linkedNumber(href) {
      let h = decode(href);
      for (let i = 0; i < 2; i++) { try { h = decodeURIComponent(h); } catch (_) {} }
      const m = h.match(LINK_HREF);
      return m ? m[1] : null;
    }
    function columnName(n) { // 0 -> A, 26 -> AA
      let s = '';
      for (n += 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s;
      return s;
    }
    // A web address in the text, roughly as Unlink sees one. A whole-cell
    // ticket link would hide it, so such cells are skipped.
    function hasWebAddress(s) {
      const t = String(s || '').replace(/\S+@\S+/g, ' ');
      return /[a-z][a-z0-9+.\-]*:\/\/\S/i.test(t) || /(^|[^\w.\-])www\.[a-z0-9\-]/i.test(t) ||
        /(^|[^\w.\-@])[a-z0-9\-]+(\.[a-z0-9\-]+)*\.[a-z]{2,}(?![\w\-])(?!\.\w)/i.test(t);
    }

    // Cells this panel linked as whole cells a moment ago. Google's HTML view
    // can take a while to show a new link, so these count as linked meanwhile.
    const recent = new Map(); // gid + '!' + ref -> { text, number, at }

    // Reads the cells of the tab from Google's read-only HTML view. Parsed
    // with regular expressions, not DOMParser, because Google's pages only
    // allow Trusted Types HTML.
    //
    // Cell addresses: the header row has one <th id="...C<column index>">
    // per shown column (hidden columns are left out, the freeze bar is a
    // <th> without an id), and each row starts with <th id="...R<row
    // index>"> (hidden rows are left out, the freeze bar row has no id).
    // Merged cells carry colspan and rowspan. A cell whose place cannot be
    // worked out gets no address, and every address is checked against the
    // formula bar before anything is changed.
    function parseCells(html, gid) {
      const found = new Map();
      const cells = [];
      const start = html.indexOf('<table');
      if (start < 0) return null;
      const table = html.slice(start, html.indexOf('</table>', start) + 8);
      const head = (table.match(/<thead\b[\s\S]*?<\/thead>/i) || [''])[0];
      const cols = (head.match(/<th\b[^>]*>/gi) || []).slice(1).map(function (th) {
        const m = th.match(/\bid="[^"]*?C(\d+)"/);
        return m ? Number(m[1]) : null;
      });
      const bodyHtml = table.slice(Math.max(0, table.indexOf('<tbody')));
      const rows = bodyHtml.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
      const taken = {}; // 'rowPos,colPos' covered by a merge from an earlier row
      rows.forEach(function (tr, rowPos) {
        const rm = tr.match(/<th\b[^>]*\bid="[^"]*?R(\d+)"/);
        const rowIndex = rm ? Number(rm[1]) : null;
        let colPos = 0;
        const tds = tr.match(/<td\b[^>]*>[\s\S]*?<\/td>/gi) || [];
        for (const td of tds) {
          while (taken[rowPos + ',' + colPos]) colPos++;
          const attrs = (td.match(/^<td\b([^>]*)>/i) || ['', ''])[1];
          const cs = Number((attrs.match(/\bcolspan="(\d+)"/i) || [])[1] || 1);
          const rs = Number((attrs.match(/\browspan="(\d+)"/i) || [])[1] || 1);
          for (let r = 0; r < rs; r++) for (let c = 0; c < cs; c++) if (r || c) taken[(rowPos + r) + ',' + (colPos + c)] = true;
          const col = colPos < cols.length ? cols[colPos] : null;
          const ref = rowIndex !== null && col !== null ? columnName(col) + (rowIndex + 1) : null;
          colPos += cs;

          // Mentions inside a link to the same ticket count as linked; the
          // rest of the cell (links taken out) is searched for unlinked ones.
          const cell = { ref: ref, text: textOf(td), numbers: new Set(), links: 0, unlinked: [] };
          const rest = td.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, function (all, a, inner) {
            cell.links++;
            const hm = a.match(/href="([^"]*)"/i);
            const n = hm ? linkedNumber(hm[1]) : null;
            for (const m of textOf(inner).matchAll(PATTERN)) {
              cell.numbers.add(m[1]);
              if (n !== null && m[1] === n) addCount(found, m[1], 'linked');
              else if (n !== null) cell.unlinked.push(m[1]); // linked to the wrong ticket: Link all fixes it
            }
            // Mentions inside links to anything else are left alone, so they
            // are not listed.
            return '\u0000';
          });
          for (const m of textOf(rest).matchAll(PATTERN)) { cell.numbers.add(m[1]); cell.unlinked.push(m[1]); }
          if (!cell.numbers.size) continue;
          // Only the list uses this; a run still checks every cell itself.
          const r = ref && recent.get(gid + '!' + ref);
          const justLinked = !!(r && Date.now() - r.at < RECENT_MS && squash(r.text) === squash(cell.text) && !cell.links);
          cell.unlinked.forEach(function (n) { addCount(found, n, justLinked ? 'linked' : 'unlinked'); });
          cells.push(cell);
        }
      });
      return { found: found, cells: cells };
    }

    let scanning = false, lastScan = 0, scannedGid = null, lastFound = null, lastCells = null, linking = false;
    let wholeRun = null; // { stop } while "Link whole cells" is running
    async function scan() {
      if (scanning) return;
      scanning = true;
      const gid = currentGid();
      try {
        const res = await fetch('/spreadsheets/d/' + thisSheetId + '/htmlview/sheet?headers=false&gid=' + gid, { credentials: 'same-origin', cache: 'no-store' });
        if (!res.ok) throw new Error('status ' + res.status);
        const parsed = parseCells(await res.text(), gid);
        if (!parsed) throw new Error('no table');
        if (gid !== currentGid()) return; // the tab changed while reading
        scannedGid = gid;
        lastFound = parsed.found;
        lastCells = parsed.cells;
        render();
      } catch (e) {
        lastFound = null;
        lastCells = null;
        status.textContent = 'Could not read this tab. Click Refresh to try again.';
        list.textContent = '';
        linkAllButton.disabled = true;
        wholeButton.disabled = !wholeRun;
      } finally {
        scanning = false;
        lastScan = Date.now();
      }
    }

    // The workbook is set up when its own "Ticket Linker" menu is in the menu bar.
    function ourMenu() {
      const bar = document.getElementById('docs-menubar');
      if (!bar) return null;
      return Array.prototype.filter.call(bar.querySelectorAll('.menu-button'), function (b) {
        return b.textContent.trim() === MENU_NAME && visible(b);
      })[0] || null;
    }
    const loadedAt = Date.now();
    function setUpState() {
      if (ourMenu()) return 'yes';
      // Google adds custom menus a few seconds after the page loads.
      return Date.now() - loadedAt < 15000 ? 'waiting' : 'no';
    }

    function render() {
      const setup = setUpState();
      setupBox.style.display = setup === 'no' ? '' : 'none';
      if (wholeRun) return; // the run keeps its own progress in the status line
      if (!lastFound) return;
      const totals = renderList(list, lastFound);
      if (!totals.numbers) status.textContent = 'No ticket numbers on this tab.';
      else status.textContent = totals.unlinked ? 'Ticket numbers on this tab:' : 'All ticket numbers on this tab are linked.';
      linkAllButton.textContent = totals.unlinked ? 'Link all (' + totals.unlinked + ')' : 'Link all';
      linkAllButton.disabled = !totals.unlinked || setup !== 'yes' || linking;
      linkAllButton.title = setup === 'yes' ? 'Runs Ticket Linker > ' + MENU_ITEM + ' (links only the ticket words)' : 'Set up this workbook first';
      wholeButton.textContent = 'Link whole cells (no setup)';
      wholeButton.disabled = !totals.unlinked || linking;
    }

    // ---------- Menus ----------

    function openMenus() {
      return Array.prototype.filter.call(document.querySelectorAll('.goog-menu'), visible);
    }
    async function closeMenus() {
      for (let i = 0; i < 4 && openMenus().length; i++) {
        const t = document.activeElement && document.activeElement !== document.body ? document.activeElement : document;
        key(t, 'Escape', 'Escape', 27);
        if (t !== document) key(document, 'Escape', 'Escape', 27);
        await sleep(150);
      }
      return openMenus().length === 0;
    }
    // A menu item's caption without the keyboard hint, e.g. "Apps Script" not "Apps Script(E)".
    function menuLabel(item) {
      const label = item.querySelector('.goog-menuitem-label') || item.querySelector('.goog-menuitem-content');
      if (!label) return '';
      return Array.prototype.filter.call(label.childNodes, function (n) {
        return n.nodeType === 3 || (n.nodeType === 1 && !/mnemonic/.test(n.className));
      }).map(function (n) { return n.textContent; }).join('').trim();
    }
    async function clickMenuItem(menuButton, label) {
      fire(menuButton, ['mousedown', 'mouseup']);
      const item = await waitFor(function () {
        const hits = [];
        openMenus().forEach(function (m) {
          Array.prototype.forEach.call(m.querySelectorAll('.goog-menuitem'), function (it) {
            if (menuLabel(it) === label && visible(it)) hits.push(it);
          });
        });
        return hits.length === 1 ? hits[0] : null;
      }, 1500);
      if (!item || item.getAttribute('aria-disabled') === 'true') { await closeMenus(); return false; }
      fire(item, ['mouseover', 'mousedown', 'mouseup', 'click']);
      return true;
    }

    // ---------- Set up (opens the Apps Script editor) ----------

    // The editor tab this page opens asks, through postMessage, whether the
    // Ticket Linker button opened it. The answer is yes once, within
    // INTENT_MS, and only for this spreadsheet.
    let intent = null;
    window.addEventListener('message', function (ev) {
      if (ev.origin !== 'https://script.google.com' || !ev.source || !ev.data || ev.data.ticketlink !== 'ask-intent') return;
      const yes = !!(intent && !intent.used && Date.now() - intent.at < INTENT_MS && ev.data.sheetId === thisSheetId);
      if (yes) intent.used = true;
      try { ev.source.postMessage({ ticketlink: 'intent', sheetId: thisSheetId, yes: yes }, 'https://script.google.com'); } catch (_) {}
    });

    async function openAppsScript() {
      clear(sheetNote);
      sheetNote.appendChild(el('p', { text: 'The Apps Script tab adds the script and saves it for you. When it says Saved, close that tab and reload this page.' }));
      sheetNote.appendChild(el('p', { text: 'If no tab opened: Extensions > Apps Script, then use the Ticket Linker panel there.' }));
      const menu = document.getElementById('docs-extensions-menu');
      if (!visible(menu)) { toast('Could not open the Extensions menu. Use Extensions > Apps Script.'); return; }
      intent = { at: Date.now(), used: false };
      if (!await clickMenuItem(menu, 'Apps Script')) {
        intent = null;
        toast('Could not find Apps Script in the menu. Use Extensions > Apps Script.');
      }
    }

    // ---------- Link all (runs the workbook's menu item) ----------

    function authDialog() {
      return Array.prototype.filter.call(document.querySelectorAll('[role="dialog"], .modal-dialog'), function (d) {
        return visible(d) && /authori[sz]ation required|authori[sz]e/i.test(d.textContent || '');
      })[0] || null;
    }
    async function linkAll() {
      const menu = ourMenu();
      if (!menu) { render(); return; }
      linking = true;
      linkAllButton.disabled = true;
      wholeButton.disabled = true;
      linkAllButton.textContent = 'Linking...';
      clear(sheetNote);
      try {
        if (!await clickMenuItem(menu, MENU_ITEM)) {
          sheetNote.appendChild(el('p', { class: 'err', text: 'Could not run the menu item. Use Ticket Linker > ' + MENU_ITEM + ' in the menu bar.' }));
          return;
        }
        // The script runs on Google's side. Watch for the one-time
        // authorization dialog, then read the tab again until it changes.
        const before = JSON.stringify(Array.from((lastFound || new Map()).entries()));
        for (let i = 0; i < 20; i++) {
          await sleep(1500);
          if (authDialog()) {
            sheetNote.appendChild(el('p', { text: 'Google is asking you to allow Ticket Linker in this workbook. This happens once per person. Click OK, choose your account and click Allow. Then click Link all again.' }));
            return;
          }
          if (i % 2 === 1) {
            await scan();
            if (JSON.stringify(Array.from((lastFound || new Map()).entries())) !== before) break;
          }
        }
      } finally {
        linking = false;
        render();
      }
    }

    // ---------- Link whole cells (Google's own Insert link, no script) ----------
    //
    // For each cell: go there through the Name box, check the formula bar
    // shows the text the HTML view had (so the address is right and it is not
    // a formula), open Insert > Link (it says "Edit link" when the cell
    // already has one), put the ticket address in Google's link box, Apply,
    // check the cell editor now holds that link, and press Enter in it, which
    // saves the cell the way a person would. Every step waits for Google to
    // answer; anything unexpected cancels that cell and stops the run.

    function nameBox() { return document.getElementById('t-name-box'); }
    function formulaBarText() {
      const e = document.getElementById('t-formula-bar-input');
      const c = e && (e.querySelector('.cell-input') || e);
      return c ? c.textContent : null;
    }
    // Google's in-cell editor, when it is open.
    function openEditor() {
      return Array.prototype.filter.call(document.querySelectorAll('.cell-input'), function (e) {
        return !e.closest('#t-formula-bar-input') && visible(e);
      })[0] || null;
    }
    function linkBox() {
      const b = Array.prototype.filter.call(document.querySelectorAll('.docsLinkSmartinsertlinkBubble'), visible)[0];
      const input = b && b.querySelector('input[aria-label="Link"]');
      return input ? { bubble: b, input: input } : null;
    }
    async function cancelEditor() {
      const box = linkBox();
      if (box) { key(box.input, 'Escape', 'Escape', 27); await waitFor(function () { return !linkBox(); }, 1000); }
      const ed = openEditor();
      if (ed) { key(ed, 'Escape', 'Escape', 27); await waitFor(function () { return !openEditor(); }, 1500); }
      await closeMenus();
      return !openEditor() && !linkBox();
    }
    async function goTo(ref) {
      const nb = nameBox();
      if (!nb || !ref) return false;
      nb.focus();
      nb.value = ref;
      key(nb, 'Enter', 'Enter', 13);
      await sleep(250);
      return true;
    }
    // The editor holds one link, to this ticket, over all of its text.
    function editorHasLink(ed, number) {
      const links = ed.querySelectorAll('a[href]');
      if (!links.length) return false;
      let text = '';
      for (const a of links) {
        if (linkedNumber(a.getAttribute('href')) !== number) return false;
        text += a.textContent;
      }
      return squash(text) === squash(ed.textContent);
    }

    // Returns 'ok', a skip reason ('formula', 'linked', 'changed'), or a
    // failure that stops the run.
    async function linkWholeCell(cell, number) {
      if (openEditor() || linkBox()) return 'busy';
      await goTo(cell.ref);
      const here = await waitFor(function () {
        const nb = nameBox(), ft = formulaBarText();
        if (!nb || nb.value.split(':')[0] !== cell.ref || ft === null) return null;
        if (/^=/.test(ft)) return 'formula';
        return squash(ft) === squash(cell.text) ? 'same' : null;
      }, 2000);
      if (!here) return 'changed';
      if (here === 'formula') return 'formula';

      fire(document.getElementById('docs-insert-menu'), ['mousedown', 'mouseup']);
      const item = await waitFor(function () {
        let hit = null;
        openMenus().forEach(function (m) {
          Array.prototype.forEach.call(m.querySelectorAll('.goog-menuitem'), function (it) {
            // "Link" or "Edit link", followed by the shortcut ("LinkCtrl+K"),
            // not a longer word.
            const t = (it.textContent || '').replace(/\s+/g, ' ').trim();
            if (visible(it) && /^(Edit link|Link)(?![a-z])/.test(t)) hit = it;
          });
        });
        return hit;
      }, 1500);
      if (!item) { await closeMenus(); return 'nomenu'; }
      if (/^Edit link/i.test((item.textContent || '').trim())) { await closeMenus(); return 'linked'; }
      if (item.getAttribute('aria-disabled') === 'true') { await closeMenus(); return 'nomenu'; }
      fire(item, ['mouseover', 'mousedown', 'mouseup', 'click']);

      const box = await waitFor(linkBox, 2000);
      if (!box) { await cancelEditor(); return 'nolinkbox'; }
      if (box.input.value) { await cancelEditor(); return 'linked'; }
      box.input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(box.input, ticketUrl(number));
      box.input.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(250);
      const apply = Array.prototype.filter.call(box.bubble.querySelectorAll('button'), function (b) {
        return b.textContent.trim() === 'Apply' && visible(b);
      })[0];
      if (!apply || apply.disabled) { await cancelEditor(); return 'noapply'; }
      apply.click();

      // Google puts the link into its cell editor; Enter there saves it.
      const ed = await waitFor(function () {
        const e = openEditor();
        return e && !linkBox() && editorHasLink(e, number) ? e : null;
      }, 3000);
      if (!ed) { await cancelEditor(); return 'unconfirmed'; }
      key(ed, 'Enter', 'Enter', 13);
      if (!await waitFor(function () { return !openEditor(); }, 2000)) { await cancelEditor(); return 'stuck'; }
      return 'ok';
    }

    async function linkWholeCells() {
      if (wholeRun) { wholeRun.stop = true; wholeButton.disabled = true; wholeButton.textContent = 'Stopping...'; return; }
      if (linking) return;
      wholeRun = { stop: false };
      linkAllButton.disabled = true;
      refreshButton.disabled = true;
      clear(sheetNote);
      status.textContent = 'Reading this tab...';
      const gid = currentGid();
      const skipped = { linked: 0, formula: 0, several: 0, address: 0, web: 0, changed: 0, more: 0 };
      const todo = [];
      let done = 0, failure = '', before = '', stopped = false;
      try {
        // Never step on a cell someone is typing in.
        if (openEditor() || linkBox()) { failure = 'editing'; return; }
        await scanForRun();
        if (!lastCells || scannedGid !== gid) { failure = 'read'; return; }
        for (const c of lastCells) {
          if (!c.unlinked.length && !c.links) continue;
          if (c.links) { if (c.unlinked.length) skipped.linked++; continue; }
          const numbers = Array.from(c.numbers);
          if (numbers.length > 1) { skipped.several++; continue; }
          if (!c.ref) { skipped.address++; continue; }
          if (hasWebAddress(c.text)) { skipped.web++; continue; }
          todo.push({ cell: c, number: numbers[0] });
        }
        const count = Math.min(todo.length, WHOLE_MAX);
        before = (nameBox() && nameBox().value) || '';
        wholeButton.textContent = 'Stop';
        wholeButton.disabled = false;
        for (let i = 0; i < count; i++) {
          if (wholeRun.stop) { stopped = true; break; }
          if (currentGid() !== gid) { failure = 'tab'; break; }
          status.textContent = 'Linking whole cells: ' + (i + 1) + ' of ' + count + ' (' + todo[i].cell.ref + ')';
          const r = await linkWholeCell(todo[i].cell, todo[i].number);
          if (r === 'ok') {
            done++;
            recent.set(gid + '!' + todo[i].cell.ref, { text: todo[i].cell.text, number: todo[i].number, at: Date.now() });
          } else if (r === 'formula') skipped.formula++;
          else if (r === 'linked') skipped.linked++;
          else if (r === 'changed') skipped.changed++;
          else { failure = r + ' at ' + todo[i].cell.ref; break; }
        }
        if (todo.length > count && !stopped && !failure) skipped.more = todo.length - count;
      } finally {
        // Only a failed step can leave Google's link box or editor open.
        if (failure && failure !== 'editing' && failure !== 'read' && !/^busy/.test(failure)) await cancelEditor();
        if (before) await goTo(before);
        wholeRun = null;
        refreshButton.disabled = false;
        report(done, skipped, failure, stopped);
        await scan();
        render();
      }
    }
    // A fresh read for a run, even if a periodic read is under way.
    async function scanForRun() {
      if (scanning) await waitFor(function () { return !scanning; }, 8000);
      await scan();
    }
    function report(done, skipped, failure, stopped) {
      clear(sheetNote);
      const lines = [];
      lines.push((done ? 'Linked ' + done + (done === 1 ? ' whole cell.' : ' whole cells.') : 'No cells were linked.') +
        (stopped ? ' Stopped as asked.' : '') + (done ? ' Ctrl+Z takes them back one cell at a time.' : ''));
      const why = [];
      if (skipped.linked) why.push(skipped.linked + ' already have a link');
      if (skipped.several) why.push(skipped.several + ' mention more than one ticket (use Link all)');
      if (skipped.formula) why.push(skipped.formula + ' are formulas');
      if (skipped.web) why.push(skipped.web + ' also hold a web address');
      if (skipped.changed) why.push(skipped.changed + ' changed since the panel read them (click again)');
      if (skipped.address) why.push(skipped.address + ' could not be placed on the grid');
      if (skipped.more) why.push(skipped.more + ' are left for the next run (' + WHOLE_MAX + ' at a time)');
      if (why.length) lines.push('Skipped: ' + why.join('; ') + '.');
      lines.forEach(function (t) { sheetNote.appendChild(el('p', { text: t })); });
      if (failure) {
        sheetNote.appendChild(el('p', { class: 'err', text: failure === 'read' ? 'Could not read this tab, so nothing was changed.' :
          failure === 'editing' ? 'A cell is being edited. Press Enter or Esc in the sheet first, then click again.' :
          failure === 'tab' ? 'Stopped because the sheet tab changed.' :
          'Stopped: Google\'s link box did not respond as expected (' + failure + '). That cell was left as it was.' }));
      }
      toast(done ? 'Linked ' + done + (done === 1 ? ' cell.' : ' cells.') : 'No cells were linked.');
    }

    linkAllButton.addEventListener('click', function () { if (!linkAllButton.disabled) linkAll(); });
    refreshButton.addEventListener('click', function () { if (!wholeRun) scan(); });
    wholeButton.addEventListener('click', function () { if (!wholeButton.disabled) linkWholeCells(); });
    setupButton.addEventListener('click', async function () {
      if (setupButton.disabled) return;
      setupButton.disabled = true;
      const old = setupButton.textContent;
      setupButton.textContent = 'Opening Apps Script...';
      try { await openAppsScript(); } finally {
        setupButton.textContent = old;
        setupButton.disabled = false;
      }
    });

    // Read again when the tab changes, when this window comes back into
    // focus, and every 20 seconds while the panel is open (not during a run).
    window.addEventListener('focus', function () { if (!wholeRun && Date.now() - lastScan > 3000) scan(); });
    setInterval(function () {
      mount();
      if (wholeRun) return;
      if (currentGid() !== scannedGid && !scanning) { scan(); return; }
      if (document.visibilityState === 'visible' && !panel.classList.contains('min') && !linking && Date.now() - lastScan > 20000) scan();
      else render();
    }, 1000);

    showPanel();
    scan();
  }

  // ============================================================ APPS SCRIPT
  function editorMode() {
    const BEGIN_RE = /^\/\/ >>> Ticket Linker (\d+\.\d+\.\d+) \(begin\)/;
    const END_RE = /^\/\/ <<< Ticket Linker \(end\)/;
    const OPEN_LINE_RE = /^function onOpen\(e\) \{/;
    const OPEN_HELPER = 'ticketLinkOnOpen_(e);';

    function blockText(withOpen) {
      return BLOCK.filter(function (line, i) { return withOpen || i !== 1; }).join('\n');
    }

    hidePanel();
    const edStatus = el('p', { class: 'st' });
    const edHelp = el('p', { class: 'help' });
    const edActions = el('div', { class: 'act' });
    const edNote = el('div', { class: 'note', 'aria-live': 'polite' });
    body.appendChild(edStatus);
    body.appendChild(edHelp);
    body.appendChild(edActions);
    body.appendChild(edNote);

    let busy = false;
    let current = { path: '', since: 0, sheetId: null, sig: '', intent: '' };

    function onEditorPage() { return /\/projects\/[^/]+\/edit/.test(location.pathname); }
    function monacoReady() {
      try { return !!(window.monaco && monaco.editor && monaco.editor.getModels().length); } catch (_) { return false; }
    }
    // The spreadsheet this project is bound to, read from the page's inline
    // data, or '' when the page names none (same reading as Unlink).
    function boundSheetId() {
      const res = [
        /docs\.google\.com(?:\\?\/)+spreadsheets(?:\\?\/)+d(?:\\?\/)+([A-Za-z0-9_-]{20,})/,
        /projects(?:\\?\/|%2F)create(?:\?|%3F|\x5cu003f)parent(?:=|%3D|\x5cu003d)([A-Za-z0-9_-]{20,})/i
      ];
      try {
        const texts = Array.prototype.filter.call(document.scripts, function (s) { return !s.src; })
          .map(function (s) { return s.textContent; });
        for (let r = 0; r < res.length; r++) {
          for (let i = 0; i < texts.length; i++) {
            const m = texts[i].match(res[r]);
            if (m) return m[1];
          }
        }
      } catch (_) {}
      return '';
    }
    // Ask the Sheets tab that opened this one whether the Ticket Linker
    // button did it, for this spreadsheet. Resolves within 2 seconds.
    function askIntent(sheetId) {
      return new Promise(function (resolve) {
        let opener = null;
        try { opener = window.opener; } catch (_) {}
        if (!opener || !sheetId) return resolve(false);
        let done = false;
        function finish(v) { if (done) return; done = true; window.removeEventListener('message', onMsg); resolve(v); }
        function onMsg(ev) {
          if (ev.origin !== 'https://docs.google.com' || ev.source !== opener || !ev.data || ev.data.ticketlink !== 'intent') return;
          finish(ev.data.yes === true && ev.data.sheetId === sheetId);
        }
        window.addEventListener('message', onMsg);
        try { opener.postMessage({ ticketlink: 'ask-intent', sheetId: sheetId }, 'https://docs.google.com'); } catch (_) { finish(false); }
        setTimeout(function () { finish(false); }, 2000);
      });
    }
    function codeModels() {
      return monaco.editor.getModels().filter(function (m) {
        return !m.isDisposed() && m.getLanguageId() === 'javascript';
      });
    }
    // The marked block in one file: 1-based start and end lines, its version,
    // and the 1-based line number of its onOpen line (0 if none).
    function findBlock(model) {
      const lines = model.getLinesContent();
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(BEGIN_RE);
        if (!m) continue;
        for (let j = i + 1; j < lines.length; j++) {
          if (!END_RE.test(lines[j])) continue;
          const b = { model: model, start: i + 1, end: j + 1, version: m[1], openLine: 0 };
          for (let k = i + 1; k < j; k++) if (OPEN_LINE_RE.test(lines[k])) b.openLine = k + 1;
          return b;
        }
      }
      return null;
    }
    function analyze() {
      const models = codeModels();
      const info = { models: models, block: null, otherOnOpen: false, callsOpen: false, defaultOnly: false };
      models.forEach(function (m) {
        const b = findBlock(m);
        if (b && !info.block) info.block = b;
        const lines = m.getLinesContent();
        const rest = (b ? lines.slice(0, b.start - 1).concat(lines.slice(b.end)) : lines).join('\n');
        if (/\bfunction\s+onOpen\s*\(/.test(rest) || /\bonOpen\s*=/.test(rest) || /\b(var|let|const)\s+onOpen\b/.test(rest)) info.otherOnOpen = true;
        if (/\bticketLinkOnOpen_\s*\(/.test(rest)) info.callsOpen = true;
      });
      info.defaultOnly = monaco.editor.getModels().length === 1 && models.length === 1 &&
        /^\s*function\s+myFunction\s*\(\s*\)\s*\{\s*\}\s*$/.test(models[0].getValue());
      if (info.block) info.state = info.block.version === BLOCK_VERSION ? 'installed' : 'outdated';
      else if (info.otherOnOpen) info.state = 'theirs';
      else info.state = 'none';
      return info;
    }
    function signature() {
      return location.pathname + '|' + monaco.editor.getModels().map(function (m) { return m.id + ':' + m.getVersionId(); }).join(',');
    }

    function applyEdit(model, range, text) {
      const op = { range: range, text: text, forceMoveMarkers: true };
      const ed = monaco.editor.getEditors().filter(function (e) { return e.getModel() === model; })[0];
      if (ed) { ed.pushUndoStop(); ed.executeEdits('ticketlink', [op]); ed.pushUndoStop(); }
      else model.pushEditOperations([], [op], function () { return null; });
    }
    function blockRange(b) {
      return new monaco.Range(b.start, 1, b.end, b.model.getLineMaxColumn(b.end));
    }
    function removalRange(b) {
      const m = b.model, count = m.getLineCount();
      if (b.end < count) return new monaco.Range(b.start, 1, b.end + 1, 1);
      if (b.start > 1) return new monaco.Range(b.start - 1, m.getLineMaxColumn(b.start - 1), b.end, m.getLineMaxColumn(b.end));
      return m.getFullModelRange();
    }

    function unsavedFiles() {
      const list = document.querySelector('[role="listbox"][aria-label="Project files"]');
      if (!list) return null;
      return Array.prototype.filter.call(list.querySelectorAll('[role="option"]'), function (o) {
        return / unsaved$/.test(o.getAttribute('aria-label') || '');
      }).length;
    }
    function saveButton() { return document.querySelector('button[aria-label="Save project to Drive"]'); }
    async function saveProject() {
      await sleep(400);
      for (let attempt = 0; attempt < 3; attempt++) {
        const btn = saveButton();
        if (!btn) return false;
        if (!btn.disabled && btn.getAttribute('aria-disabled') !== 'true') btn.click();
        const done = await waitFor(function () {
          const b = saveButton(), n = unsavedFiles();
          return b && b.disabled && (n === null || n === 0);
        }, 3300);
        if (done) return true;
      }
      return false;
    }

    function helperLineUi(line) {
      const code = el('code', { text: line });
      const copy = el('button', { class: 'b sec', type: 'button', title: 'Copy the line to the clipboard' }, ['Copy']);
      copy.addEventListener('click', function () {
        const p = navigator.clipboard && navigator.clipboard.writeText ? navigator.clipboard.writeText(line) : Promise.reject();
        p.then(function () { toast('Copied. Paste it inside your onOpen, then save.'); },
          function () { toast('Copy did not work. Select the line and press Ctrl+C.'); });
      });
      return el('div', null, [
        el('p', { text: 'This workbook already has its own onOpen. Add this line inside it to get the Ticket Linker menu:' }),
        el('div', { class: 'code' }, [code, copy])
      ]);
    }

    function render(info, notice) {
      clear(edActions);
      clear(edNote);
      let primary = null, secondary = null;
      const removeTitle = 'Deletes the marked Ticket Linker block from this project and saves';
      if (info.state === 'installed') {
        edStatus.textContent = 'Set up in this workbook.';
        edHelp.textContent = 'Reload the sheet to get the Ticket Linker menu. The panel in the sheet lists the ticket numbers on a tab and links them when you click Link all.';
        secondary = el('button', { class: 'b sec', type: 'button', title: removeTitle }, ['Remove from this workbook']);
      } else if (info.state === 'outdated') {
        edStatus.textContent = 'Ticket Linker ' + info.block.version + ' is in this workbook. This is ' + BLOCK_VERSION + '.';
        edHelp.textContent = 'Update replaces only the marked Ticket Linker block.';
        primary = el('button', { class: 'b pri', type: 'button' }, ['Update']);
        secondary = el('button', { class: 'b sec', type: 'button', title: removeTitle }, ['Remove from this workbook']);
      } else if (info.state === 'theirs') {
        edStatus.textContent = 'This workbook already has its own onOpen.';
        edHelp.textContent = 'Ticket Linker adds its code at the end of the first file and leaves yours alone. Then you add one line inside your onOpen.';
        primary = el('button', { class: 'b pri', type: 'button' }, ['Add to this workbook']);
      } else {
        edStatus.textContent = 'Not in this workbook yet.';
        edHelp.textContent = 'Adds a Ticket Linker menu that links "Ticket #2112" text on the current tab to that ticket. Nothing changes until someone uses it.';
        primary = el('button', { class: 'b pri', type: 'button' }, ['Add to this workbook']);
      }
      if (primary) {
        primary.addEventListener('click', function () { run(primary, info.state === 'outdated' ? 'update' : 'add'); });
        edActions.appendChild(primary);
      }
      if (secondary) {
        if (primary) secondary.style.marginTop = '8px';
        secondary.addEventListener('click', function () { run(secondary, 'remove'); });
        edActions.appendChild(secondary);
      }
      if (notice) notice.forEach(function (n) { edNote.appendChild(n); });
      if (info.block && !info.block.openLine && !info.callsOpen) edNote.appendChild(helperLineUi(OPEN_HELPER));
    }

    // btn is the clicked button, or null when the Ticket Linker button on the
    // Sheets tab asked for this (see tick).
    async function run(btn, action) {
      if (busy) return;
      busy = true;
      Array.prototype.forEach.call(edActions.querySelectorAll('button'), function (b) { b.disabled = true; });
      const oldLabel = btn ? btn.textContent : '';
      if (btn) { btn.textContent = 'Saving...'; btn.setAttribute('aria-busy', 'true'); }
      const notice = [];
      try {
        const info = analyze();
        const hadCall = info.callsOpen;
        if (action === 'add') {
          if (info.block) throw new Error('already');
          const target = info.models[0];
          if (!target) throw new Error('nofile');
          if (info.defaultOnly) {
            applyEdit(target, target.getFullModelRange(), blockText(true) + '\n');
          } else {
            const text = target.getValue();
            const end = target.getFullModelRange();
            const prefix = text === '' ? '' : (/\n$/.test(text) ? '\n' : '\n\n');
            applyEdit(target, new monaco.Range(end.endLineNumber, end.endColumn, end.endLineNumber, end.endColumn), prefix + blockText(!info.otherOnOpen) + '\n');
          }
        } else if (action === 'update') {
          if (!info.block) throw new Error('missing');
          applyEdit(info.block.model, blockRange(info.block), blockText(!!info.block.openLine));
        } else if (action === 'remove') {
          if (!info.block) throw new Error('missing');
          applyEdit(info.block.model, removalRange(info.block), '');
        }
        const saved = await saveProject();
        if (saved) {
          if (action === 'remove') {
            notice.push(el('p', { text: 'Removed and saved. The Ticket Linker menu goes away the next time the sheet is opened. Links already made stay.' }));
            if (hadCall) notice.push(el('p', { class: 'err', text: 'Also delete the line ' + OPEN_HELPER + ' from your own onOpen, or it will stop with an error.' }));
            toast('Ticket Linker removed from this workbook.');
          } else {
            notice.push(el('p', { text: 'Saved. You can close this tab and reload the sheet. The Ticket Linker panel there can then link ticket numbers.' }));
            toast('Saved. Close this tab and reload the sheet.');
          }
        } else {
          notice.push(el('p', { class: 'err', text: 'The change is made but not saved yet. Press Ctrl+S in the editor.' }));
          toast('Not saved yet. Press Ctrl+S in the editor.');
        }
      } catch (e) {
        notice.push(el('p', { class: 'err', text: 'Nothing was changed. Reload this tab and try again.' }));
        toast('Nothing was changed.');
      }
      if (btn) { btn.textContent = oldLabel; btn.removeAttribute('aria-busy'); }
      busy = false;
      current.sig = signature();
      render(analyze(), notice);
    }

    // First time the panel shows on this page: add the block without a click
    // only when the Sheets tab confirmed the Ticket Linker button opened this
    // tab and the project has no onOpen of its own.
    function firstShow(fromButton) {
      const info = analyze();
      current.sig = signature();
      render(info);
      showPanel();
      if (fromButton) setCollapsed(false);
      if (fromButton && info.state === 'none') { run(null, 'add'); return; }
      if (fromButton) toast('The Ticket Linker panel on this page has the next step.');
    }

    function tick() {
      if (busy) return;
      if (!onEditorPage()) { hidePanel(); current.path = ''; return; }
      if (current.path !== location.pathname) {
        current = { path: location.pathname, since: Date.now(), sheetId: null, sig: '', intent: '' };
      }
      if (!monacoReady()) {
        if (Date.now() - current.since > 20000) hidePanel();
        return;
      }
      if (current.sheetId === null) current.sheetId = boundSheetId();
      if (!current.sheetId) { hidePanel(); return; }
      if (current.intent === '') {
        // Ask once per tab and project; a reload of this tab never asks again.
        current.intent = 'asking';
        const k = 'ticketlink.asked:' + location.pathname;
        let asked = false;
        try { asked = sessionStorage.getItem(k) === '1'; sessionStorage.setItem(k, '1'); } catch (_) {}
        (asked ? Promise.resolve(false) : askIntent(current.sheetId)).then(function (yes) {
          current.intent = yes ? 'yes' : 'no';
          firstShow(yes);
        });
        return;
      }
      if (current.intent === 'asking') return;
      const sig = signature();
      if (sig !== current.sig) {
        current.sig = sig;
        render(analyze());
      }
      showPanel();
    }
    setInterval(tick, 1500);
    tick();
  }

  // ==================================================================== GMAIL
  function gmailMode() {
    let autoLink = !!state.auto;

    let activeEditor = null;      // the draft body the panel is describing
    const undoStack = [];         // batches: { editor, auto, items: [{ link, number }] }
    const ignored = new WeakMap(); // editor -> Set of ticket numbers auto-link must leave alone

    function editorOf(node) {
      const n = node && (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement);
      return n ? n.closest('[contenteditable="true"]') : null;
    }

    // ---------- Finding tickets ----------

    // Text in the draft that is not already a link and not quoted mail.
    function plainTextNodes(editor) {
      const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          const parent = node.parentElement;
          if (!parent || parent.closest('a, .gmail_quote')) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        }
      });
      const nodes = [];
      while (walker.nextNode()) nodes.push(walker.currentNode);
      return nodes;
    }

    // Returns Map: ticket number -> { unlinked, linked } counts.
    function findTickets(editor) {
      const found = new Map();
      function entry(number) {
        if (!found.has(number)) found.set(number, { unlinked: 0, linked: 0 });
        return found.get(number);
      }
      for (const node of plainTextNodes(editor)) {
        for (const m of node.data.matchAll(PATTERN)) entry(m[1]).unlinked++;
      }
      for (const link of editor.querySelectorAll('a[href]')) {
        if (link.closest('.gmail_quote')) continue;
        const m = link.getAttribute('href').match(LINK_HREF);
        if (m) entry(m[1]).linked++;
      }
      return found;
    }

    // ---------- Linking and undo ----------

    // opts.finalPass: also link a ticket number the cursor is still touching.
    // opts.auto: this came from "link as I type", so respect undone tickets.
    function linkify(editor, opts) {
      const finalPass = !!opts.finalPass;
      const sel = window.getSelection();
      const hasCaret = sel && sel.rangeCount > 0 && sel.isCollapsed && editor.contains(sel.anchorNode);
      if (!finalPass && !hasCaret) return [];

      let caretNode = hasCaret ? sel.anchorNode : null;
      let caretOffset = hasCaret ? sel.anchorOffset : 0;
      let caretMoved = false;
      const skip = opts.auto ? ignored.get(editor) : null;
      const items = [];

      for (const node of plainTextNodes(editor)) {
        const matches = Array.from(node.data.matchAll(PATTERN)).reverse();
        for (const m of matches) {
          const start = m.index;
          const end = start + m[0].length;
          if (skip && skip.has(m[1])) continue;

          // Still being typed or edited: leave it until the cursor moves on.
          if (!finalPass && node === caretNode && caretOffset >= start && caretOffset <= end) {
            continue;
          }

          const tail = node.splitText(end);
          const middle = node.splitText(start);

          const link = document.createElement('a');
          link.href = ticketUrl(m[1]);
          link.textContent = middle.data;
          middle.replaceWith(link);
          items.push({ link: link, number: m[1] });

          if (node === caretNode && caretOffset > start) {
            caretOffset = caretOffset >= end ? caretOffset - end : 0;
            caretNode = tail;
            caretMoved = true;
          }
        }
      }

      if (caretMoved) sel.collapse(caretNode, caretOffset);
      if (items.length) undoStack.push({ editor: editor, auto: !!opts.auto, items: items });
      return items;
    }

    function liveItems(batch) {
      return batch.items.filter(function (item) { return item.link.isConnected; });
    }

    // The most recent batch for this draft that still has links in it.
    function lastBatchFor(editor) {
      for (let i = undoStack.length - 1; i >= 0; i--) {
        if (undoStack[i].editor === editor && liveItems(undoStack[i]).length) return i;
      }
      return -1;
    }

    function undo(editor) {
      const index = lastBatchFor(editor);
      if (index < 0) return;
      const batch = undoStack.splice(index, 1)[0];
      for (const item of liveItems(batch)) {
        const parent = item.link.parentNode;
        item.link.replaceWith(document.createTextNode(item.link.textContent));
        parent.normalize();
        // Stop "link as I type" from putting an undone link straight back.
        if (!ignored.has(editor)) ignored.set(editor, new Set());
        ignored.get(editor).add(item.number);
      }
    }

    function linkAll(editor) {
      ignored.delete(editor);
      linkify(editor, { finalPass: true, auto: false });
    }

    // ---------- Panel contents ----------

    const list = el('div', { class: 'ls' });
    const linkAllButton = el('button', { class: 'b pri', type: 'button', 'data-act': 'link-all', text: 'Link all' });
    const undoButton = el('button', { class: 'b sec', type: 'button', 'data-act': 'undo', text: 'Undo' });
    const autoBox = el('input', { type: 'checkbox', 'data-act': 'auto' });
    autoBox.checked = autoLink;
    const autoRow = el('label', { class: 'auto' }, [autoBox, 'Link automatically as I type']);
    body.appendChild(list);
    body.appendChild(el('div', { class: 'acts' }, [linkAllButton, undoButton]));
    body.appendChild(autoRow);

    function render() {
      if (activeEditor && !activeEditor.isConnected) activeEditor = null;
      if (!activeEditor) { hidePanel(); return; }

      const found = findTickets(activeEditor);
      const canUndo = lastBatchFor(activeEditor) >= 0;
      if (!found.size && !canUndo) { hidePanel(); return; }

      list.textContent = '';
      let unlinkedTotal = 0;
      const numbers = Array.from(found.keys()).sort(function (a, b) { return a - b; });
      for (const number of numbers) {
        const counts = found.get(number);
        unlinkedTotal += counts.unlinked;

        const name = el('a', { href: ticketUrl(number), target: '_blank', rel: 'noopener',
          title: 'Open this ticket in Spiceworks', text: 'Ticket #' + number });

        let text;
        if (!counts.unlinked) text = 'linked';
        else if (!counts.linked) text = counts.unlinked > 1 ? 'not linked (' + counts.unlinked + ')' : 'not linked';
        else text = counts.linked + ' of ' + (counts.linked + counts.unlinked) + ' linked';

        list.appendChild(el('div', { class: 'row' }, [name, el('span', { class: counts.unlinked ? 'todo' : 'done', text: text })]));
      }
      if (!numbers.length) list.appendChild(el('div', { class: 'none', text: 'No ticket numbers found.' }));

      linkAllButton.textContent = unlinkedTotal ? 'Link all (' + unlinkedTotal + ')' : 'Link all';
      linkAllButton.disabled = !unlinkedTotal;
      undoButton.disabled = !canUndo;
      showPanel();
    }

    // Keep the cursor in the draft when the panel's buttons are clicked.
    body.addEventListener('mousedown', function (e) {
      if (e.target !== autoBox) e.preventDefault();
    });

    linkAllButton.addEventListener('click', function () {
      if (activeEditor) linkAll(activeEditor);
      render();
    });

    undoButton.addEventListener('click', function () {
      if (activeEditor) undo(activeEditor);
      render();
    });

    autoBox.addEventListener('change', function () {
      autoLink = autoBox.checked;
      state.auto = autoLink;
      save();
      if (autoLink && activeEditor) {
        ignored.delete(activeEditor);
        linkify(activeEditor, { finalPass: false, auto: true });
      }
      render();
    });

    // ---------- Watching the draft ----------

    let timer = null;
    function schedule() {
      clearTimeout(timer);
      timer = setTimeout(function () {
        if (autoLink && activeEditor) linkify(activeEditor, { finalPass: false, auto: true });
        render();
      }, 200);
    }

    document.addEventListener('input', function (e) {
      const editor = editorOf(e.target);
      if (!editor) return;
      activeEditor = editor;
      schedule();
    }, true);

    document.addEventListener('focusin', function (e) {
      const editor = editorOf(e.target);
      if (!editor) return;
      activeEditor = editor;
      schedule();
    }, true);

    document.addEventListener('focusout', function (e) {
      const editor = editorOf(e.target);
      if (!editor) return;
      if (autoLink) linkify(editor, { finalPass: true, auto: true });
      render();
    }, true);

    // Notices a draft that was sent or closed, and edits made without typing.
    setInterval(function () {
      if (activeEditor) render();
    }, 2000);
  }
})();
