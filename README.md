# NS3H

A cross-platform terminal client for network engineers. It connects to anything — modern Linux
hosts, 20-year-old Cisco switches, serial consoles, telnet-only gear — without the user ever
configuring a cipher.

See [`NS3H-design-spec.md`](./NS3H-design-spec.md) for the full brief.

## Status

All eleven phases of the build order are in place, plus the work that followed them.

| Phase | Scope | State |
|---|---|---|
| 0 | Scaffold: electron-vite, TS, IPC bridge, window chrome, design tokens | done |
| 1 | SSH core: algorithm ladder, auth, host key trust, xterm.js wiring | done |
| 2 | Config store: JSON files, migrations, `safeStorage` secrets | done |
| 3 | Hosts and Credentials UI: tree, forms, folders | done |
| 4 | Logging: sanitiser, writer, folder rules, header block | done |
| 5 | Telnet + serial: IAC negotiation, port enumeration, send break | done |
| 6 | Tabs and drag-to-split | done |
| 7 | Log browser: tree, virtualised viewer, search | done |
| 8 | Quick connect | done |
| 9 | SFTP: dual-pane transfer for SSH sessions | done |
| 10 | Export / import: both formats | done |
| 11 | Packaging: electron-builder, CI matrix, README | done |
| 12 | Standalone transfer: SFTP or SMB with no session behind it | done |
| 13 | SCP, over a session or its own connection | done |
| 14 | One tab per open transfer | done |

macOS packaging has been run end to end and produces a `.dmg`; Linux and Windows are built by CI
on every push.

What works today: quick-connect SSH from the main pane, the full → legacy algorithm retry ladder,
password / public-key / keyboard-interactive authentication with inline re-prompting, host key
trust-on-first-use with a changed-key comparison modal, and a live xterm.js session with a WebGL
renderer.

Saved hosts and credentials have full CRUD: the Hosts screen carries the folders, the filter and
the add/edit forms with inline per-field validation, and the sidebar carries a credentials list
and a shortlist of the hosts worth one click. Double-click a host to
connect — its credential and secret are resolved in the main process, so connecting never sends a
secret to the renderer. Config persists in `~/.config/ns3h/` (or the platform equivalent), with secrets in the
OS keychain via `safeStorage`.

All three protocols connect: SSH, telnet, and serial, from Quick connect or a saved host.

**Quick connect can borrow a saved credential.** A one-off address does not have to mean a
re-typed username and password: an SSH quick connection offers the saved credentials in a picker,
and choosing one hides the fields it replaces. It travels to main as an id and is resolved there,
so the renderer neither sends nor receives the secret — the same path a saved host's credential
takes, and the same one the transfer connect form uses. The target itself is still not saved.

Sessions are logged to disk automatically, cleaned for readability, and can be read back in the
app: the Logs view lists one folder per device, and opening a session shows it in a virtualised
viewer with search. A quarter-million-line log renders 120 rows at a time.

## Themes

Settings carries a theme picker: twenty-three palettes, each previewed as a miniature terminal in
its own colours. Every one is named for something Scandinavian, and the names are the app's own —
none is borrowed from another client, and a test asserts that.

| Theme | | Theme | |
|---|---|---|---|
| **Midnatt** | midnight; the default | **Dagslys** | daylight |
| **Skumring** | dusk over water | **Skifer** | slate |
| **Pergament** | parchment | **Furu** | pine forest |
| **Bjørk** | birch: pale bark, green leaf | **Mørketid** | the polar night |
| **Lysning** | a clearing, first light | **Tjære** | tar |
| **Lin** | linen | **Olivin** | olivine, the green mineral |
| **Blåis** | glacier ice | **Falurød** | the red of a Nordic barn |
| **Røros** | the copper town: whitewash and burnt orange | **Reinmose** | reindeer lichen on stone |
| **Nordlys** | the aurora, green through cyan | **Rosemaling** | folk painting on a wine ground |
| **Glør** | embers, once the flame has gone | **Smelteverk** | the smelter: molten orange, cold quench |
| **Skogsvann** | a lake in the forest | **Svartisen** | the glacier whose name is "the black ice" |
| **Nødlys** | emergency lighting: black, grey, red | | |

The last nine were built from supplied colour sets and use their given colours verbatim; the
remaining thirty-odd slots a theme needs are derived in the same family. Nødlys was asked for by
description rather than by palette — black and dark grey, red text, red on black in the terminal.

