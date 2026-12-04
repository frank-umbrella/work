// ==UserScript==
// @name         Ticket Linker - Spiceworks ticket links in Gmail
// @namespace    https://github.com/frank-umbrella/work
// @version      0.2.0
// @description  Lists the "Ticket #2112" mentions in a Gmail draft and turns them into links to those Spiceworks tickets, with Link all and Undo. The panel can be dragged, resized and collapsed.
// @author       Umbrella Automation
// @match        https://mail.google.com/*
// @run-at       document-idle
// @noframes
// @grant        none
// @homepageURL  https://frank-umbrella.github.io/work/ticketlink/
// @updateURL    https://frank-umbrella.github.io/work/ticketlink/ticketlink.user.js
// @downloadURL  https://frank-umbrella.github.io/work/ticketlink/ticketlink.user.js
// ==/UserScript==

(function () {
  'use strict';

  const VERSION = '0.2.0';

  // One copy per page.
  if (document.querySelector('ticketlink-panel')) return;

  // Spiceworks opens a ticket by its number whatever list the URL names
  // (checked with a closed ticket), so every link uses the "all" list.
  const TICKET_LIST = 'all';

  // Matches "Ticket #2112", "ticket #2112", "Ticket # 2112".
  const PATTERN = /\bTicket\s*#\s*(\d{1,7})\b/gi;

  // Recognises a link this script (or a person) already made to a ticket.
  const LINK_HREF = /on\.spiceworks\.com\/tickets\/[^?]*\?.*\bticket_number=(\d+)/;

  // Panel position, size, collapsed state and the auto-link switch.
  const STORE_KEY = 'ticketlink.panel';
  function load() {
    try { const v = JSON.parse(localStorage.getItem(STORE_KEY) || '{}'); return v && typeof v === 'object' ? v : {}; } catch (_) { return {}; }
  }
  const state = load();
  function save() { try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (_) {} }
  let autoLink = !!state.auto;

  let activeEditor = null;      // the draft body the panel is describing
  const undoStack = [];         // batches: { editor, auto, items: [{ link, number }] }
  const ignored = new WeakMap(); // editor -> Set of ticket numbers auto-link must leave alone

  function ticketUrl(number) {
    return 'https://on.spiceworks.com/tickets/' + TICKET_LIST +
      '/1?sort=updated_at-desc&ticket_number=' + number;
  }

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
    'button.b.pri{background:#0F6B62;border:1px solid #0F6B62;color:#FFFFFF}',
    'button.b.pri:hover{background:#0B5750;border-color:#0B5750}',
    'button.b.sec{background:#FFFFFF;border:1px solid #0F6B62;color:#0F6B62}',
    'button.b.sec:hover{background:#E8F3F1}',
    'button.b[disabled]{cursor:default;opacity:.5}',
    'button:focus-visible,a:focus-visible,input:focus-visible{outline:2px solid #1F9D8F;outline-offset:2px}',
    '.auto{display:flex;align-items:center;gap:8px;color:#4B5563;font-size:12.5px;cursor:pointer;flex:none}',
    '.auto input{margin:0;width:16px;height:16px;accent-color:#0F6B62}'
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
  // Keep Gmail's shortcut handlers from seeing clicks and keys in the panel.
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

  const title = el('div', { class: 't' }, ['Ticket Linker', el('span', { text: VERSION })]);
  const minBtn = el('button', { class: 'ic', type: 'button' }, [chevron()]);
  const head = el('div', { class: 'hd' }, [title, minBtn]);
  const list = el('div', { class: 'ls' });
  const linkAllButton = el('button', { class: 'b pri', type: 'button', 'data-act': 'link-all', text: 'Link all' });
  const undoButton = el('button', { class: 'b sec', type: 'button', 'data-act': 'undo', text: 'Undo' });
  const autoBox = el('input', { type: 'checkbox', 'data-act': 'auto' });
  autoBox.checked = autoLink;
  const autoRow = el('label', { class: 'auto' }, [autoBox, 'Link automatically as I type']);
  const body = el('div', { class: 'bd' }, [list, el('div', { class: 'acts' }, [linkAllButton, undoButton]), autoRow]);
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

  // Keep the whole panel on screen (it grows as more tickets are listed).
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
      // Bottom left, clear of Gmail's compose window on the right.
      x = 16;
      y = window.innerHeight - panel.offsetHeight - 16;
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
})();
