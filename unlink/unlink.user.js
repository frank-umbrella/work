// ==UserScript==
// @name         Unlink - plain-text links in Google Sheets
// @namespace    https://github.com/frank-umbrella/work
// @version      0.1.1
// @description  Removes every link on the current Google Sheets tab in one click, and adds a small Apps Script to a workbook so web addresses you type there stay plain text.
// @author       Umbrella Automation
// @match        https://docs.google.com/spreadsheets/d/*
// @match        https://script.google.com/*
// @run-at       document-idle
// @noframes
// @grant        none
// @homepageURL  https://frank-umbrella.github.io/work/unlink/
// @updateURL    https://frank-umbrella.github.io/work/unlink/unlink.user.js
// @downloadURL  https://frank-umbrella.github.io/work/unlink/unlink.user.js
// ==/UserScript==

/*
 * HOW THIS WORKS
 * --------------
 * One file, two pages. The script runs in the page itself (@grant none), so
 * it only uses what the page already offers.
 *
 * Sheets page (docs.google.com/spreadsheets):
 *   "Remove links on this sheet" drives Google's own menu, the same way a
 *   person would: click the select-all corner, right-click the selection, open
 *   each submenu from the bottom up until the item named "docs-delete-link"
 *   (Remove link) shows, click it, then put the old selection back through the
 *   Name box. The grid is a canvas, so there is no other way in.
 *   "Stop auto-linking in this workbook" opens Extensions > Apps Script and
 *   remembers, for about 3 minutes, that it did so for this spreadsheet.
 *
 * Apps Script editor (script.google.com), only for a project bound to a
 * spreadsheet: reads every file through window.monaco, then adds, updates or
 * removes the marked Unlink block and clicks Save. The editor tab asks the
 * Sheets tab that opened it (window.opener, postMessage) whether the Unlink
 * button opened it just now for the same spreadsheet. Only with that answer,
 * and only when the project has no onEdit of its own, does it add the block
 * and save without a further click. The Sheets tab answers yes once. The
 * page data of a bound project names its spreadsheet either as a
 * docs.google.com/spreadsheets/d/<id> address (an existing project) or as
 * projects/create?parent=<id> (a project Google has just created). The block is a simple
 * onEdit trigger, which needs no authorization. It hides the link only on
 * cells whose shown text looks like a web address, so a link added with
 * Ctrl+K on ordinary words keeps working. =HYPERLINK formulas are never
 * touched by setShowHyperlink.
 *
 * Google enforces Trusted Types on both pages: every node here is built with
 * createElement and textContent, never with HTML strings.
 */