**Renaming changed the ids, which a settings file stores.** Every previous id maps forward to its
theme, so an install from before the rename keeps the theme it was set to instead of silently
reverting to the default, and the stored value is rewritten once on the next save.

A theme carries **both halves** — the app's design tokens and the terminal's 16-colour palette —
in one object (`shared/themes.ts`). Keeping them together is what stops the chrome and the
session output drifting apart; a light interface wrapped around a black terminal reads as a bug.
Switching repaints open sessions, not just new ones, and the app's own lines (connection banners,
failures) use the theme's status colours rather than fixed ones.

Applying a theme writes its tokens onto the document root, so everything styled through the
tokens follows automatically — including dockview, whose variables are mapped onto them. Only
terminals need telling, which the registry subscribes for. An unknown theme id in a hand-edited
settings file falls back to the default instead of leaving the app unstyled.

The tests assert every theme defines every token and the full palette, that a light theme's
terminal background matches its chrome, and that foreground and background stay far enough apart
to read — a broken palette fails there rather than in front of you.

## The home screen

With nothing connected, the app opens on a card grid — Quick connect, Hosts, Credentials, Logs,
File transfer — each showing live counts, and each opening that thing as a list in the main pane.
The sidebar mirrors it: the same entry drives both panels.

**The sidebar column is the shortlist, not a second host list.** Under the navigation sit the
seven devices connected to most often, busiest first, and then the ones marked as favourites —
always there, whatever screen is open. It used to be the whole host tree, shown only while the
Hosts page was open, which meant the one time the column had anything in it was the one time the
pane was already listing the same devices. The two lists are disjoint: a favourite that is also
one of the busiest is listed once, under Frequent.

**A favourite is asked for, never assumed.** The tick is in the host's edit box, under
"Log all sessions with this device", and off by default; the star on a row in the sidebar or on
the Hosts page does the same thing without opening the form. Connection counts live in settings
rather than in the hosts file, so counting a connection never rewrites the file the user edits
and exports, and a count is only taken once a session actually opens — a host that cannot be
reached does not climb the list for being tried repeatedly.

Either list can be switched off in Settings → Sidebar, and the frequent one can be reset there —
counts only, since favourites are a list curated by hand rather than history. With both off the
column is not there at all rather than an empty box with two headings in it. Switching Frequent
off also stops the favourites being deduplicated against it: with nothing above them to repeat,
a starred host that is also a busy one appears in the only place left for it.

Folders on the Hosts screen fold: the heading is the control. A filter overrides a collapse — a
match hidden inside a folded folder looks like the filter found nothing. Folders are also made
there, next to **Add host**, now that the sidebar holds shortcuts rather than the tree.

**A fold outlives the launch.** It is stored in settings as a list of the folders that are shut,
rather than of the ones that are open: an untouched install stores nothing, and a folder that is
deleted simply stops being mentioned. The fold is applied the moment it is clicked and written
afterwards, so it never waits on a file, and two quick clicks cannot undo one another.

**The sidebar shows one label at a time.** A host row carries its name; the address takes the
name's place while the row is under the cursor or keyboard-focused. Both at once is what made that
column feel cramped, and the address is the part you only want occasionally. A host whose name is
already its address has nothing to swap to and stays put.

**A session takes the keyboard as soon as it has a pane.** Focusing a terminal once, at the
moment its panel is created, was not enough: xterm focuses a hidden textarea, and a textarea in a
pane that has not been laid out — or in a dockview group still activating — cannot take focus, so
the ask was quietly dropped and the session sat there waiting to be clicked. macOS made that the
normal case rather than an occasional one, since clicking a button there does not move focus to
it. The ask is now repeated over the next few frames and stops as soon as it lands, and it is
repeated when a session finishes connecting and when the dock comes back from behind a form. A
device's own password prompt still wins — the alternative is typing a password into a terminal
that grabs the caret back a frame later.

**With sessions open, Home is the sessions.** The card grid is what stands in when there is no
work to go back to; once there are connections, Home lands on the dock and its tabs rather than
on a menu to click through. Every card's destination is in the sidebar regardless. Sessions keep
running (and logging) behind whatever else is on screen.

