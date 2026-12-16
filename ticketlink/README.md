# Ticket Linker - Spiceworks ticket links in Gmail and Google Sheets

A Tampermonkey userscript that adds a small panel to Gmail and Google Sheets.
The panel lists the ticket numbers mentioned in the draft you are writing, or
on the Sheets tab you are looking at ("Ticket #2112"), and turns them into
links to those tickets in Spiceworks Cloud Help Desk when you click Link all.
In Gmail it also has Undo and an optional link-as-you-type switch. In Sheets
there is also "Link whole cells (no setup)" for workbooks without the
Ticket Linker script. The panel can be dragged by its header, resized and
collapsed, and it remembers where it was left.

Current version: 0.4.0.

Live: https://frank-umbrella.github.io/work/ticketlink/ (bench tile under Userscripts, noindex)
Install: https://frank-umbrella.github.io/work/ticketlink/ticketlink.user.js

## Files

- `ticketlink.user.js` - the userscript. Single file, no dependencies.
- `index.html` - install page.
- `favicon.svg`

## How it works in Gmail

- It watches the Gmail message body you last clicked or typed in and looks for
  the word Ticket, a #, and a number.
- The panel (bottom left) lists each ticket found and whether it is linked.
  Nothing in the draft changes until Link all is clicked, unless "Link
  automatically as I type" is ticked.
- Every link uses the "all" ticket list:
  `https://on.spiceworks.com/tickets/all/1?sort=updated_at-desc&ticket_number=2112`.
  Spiceworks opens a ticket by its number whichever list the address names, so
  the script does not need to know whether a ticket is open, waiting or closed.
- Undo takes out the last set of links the script made and puts the plain text
  back. A link undone in auto mode stays plain for that draft until Link all
  is clicked.
- Quoted text in replies and text that is already a link are left alone.

## How it works in Google Sheets

The Sheets grid is drawn on a canvas, so the panel cannot read cells from the
page itself, and a userscript cannot change cell text directly. So Sheets
works in two halves: reading the tab, and one of two ways of linking.

Listing (read only). The panel reads the current tab from Google's own
read-only HTML view of it (`/spreadsheets/d/<id>/htmlview/sheet?gid=<gid>`,
same site, your sign-in). That view keeps the links inside cells, so the list
says, as in Gmail, which mentions are linked and which are not. It reads again
when you switch tabs, when the window gets focus, every 20 seconds while the
panel is open, and on Refresh. Google's CSV routes were tried first: the
export address is refused from the page (it redirects to another site), and
the gviz CSV drops text in a column that is mostly numbers, so neither is
used.

Hidden rows and columns are not in that view, so tickets in them are neither
listed nor linked. The view can take a few seconds to show a link made a
moment ago; for one minute after a whole-cell run the panel shows those cells
as linked anyway.

Linking, way 1: Link all (precise, needs setup). One-time setup per workbook
adds a small marked block of Apps Script. It only adds a "Ticket Linker" menu
(onOpen) with one item, "Link ticket numbers on this tab". It has no onEdit,
so it never changes a cell by itself. The panel's Link all button clicks that
menu item for you. The block is unchanged in 0.4.0 (its marker still says
0.3.0), so workbooks set up earlier need no Update.

- Setup: if the workbook's Ticket Linker menu is missing, the panel shows "Set
  up this workbook". It opens Extensions > Apps Script in a new tab, and the
  Ticket Linker panel in that tab adds the code and saves. Then close that tab
  and reload the sheet. As with Unlink, code is only added without a click
  when the button on the Sheets tab asked for it in the last 3 minutes, for
  the same spreadsheet, and the project has no onOpen of its own. Opening
  Apps Script by hand never adds code by itself; the panel there has Add,
  Update and Remove.
- If the project already has its own onOpen, Add leaves it alone and the
  panel shows one line, `ticketLinkOnOpen_(e);`, to paste into it.