(function () {
  'use strict';

  var VERSION = '0.1.1';
  var BLOCK_VERSION = '0.1.0'; // version written in the Apps Script block marker
  var STORE_KEY = 'unlink.panel';
  var INTENT_MS = 3 * 60 * 1000;
  var IS_SHEETS = location.hostname === 'docs.google.com' && /^\/spreadsheets\/d\//.test(location.pathname);
  var IS_SCRIPT = location.hostname === 'script.google.com';
  if (!IS_SHEETS && !IS_SCRIPT) return;
  // Only one copy acts on a page, even if the script is loaded twice.
  if (window.__unlinkUserscript) return;
  window.__unlinkUserscript = VERSION;

  // The Apps Script block. Line 2 is the onEdit wrapper; it is left out when
  // the workbook already has its own onEdit.
  var BLOCK = [
    '// >>> Unlink 0.1.0 (begin). Keeps typed web addresses as plain text. Added by the Unlink userscript; edit above or below this block, not inside it.',
    'function onEdit(e) { unlinkOnEdit_(e); }',
    'function unlinkOnEdit_(e) {',
    '  try {',
    '    if (!e || !e.range) return;',
    '    var range = e.range;',
    '    var values = range.getDisplayValues();',
    '    var rows = values.length, cols = rows ? values[0].length : 0;',
    '    var hits = [], formulas = null, hasFormula = false, r, c, i;',
    '    for (r = 0; r < rows; r++) {',
    '      for (c = 0; c < cols; c++) {',
    '        if (!unlinkLooksLikeAddress_(values[r][c])) continue;',
    '        if (formulas === null) {',
    '          formulas = range.getFormulas();',
    '          hasFormula = formulas.some(function (row) { return row.some(function (f) { return !!f; }); });',
    '        }',
    '        // Formula cells (such as =HYPERLINK) are left alone.',
    '        if (!formulas[r][c]) hits.push([r, c]);',
    '      }',
    '    }',
    '    if (!hits.length) return;',
    '    // 1. Whole-cell links: hide them.',
    '    if (!hasFormula && (hits.length === rows * cols || hits.length > 500)) {',
    '      range.setShowHyperlink(false);',
    '    } else if (hits.length === 1) {',
    '      range.getCell(hits[0][0] + 1, hits[0][1] + 1).setShowHyperlink(false);',
    '    } else {',
    '      var sheet = range.getSheet(), top = range.getRow(), left = range.getColumn();',
    '      for (var start = 0; start < hits.length; start += 500) {',
    '        var part = hits.slice(start, start + 500), list = [];',
    '        for (i = 0; i < part.length; i++) list.push(unlinkColumn_(left + part[i][1]) + (top + part[i][0]));',
    '        try {',
    '          sheet.getRangeList(list).setShowHyperlink(false);',
    '        } catch (listErr) {',
    '          console.log("Unlink: range list failed, going cell by cell: " + listErr);',
    '          for (i = 0; i < part.length; i++) range.getCell(part[i][0] + 1, part[i][1] + 1).setShowHyperlink(false);',
    '        }',
    '      }',
    '    }',
    '    // 2. A web address inside longer text becomes a link on just those words.',
    '    // Take the link off those words only; links on ordinary words stay.',
    '    if (hits.length <= 500) unlinkInsideText_(range, hits);',
    '  } catch (err) {',
    '    console.log("Unlink: " + err);',
    '  }',
    '}',
    'function unlinkInsideText_(range, hits) {',
    '  var rich = range.getRichTextValues();',
    '  for (var i = 0; i < hits.length; i++) {',
    '    var r = hits[i][0], c = hits[i][1], rt = rich[r] && rich[r][c];',
    '    if (!rt) continue;',
    '    var text = rt.getText(), runs = rt.getRuns(), builder = null;',
    '    for (var k = 0; k < runs.length; k++) {',
    '      var run = runs[k];',
    '      if (!run.getLinkUrl() || run.getText().length === text.length) continue;',
    '      if (!unlinkLooksLikeAddress_(run.getText())) continue;',
    '      if (!builder) builder = rt.copy();',
    '      builder.setLinkUrl(run.getStartIndex(), run.getEndIndex(), null);',
    '    }',
    '    if (builder) range.getCell(r + 1, c + 1).setRichTextValue(builder.build());',
    '  }',
    '}',
    'function unlinkLooksLikeAddress_(v) {',
    '  if (!v) return false;',
    '  var s = String(v).replace(/\\S+@\\S+/g, " ");',
    '  return /[a-z][a-z0-9+.\\-]*:\\/\\/\\S/i.test(s) ||',
    '    /(^|[^\\w.\\-])www\\.[a-z0-9\\-]/i.test(s) ||',
    '    /(^|[^\\w.\\-@])[a-z0-9\\-]+(\\.[a-z0-9\\-]+)*\\.[a-z]{2,}(?![\\w\\-])(?!\\.\\w)/i.test(s);',
    '}',
    'function unlinkColumn_(n) {',
    '  var s = "";',
    '  while (n > 0) { var m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = (n - m - 1) / 26; }',
    '  return s;',
    '}',
    '// <<< Unlink (end)'
  ];
  var HELPER_LINE = 'unlinkOnEdit_(e);';
  var BEGIN_RE = /^\/\/ >>> Unlink (\d+\.\d+\.\d+) \(begin\)/;
  var END_RE = /^\/\/ <<< Unlink \(end\)/;
  var WRAPPER_RE = /^function onEdit\(e\) \{ unlinkOnEdit_\(e\); \}\s*$/;

  function blockText(withWrapper) {
    return BLOCK.filter(function (line, i) { return withWrapper || i !== 1; }).join('\n');
  }

  // ---------------------------------------------------------------- storage
  function load() {
    try { var v = JSON.parse(localStorage.getItem(STORE_KEY) || '{}'); return v && typeof v === 'object' ? v : {}; } catch (_) { return {}; }
  }
  var state = load();
  function save() { try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (_) {} }

  // ------------------------------------------------------------------- util
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function visible(n) {
    if (!n || !n.getBoundingClientRect) return false;
    var r = n.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  function waitFor(fn, ms) {
    var until = Date.now() + ms;
    return new Promise(function (resolve) {
      (function tick() {
        var v = null;
        try { v = fn(); } catch (_) { v = null; }
        if (v) return resolve(v);
        if (Date.now() >= until) return resolve(null);
        setTimeout(tick, 80);
      })();
    });
  }
  // Synthetic mouse events at a point inside the node (or at opt.x/opt.y).
  function fire(node, types, opt) {
    opt = opt || {};
    var r = node.getBoundingClientRect();
    var x = opt.x != null ? opt.x : r.left + Math.min(10, r.width / 2);
    var y = opt.y != null ? opt.y : r.top + Math.min(8, r.height / 2);
    var button = opt.button || 0;
    types.forEach(function (t) {
      node.dispatchEvent(new MouseEvent(t, {
        bubbles: true, cancelable: true, view: window, clientX: x, clientY: y,
        button: button, buttons: t === 'mousedown' ? (button === 2 ? 2 : 1) : 0
      }));
    });
  }
  function key(target, k, code, keyCode) {
    ['keydown', 'keypress', 'keyup'].forEach(function (t) {
      target.dispatchEvent(new KeyboardEvent(t, { key: k, code: code, keyCode: keyCode, which: keyCode, bubbles: true, cancelable: true }));
    });
  }

  // DOM builder. props: class, text, on (map of listeners), anything else is
  // an attribute. Never takes HTML.
  function el(tag, props, kids) {
    var n = document.createElement(tag);
    if (props) Object.keys(props).forEach(function (k) {
      var v = props[k];
      if (v == null || v === false) return;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k === 'on') Object.keys(v).forEach(function (t) { n.addEventListener(t, v[t]); });
      else n.setAttribute(k, v === true ? '' : v);
    });
    (kids || []).forEach(function (c) { if (c) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return n;
  }
  function chevron() {
    var ns = 'http://www.w3.org/2000/svg';
    var s = document.createElementNS(ns, 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('aria-hidden', 'true');
    s.setAttribute('focusable', 'false');
    var p = document.createElementNS(ns, 'path');
    p.setAttribute('d', 'M6 15l6-6 6 6');
    p.setAttribute('fill', 'none');
    p.setAttribute('stroke', 'currentColor');
    p.setAttribute('stroke-width', '2.2');
    p.setAttribute('stroke-linecap', 'round');
    p.setAttribute('stroke-linejoin', 'round');
    s.appendChild(p);
    return s;
  }

  // -------------------------------------------------------------------- CSS
  // Colors (contrast-checked): text #1F2430 on #FFFFFF 15.5:1, muted #4B5563
  // 7.6:1, white on button #0F6B62 6.4:1, teal #1F9D8F used only for the
  // focus ring (3.35:1 against white, non-text).
  var CSS = [
    ':host{all:initial}',
    '*{box-sizing:border-box}',
    '.ul{position:absolute;inset:0;pointer-events:none;font-family:Roboto,"Segoe UI",Arial,sans-serif;font-size:13px;line-height:1.45;color:#1F2430}',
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
    '.bd{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;padding:12px;display:flex;flex-direction:column;gap:4px;overflow-wrap:anywhere}',
    '.act + .act{margin-top:10px}',
    'button.b{display:block;width:100%;min-height:44px;padding:8px 12px;border-radius:6px;font:inherit;font-weight:600;font-size:13px;line-height:1.3;cursor:pointer;text-align:center}',
    'button.b.pri{background:#0F6B62;border:1px solid #0F6B62;color:#FFFFFF}',
    'button.b.pri:hover{background:#0B5750;border-color:#0B5750}',
    'button.b.sec{background:#FFFFFF;border:1px solid #0F6B62;color:#0F6B62}',
    'button.b.sec:hover{background:#E8F3F1}',
    'button.b[disabled]{cursor:default;opacity:.7}',
    'button:focus-visible{outline:2px solid #1F9D8F;outline-offset:2px}',
    '.help{margin:4px 0 0;color:#4B5563;font-size:12px}',
    '.note{margin-top:12px;padding-top:10px;border-top:1px solid #DDE3E1;font-size:12.5px}',
    '.note:empty{display:none}',
    '.note p{margin:0 0 6px}',
    '.note ol{margin:0;padding-left:18px}',
    '.note li{margin:2px 0}',
    '.st{margin:0 0 8px;font-weight:600}',
    '.err{color:#B42318}',
    '.code{display:flex;gap:6px;align-items:center;margin-top:6px}',
    '.code code{flex:1;min-width:0;font-family:Consolas,"Roboto Mono",monospace;font-size:12.5px;background:#EEF2F1;color:#1F2430;border-radius:4px;padding:6px 8px;user-select:all;overflow-wrap:anywhere}',
    '.code button.b{width:auto;flex:none;min-height:36px;padding:6px 12px}',
    '.toast{position:fixed;left:50%;top:16px;transform:translateX(-50%);max-width:min(480px,calc(100vw - 32px));background:#1F2430;color:#FFFFFF;',
    '  padding:9px 14px;border-radius:8px;font-size:13px;box-shadow:0 8px 24px rgba(0,0,0,.25);opacity:0;transition:opacity .2s;pointer-events:none;text-align:center}',
    '.toast.on{opacity:1}'
  ].join('\n');

  // ------------------------------------------------------------------ mount
  var host = document.createElement('unlink-panel');
  host.setAttribute('data-unlink-version', VERSION);
  var shadow = host.attachShadow({ mode: 'open' });
  var styled = false;
  try {
    var sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    shadow.adoptedStyleSheets = [sheet];
    styled = true;
  } catch (_) {}
  if (!styled) shadow.appendChild(el('style', { text: CSS }));
  // The host covers the viewport but lets every click through; only the
  // panel takes pointer events. Inline !important beats the UA popover style,
  // which would otherwise center the host.
  var HOST_STYLE = { position: 'fixed', inset: '0', width: '100vw', height: '100vh', margin: '0', padding: '0', border: '0',
    background: 'transparent', overflow: 'visible', 'pointer-events': 'none', 'z-index': '2147483647' };
  Object.keys(HOST_STYLE).forEach(function (p) { host.style.setProperty(p, HOST_STYLE[p], 'important'); });

  var root = el('div', { class: 'ul' });
  shadow.appendChild(root);
  // Keep Sheets' and the editor's shortcut handlers from seeing our input.
  ['keydown', 'keyup', 'keypress', 'input', 'paste', 'copy', 'cut', 'mousedown', 'pointerdown', 'click', 'dblclick', 'contextmenu', 'wheel']
    .forEach(function (t) { root.addEventListener(t, function (e) { e.stopPropagation(); }, t === 'wheel' ? { passive: true } : false); });

  var popoverMode = false;
  function mount() {
    var parent = document.documentElement;
    if (host.parentElement !== parent) { try { parent.appendChild(host); } catch (_) {} }
    if (!popoverMode && typeof host.showPopover === 'function' && !host.hasAttribute('popover')) {
      try { host.setAttribute('popover', 'manual'); host.showPopover(); popoverMode = true; }
      catch (_) { popoverMode = false; try { host.removeAttribute('popover'); } catch (__) {} }
    } else if (popoverMode && host.isConnected && !host.matches(':popover-open')) {
      try { host.showPopover(); } catch (_) {}
    }
  }
  document.addEventListener('fullscreenchange', function () {
    if (popoverMode) { try { host.hidePopover(); } catch (_) {} }
    mount();
  });

  // ------------------------------------------------------------------ toast
  var toastEl = el('div', { class: 'toast', role: 'status', 'aria-live': 'polite' });
  root.appendChild(toastEl);
  var toastTimer;
  function toast(text) {
    toastEl.textContent = text;
    toastEl.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove('on'); }, 5000);
  }

  // ------------------------------------------------------------------ panel
  var title = el('div', { class: 't' }, ['Unlink', el('span', { text: VERSION })]);
  var minBtn = el('button', { class: 'ic', type: 'button' }, [chevron()]);
  var head = el('div', { class: 'hd' }, [title, minBtn]);
  var body = el('div', { class: 'bd' });
  var panel = el('div', { class: 'p', role: 'region', 'aria-label': 'Unlink' }, [head, body]);
  root.appendChild(panel);

  function setCollapsed(on) {
    panel.classList.toggle('min', on);
    if (on) panel.style.height = '';
    else if (state.h) panel.style.height = state.h + 'px';
    minBtn.setAttribute('aria-expanded', on ? 'false' : 'true');
    minBtn.setAttribute('aria-label', on ? 'Expand the Unlink panel' : 'Collapse the Unlink panel');
    minBtn.title = on ? 'Expand' : 'Collapse';
    clampIntoView();
  }
  minBtn.addEventListener('click', function () {
    state.collapsed = !panel.classList.contains('min');
    setCollapsed(state.collapsed);
    save();
  });

  // Keep the whole panel on screen (it grows when a note appears).
  function clampIntoView() {
    var w = panel.offsetWidth || 272, h = panel.offsetHeight || 44;
    var x = Math.max(0, Math.min(panel.offsetLeft, window.innerWidth - w));
    var y = Math.max(0, Math.min(panel.offsetTop, window.innerHeight - Math.min(h, window.innerHeight)));
    panel.style.left = x + 'px';
    panel.style.top = y + 'px';
  }
  function placeInitially() {
    if (state.w) panel.style.width = Math.max(220, state.w) + 'px';
    setCollapsed(!!state.collapsed);
    var x = state.x, y = state.y;
    if (x == null || y == null) {
      // Bottom right, clear of the side-panel icons and the sheet tab bar.
      x = window.innerWidth - panel.offsetWidth - 72;
      y = window.innerHeight - panel.offsetHeight - 64;
    }
    panel.style.left = x + 'px';
    panel.style.top = y + 'px';
    clampIntoView();
  }
  window.addEventListener('resize', clampIntoView);

  // Drag by the header (not by its button).
  head.addEventListener('pointerdown', function (e) {
    if (e.button !== 0 || e.target.closest('button')) return;
    var sx = e.clientX, sy = e.clientY, ox = panel.offsetLeft, oy = panel.offsetTop, moved = false;
    head.setPointerCapture(e.pointerId);
    function mv(ev) {
      var nx = Math.max(0, Math.min(ox + ev.clientX - sx, window.innerWidth - panel.offsetWidth));
      var ny = Math.max(0, Math.min(oy + ev.clientY - sy, window.innerHeight - head.offsetHeight));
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
  var sizeTimer;
  function rememberSize() {
    if (panel.classList.contains('min') || !panel.isConnected) return;
    var w = Math.round(panel.offsetWidth), h = Math.round(panel.offsetHeight);
    if (w < 100 || h < 60) return;
    var changed = false;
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
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

  // =================================================================== SHEETS
  if (IS_SHEETS) {
    var btnRemove = el('button', { class: 'b pri', type: 'button', title: 'Selects the whole sheet tab and runs Google\'s own Remove link on it' }, ['Remove links on this sheet']);
    var btnStop = el('button', { class: 'b sec', type: 'button', title: 'Opens Extensions > Apps Script for this workbook' }, ['Stop auto-linking in this workbook']);
    var sheetNote = el('div', { class: 'note', 'aria-live': 'polite' });
    body.appendChild(el('div', { class: 'act' }, [btnRemove, el('p', { class: 'help', text: 'Also turns =HYPERLINK formulas into plain text. Ctrl+Z undoes it.' })]));
    body.appendChild(el('div', { class: 'act' }, [btnStop, el('p', { class: 'help', text: 'Adds a small script to this workbook so web addresses you type stay plain text.' })]));
    body.appendChild(sheetNote);

    var MANUAL_STEPS = [
      'Click the gray box above row 1, left of column A, to select the whole sheet.',
      'Right-click inside the selection.',
      'Choose View more cell actions, then Remove link.'
    ];
    function showManual(reason) {
      clear(sheetNote);
      sheetNote.appendChild(el('p', { class: 'err', text: reason + ' Nothing was changed.' }));
      sheetNote.appendChild(el('p', { text: 'To do it by hand:' }));
      sheetNote.appendChild(el('ol', null, MANUAL_STEPS.map(function (s) { return el('li', { text: s }); })));
    }
    function showNextStep() {
      clear(sheetNote);
      sheetNote.appendChild(el('p', { text: 'The Apps Script tab adds the script and saves it for you. When it says Saved, close that tab.' }));
      sheetNote.appendChild(el('p', { text: 'If no tab opened: Extensions > Apps Script, then use the Unlink panel there.' }));
    }

    // The editor tab this page opens asks, through postMessage, whether the
    // Unlink button opened it. The answer is yes once, within INTENT_MS, and
    // only for this spreadsheet.
    var thisSheetId = (location.pathname.match(/^\/spreadsheets\/d\/([A-Za-z0-9_-]+)/) || [])[1] || '';
    var intent = null;
    window.addEventListener('message', function (ev) {
      if (ev.origin !== 'https://script.google.com' || !ev.source || !ev.data || ev.data.unlink !== 'ask-intent') return;
      var yes = !!(intent && !intent.used && Date.now() - intent.at < INTENT_MS && ev.data.sheetId === thisSheetId);
      if (yes) intent.used = true;
      try { ev.source.postMessage({ unlink: 'intent', sheetId: thisSheetId, yes: yes }, 'https://script.google.com'); } catch (_) {}
    });

    var nameBox = function () { return document.getElementById('t-name-box'); };
    function openMenus() {
      return Array.prototype.filter.call(document.querySelectorAll('.goog-menu'), visible);
    }
    async function closeMenus() {
      for (var i = 0; i < 4 && openMenus().length; i++) {
        var t = document.activeElement && document.activeElement !== document.body ? document.activeElement : document;
        key(t, 'Escape', 'Escape', 27);
        if (t !== document) key(document, 'Escape', 'Escape', 27);
        await sleep(150);
      }
      return openMenus().length === 0;
    }
    async function goTo(ref) {
      var nb = nameBox();
      if (!nb || !ref) return false;
      nb.focus();
      nb.value = ref;
      key(nb, 'Enter', 'Enter', 13);
      await sleep(250);
      return true;
    }
    function isWholeSheet(v) { return /^(1:\d+|A:[A-Z]+)$/.test(v || ''); }
    // A menu item's caption without the keyboard hint, e.g. "Apps Script" not "Apps Script(E)".
    function menuLabel(item) {
      var label = item.querySelector('.goog-menuitem-label');
      if (!label) return '';
      return Array.prototype.filter.call(label.childNodes, function (n) {
        return n.nodeType === 3 || (n.nodeType === 1 && !/mnemonic/.test(n.className));
      }).map(function (n) { return n.textContent; }).join('').trim();
    }

    async function removeLinks() {
      var nb = nameBox();
      var grid = document.getElementById('waffle-grid-container');
      if (!nb || !visible(grid)) { showManual('Could not find the sheet grid.'); toast('Nothing was changed. The steps to do it by hand are in the Unlink panel.'); return; }
      var before = nb.value;
      var opened = false, ok = false, reason = '';
      try {
        // 1. Select everything with the corner box above row 1.
        var g = grid.getBoundingClientRect();
        var cx = g.left + 10, cy = g.top + 8;
        var corner = document.elementFromPoint(cx, cy);
        if (!corner || !grid.contains(corner)) { reason = 'Could not find the select-all corner.'; throw 0; }
        fire(corner, ['mouseover', 'mousedown', 'mouseup', 'click'], { x: cx, y: cy });
        if (!await waitFor(function () { return isWholeSheet(nb.value); }, 1500)) { reason = 'Could not select the whole sheet.'; throw 0; }

        // 2. Right-click inside the selection.
        var sel = Array.prototype.filter.call(grid.querySelectorAll('.selection'), visible)[0];
        if (!sel) { reason = 'Could not find the selection.'; throw 0; }
        var s = sel.getBoundingClientRect();
        var px = Math.max(s.left, g.left) + 60, py = Math.max(s.top, g.top) + 40;
        opened = true;
        fire(sel, ['mousedown', 'mouseup', 'contextmenu'], { x: px, y: py, button: 2 });
        var ctx = await waitFor(function () {
          return openMenus().filter(function (m) { return visible(m.querySelector('[name="docs-insert-link-dialog"]')); })[0];
        }, 1500);
        if (!ctx) { reason = 'The right-click menu did not open.'; throw 0; }

        // 3. Open submenus from the bottom up until Remove link shows.
        var findItem = function () {
          return Array.prototype.filter.call(document.querySelectorAll('[name="docs-delete-link"]'), visible)[0];
        };
        var subs = Array.prototype.filter.call(ctx.children, function (c) {
          return c.classList.contains('goog-menuitem') && c.classList.contains('goog-submenu') && visible(c) && c.getAttribute('aria-disabled') !== 'true';
        }).reverse();
        var item = null;
        for (var i = 0; i < subs.length && !item; i++) {
          fire(subs[i], ['mouseover', 'mousedown', 'mouseup']);
          item = await waitFor(findItem, 700);
        }
        if (!item) { reason = 'Could not find Remove link in the menu.'; throw 0; }
        if (item.getAttribute('aria-disabled') === 'true' || item.classList.contains('goog-menuitem-disabled')) { reason = 'Remove link is not available here.'; throw 0; }

        // 4. Click it.
        fire(item, ['mouseover', 'mousedown', 'mouseup', 'click']);
        ok = true;
        await sleep(300);
      } catch (e) {
        if (e !== 0) reason = reason || 'Something went wrong.';
      }
      if (opened) await closeMenus();
      if (before && nb.value !== before) await goTo(before);
      if (ok) {
        clear(sheetNote);
        toast('Links removed on this sheet. Ctrl+Z undoes it.');
      } else {
        showManual(reason || 'Something went wrong.');
        toast('Nothing was changed. The steps to do it by hand are in the Unlink panel.');
      }
    }

    async function openAppsScript() {
      showNextStep();
      var menu = document.getElementById('docs-extensions-menu');
      if (!visible(menu)) { toast('Could not open the Extensions menu. Use Extensions > Apps Script.'); return; }
      fire(menu, ['mousedown', 'mouseup']);
      var item = await waitFor(function () {
        var hits = [];
        openMenus().forEach(function (m) {
          Array.prototype.forEach.call(m.querySelectorAll('.goog-menuitem'), function (it) {
            if (menuLabel(it) === 'Apps Script' && visible(it)) hits.push(it);
          });
        });
        return hits.length === 1 ? hits[0] : null;
      }, 1500);
      if (!item || item.getAttribute('aria-disabled') === 'true') {
        await closeMenus();
        toast('Could not find Apps Script in the menu. Use Extensions > Apps Script.');
        return;
      }
      intent = { at: Date.now(), used: false };
      fire(item, ['mouseover', 'mousedown', 'mouseup', 'click']);
    }

    function runBusy(btn, label, fn) {
      return async function () {
        if (btn.disabled) return;
        var old = btn.textContent;
        btnRemove.disabled = true; btnStop.disabled = true;
        btn.textContent = label;
        btn.setAttribute('aria-busy', 'true');
        panel.classList.add('busy');
        try { await fn(); } finally {
          panel.classList.remove('busy');
          btn.textContent = old;
          btn.removeAttribute('aria-busy');
          btnRemove.disabled = false; btnStop.disabled = false;
        }
      };
    }
    btnRemove.addEventListener('click', runBusy(btnRemove, 'Removing links...', removeLinks));
    btnStop.addEventListener('click', runBusy(btnStop, 'Opening Apps Script...', openAppsScript));

    mount();
    placeInitially();
    setInterval(mount, 2000);
    return;
  }

  // ============================================================ APPS SCRIPT
  hidePanel();
  var edStatus = el('p', { class: 'st' });
  var edHelp = el('p', { class: 'help' });
  var edActions = el('div', { class: 'act' });
  var edNote = el('div', { class: 'note', 'aria-live': 'polite' });
  body.appendChild(edStatus);
  body.appendChild(edHelp);
  body.appendChild(edActions);
  body.appendChild(edNote);

  var busy = false;
  var current = { path: '', since: 0, sheetId: null, sig: '', intent: '' };

  function onEditorPage() { return /\/projects\/[^/]+\/edit/.test(location.pathname); }
  function monacoReady() {
    try { return !!(window.monaco && monaco.editor && monaco.editor.getModels().length); } catch (_) { return false; }
  }
  // The spreadsheet this project is bound to, read from the page's inline
  // data, or '' when the page names none. An existing project carries
  // docs.google.com/spreadsheets/d/<id>; a project Google has just created
  // only carries projects/create?parent=<id> (the address it came through).
  function boundSheetId() {
    var res = [
      /docs\.google\.com(?:\\?\/)+spreadsheets(?:\\?\/)+d(?:\\?\/)+([A-Za-z0-9_-]{20,})/,
      /projects(?:\\?\/|%2F)create(?:\?|%3F|\x5cu003f)parent(?:=|%3D|\x5cu003d)([A-Za-z0-9_-]{20,})/i
    ];
    try {
      var texts = Array.prototype.filter.call(document.scripts, function (s) { return !s.src; })
        .map(function (s) { return s.textContent; });
      for (var r = 0; r < res.length; r++) {
        for (var i = 0; i < texts.length; i++) {
          var m = texts[i].match(res[r]);
          if (m) return m[1];
        }
      }
    } catch (_) {}
    return '';
  }
  // Ask the Sheets tab that opened this one whether the Unlink button did it,
  // for this spreadsheet. Resolves true or false within 2 seconds.
  function askIntent(sheetId) {
    return new Promise(function (resolve) {
      var opener = null;
      try { opener = window.opener; } catch (_) {}
      if (!opener || !sheetId) return resolve(false);
      var done = false;
      function finish(v) { if (done) return; done = true; window.removeEventListener('message', onMsg); resolve(v); }
      function onMsg(ev) {
        if (ev.origin !== 'https://docs.google.com' || ev.source !== opener || !ev.data || ev.data.unlink !== 'intent') return;
        finish(ev.data.yes === true && ev.data.sheetId === sheetId);
      }
      window.addEventListener('message', onMsg);
      try { opener.postMessage({ unlink: 'ask-intent', sheetId: sheetId }, 'https://docs.google.com'); } catch (_) { finish(false); }
      setTimeout(function () { finish(false); }, 2000);
    });
  }
  function codeModels() {
    return monaco.editor.getModels().filter(function (m) {
      return !m.isDisposed() && m.getLanguageId() === 'javascript';
    });
  }
  function findBlock(model) {
    var lines = model.getLinesContent();
    for (var i = 0; i < lines.length; i++) {
      var m = lines[i].match(BEGIN_RE);
      if (!m) continue;
      for (var j = i + 1; j < lines.length; j++) {
        if (END_RE.test(lines[j])) {
          var wrapper = false;
          for (var k = i + 1; k < j; k++) if (WRAPPER_RE.test(lines[k])) wrapper = true;
          return { model: model, start: i + 1, end: j + 1, version: m[1], wrapper: wrapper };
        }
      }
    }
    return null;
  }
  function withoutBlock(model, b) {
    var lines = model.getLinesContent();
    if (!b) return lines.join('\n');
    return lines.slice(0, b.start - 1).concat(lines.slice(b.end)).join('\n');
  }
  function analyze() {
    var models = codeModels();
    var info = { models: models, block: null, theirOnEdit: false, callsHelper: false, defaultOnly: false };
    models.forEach(function (m) {
      var b = findBlock(m);
      if (b && !info.block) info.block = b;
      var rest = withoutBlock(m, b && b.model === m ? b : null);
      if (/\bfunction\s+onEdit\s*\(/.test(rest) || /\bonEdit\s*=/.test(rest) || /\b(var|let|const)\s+onEdit\b/.test(rest)) info.theirOnEdit = true;
      if (/\bunlinkOnEdit_\s*\(/.test(rest)) info.callsHelper = true;
    });
    info.defaultOnly = monaco.editor.getModels().length === 1 && models.length === 1 &&
      /^\s*function\s+myFunction\s*\(\s*\)\s*\{\s*\}\s*$/.test(models[0].getValue());
    if (info.block) info.state = info.block.version === BLOCK_VERSION ? 'installed' : 'outdated';
    else if (info.theirOnEdit) info.state = 'theirs';
    else info.state = 'none';
    return info;
  }
  function signature() {
    return location.pathname + '|' + monaco.editor.getModels().map(function (m) { return m.id + ':' + m.getVersionId(); }).join(',');
  }

  function applyEdit(model, range, text) {
    var op = { range: range, text: text, forceMoveMarkers: true };
    var ed = monaco.editor.getEditors().filter(function (e) { return e.getModel() === model; })[0];
    if (ed) { ed.pushUndoStop(); ed.executeEdits('unlink', [op]); ed.pushUndoStop(); }
    else model.pushEditOperations([], [op], function () { return null; });
  }
  function blockRange(b) {
    var m = b.model;
    return new monaco.Range(b.start, 1, b.end, m.getLineMaxColumn(b.end));
  }
  function removalRange(b) {
    var m = b.model, count = m.getLineCount();
    if (b.end < count) return new monaco.Range(b.start, 1, b.end + 1, 1);
    if (b.start > 1) return new monaco.Range(b.start - 1, m.getLineMaxColumn(b.start - 1), b.end, m.getLineMaxColumn(b.end));
    return m.getFullModelRange();
  }

  function unsavedFiles() {
    var list = document.querySelector('[role="listbox"][aria-label="Project files"]');
    if (!list) return null;
    return Array.prototype.filter.call(list.querySelectorAll('[role="option"]'), function (o) {
      return / unsaved$/.test(o.getAttribute('aria-label') || '');
    }).length;
  }
  function saveButton() { return document.querySelector('button[aria-label="Save project to Drive"]'); }
  async function saveProject() {
    await sleep(400);
    for (var attempt = 0; attempt < 3; attempt++) {
      var btn = saveButton();
      if (!btn) return false;
      if (!btn.disabled && btn.getAttribute('aria-disabled') !== 'true') btn.click();
      var done = await waitFor(function () {
        var b = saveButton(), n = unsavedFiles();
        return b && b.disabled && (n === null || n === 0);
      }, 3300);
      if (done) return true;
    }
    return false;
  }

  function helperLineUi() {
    var code = el('code', { text: HELPER_LINE });
    var copy = el('button', { class: 'b sec', type: 'button', title: 'Copy the line to the clipboard' }, ['Copy']);
    copy.addEventListener('click', function () {
      var p = navigator.clipboard && navigator.clipboard.writeText ? navigator.clipboard.writeText(HELPER_LINE) : Promise.reject();
      p.then(function () { toast('Copied. Paste it inside your onEdit, then save.'); },
        function () { toast('Copy did not work. Select the line and press Ctrl+C.'); });
    });
    return el('div', null, [
      el('p', { text: 'This workbook already has its own onEdit. Add this line inside it:' }),
      el('div', { class: 'code' }, [code, copy])
    ]);
  }

  function render(info, notice) {
    clear(edActions);
    clear(edNote);
    var primary = null, secondary = null;
    if (info.state === 'installed') {
      edStatus.textContent = 'Installed in this workbook.';
      edHelp.textContent = 'Web addresses typed in this workbook stay plain text. Links you add with Ctrl+K on ordinary words, and =HYPERLINK formulas, keep working.';
      secondary = el('button', { class: 'b sec', type: 'button', title: 'Deletes the marked Unlink block from this project and saves' }, ['Remove from this workbook']);
    } else if (info.state === 'outdated') {
      edStatus.textContent = 'Unlink ' + info.block.version + ' is in this workbook. This is ' + BLOCK_VERSION + '.';
      edHelp.textContent = 'Update replaces only the marked Unlink block.';
      primary = el('button', { class: 'b pri', type: 'button' }, ['Update']);
      secondary = el('button', { class: 'b sec', type: 'button', title: 'Deletes the marked Unlink block from this project and saves' }, ['Remove from this workbook']);
    } else if (info.state === 'theirs') {
      edStatus.textContent = 'This workbook already has its own onEdit.';
      edHelp.textContent = 'Unlink adds its helper at the end of the first file and leaves your code alone. Then you add one line inside your onEdit.';
      primary = el('button', { class: 'b pri', type: 'button' }, ['Add to this workbook']);
    } else {
      edStatus.textContent = 'Not in this workbook yet.';
      edHelp.textContent = 'Adds a short script so web addresses you type stay plain text. Links you add with Ctrl+K on ordinary words, and =HYPERLINK formulas, keep working.';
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
    var needsLine = info.block && !info.block.wrapper && !info.callsHelper;
    if (needsLine) edNote.appendChild(helperLineUi());
  }

  // btn is the clicked button, or null when the Unlink button on the Sheets
  // tab asked for this (see tick).
  async function run(btn, action) {
    if (busy) return;
    busy = true;
    var buttons = edActions.querySelectorAll('button');
    Array.prototype.forEach.call(buttons, function (b) { b.disabled = true; });
    var oldLabel = btn ? btn.textContent : '';
    if (btn) { btn.textContent = 'Saving...'; btn.setAttribute('aria-busy', 'true'); }
    var notice = [];
    try {
      var info = analyze();
      var hadOwnCall = info.callsHelper;
      if (action === 'add') {
        if (info.block) throw new Error('already');
        var withWrapper = !info.theirOnEdit;
        var target = info.models[0];
        if (!target) throw new Error('nofile');
        if (info.defaultOnly) {
          applyEdit(target, target.getFullModelRange(), blockText(true) + '\n');
        } else {
          var text = target.getValue();
          var end = target.getFullModelRange();
          var prefix = text === '' ? '' : (/\n$/.test(text) ? '\n' : '\n\n');
          applyEdit(target, new monaco.Range(end.endLineNumber, end.endColumn, end.endLineNumber, end.endColumn), prefix + blockText(withWrapper) + '\n');
        }
      } else if (action === 'update') {
        if (!info.block) throw new Error('missing');
        applyEdit(info.block.model, blockRange(info.block), blockText(info.block.wrapper));
      } else if (action === 'remove') {
        if (!info.block) throw new Error('missing');
        applyEdit(info.block.model, removalRange(info.block), '');
      }
      var saved = await saveProject();
      if (saved) {
        if (action === 'remove') {
          notice.push(el('p', { text: 'Removed and saved. Web addresses you type will turn into links again.' }));
          if (hadOwnCall) notice.push(el('p', { class: 'err', text: 'Also delete the line ' + HELPER_LINE + ' from your own onEdit, or it will stop with an error.' }));
          toast('Unlink removed from this workbook.');
        } else {
          notice.push(el('p', { text: 'Saved. You can close this tab. New web addresses in this workbook will stay plain text.' }));
          toast('Saved. New web addresses will stay plain text.');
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
  // only when the Sheets tab confirmed the Unlink button opened this tab and
  // the project has no onEdit of its own. Otherwise point at the panel.
  function firstShow(fromButton) {
    var info = analyze();
    current.sig = signature();
    render(info);
    showPanel();
    if (fromButton) setCollapsed(false);
    if (fromButton && info.state === 'none') { run(null, 'add'); return; }
    toast('The Unlink panel on this page has the next step.');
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
      var key = 'unlink.asked:' + location.pathname, asked = false;
      try { asked = sessionStorage.getItem(key) === '1'; sessionStorage.setItem(key, '1'); } catch (_) {}
      (asked ? Promise.resolve(false) : askIntent(current.sheetId)).then(function (yes) {
        current.intent = yes ? 'yes' : 'no';
        firstShow(yes);
      });
      return;
    }
    if (current.intent === 'asking') return;
    var sig = signature();
    if (sig !== current.sig) {
      current.sig = sig;
      render(analyze());
    }
    showPanel();
  }
  setInterval(tick, 1500);
  tick();
})();