**Closing the last session returns to the sidebar's selection, not to Home.** The dock is never
shown empty, so something has to take the pane when the last tab goes — and what the user chose
in the left-hand column is what that should be. Sending them to Home instead left the column
highlighting *Hosts* over a screen that was not the host list, and getting back meant clicking a
menu entry that already looked selected. The selection is therefore the sticky thing: every way
of navigating sets it, Home's cards included, so it is always an honest answer to "where am I".
A session ending behind a form, Settings, or a log does not move the pane at all — that is not a
navigation the user asked for.

The two tabbed areas are deliberately separate: terminals live in the session dock, file
transfers live on their own screen with their own tabs, and neither competes with the other for
the pane.

## Settings

Seven groups behind a rail — Session logs, Appearance, Sidebar, Terminal, Security, Backup,
About — rather than one column with everything in it. Each group is sized to fit a window without
scrolling, so finding a control is reading six labels instead of scrolling past every section
above the one you want. The rail says what is in each group, which is the part that does the
work: "where is that setting" is answered on screen. Below about 560px of pane the rail sits
above the panel instead of beside it, since the sidebar can be dragged out to a third of the
window.

The theme picker is why this could not stay stacked. Twenty-three previewed palettes sit
between anything above them and anything below, and every trip to Backup or the launch password
went past all of them.

## Secrets on screen

Every password and passphrase field — Quick connect, host and credential forms, the transfer
connect form, backup passphrases, and a device's own keyboard-interactive prompt — has an eye to
reveal it and a button to copy it. Both are there for the same reason: a secret typed blind is a
secret that gets saved wrong, and a masked field cannot be copied from at all, since Chromium
blocks it. A revealed field re-masks itself after fifteen seconds, because nobody remembers to
click twice and an office has other people in it. Copying goes through the main process, the same
path a terminal paste takes.

**A saved secret can be read back.** Editing a host or credential shows `Unchanged` in the field,
as it always did; clicking the eye fetches what is actually stored and shows it, so a password can
be checked or copied rather than only overwritten. That is the one place a stored secret reaches
the interface, and it is a pull rather than a push — nothing is sent because a form was opened,
only because that field's eye was clicked. Main answers only for a credential or an inline
credential this install actually has, so the channel cannot be used to sweep the keychain for
entries NS3H did not write, and it stays silent when there is no keychain. Revealing fills the
field, so what you are looking at is what saving would store.

## Launch password

**Off by default.** Turned on in Settings, NS3H asks for a password before it opens, and the main
process refuses every channel but the launch screen's until it has one — so the gate is not
something the interface is trusted to enforce.

**Be clear about what it is.** It locks the app; it does not encrypt anything. Secrets stay where
they were, in the OS keychain, protected by the OS. This stops a person sitting down at an
unlocked machine and reading passwords out of the forms — which is the risk the reveal above
introduces, and the reason this exists. It does not stop anyone who can read the keychain itself,
and nothing NS3H could do would.

The password is stored as an Argon2id hash, in its own file rather than in settings — `settings`
is part of what "Export configuration" writes, and that export is documented as safe to email, so
a hash in it would be an offline guessing target sitting in someone's inbox. A damaged or
unreadable hash locks people out rather than letting them in.

**Reset** on the launch screen is the only way past a forgotten one, and it is deliberately
destructive: every saved credential and every stored secret goes, the launch password with it.
Hosts survive — names, addresses, ports, folders, logging — and fall back to prompting at connect,
as an unsaved host does. Session logs, known host keys and private key files are untouched; NS3H
only ever recorded where a key was, never a copy. The screen says all of that before it will do
anything, and asks you to type `RESET`.

The consequence worth stating plainly: someone at your keyboard cannot **read** your saved
passwords without the launch password, but they can **destroy** them. That is the standard cost of
having a way back in at all.

## Terminal clipboard

Selecting text in a session copies it. Right-click pastes.

A paste of more than one line is confirmed first, showing the lines that are about to run,
because each one takes effect on arrival and a device has no undo. The warning can be turned off
in Settings, or from the dialog itself.

Clipboard access goes through the main process rather than `navigator.clipboard`: in a sandboxed
renderer that API is gated on focus and permissions, which is not a dependency a terminal paste
can carry.

## Export and import

Two separate actions in Settings, because they have different consequences.

**Export configuration** writes hosts, folders and settings as readable JSON — no credentials, no
secrets, no known-hosts. Safe to email or commit.

