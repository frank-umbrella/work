// ==UserScript==
// @name         Ticket Linker - Spiceworks ticket links in Gmail
// @namespace    https://github.com/frank-umbrella/work
// @version      0.1.0
// @description  Lists the "Ticket #2112" mentions in a Gmail draft and turns them into links to those Spiceworks tickets, with Link all and Undo.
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

  // Spiceworks opens a ticket by its number whatever list the URL names
  // (checked with a closed ticket), so every link uses the "all" list.
  const TICKET_LIST = 'all';

  // Matches "Ticket #2112", "ticket #2112", "Ticket # 2112".
  const PATTERN = /\bTicket\s*#\s*(\d{1,7})\b/gi;

  // Recognises a link this script (or a person) already made to a ticket.
  const LINK_HREF = /on\.spiceworks\.com\/tickets\/[^?]*\?.*\bticket_number=(\d+)/;

  const AUTO_KEY = 'swTicketLinker.auto';
  let autoLink = false;
  try { autoLink = localStorage.getItem(AUTO_KEY) === '1'; } catch (err) { /* storage blocked */ }

  let activeEditor = null;      // the draft body the panel is describing
  const undoStack = [];         // batches: { editor, auto, items: [{ link, number }] }
  const ignored = new WeakMap(); // editor -> Set of ticket numbers auto-link must leave alone

  function ticketUrl(number) {
    return 'https://on.spiceworks.com/tickets/' + TICKET_LIST +
      '/1?sort=updated_at-desc&ticket_number=' + number;
  }

  function editorOf(node) {
    const el = node && (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement);
    return el ? el.closest('[contenteditable="true"]') : null;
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

  function make(tag, css, text) {
    const el = document.createElement(tag);
    if (css) el.style.cssText = css;
    if (text != null) el.textContent = text;
    return el;
  }

  const BUTTON_CSS = 'font:inherit;padding:5px 10px;border-radius:4px;border:1px solid #c4c7c5;' +
    'background:#fff;color:#1f1f1f;cursor:pointer;';

  const panel = make('div',
    'position:fixed;left:16px;bottom:16px;z-index:2147483000;width:250px;display:none;' +
    'background:#fff;color:#1f1f1f;border:1px solid #c4c7c5;border-radius:8px;' +
    'box-shadow:0 2px 10px rgba(0,0,0,.25);font:13px/1.4 Arial,sans-serif;');
  panel.setAttribute('data-sw-ticket-linker', 'panel');

  const header = make('div',
    'padding:8px 12px;font-weight:bold;border-bottom:1px solid #e0e0e0;', 'Spiceworks tickets in this draft');
  const list = make('div', 'padding:6px 12px;max-height:180px;overflow:auto;');
  const actions = make('div', 'padding:6px 12px;display:flex;gap:8px;');
  const linkAllButton = make('button', BUTTON_CSS + 'background:#0b57d0;border-color:#0b57d0;color:#fff;', 'Link all');
  const undoButton = make('button', BUTTON_CSS, 'Undo');
  linkAllButton.type = 'button';
  undoButton.type = 'button';
  linkAllButton.setAttribute('data-sw-ticket-linker', 'link-all');
  undoButton.setAttribute('data-sw-ticket-linker', 'undo');
  actions.append(linkAllButton, undoButton);

  const autoRow = make('label',
    'display:flex;align-items:center;gap:6px;padding:6px 12px 10px;color:#444746;cursor:pointer;');
  const autoBox = make('input');
  autoBox.type = 'checkbox';
  autoBox.checked = autoLink;
  autoBox.setAttribute('data-sw-ticket-linker', 'auto');
  autoRow.append(autoBox, document.createTextNode('Link automatically as I type'));

  panel.append(header, list, actions, autoRow);

  function setEnabled(button, enabled) {
    button.disabled = !enabled;
    button.style.opacity = enabled ? '1' : '.45';
    button.style.cursor = enabled ? 'pointer' : 'default';
  }

  function render() {
    if (activeEditor && !activeEditor.isConnected) activeEditor = null;
    if (!activeEditor) { panel.style.display = 'none'; return; }

    const found = findTickets(activeEditor);
    const canUndo = lastBatchFor(activeEditor) >= 0;
    if (!found.size && !canUndo) { panel.style.display = 'none'; return; }

    list.textContent = '';
    let unlinkedTotal = 0;
    const numbers = Array.from(found.keys()).sort(function (a, b) { return a - b; });
    for (const number of numbers) {
      const counts = found.get(number);
      unlinkedTotal += counts.unlinked;

      const row = make('div', 'display:flex;justify-content:space-between;gap:8px;padding:2px 0;');
      const name = make('a', 'color:#0b57d0;text-decoration:none;', 'Ticket #' + number);
      name.href = ticketUrl(number);
      name.target = '_blank';
      name.rel = 'noopener';
      name.title = 'Open this ticket in Spiceworks';

      let state;
      if (!counts.unlinked) state = 'linked';
      else if (!counts.linked) state = counts.unlinked > 1 ? 'not linked (' + counts.unlinked + ')' : 'not linked';
      else state = counts.linked + ' of ' + (counts.linked + counts.unlinked) + ' linked';
      const status = make('span', 'color:' + (counts.unlinked ? '#b3261e' : '#146c2e') + ';', state);

      row.append(name, status);
      list.append(row);
    }
    if (!numbers.length) list.append(make('div', 'color:#444746;', 'No ticket numbers found.'));

    linkAllButton.textContent = unlinkedTotal ? 'Link all (' + unlinkedTotal + ')' : 'Link all';
    setEnabled(linkAllButton, unlinkedTotal > 0);
    setEnabled(undoButton, canUndo);
    panel.style.display = 'block';
  }

  // Keep the cursor in the draft when the panel is clicked.
  panel.addEventListener('mousedown', function (e) {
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
    try { localStorage.setItem(AUTO_KEY, autoLink ? '1' : '0'); } catch (err) { /* storage blocked */ }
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

  document.body.appendChild(panel);
})();
