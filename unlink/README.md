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
pasted or filled down from then on stay plain text. Clicking the button opens
the workbook's Apps Script editor (Extensions > Apps Script). A second Unlink
panel appears there with an "Add to this workbook" button that inserts the code
and saves it. Then the user closes that tab.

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

Verified live on a scratch Google Sheet on 2026-12-01 by injecting the script
into the page:

- Remove links, end to end from a fresh page load: links go plain, the earlier
  selection is restored, and Ctrl+Z undoes it.
- The Stop auto-linking button opening the Apps Script editor from a real click.
- In the editor: Add, Update, Remove, and the "workbook already has its own
  onEdit" path, each saved and confirmed after a reload.
- Panel drag, resize, collapse and remembered position.

Not yet verified: a real Tampermonkey install, the Copy button, replacing an
untouched default Code.gs, a narrow browser window, and staying hidden on
Apps Script projects that are not attached to a spreadsheet.

## Changelog

### 0.1.0 - 2026-12-01

First release. Google Sheets turns typed web addresses into links and has no
setting to switch that off, so cleaning up a sheet by hand is slow and the
links come back. Unlink packages the two workarounds that proved reliable
into two buttons: one that strips the links already on a tab, and one that
adds a small Apps Script to a workbook so new addresses stay plain text.
Built for Umbrella Automation.