**Export with credentials** adds the credential list and its secrets, encrypted under a
passphrase: Argon2id (m=64MB, t=3, p=4) for the key, AES-256-GCM for the payload. Version, salt
and nonce sit in the header in the clear; everything else is ciphertext. The KDF parameters are
read back from the header rather than assumed, so a later change to the defaults cannot strand an
old backup. Private keys are never included — only the path recorded for them, and a key that is
not where the backup says it is gets flagged on import.

**Import accepts either format and merges rather than replacing.** New ids are added; a colliding
id is listed with what is here and what would replace it, and nothing is overwritten unless it is
ticked. A wrong passphrase says so — GCM authentication cannot distinguish that from a tampered
file, and the message does not pretend otherwise.

## File transfer

**File transfer** is its own entry in the sidebar, and every open transfer is a tab on it — the
same way every session is a pane in the dock. A tab is a live transfer: closing one disconnects
it (a standalone connection) or lets it go with its session, and nothing is left running out of
sight. Opening the screen with a session up and no tabs open starts that session's transfer, so
the common path is still one click.

That replaced a single dropdown, and the reason is worth recording: a second connection made from
the pane stayed open and paid for in the main process, but the picker silently re-selected the
session on the way back and offered no way to close the other. It was still in the list, but
nothing about the screen said so. Tabs make every open transfer visible, selectable, and
closable, and the tabs live in a store rather than in the pane — the pane is unmounted every time
the user looks at anything else.

Whatever is open in the main process is the authority: arriving at the screen squares the tabs
against it, adopting any connection that has lost its tab and dropping any tab whose connection
or session has gone.

A transfer takes one of three sources:

- **An open SSH session**, over **SFTP or SCP** — a toggle in the toolbar, because which one
  works is the device's decision and not worth a reconnect to find out. Either rides the session
  that is already up, so the transfer costs no second authentication and reuses the crypto
  negotiated for the shell.
- **SFTP or SCP on its own connection.** No CLI session needed — enter an address and
  credentials and the pane connects for itself. This is the same `SshConnection` a terminal
  session uses, opened with `shell: false`, so it gets the identical algorithm ladder,
  known-hosts check and host-key modal; it simply never asks for a shell channel.
- **SMB.** A Windows or Samba share, attached by `\\host\share`.

**SCP exists here because SFTP often is not there.** A great deal of network gear runs an SCP
server and no SFTP subsystem at all — on IOS, `ip scp server enable`, with no equivalent for
SFTP — so the SFTP channel is refused and SCP is the only way in. When a session's SFTP channel
is refused, the error carries a **Try SCP instead** button rather than making you work that out.

ssh2 has no SCP, so the protocol is implemented in `src/main/files/scpProtocol.ts`: a control
line, an acknowledgement byte, the file's bytes, another acknowledgement. It is split from the
transport so it can be tested, and it is tested twice — against a scripted device in
`tests/scp.test.ts`, and against OpenSSH's own `scp -f` and `scp -t` in
`tests/scpInterop.test.ts`, which is the check that counts: the protocol is undocumented by
design and the only authority on it is the implementation everything else talks to. The interop
test skips itself where OpenSSH is not installed.

**SCP cannot list a directory** — there is no listing operation in the protocol. NS3H runs `ls`
to fill the remote pane, which works on anything POSIX and does not work on a switch, because a
switch has no `ls`. That is reported as what it is, and the pane falls back to a path you type:
uploads go to the directory in the box, and a full path plus **Fetch** pulls a file down. Which
is how a firmware image gets moved anyway.

Two more things SCP does differently, both deliberate:

- **Paths are not quoted unless they need it.** A POSIX server runs the path through a shell;
  `flash:c2960-image.bin` on IOS is handed to something that is not a shell and would take the
  quotes literally. Paths made only of characters no shell treats specially go untouched, which
  covers every network-device path; anything else is single-quoted.
- **A refusal arrives late.** SCP's verdict on an upload comes after the last byte, so
  `No space left` on a switch with a full flash appears once the whole image has crossed the
  wire. Nothing can be done about that — it is the protocol — but it is worth expecting.

