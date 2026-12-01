# Unlink - plain text in Google Sheets

A Tampermonkey userscript that adds a small floating panel to Google Sheets
with two buttons. One removes the links on the current sheet tab. The other
stops Sheets from turning web addresses into links in a given workbook. The
panel can be dragged by its header, resized and collapsed, and it remembers
where it was left.

Live: https://frank-umbrella.github.io/work/unlink/ (unlinked from the hub, noindex)
Install: https://frank-umbrella.github.io/work/unlink/unlink.user.js

## Files

- `unlink.user.js` - the userscript. Single file, no dependencies.
- `index.html` - install page.
- `favicon.svg`

## How the two actions work

### Remove links on this sheet

Strips every link on the tab you are looking at and keeps the text. It drives
Google's own "Remove link" command for you: Select all, right-click, View more
cell actions, Remove link.

- Ctrl+Z undoes it in one step.
- It also turns =HYPERLINK() formulas into plain text, because that is how
  Google's command behaves.
- It is a one-time clean-up. It does not stop new links from appearing.
- It works on the current tab only. Repeat on other tabs.

### Stop auto-linking in this workbook

Adds a few lines of Apps Script to that one workbook so web addresses typed,
pasted or filled down from then on stay plain text. One click does it: the
button opens the workbook's Apps Script editor (Extensions > Apps Script) in a
new tab, and Unlink adds the code there and saves it. When the Unlink panel in
that tab says Saved, the user closes the tab.

How the editor tab knows it may add code: it asks the Sheets tab that opened it
(a browser message between the two tabs) whether the Unlink button opened it,
for the same spreadsheet, in the last 3 minutes. The Sheets tab says yes once.
Only with that yes, and only when the project has no onEdit of its own, is the
code added without a further click. So:

- Opening Extensions > Apps Script by hand never adds code by itself. The
  Unlink panel appears there with an "Add to this workbook" button.
- If the workbook already has its own script (an onEdit, or an older Unlink
  block), nothing is added automatically. The panel opens and shows the choice.
- Reloading the editor tab never adds the code a second time.
- The Sheets tab has to stay open until the editor tab has loaded.

- Per workbook. Each workbook needs this once. It then works for everyone who
  edits that workbook, with or without Unlink installed.
- No Google permission prompt, because it is a simple trigger.
- A new address shows as a blue link for about a second, then turns plain.
- It hides the link rather than deleting the address. The text stays exactly
  as typed.
- Links added on purpose (Insert > Link on ordinary words) and =HYPERLINK()
  formulas are left alone. Only cells whose text itself looks like a web
  address are affected.
- It does not act on cells changed by other scripts, imports or formulas, only
  on edits people make.
- If the workbook already has its own onEdit script, Unlink adds its helper and
  shows one line to paste into the existing onEdit instead of replacing
  anything.
- To undo: open Extensions > Apps Script again and use "Remove from this
  workbook" in the Unlink panel.

## Limits

- Chrome may need "Allow user scripts" (or Developer mode) turned on for
  Tampermonkey.
- Button 1 is a clean-up, not a setting. Button 2 is what keeps links away.
- Button 2 does nothing for workbooks that have not had it applied.
- If you type or paste very quickly, Google can skip running the script for an
  edit, and that cell stays linked. Editing the cell again, or the Remove links
  button, fixes it.
- A web address inside a longer sentence is unlinked too. The rest of the
  sentence is left as typed.
- Formula cells are never touched.
- In one paste holding more than 500 web addresses, every link in the pasted
  cells is hidden, including ones added on purpose.
- Text shaped like an address, such as report.pdf, is treated as one. That only
  matters if you had put a link on that text yourself.

## How it was verified

Verified live on scratch Google Sheets on 2026-12-01 by injecting the script
into the page (0.1.0 also with a real Tampermonkey install, which is how the
0.1.1 bug was found):

- Remove links, end to end from a fresh page load: links go plain, the earlier
  selection is restored, and Ctrl+Z undoes it. Rechecked on 0.1.1.
- 0.1.1 one-click flow from a real click: the editor tab opened, the code was
  added to the untouched default Code.gs and saved, it was still there after
  reloading the editor, and a web address typed in the sheet then stayed plain.
- 0.1.1 safety checks: after a reload the editor tab does not add the code
  again; opening Extensions > Apps Script by hand adds nothing; a workbook with
  its own onEdit gets nothing automatically, even when the button opened it.
- In the editor: Add, Update, Remove, and the "workbook already has its own
  onEdit" path, each saved and confirmed after a reload.
- Panel drag, resize, collapse and remembered position.

Not yet verified: a real Tampermonkey install of 0.1.1, the very first click on
a workbook whose Apps Script project Google has not created yet (the address
pattern for that case was taken from a real page, but the end-to-end run used a
project created moments earlier), the Copy button, a narrow browser window, and
staying hidden on Apps Script projects that are not attached to a spreadsheet.

## Changelog

### 0.1.1 (2026-12-01)

Fixes "Stop auto-linking in this workbook" on a workbook that had no Apps
Script yet. The button opened the editor, but the second Unlink panel never
appeared there, so nothing was added. The editor page of a brand-new script
names its spreadsheet differently from an existing one, and Unlink did not
recognise it. Now it does, and the button does the whole job in one click when
the workbook has no script of its own: it opens the editor, adds the code and
saves it. Code is only added without a click when the Unlink button asked for
it moments earlier, so opening Apps Script by hand never changes anything.
Also stops two copies of Unlink on one page from both acting.

### 0.1.0 - 2026-12-01

First release. Google Sheets turns typed web addresses into links and has no
setting to switch that off, so cleaning up a sheet by hand is slow and the
links come back. Unlink packages the two workarounds that proved reliable
into two buttons: one that strips the links already on a tab, and one that
adds a small Apps Script to a workbook so new addresses stay plain text.
Built for Umbrella Automation.