- Google permission: running the menu item (by hand or through Link all) asks
  each person once per workbook to authorize the script ("Authorization
  required", then Google's account and Allow screens). The panel notices the
  dialog and explains it. This is Google's rule for anything run from a
  menu; only simple triggers such as onEdit run without it, and the owner
  asked for no automatic linking.
- Only the ticket words get the link (RichTextValue, `setLinkUrl` on that
  span). Other text, formatting and other links in the cell stay. A mention
  already linked to the right ticket is skipped; one linked to a different
  ticket is corrected; one inside a link to anything else is left alone.
  Formula cells are skipped.
- Large tabs are done in blocks of 250 rows. If Google's time limit gets
  close, it stops and says to run it again; done cells are skipped then.

Linking, way 2: Link whole cells (no setup). For a workbook without the
script, or when you would rather not add one. It needs no script and no
Google permission, because it does what a person would do, through Google's
own menus: for each cell, go there with the Name box, open Insert > Link,
paste the ticket address into Google's link box, Apply, then press Enter in
the cell editor that Google opens, which saves the cell. The whole cell
becomes the link.

- Which cells: those that mention exactly one ticket number. A cell naming
  the same ticket twice is linked to it; a cell naming two different tickets
  is skipped, since a whole-cell link can point at only one (Link all can
  link each mention).
- Also skipped, and counted in the panel's summary: cells that already have
  any link (from the view, and again live: Google's menu says "Edit link"
  instead of "Link"), formula cells (the formula bar starts with =), cells
  that also hold a web address (a whole-cell link would hide it), and cells
  whose text in the formula bar no longer matches what the panel read.
- Addresses: the HTML view's header cells carry the real column number and
  each row the real row number, so frozen rows and columns, hidden rows and
  columns and merged cells map back to the right A1 address. Before changing
  anything the run also checks that the formula bar shows that cell's text.
  A merged cell is linked through its top-left cell.
- Safety: each step waits for Google to answer. If something does not look
  as expected (no menu, no link box, the link not in the editor), that cell
  is cancelled with Escape and the run stops with a note. A run does not
  start while a cell is being typed in.
- Speed: a second or two per cell, at most 100 cells per click (click again
  for the rest). The button becomes Stop while it runs; Stop finishes the
  current cell. The selection you had is put back at the end.
- Undo: these are ordinary edits, so Ctrl+Z takes them back one cell at a
  time, newest first. In testing some cells needed a second press.
- English Google menus only: it looks for the menu items "Link" and "Edit
  link".

Living with Unlink. Ticket Linker's block has no onEdit, so it never meets
Unlink's onEdit and both can be added and removed in either order.
`unlink.user.js` is unchanged. Unlink only strips links from text that looks
like a web address, and "Ticket #2112" does not, so editing a linked cell
later keeps the ticket link, also when the cell holds a web address.

## Limits

- Chrome may need "Allow user scripts" (or Developer mode) turned on for
  Tampermonkey.
- Only the "Ticket #1234" shape is recognised. "ticket 1234" without the #
  and bare numbers are not.
- Gmail's Ctrl+Z does not undo these links. Use the panel's Undo button.
- Undo history is lost when Gmail is reloaded. Links already in the draft can
  still be removed by hand with Gmail's own Remove link.
- The reader needs a Spiceworks sign-in to open a linked ticket.
- Sheets: each workbook needs the one-time setup, and each person a one-time
  Google authorization before Link all works. Link whole cells needs neither.
- Sheets: there is no Undo button. Ctrl+Z takes back Link whole cells one cell
  at a time. In a test, Ctrl+Z did not take back links made by a script;
  whether it undoes a Link all is not confirmed. To take a link off, use the
  cell's Remove link.
- Sheets, Link whole cells: the whole cell is the link, so a cell with two
  different tickets is skipped, and so is a cell that also holds a web
  address. It drives Google's own menus and link box, so a change in Google's
  page could stop it; it then stops with a note rather than guess. It works
  with English menus only. Hidden rows and columns are skipped.
- Sheets: the reading route is not an official Google API and could change.
  If it stops working the panel says it could not read the tab; the Ticket
  Linker menu still works.
- Sheets: the list counts mentions in formula results too, but Link all leaves
  formula cells alone, so those stay "not linked".
- Sheets: a mention glued to the word before or after it (for example
  "#5Ticket #6") is not recognised, the same as in Gmail.

## How it was verified

Checked on 2026-12-04:

- On a local test page with an editable area, by loading the script into the
  page: the panel listed the tickets found, Link all linked all four mentions
  with the right addresses, Undo restored the original text exactly, quoted
  text was not touched, auto mode linked a ticket only after typing moved past
  it and kept the cursor in place, and an undone auto link was not re-made.
- In Spiceworks: a closed ticket opened through the "open" list address, which
  is what shows the list name in the address does not matter.

- 0.2.0, same test page, with real mouse input: dragging the panel by its
  header, resizing it from the corner, collapsing and expanding it, and all
  three coming back after a reload. Link all and Undo still worked and the
  cursor stayed in the editable area when the buttons were clicked.

0.1.0 was installed with Tampermonkey and reported working in Gmail by the
user.

Checked on 2026-12-07 for 0.3.0:

- Syntax: `node --check` on the userscript, and on the Apps Script block
  extracted from it, alone and joined with Unlink's block (one onEdit,
  Unlink's; one onOpen, ours; no shared function names).
- The block's functions run under Node against a small stand-in for Google's
  RichTextValue, Range and Sheet: only the ticket words are linked, two
  mentions in one cell, an already-right link skipped, a wrong-ticket link
  corrected, a mention inside another link left alone, a web-address link
  kept, formula and number cells skipped, a second run changes nothing, a
  600-row tab done in blocks, an empty tab, and the menu that onOpen builds.
- Gmail path, on the local test page (same as before) with real clicks: the
  list, Link all (all four mentions, right addresses, quoted text untouched,
  cursor kept), Undo (text restored exactly) and auto mode.
- Live, on a new scratch Google Sheet in the work Chrome profile, by loading
  the script into the page (not a Tampermonkey install), with the real Unlink
  0.1.1 from Tampermonkey also running:
  - The panel listed the tickets on the tab and which were linked, including
    a mention in a mostly-numbers column; it re-read on a new tab and on
    Refresh ("not linked (2)" for two mentions in one cell).
  - With no Ticket Linker menu it showed "Set up this workbook". The button
    opened Apps Script, the editor panel added the block and saved without a
    click, with Unlink's block already in the project. Unlink still showed
    "Installed" and its onEdit was untouched.
  - After a reload the panel found the Ticket Linker menu and enabled Link
    all (1). Clicking it ran the menu item and Google showed "Authorization
    required"; the panel showed its explanation. The prompt was cancelled
    there on purpose, so no cell was changed by Link all.
  - Editing a cell that held a ticket link to add a web address: Unlink's
    onEdit ran (it is in the project's Executions list) and the ticket link
    stayed.
  - In the editor: Remove (with and without Unlink present) deleted only the
    Ticket Linker block and saved; an editor tab opened by hand, not from
    the Sheets button, changed nothing until Remove was clicked.
- Earlier the same day a build that linked from onEdit was tried live on that
  sheet. It linked only the ticket words, with the right address, in cells
  typed by hand. Its linking function is the one Link all runs now. In that
  test Ctrl+Z (pressed twice, and the toolbar Undo) did not take the link
  back out.

Not yet verified: Link all actually changing cells (it needs the one-time
Google authorization, which was not given), whether Ctrl+Z undoes a Link all,
a real Tampermonkey install of 0.3.0, the "workbook already has its own
onOpen" path and its Copy button, a very large tab, a tab with formulas
holding ticket numbers, Update from an older block (there is none yet), and
0.3.0 inside Gmail itself.

Checked on 2026-12-16 for 0.4.0 (Link whole cells):

- `node --check` on the userscript; the Apps Script block tests above still
  pass (the block did not change).
- Gmail path on the local test page with real clicks: the list, Link all (four
  mentions, right addresses, quoted text untouched, cursor kept) and Undo (text
  restored exactly).
- Live on the scratch sheet "Ticket Linker scratch test" in the work Chrome
  profile, by loading the script into the page, on a tab with row 1 and
  column A frozen, row 3 and column C hidden, and E8:F9 merged. The workbook
  had no Ticket Linker script (Link all greyed out); Unlink's script and the
  installed Ticket Linker 0.3.0 were present.
  - The HTML view's row and column numbers mapped every ticket cell to the
    right address past the hidden column and row and the freeze bars, and
    hidden cells were not listed.
  - One run linked a cell with words around the ticket, a plain ticket cell,
    a cell naming the same ticket twice and the merged cell, each as a whole
    cell to the right ticket address, with the cell text unchanged. It skipped
    a cell with two different tickets, a cell that already had a link and a
    formula cell, and the panel said so. The earlier selection (a range) was
    put back.
  - Ctrl+Z took the links back newest first, one cell at a time, with the
    text intact; four cells took seven presses, so some cells needed two.
  - Stop: pressed during a ten-cell run, it finished the cell in hand, linked
    3 and said "Stopped as asked"; the next click linked the remaining 7 and
    left the first 3 alone.
  - A cell linked by hand a moment earlier (before Google's view showed it)
    was caught by the live "Edit link" check and left with its own link.
  - It also worked on a second sheet tab, and it refused to start while a
    cell was being typed in, leaving the typing in place.
- While building, the first version clicked Apply and then moved on. That left
  Google's cell editor open, and the next cell received the previous cell's
  text. Found on the scratch sheet and undone with Ctrl+Z. The shipped
  version waits for the link to appear in the editor and saves it with Enter
  before it moves.

Not verified for 0.4.0: a real Tampermonkey install, a run of more than 11
cells (the 100-cell cap), a tab where a merge crosses a hidden row or column,
cells with line breaks, non-English Google menus, and a narrow window.

Not yet verified: 0.2.0 inside Gmail itself (the new panel shell, replies
with quoted text, the link surviving Send), the "all" address loaded by the
script's author (it was supplied by the user), and a ticket in the waiting
state.

## Changelog

### 0.4.0 - 2026-12-16

Sheets can now link tickets without adding anything to the workbook. Before,
a sheet that was not set up showed "Ticket #2112 not linked" but Link all
could not be clicked, and adding the workbook script is not always wanted.
The new "Link whole cells (no setup)" button makes each cell that mentions one
ticket into a link to it, using Google's own Insert link, with no script and
no permission prompt. The whole cell becomes the link, so cells naming two
different tickets are skipped and counted; Link all is still the way to link
just the ticket words. A run shows its progress, can be stopped, puts your
selection back, and Ctrl+Z takes the links back one cell at a time.

### 0.3.0 - 2026-12-07

Ticket Linker now works in Google Sheets too. Ticket numbers are often kept in
spreadsheets, and looking each one up by hand is slow. The panel shows which
tickets are on the tab you are looking at and whether they are linked, and
nothing changes until you click Link all, the same decide-first way it works in
Gmail. Sheets does not let a browser script change cells, so each workbook gets
a small script once, through a "Set up this workbook" button, and each person
allows it once when Google asks. That script never changes anything on its
own. It sits happily next to Unlink. Gmail works as before.

### 0.2.0 - 2026-12-04

The panel now follows the same standard as the other Work Hub userscripts. It
can be dragged by its header, resized from its corner and collapsed, and it
remembers its place, size and collapsed state. Before, it was fixed at the
bottom left and could sit on top of things in Gmail. It also takes on the
shared look, and the auto-link switch is now saved with the panel settings, so
it starts switched off again after this update.

### 0.1.0 - 2026-12-04

First release. Emails to clients and co-workers often say "Ticket #2112", and
the reader then has to look the ticket up by hand. Ticket Linker shows which
tickets a draft mentions and links them in one click, so the reader can go
straight to the ticket. It shows the list first and has its own Undo, so
nothing in an email changes by surprise. Built for Umbrella Automation.