**A right-click on either pane is where the file operations are.** Each row used to carry a
single arrow button — `←` on the device side, `→` on this one — which did the one thing it could,
send the file the other way, and read as a back button while doing it. The menu says what it is
offering and has room for the rest: download or upload, open a directory, rename, change
permissions, check the size, delete, a new folder, copy the path, reveal a local file in the file manager, and
refresh. Right-clicking the empty space below the rows opens the same menu without an entry in
it, so a directory with nothing in it is not a dead end. Double-clicking a file transfers it, and
double-clicking a directory opens it.

**The menu offers what the protocol can carry, and nothing else.** A transport declares the
operations it implements and the pane asks once per connection, rather than showing an item that
fails when it is clicked. SFTP does all of it. SMB renames, deletes and creates directories but
has no `chmod` — it carries DOS attributes and an ACL, not POSIX mode bits, which is also why its
permission column reads `dir` or `—`. SCP has no file operations at all, so those are shell
commands (`mv`, `rm`, `rmdir`, `chmod`, `mkdir`) — the same bet the `ls` behind its listing makes:
where browsing works these work, and where it does not, the pane is on typed paths and has no
rows to offer a menu on anyway.

**Check size** adds up everything inside a folder. No protocol here can be asked for that, so it
lists every subfolder in turn, over the same listing the pane uses — which is why it works on all
of them and why a big tree takes a while. Closing the dialog stops it. Links are not followed, and
a total missing folders that could not be read says "at least".

Two limits are deliberate. **Renaming takes a name, not a path** — the entry keeps the directory
it is in; moving a file across a device is a different job with a different set of ways to go
wrong. And **nothing here deletes a tree**: a directory has to be empty, because a recursive
delete over SFTP is a walk of the tree issuing one unlink per file, and doing that from a menu
item on a mistaken click is not a trade worth making. Names are checked in main as well as in the
dialog — a rename that accepted a separator or a `..` would move a file somewhere else on the
device entirely, and nothing from the renderer is trusted.

**Files can be dragged in from the desktop.** Dropping them on the remote pane uploads them
to whatever directory it is showing — including the typed path an unbrowsable SCP device falls
back to. Several at once go one after another, and a folder among them fails on its own without
taking the rest down with it. Electron 32 removed `File.path`, so the path behind each drop is
resolved with `webUtils` in the preload, which is the only place a sandboxed renderer can reach
it; a drop carrying no file from disk — dragged text, a link, an image from a web page — says so
rather than failing quietly. Dropping anywhere else in the window is cancelled outright, because
the default there is for Chromium to navigate to the file and replace the running app with it.

A standalone target is **not saved**, the way Quick connect is not: it is used for that
connection and forgotten. A saved credential can be picked instead of typing a password — the
secret is resolved in main, so the renderer neither sends nor receives one.

**Both panes shrink.** The two columns are `minmax(0, 1fr)` rather than `1fr`, which matters more
than it looks: a bare `1fr` track will not go below the min-content width of what is in it, and a
directory of firmware images sets that floor around 775px however narrow the window is. Since the
body does not scroll, the excess was not reachable either — the remote pane simply sat past the
right edge until the window was dragged wider, which is what a Windows user hit first, display
scaling being what it is. File names already ellipsize; now they are allowed to.

Telnet and serial sessions say so rather than offering a transfer they cannot carry.

**What a standalone SFTP connection cannot do:** answer a multi-prompt challenge. A session
puts an authentication prompt in its terminal; a standalone connection has no terminal and no
tab to anchor one to, so the password from the form answers the first round and anything beyond
that fails with a message rather than waiting on a modal that cannot appear. A device demanding
a second factor has to be reached by opening an SSH session and transferring over it.

**SMB is SMB2 only.** `@tryjsky/v9u-smb2` is a pure-JS client — no native module, so it packages
on all three platforms — and it speaks SMB2. A host offering only SMB1 (an old NAS, or a box
with SMB2 switched off) reports `STATUS_NOT_SUPPORTED`, which NS3H translates into that
sentence rather than the status code. The other codes worth naming — a bad password, a missing
share, a share the account cannot reach — are translated too.

**A device with no SFTP subsystem is the normal case, not a fault.** This applies to a session's
SFTP channel; a standalone SFTP connection to the same device fails the same way, for the same
reason. Most switches and routers
run an SSH server without one, and ssh2 reports that as a bare `Channel open failure:` with no
reason attached. NS3H names the device, keeps whatever reason it did give, and says what to check
(`ip ssh server sftp` on IOS) — and drops the ssh2 stack, which pointed at protocol internals for
something the device did deliberately. The channel is opened once per session and shared: the
home lookup and the first listing arrive together, and one refusal is reported once, not twice.

