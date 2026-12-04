# Ticket Linker - Spiceworks ticket links in Gmail

A Tampermonkey userscript that adds a small panel to Gmail. The panel lists
the ticket numbers mentioned in the draft you are writing ("Ticket #2112") and
turns them into links to those tickets in Spiceworks Cloud Help Desk, with a
Link all button, an Undo button and an optional link-as-you-type switch. The
panel can be dragged by its header, resized and collapsed, and it remembers
where it was left.

Live: https://frank-umbrella.github.io/work/ticketlink/ (bench tile under Userscripts, noindex)
Install: https://frank-umbrella.github.io/work/ticketlink/ticketlink.user.js

## Files

- `ticketlink.user.js` - the userscript. Single file, no dependencies.
- `index.html` - install page.
- `favicon.svg`

## How it works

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

## Limits

- Chrome may need "Allow user scripts" (or Developer mode) turned on for
  Tampermonkey.
- Only the "Ticket #1234" shape is recognised. "ticket 1234" without the #
  and bare numbers are not.
- Gmail's Ctrl+Z does not undo these links. Use the panel's Undo button.
- Undo history is lost when Gmail is reloaded. Links already in the draft can
  still be removed by hand with Gmail's own Remove link.
- The reader needs a Spiceworks sign-in to open a linked ticket.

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

Not yet verified: 0.2.0 inside Gmail itself (the new panel shell, replies
with quoted text, the link surviving Send), the "all" address loaded by the
script's author (it was supplied by the user), and a ticket in the waiting
state.

## Changelog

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