## Startup output

`npm run dev` prints some lines that are worth knowing the origin of:

- **`Fontconfig warning: ... invalid attribute 'xsi:nil'`** — not NS3H, and not Electron either.
  These come from the system's own `/etc/fonts/conf.d` files being parsed by Chromium's fontconfig;
  recent Fedora ships configs that its fontconfig build then complains about. They are harmless,
  there is nothing in this repository that produces or can suppress them, and they do not appear
  in a packaged build launched from a desktop entry.
- **`NS3H: restored DH groups this runtime is missing — modp1, modp2`** — ours, and informational.
  It confirms the BoringSSL shim below is active, which is what makes `diffie-hellman-group1-sha1`
  work against pre-2010 gear. Its absence on some other runtime would mean the groups were native.

## Panes and terminal ownership

The session area is `dockview`: tabs across the top, and dragging a tab to an edge of
the terminal area splits the pane that way (§6.4). Its vanilla API is used rather than its
React bindings, for a specific reason.

**Terminals are owned by a registry outside React** (`renderer/terminals/registry.ts`), keyed
by session id. Moving a panel between groups unmounts and remounts whatever renders it — with a
React-owned xterm, every drag would dispose the terminal and take the scrollback with it. The
session itself would survive, since it lives in main, but the screen would go blank. Instead each
terminal owns a detached element that panes adopt and release, so a drag is a DOM re-parent and
the terminal never notices.

That ownership split is also why status handling lives at the app level rather than in a pane
component: a pane can be unmounted mid-session at any moment.

dockview only mounts the visible panel, so panes re-fit on their own resize, on layout change,
and on re-attach — a terminal that is not re-fitted keeps a stale column count and wraps.

**The device is told the window size by two routes, and main remembers it.** Fitting a pane
reports the new grid, and so does xterm's own `onResize`, so a size can never be applied on
screen and left unsent. Main keeps the last size for as long as the tab exists and hands it to
the connection before it is opened. That second half is what fixes recalling a command with the
up arrow drawing over the lines above it: a reconnect builds a new connection, which starts at
the protocol default of 80x24, and the renderer has no reason to mention the size again because
nothing on its side resized. The shell then wrapped a long recalled line at a width the terminal
was not, and put the overflow where the previous output already was.

**Right-clicking a tab offers Reconnect**, and the reconnect keeps the session id. That is the
whole point: the tab, the terminal and its scrollback, and the pane it was dragged to all belong
to that id, so dialling under a new one would leave the user with a fresh tab at the end of the
strip and a dead one to close. Main keeps the resolved target for as long as the tab exists —
which is what lets a session that has already dropped be dialled again — and forgets it when the
tab closes. A session still up is dropped first, so the same item redials a wedged connection. A
reconnect opens a new log file rather than continuing the old one: the gap is real, and one file
spanning both would hide it.

The tab is drawn by the app (`Terminal/SessionTab.ts`) rather than by dockview's default
renderer, because a right-click has to arrive with the session it was aimed at already in hand.
dockview's own tab context menu is an enterprise module, and the tab DOM it builds carries no
panel id, so an event caught on the strip could only be mapped back to a session by counting tab
positions — wrong the moment one is dragged. The markup is the default renderer's, class names
included, so the theming applies to it unchanged.

## Telnet and serial

**Telnet** is a hand-written IAC state machine (`telnet/iac.ts`) — there is no adequate library.
It agrees to exactly four options (ECHO, SUPPRESS-GO-AHEAD, TERMINAL-TYPE, NAWS), refuses
everything else, answers a TERMINAL-TYPE subnegotiation with `xterm-256color`, and sends NAWS on
connect and on every resize. It never answers a request that would not change the current state,
which is what stops two polite implementations negotiating at each other forever. Outbound `0xFF`
is escaped as `IAC IAC`, and inbound `IAC IAC` is unescaped back to one byte.

**Serial** uses `serialport`. Contrary to the spec's §9 note, **no `electron-rebuild` is needed**:
serialport 13 ships Node-API prebuilds, which are ABI-stable across Node and Electron. Verified by
loading the binding inside a running Electron build, and by installing with `--ignore-scripts` —
so an npm that blocks install scripts still works.

`SerialPort.list()` shells out to `udevadm` and throws where it is absent (containers, minimal
installs), so port enumeration falls back to reading `/dev` directly rather than surfacing an
error. The list refreshes on demand, since adapters get plugged in mid-session, and free-text
entry is always available.

Send Break asserts the line for 250 ms — the sequence Cisco password recovery needs. A permissions
failure names the fix (`usermod -aG dialout $USER`, then log out and back in) instead of printing
`EACCES`.

## Logging

Logging happens in the **main process, on the raw stream**, not in the renderer. A session keeps
logging with its tab backgrounded, its terminal destroyed, or no terminal ever created — verified
by driving a session that has no xterm attached at all.

What lands in the file is what the user saw, not what came down the wire. `logging/sanitize.ts`
runs a streaming state machine that strips ANSI escapes and replays backspace, carriage-return
and erase-in-line into a one-line buffer, emitting a line only once the device leaves it. That is
what turns a paged `show running-config` — full of `--More--` prompts the device rubs out with
backspaces — into something readable. Chunk boundaries fall anywhere, including mid escape
sequence and mid UTF-8 character, so the tests split the same input at every possible offset and
assert the result never changes.

Commands appear in the log because the device echoes them; no keystroke capture is involved,
which is also why passwords stay out — echo is suppressed at password prompts.

Writes are buffered and flushed every two seconds, on session close, and on app quit (quit is
deferred until the buffers reach disk).

## Secrets and the keychain

Passwords and key passphrases go to the OS keychain (Keychain / DPAPI / libsecret) and land in
`secrets.enc`. Private keys are never copied — only the path to them is stored.

When no keychain is available — a minimal Linux desktop with no keyring running — Electron's
fallback is barely-obfuscated plaintext. NS3H refuses to write in that case rather than implying a
security property it cannot deliver: `snapshot().secrets` reports it with a reason for the UI to
show, and affected sessions prompt for the credential instead. On KDE that means `kwallet`, on
GNOME `gnome-keyring`.

## Running it

```sh
npm install
npm run dev        # electron-vite dev server with HMR
npm run build      # typecheck + production bundle into out/
npm start          # preview the production bundle
npm test           # vitest unit tests
```

## Building installers

Step-by-step per platform, including the platform-specific traps: [`BUILDING.md`](./BUILDING.md).

```sh
npm run dist          # for the platform you are on
npm run dist:linux    # AppImage + .deb
npm run dist:win      # NSIS .exe
npm run dist:mac      # .dmg
```

Output lands in `release/`. Packaging runs the production build first, so
`npx electron-builder` on its own cannot ship a stale renderer.

**There is no cross-compilation** — each target is built on its own OS. `.github/workflows/build.yml`
does that as a matrix (Ubuntu, Windows, macOS) after typecheck and tests, and uploads the
installers as artifacts. Three local machines work equally well.

`serialport` needs no rebuild per platform (Node-API prebuilds), but its binding is kept outside
the asar via `asarUnpack` — inside one, the loader cannot find it.

## Installing an unsigned build

Builds are unsigned, so each platform will object once. This is expected, not a fault:

- **macOS** — Gatekeeper refuses it. Open System Settings → Privacy & Security and choose
  "Open Anyway" after the first launch attempt, or run
  `xattr -dr com.apple.quarantine /Applications/NS3H.app`.
- **Windows** — SmartScreen warns. Choose "More info", then "Run anyway".
- **Linux** — `chmod +x NS3H-*.AppImage` and run it. The `.deb` installs normally with
  `sudo apt install ./ns3h_*.deb`. On a system without FUSE, run the AppImage with
  `APPIMAGE_EXTRACT_AND_RUN=1`.

Serial ports need group membership on Linux: `sudo usermod -aG dialout $USER`, then log out and
back in. NS3H says this itself if a port refuses to open.

## Electron's crypto is BoringSSL

Worth knowing before debugging anything crypto-shaped: Electron does not link OpenSSL, it links
BoringSSL, and BoringSSL omits things OpenSSL has. Code that works under `node` can still fail in
the app.

The one that bit us: `crypto.createDiffieHellmanGroup('modp2')` throws `Unknown DH group` in
Electron. That is the 1024-bit group behind `diffie-hellman-group1-sha1` — for a lot of pre-2010
gear, the only key exchange on offer — so those devices failed both rungs of the ladder with
"Unknown DH group" while a plain Node script connected fine.

`src/main/ssh/legacyDh.ts` restores the missing groups by handing BoringSSL the standard MODP
primes explicitly, which it accepts. `src/main/ssh/ssh2.ts` is the only place ssh2 may be loaded
from, because the shim has to be installed *before* ssh2 captures the crypto function at require
time. The shim runs in that module's body; the ssh2 require itself is deferred to the first SSH
operation, which keeps ~60 ms of native-binding load off the path to the first window without
changing the ordering the shim depends on. The primes are checked byte-for-byte against OpenSSL's
own copies in the unit tests.

`serialport` and `@node-rs/argon2` are loaded the same way — on first use, not at startup. Both
are native modules, neither is needed to open a window, and between the three roughly 90 ms of
module loading no longer happens before the app can paint.

Probed under Electron 33 / BoringSSL: `modp1` and `modp2` are missing and now shimmed; `modp5`,
`modp14`–`modp18`, `3des-cbc`, all AES CBC/CTR modes, `blowfish-cbc`, `rc4`, `hmac-sha1` and
`hmac-md5` are all present. `cast5-cbc` is absent, but `ssh2` does not implement `cast128-cbc`
anyway.

## Algorithm coverage

The proposal in `src/main/ssh/algorithms.ts` is the spec's list verbatim, offered in a fixed
preference order with no user-facing settings. It is intersected at connect time with what `ssh2`
actually implements, because `ssh2` throws on an algorithm name it does not know.

`ssh2` builds its supported-cipher list from whatever the runtime's crypto actually provides, so
the answer differs between Electron and plain Node — and the app is what matters:

| Cipher | Electron (the app) | Node (scripts, tests) |
|---|---|---|
| `blowfish-cbc`, `arcfour256`, `arcfour128`, `arcfour` | available | missing |
| `chacha20-poly1305@openssh.com` | missing | available |
| `cast128-cbc` | missing | missing |

So the legacy ciphers the spec asks for are all offered by the running app; BoringSSL provides
blowfish and RC4. What it lacks is chacha20, which costs nothing — a modern server negotiates
AES-GCM instead. `cast128-cbc` is the only entry in the spec's list that is genuinely unavailable,
and gear that speaks nothing but CAST is the one case that would need a different transport.

Whatever cannot be offered is named in one grey line in the session pane, rather than dropped
silently, so the proposal is always inspectable at connect time.

## Testing against a legacy server locally

`ssh2` can act as a server, which makes it possible to reproduce antique gear without antique
gear. A server constrained to `diffie-hellman-group1-sha1` / `ssh-rsa` / `3des-cbc` / `hmac-sha1`
is enough to exercise the whole legacy path, and is how the BoringSSL DH problem above was
confirmed fixed inside a running Electron build.

## Verifying phase 1 against real gear

Phase 1 is the risk in this build. The unit tests cover the pure logic (algorithm ordering and
filtering, failure classification, known-hosts trust decisions, fingerprint formatting), and the
app has been smoke-tested end to end for boot, IPC round-trip, and failure rendering. The parts
that need real devices:

- OpenSSH 9.x — confirm the status bar reports curve25519 with chacha20 or AES-GCM
- A device offering only `diffie-hellman-group1-sha1` / `ssh-dss` / `3des-cbc`
- A device that rejects an oversized KEXINIT, to confirm the legacy rung fires and succeeds
- `keyboard-interactive` against a TACACS+-backed device
- A host key change, to confirm the comparison modal appears

## Layout

```
src/
  main/        Electron main process — all ssh2/net/fs work lives here
    ssh/       algorithm policy, retry ladder, host key identity, error classification
    telnet/    IAC option negotiation and the socket wrapper
    serial/    port enumeration with a /dev fallback, break, error translation
    store/     hosts, credentials, settings, known-hosts — versioned JSON, atomic writes
    secrets/   safeStorage wrapper over secrets.enc
    logging/   ANSI/overwrite sanitiser, buffered writer, folder and header rules
    sessions/  per-renderer session registry and prompt correlation
    ipc/       typed channel handlers
  preload/     contextBridge API, sandboxed
  renderer/    React UI
    terminals/ xterm instances, owned outside React so panes can move freely
shared/        types and channel names used by all three
```
