# vmstream: design notes

Chat drives real Windows, Linux and Android machines and games running in
QEMU/KVM on one host. Viewers type commands, the VMs do them, and the result
streams back as one web page with a cursor for every viewer. YouTube and Twitch
chat can join in at the same time.

This is the spec and the reasoning behind the code; [the README](../README.md)
is how to run it. It began after watching another chat-controls-a-VM stream,
[youtube-chat-vm](https://github.com/Jimhasaburger/youtube-chat-vm), and most
of it comes from what broke there.

## Going live

Everything runs as your own user, from `nix-shell` in this folder. Nothing here reads
or prints a stream key.

1. `mkdir -p -m 700 ~/.config/vmstream/keys`, then paste the stream key from
   YouTube Studio into `~/.config/vmstream/keys/youtube`, one line, and make it
   private: `chmod 600 ~/.config/vmstream/keys/youtube`. Do it in an editor,
   not with the key on a command line, so it stays out of the shell history.
2. Put the channel in the settings (the setup page, or `chat.youtube.channel`
   in `data/settings.json`): `'UC…'` or `'@handle'`, so chat follows whatever
   the channel streams.
3. Optional, to time people out: `bin/vmstream youtube-auth` saves the
   channel's token in `~/.config/vmstream/keys/youtube-oauth.json` (0600).
   Google gives tokens only to an app of your own: in a Google Cloud project,
   turn on the YouTube Data API v3, set up the consent screen (External,
   published, or it logs you out after 7 days) and make a "Desktop app" OAuth
   client. The command asks for its ID and secret, prints the login link
   (a phone works: paste back the address its last page tried to open), and
   `bin/vmstream youtube-auth --check` says whose channel it is. With no
   terminal at hand, make a "TVs and Limited Input devices" client instead,
   download its JSON, and `bin/vmstream youtube-auth --client <file.json>`
   shows a code to enter at google.com/device.
   Without it chat is still read, and time-outs are only said on the host
   console. Twitch chat needs nothing: with `twitch.enabled` and
   `twitch.channel` in `config/chat.js` it is read anonymously. For Twitch
   time-outs, see [Twitch time-outs](#twitch-time-outs) below.
4. `nix-shell --run 'bin/vmstream dry-run'` to watch the whole stream
   locally first. It prints where. Then `bin/vmstream stop`.
5. `nix-shell --run 'bin/vmstream start'`. It prints the stage, the host
   console link (with its token) and the preview.
6. `nix-shell --run 'bin/vmstream preflight youtube'` checks the key file (by
   its permissions, never its contents), that the ingest server answers, the
   encoder's frame and bit rate, chat, guests and sound. It sends nothing and
   exits non-zero while something needs fixing.
7. `nix-shell --run 'bin/vmstream live youtube on'`, and watch it arrive in
   YouTube Studio's live dashboard. `live youtube off` stops sending;
   `bin/vmstream stop` stops everything and hibernates the VMs.

`bin/vmstream status` shows each part, the bit rate and whether each
destination is up. `bin/vmstream logs -f` follows the logs. Only systems
with a built `data/<os>/base.qcow2` are offered to chat; with none, the stage
runs empty, and a new image is offered within 10 seconds of appearing. The
stream carries the guests' sound, see [Streaming](#streaming).

Once the images are built, `nix-shell --run 'bin/vmstream base --all'` saves
each system at its ready desktop, so its first start and every `!reset` land
there in seconds instead of booting cold, see [Base states](#snapshots).
`bin/vmstream base` says what each system has.

### Twitch time-outs

Time-outs on Twitch need a moderator's token. It comes from a Twitch app you
register once, and `bin/vmstream twitch-auth` fetches it; no secret is
involved.

1. At https://dev.twitch.tv/console/apps, register an application: any name,
   OAuth Redirect URL `http://localhost` (the form asks for one; this flow
   doesn't use it), category Chat Bot, client type Public.
2. Put its Client ID in `config/chat.js` as `twitch.clientId`. It isn't a
   secret, so it lives in the repo's config, not in the keys.
3. `nix-shell --run 'bin/vmstream twitch-auth'`. It prints a twitch.tv link
   and a code. Open it, log in as a moderator of the channel (or its
   broadcaster), check the code and approve. The token goes to
   `~/.config/vmstream/keys/twitch-oauth.json` (0600) and is never printed.
   Core refreshes it before it expires and saves each new one, since Twitch
   refresh tokens for public apps work once.
4. `bin/vmstream twitch-auth --check` says whose token it is and when it
   expires; `--refresh` refreshes it now. Core reads it at start.

### The Twitch channel from the command line

`bin/vmstream twitch` changes the channel itself: its title, category, tags,
moderators and AutoMod, and time-outs. It uses the broadcaster's own token,
which you get once with the same app:

1. `nix-shell --run 'bin/vmstream twitch-auth --broadcaster'`. Log in as the
   channel itself (`twitch.channel`), not a moderator: a token for any
   other account is refused and not saved. It asks for
   `channel:manage:broadcast`, `channel:manage:moderators`,
   `moderator:read:automod_settings`, `moderator:manage:automod_settings`,
   `moderator:manage:banned_users` and `moderator:manage:chat_messages`, and
   never for the stream key. A token that could read the stream key is never
   used.
2. It goes to `~/.config/vmstream/keys/twitch-broadcaster.json` (0600), a
   separate file from core's `twitch-oauth.json`: each refresh token works
   once, so two programs refreshing one file would lock each other out. Only
   `bin/vmstream` refreshes this one, and it saves each new token.
   `twitch-auth --broadcaster --check` and `--refresh` work on it the same
   way.

Then:

| Command | What it does |
|---|---|
| `twitch info` | title, category, tags and language |
| `twitch title <text>` | sets the title, 140 characters at most |
| `twitch category <name>` | sets the category with exactly that name; otherwise changes nothing and lists the search's top 5 |
| `twitch tags <tag>...` | replaces the tags: 10 at most, each 1 to 25 letters and digits. `tags` alone shows them, `tags --clear` removes them |
| `twitch mods` | lists the moderators |
| `twitch mod add <login>`, `mod remove <login>` | adds or removes a moderator |
| `twitch automod [0-4]` | shows AutoMod's settings, or sets its overall level (0 off, 4 strictest) |
| `twitch timeout <login> <secs> [reason]` | times someone out, for 1 s to two weeks |
| `twitch unban <login>` | lifts a time-out or a ban |

Every input is checked before anything is sent. No token is printed, logged,
or put in a URL or on a command line.

## Picking this up

1. Read [What went wrong on that stream](#what-went-wrong-on-that-stream).
   Every rule further down answers one of those rows.
2. Read [Protection](#protection) and [Hot swapping](#hot-swapping). They are
   the parts that can't be bolted on later.
3. Run spike S1. If snapshots stall the stream, rollback changes shape and a
   lot of this file changes with it.
4. Build phase 1 and stream it to a few friends before adding anything else.

## What went wrong on that stream

Jim's bot is one Python file, `main.py`, driving VirtualBox through its API.
What happened, why, and what we do instead:

| what happened | why, from `main.py` | vmstream |
| --- | --- | --- |
| Nobody could draw in Paint. | `!click` sends button down and button up in one call. Nothing holds a button. We ended up turning on Windows Mouse Keys with `!combo l_alt l_shift numlock` and locking the button with `num0`. | `!drag` and `!hold`. QMP keeps a button down until we release it. |
| Key names were guesswork. | `get_key_scancode` returns `None` for an unknown name and `!combo` drops it silently, so `!combo altleft shiftleft numlock` only pressed Num Lock. | The on-screen keyboard shows every key's command name. A name one letter off is corrected and the chat log says so. Anything else is rejected with the nearest valid name. |
| `!move` went further than anyone expected. | Relative moves of unknown scale. The help text itself says "dont put big numbers". Add seconds of stream delay and aiming becomes trial and error. | Clicks aim at a pixel, a grid square or sub-square, or a UI element by name. |
| The pointer was invisible for a while. | Unclear. It came back after someone's `!move`. | The stage draws every cursor itself, the guest's own pointer included, from the shape the guest sends over VNC. Nothing depends on the guest drawing its pointer into the picture. |
| One viewer sent `!revert` a dozen times in a row. | `case "!revert": revert_vm()`. No vote, no cooldown. | Reverts, resets, reboots and OS switches need a vote unless the asker is the only one active in chat. Saying it again doesn't count twice. |
| Someone sent `!restart` and Paint was gone. | Same. | Same, plus a snapshot every minute to go back to, and a reset can be undone. |
| A long `!repeat` blocks everyone. | Commands run inline in the chat loop at 50 ms per key press, with no cap on the count. | Every count is capped. Once someone else is waiting, a turn gets 3 s, then pauses for them. |
| Messages got cut off. | YouTube chat allows 200 characters per message. | Short aliases, several commands per message. |

## Host

What the host needs, and what follows from it:

| component | needed |
| --- | --- |
| OS | Linux with KVM (`/dev/kvm` open to your user), Nix, or Docker (see the README) |
| CPU | x86-64 with AMD-V or VT-x; 8+ threads for two busy guests |
| RAM | 16 GiB for two desktop guests, more for Minecraft or Windows 10 |
| disk | btrfs or XFS for reflink copies (snapshots are free then); any other works, slower |
| GPU | optional: NVENC encodes the stream and renders 3D guests; without it, x264 and software |
| user namespaces | unprivileged, for the sandbox (bubblewrap) |

**Nothing needs root.** Everything runs as your own user from systemd user services.
`/dev/kvm` is open to every user, so QEMU needs no group. Unprivileged user
namespaces work, so the sandbox needs no setuid helper. User services get the
`cpu`, `memory` and `pids` controllers, so `MemoryMax` and `CPUQuota` work
without root too. If a step ever asks for sudo, the design went wrong. The
one open exception is the network bridge, see [Network](#network).

**VM data lives in `data/`** (or `$VMSTREAM_DATA`). On btrfs with
`compress=zstd:1`, snapshots get compression and reflink copies for free. A runaway snapshot schedule could
fill the home and take the desktop down with it, see the disk rule in
[Protection](#protection).

**No userfaultfd.** QEMU's `background-snapshot` would give the shortest
pause, but it needs userfaultfd, and here `/dev/userfaultfd` is root-only with
`vm.unprivileged_userfaultfd = 0`. Opening either up takes root and hands
userfaultfd to every process of that user, and userfaultfd is a favourite tool
in kernel exploits. Snapshots use plain precopy migration instead, see
[Snapshots](#snapshots).

**No GPU for guests.** A home computer's one GPU runs its own desktop, and
passthrough needs an IOMMU and a second card. Guests render in software, except
a game that asks for the host's GPU. See [Games](#games).

## How it fits together

```
YouTube chat ─┬─► ingest ─► parser ─► gate ─► arbiter ─► vmctl ── QMP ──► QEMU/KVM guests
Twitch chat ──┘                         │        │         │                   │      │
                                        └────────┬─────────┘                   │      │
                                                 │ state                      VNC   audio
                                                 ▼                             │      │
                                            stage page ◄───────────────────────┘      │
                                             2560x1440                                │
                                                 │                                    │
                                               render    headless browser, GPU        │
                                                 │                                    │
                                               encode ◄───────────────────────────────┘
                                                 │       NVENC, one per profile
                                               relay     mediamtx ─► host console preview
                                                 │
                                              outputs    ffmpeg -c copy ─► YouTube, Twitch
```

One Node.js process, `core/main.js`, runs ingest, the bot and the two VM
slots, and serves the stage page. `out/` is a second process that renders
that page and streams it. The bot's code and config reload live inside it, without a restart and
without losing anything, see [Hot swapping](#hot-swapping). Each guest's QEMU
runs in its own sandboxed service, see [Protection](#protection). QMP is a
small in-house client, JSON over a unix socket. Everything below the stage page
is [Streaming](#streaming).

**ingest** reads chat, with no npm packages. YouTube's live chat comes from the
same web endpoint the YouTube page uses, `youtubei/v1/live_chat/get_live_chat`,
polled with continuation tokens the way pytchat does it, so it costs no API
quota. Twitch chat, when it is on, is read anonymously over IRC on a WebSocket.
Both give the bot one message shape: platform, channel ID, name, text, time,
and whether the sender is a moderator or the channel owner. Timing people out
needs the official APIs: YouTube's Data API `liveChatBans.insert`, with the
bot's account as a moderator on the channel, and Twitch's Helix bans endpoint
when a Twitch token is set, see [Twitch time-outs](#twitch-time-outs). Checked:
an anonymous `justinfan` login joins a channel and gets its
ROOMSTATE while the channel is offline, and chat flows the same way.

**parser** turns one message into commands, splitting on words that start with
`!`, as Jim's does. It knows the aliases and key names in
[Commands](#commands). Chat text never reaches a shell, a file path or a
format string.

**gate** decides whether a command runs now. It applies the per-person limits
in [Fairness](#fairness-abuse-and-votes), and sends big changes to the vote
engine unless the asker is the only one active.

**arbiter** owns each VM's one real keyboard and mouse. It runs one action at a
time per VM and takes people in turn, so a spammer only ever gets their own
turn. A turn runs to the end while nobody else waits. Once someone does, it
gets 3 s, pauses, and carries on after the others. It never blocks the chat
loop.

**vmctl** is the only thing that talks to QEMU, over QMP on a unix socket:

- `input-send-event` for keys by QEMU key code, absolute pointer moves through a
  `usb-tablet`, relative moves for games, and buttons that stay down until
  released
- `screendump` for snapshot thumbnails
- `stop` and `cont` for snapshots and the host console
- `migrate` with `pause-before-switchover` and `mapped-ram`, then
  `migrate-continue`, for snapshots

**stage page** is one web page at 2560x1440 with everything viewers see: each
guest screen, drawn by noVNC, and every overlay on top. A headless browser
renders it and the pipeline in [Streaming](#streaming) sends it out. One page
means one coordinate space. A cursor drawn at guest pixel 640,400 sits exactly
over guest pixel 640,400, however the tile is scaled, with no scene maths
anywhere.

**apps share** is a small read-only file server on the guests' private LAN,
running in its own sandbox. See [Network](#network) and
[App catalogue](#app-catalogue).

**guest helper** is a small program inside the guest, and the only thing there
with admin. It finds UI elements by their accessible name, so `!press Save`
works. On Windows it is `guest/windows/vmhelper.exe`, through MSAA, which
exists from 98 on. It talks over the guest's first serial port, COM1, which
QEMU puts on a socket in the sandbox's run dir, `/run/vm/helper.sock`: one
line each way, `FIND Save` answered by the element's box on the guest's
screen or `NONE`, and core clicks the middle of the box. Only systems with
`helper: true` in `config/guests.js` get the port: Vista, 10, 98 and
Android, whose helper is `guest/android/vmhelper.sh` on ttyS0, finding
through uiautomator. That takes 1.3 to 4.3 s, so Android's
`helperTimeoutMs` is 10 s against Windows' 2 s; a slow press holds up only
its own VM's turn. Android's roles are class names, so a found element there
is always one tap; on Windows, icons and list or tree items get a double-click.
TempleOS has no helper; the stage offers `!p` only where a helper is. How
much each OS actually exposes needs checking.

## Hot swapping

Fixing or restyling something must never stop the stream.

**Stage page.** The page holds no state of its own. The server owns the queue,
votes, cursors and snapshot list, and the page redraws from them. The renderer
can reload the page at any time without losing anything or dropping the
stream.
CSS and JS can be swapped live mid-stream.

**Bot.** Commands and their parsing, aliases, limits, vote sizes, the word list
and the catalogue live in modules and config that reload at runtime, without
restarting. Config files in `config/` are ES modules, loaded again with a fresh
`import()` when they change, so they can carry comments. The bot's code in
`bot/` reloads the same way. The bot keeps none of its state itself: queues,
votes, names, strikes, cursors and undo points are plain data that core holds,
and every version of the bot works on that one copy. When a file in `bot/`
changes, core loads the whole bot again, runs a quick check on it, and swaps
the new version in between two chat messages. The turn running on each VM
finishes on the old code and the next turn starts on the new. A version that
won't load or fails the check is refused, the old one keeps running, and the
host console says why. The long-lived parts, the QEMU processes, the QMP
connections and the chat readers, sit underneath in core, and a reload never
touches them.

**Outputs.** `config/outputs.js` lists the destinations. Adding or removing one
starts or stops only its own process, see [Streaming](#streaming).

## The stage

The stream is 2560x1440. One VM:

```
┌────────────────────────────────────────────────────┬───────────────────┐
│ rulers along the top and left edges                │ 12 active in chat │
│                                                    ├───────────────────┤
│                                                    │ chat log          │
│                                                    │ vote cards on top │
│                        VM1                         │                   │
│                  1920 x 1440, 4:3                  │                   │
│                                                    ├───────────────────┤
│      viewer cursors, system cursor, grid dots      │ keyboard          │
│                                                    │                   │
│                                                    ├───────────────────┤
│                                                    │ how to play       │
│                                                    ├───────────────────┤
│                                                    │ snapshots         │
└────────────────────────────────────────────────────┴───────────────────┘
                         1920                                 640
```

Two VMs:

```
┌───────────────────────────────────┬───────────────────────────────────┐
│                                   │                                   │
│                VM1                │       VM2, any other system       │
│            1280 x 960             │            1280 x 960             │
│                                   │                                   │
│                                   │                                   │
├───────────────┬───────────────────┼────────────────────┬──────────────┤
│ 12 active     │ chat log          │ keyboard           │ how to play  │
│ snapshots     │ vote cards on top │                    │              │
│               │                   │                    │              │
└───────────────┴───────────────────┴────────────────────┴──────────────┘
                            rail, 2560 x 480
```

With one VM, the guest gets the full height. A 4:3 tile 1440 tall is 1920
wide, which leaves a 640 px rail on the right. A 16:9 guest with a HUD on top
would be bigger on paper, but the HUD would cover the guest's taskbar and
tray, and chat needs those.

With two, the guests sit side by side at 1280x960 and the rail becomes a
2560x480 strip along the bottom. When VM2 appears, VM1 eases down to its new
size while VM2 slides in from the right, and the rail slides from the side to
the bottom.

Three or four VMs:

```
┌──────────────────────────┬──────────────────────────┬───────────────────┐
│           VM1            │           VM2            │ how to play       │
│         960 x 720        │         960 x 720        │ VM1 VM2 VM3 VM4   │
│                          │                          ├───────────────────┤
├──────────────────────────┼──────────────────────────┤ chat log          │
│           VM3            │     VM4, or "VM4 is      │                   │
│         960 x 720        │     free · !join 4"      ├───────────────────┤
│                          │                          │ snapshots, saved: │
│                          │                          │ two to a row      │
└──────────────────────────┴──────────────────────────┴───────────────────┘
```

With three or four, the guests sit two by two in the one-VM tile's place, at
960x720 each, and the rail is the tall one again. VM3 and VM4 come up from
below and go back down. With three open, the fourth place says VM4 is free
when the stream allows four; otherwise it stays empty. The snapshot and
bookmark stacks are two to a row, in the guests' order. The ruler's numbers
are 18 px there, so row 1 fits between the letters and row 2.

Guests keep their own resolution, 1024x768, or 960x720 if a custom mode works,
and the page scales each one up to its tile. 960x720 doubles exactly into the
one-VM tile, and 1x into a two-by-two tile. TempleOS is fixed at 640x480, which goes 3x into the one-VM tile
and 2x into a two-VM tile. Upscales use sharp bilinear: an integer upscale first, then
smoothing only for the remainder. Plain bilinear from 1024x768 turns Windows
98 text to mush.

Mods get a cinema toggle that hides the rail.

## Look and feel

Plain and neutral. The rail is dark slate. One font, Nunito, under the SIL
OFL. Each viewer gets a colour hashed from their channel ID, so the same person
keeps the same colour across streams. No osu! colours, judgements ("300",
"100", "miss"), approach circles or triangles anywhere.

**Readable.** Rail text is at least 16 px at 1440p. Status is never shown by
colour alone. No debug numbers on stream, the snapshot pause time included.

**Few words.** On-stream text uses the fewest words that say what happened,
with no mechanism words such as hibernated, cached, hash-checked or snapshot
file: "VM2 → Android", "VM1 back 1 min", "spamton timed out · 10 min",
"Switching to Android". Explanations belong in this file, not on stream.

**Cursors.** osu! is the inspiration for people's cursors and nothing else.
They are round and bubbly. A press squashes the cursor, a release bounces it back
elastically, a click flashes, and after 80 px of drag it swings toward the
drag direction, the way osu!'s menu cursor moves. Take
its motion, not its look. Feed it synthetic `onMouseMove`, `onMouseDown` and
`onMouseUp` calls. Its own listeners on `window` stay idle, since the headless
renderer never gets real pointer events.

Each viewer cursor carries a name chip in the viewer's colour. Idle cursors
shrink and fade the longer they sit still: from about 2.5 s, down to about 55%
size and 30% opacity by 45 s, and gone at 75 s.

The system pointer, the one that actually clicks, is the guest's own cursor:
the stage gets its shape over VNC, from the Cursor pseudo-encoding, and draws
it where the guest's pointer is, so it looks as it does on that guest. It
glides to each target. The glide is for the eye; the real move is instant. The
cursor of whoever's action it is running rides just behind it. Only people's
cursors are ours: round, with a name chip. Their rim, and the edge of their
chip and click ring, go the other way from their colour (dark around a light
one, light around a dark one), so they show on any guest, white or black.

**Nothing pops up on the guests.** No install cards, banners, key bubbles or
"stopped at the edge" notes. Only cursors, aiming aids and the "Host" badge
go over a guest.
When a VM goes back to a snapshot, its screen greys out with a small "loading
the snapshot" label while it loads.

**Aiming aids**, on every guest. The grid has 24 columns, A to X, and 18 rows
over the whole guest screen. A square is 40 px on a 960x720 guest, 72 px on
screen in the one-VM tile. Dots mark where grid lines meet, with the column
letters along the top edge and the row numbers down the left, see-through over
the picture. They show for 30 seconds after anyone aims on that VM (a click, a
drag, `!aim`), and `!grid` shows them without doing anything else. Minecraft
has none: chat aims there by slot numbers, names (`!look cow`, `!p Options`,
`!p recipe book`) and turns (`!look left 90`). With an item screen up (the
inventory, a chest, a crafting table) each slot gets its number in a small
dark chip at its corner, from the game's helper: the hotbar 1 to 9 (as its
keys), the rest of yours 10 to 36, the screen's own slots from 37. The helper
also writes the commands for that screen beside it, in the game's own font:
`!mv 12 3`, `!mv 12 3 5`, `!d 10 18`, `!inv` to close (12, 3 and 10 18 as examples), and the screen's own
numbers where it has special slots (`!mv 12 38` into the crafting grid,
`!mv 41` to take what it makes, a furnace's fuel).

**Rail.** A header, the chat log, a large keyboard next to a "How to play"
card, and small snapshots. The header shows how many people are active in
chat, see [Fairness](#fairness-abuse-and-votes), not YouTube's viewer count,
which can be inflated. There is no "now playing" panel. The chat log already
shows what is running.

**Chat log.** Every command becomes one fixed-height line in plain words, for
example "pixelgoose clicked square E14.2 then dragged the mouse". Under it is
the raw command in small monospace, and a tiny map of the guest screen marks
where a click or drag landed, when there is a place to show. Words appear only
when there is something to say:

| state | shows |
| --- | --- |
| ran as asked | a green check, nothing else |
| adjusted | what changed: "capped at 100 presses", "read 'numlok' as numlock" |
| failed | why: "'printscreen' isn't a key" |
| waiting | its place: "waiting, 2nd in line" |
| running | a thin progress bar in the viewer's colour |
| paused | "paused for others, next up" |

Casting a vote makes no line. It only fills the vote card, which sits on top
of the chat log without pushing it. Time-outs, going back, and VM2 opening or
switching are system lines in the same log. New lines slide in at the bottom.
Nothing on the stage shifts or collapses when things happen.

**Keyboard.** Large and always visible. Each key shows its command name,
`l_ctrl`, `num7`, `bksp`, not the legend on a real keyboard. Keys light up
when pressed. A mistyped key lights up its nearest real name for a few
seconds.

**How to play.** A card next to the keyboard. It shows what each VM runs and
"LAN only", then the three core commands (click, type, keys; walk, look, mine
in Minecraft; take, all of it, close in its inventory). Under them the other
commands turn, one card every 7 s, the most needed first, and only those that
work on what runs: the admin card only on Windows with UAC, `!p` only with
the guest helper, the playback-speed tip only while live on
YouTube. What the rail already shows (`!revert`, `!unrevert`, `!save`,
`!load`) and the mods' commands have no card. When someone types a command
wrong, its card comes up at once.

**Snapshots.** Small. One row per VM on screen, newest in front on the left.
Each older snapshot is overlapped so about two thirds of it stays visible, and
each is labelled with its age: 1m, 2m, and so on to base. During a revert vote
the target snapshot is highlighted. Next to it, each VM has a small stack of
the bookmarks of the system it runs, by name. Core sends them grouped by
system, `{ os: [{ name, at, thumb }] }`, newest last.

## Commands

Jim's commands, extended, with short aliases. Several per message, 200
characters in total. A target is guest pixels `x y` with 0,0 at the top left,
a square `C7`, or a sub-square `C7.5`.

Keys:

| command | alias | does |
| --- | --- | --- |
| `!key <k>` | `!k` | press and release one key |
| `!combo <k> <k> ...` | | a chord: hold them in order, release in reverse |
| `!combo <a>, <a>, ...` | | up to 6 actions as one turn |
| `!type <text>` | `!t` | type the text, whatever fits in one message |
| `!send <text>` | `!s` | type the text, then Enter |
| `!repeat <k> <n>` | | press a key n times, at most 100 |
| `!hold <k> <ms>` | | hold a key, at most 10000 ms |

Pointer:

| command | alias | does |
| --- | --- | --- |
| `!aim <target>` | | move your own cursor without clicking |
| `!click` | `!c` | the system cursor clicks where your cursor is |
| `!click <target>` | `!c` | aim and click in one go |
| `!rclick`, `!dclick` | `!rc`, `!dc` | right click and double click, same targets |
| `!drag <from> <to>` | `!d` | press, move, release as one action |
| `!press <name>` | `!p` | press the UI element with that name |
| `!scroll <n>` | | mouse wheel |
| `!move <dx> <dy>` | | Jim's relative nudge, kept, at most 100 px |

**Squares.** `!c C7` clicks the centre of square C7. Each square splits into
3x3 sub-squares, numbered 1 to 9 in reading order, 1 top left and 9 bottom
right. `!c C7.5` clicks sub-square 5 of C7. `W93` is rejected with a hint to
write `W9.3`.

**`!combo`.** If every argument is a key name, it is a chord: `!combo ctrl s`,
as on Jim's stream. Otherwise it is a comma-separated list of up to 6 actions
that run as one turn: `!combo c J2, ctrl s, t house`. When it has to pause for
others, it pauses between two steps, never inside one.

**`!press`.** `!press Save` or `!p Save` clicks the element named Save. An icon
or file opens, like a double-click: `!p Apps`. The guest helper finds elements
through MSAA or UI Automation, and on Android through accessibility too,
`!p Calculator`. A button with no name can't be pressed this way. The next step is `!labels`, which numbers the elements on screen so
`!c #12` clicks one.

**Key names.** Jim's names, `l_alt`, `num0`, `num.`, plus aliases like `lalt`,
`altleft` and `numpad0`. A name one letter off is corrected and the line says
so. Anything else is rejected with the nearest valid name. No key is blocked
here. The guest's non-admin account and its policies do the blocking, see
[Protection](#protection).

For games (Minecraft reads them; any system takes them, as the plain keys and
mouse moves they are):

| command | does |
| --- | --- |
| `!walk [s]`, `!back`, `!left`, `!right` | hold W, S, A or D, 1 s unless said, at most 10 |
| `!walk tree` | turn to the nearest one on screen and walk up to it |
| `!sprint [s]` | W with Ctrl under it |
| `!walk 3 jump`, `!sprint 3 jump` | Space held with it: over gaps and two-block steps |
| `!jump`, `!sneak` | Space; Shift, which the game has as a switch (crouch on, off) |
| `!look C7` | turn so what is at square C7 is under the crosshair (the game's 70° view) |
| `!look left 90` | turn by degrees: left, right, up, down; 45 unless said |
| `!look cow`, `!look north` | turn to the nearest one on screen (a mob, an item, a block by name; a tree is its log), or a way |
| `!mine [s]` | hold attack as long as the block under the crosshair takes (the game says) |
| `!mine log` | turn to the nearest log on screen, walk up to it if it is out of reach, and mine it |
| `!hit [n]` | swing, n times at the sword's pace, at most 10 |
| `!use` | right click: place, eat, open a chest |
| `!slot 3`, `!inv` | pick hotbar slot 3; open the inventory |
| `!mv 12 3`, `!mv 12 3 16` | with an item screen up: the stack in slot 12 to slot 3, or 16 of it (swaps, and the rest goes back) |
| `!mv 12` | shift-click slot 12: into the chest, or back into yours |
| `!c 12`, `!rc 12`, `!hv 12` | a click, right click or hover on slot 12 |
| `!d 10 18` | drag from slot 10 to 18: a stack spread over the slots between |
| `!p multiplayer`, `!p lan world` | join the world another VM is in: every world is open to LAN by itself |

The turns and slots come from the game's helper mod, which only reads the game:
where the thing is, where each slot is. It finds only what is on screen and in
plain sight, a block within 8 m and a mob within 24, never behind the player
or through a wall: aim help, not a radar or x-ray. An ore far off in a dark
corner, a few pixels big, is out of its range, so it can't point out what
viewers would miss. The host does every turn and click with
the normal mouse, and asks again after a turn to correct what the mouse's scale
left over.

VMs, votes and the rest:

| command | does |
| --- | --- |
| `!os <os>` | switch the VM you're on to a system by its word (`!os ubuntu`, `!os minecraft`), or a family (`!os windows` picks the newest). Only systems that are set up are offered |
| `!join 1` to `!join 4` | pick which VM your commands go to; a closed one opens when it is the next and the stream allows that many, with what it ran last or a system no VM runs |
| `!close 2` to `!close 4` | close a VM, by vote when others are active; the last open one moves over into its place |
| `!revert [Nm]` | go back to a snapshot, for example `!revert 3m`. `!revert base` is `!reset` |
| `!unrevert` | undo the last revert or load within 10 minutes, or the last reset |
| `!save <name>`, `!bookmark <name>` | bookmark the VM's state under a name, 12 characters at most |
| `!load <name>` | load a bookmark into the VM you're on, from its system first |
| `!reset`, `!revert base` | reset: back to the base snapshot; `!unrevert` brings the old state back |
| `!reboot`, `!restart` | restart the guest |
| `!report <name>` | open a vote to time someone out |
| `!yes <id>`, `!no <id>` | for or against a vote |
| `!pass <id>`, `!veto <id>` | mods only: pass or stop a vote |
| `!keys` | show the keyboard with the key names |

There is no `!help` (it says so): the How to play card on the stage shows the
commands, a card at a time.

There is no `!install`. Typing it replies "no !install · open !p Apps". Apps
go in with ordinary input, see [App catalogue](#app-catalogue).

## Fairness, abuse and votes

Everyday input needs no vote, but it is guarded:

- **Turns.** Each VM has its own queue, taken round robin. Alone, an action
  runs to the end: a long `!t`, a `!repeat`, a `!hold`. Once someone else is
  waiting on that VM, the current turn gets 3 s. Then it pauses, the others
  take their turns, and the rest carries on afterwards. Its chat line shows
  "paused for others, next up".
- **Waiting.** At most 2 commands wait per person, and a third replaces their
  older one. An identical command already waiting is rejected.
- **Rate.** 3 commands per 6 seconds per person.
- **Ceilings.** No single command can tie up a VM. `!repeat` stops at 100
  presses, `!hold` at 10 s, `!combo` at 6 steps, text at what fits in one
  YouTube message, 200 characters, and `!move` at 100 px. Clicks and drags are
  clamped to the screen. A paused command's remainder counts against the same ceiling,
  never more, so one command is at most about 10 s of VM time. Oversized counts
  are clamped with a note on the chat line, "capped at 100 presses", not
  rejected.
- **Words.** Everything typed into a guest goes through the word filter in
  [Protection](#protection).

A **new account** is one the bot first saw less than 5 minutes ago. **Active**
means a person with an accepted command in the last 3 minutes. That count
drives everything: the header, and the size of every vote.

**Stream names.** Everyone gets a stream name built from their YouTube name:
NFKD, strip accents (č to c, ė to e, ū to u), map look-alike Cyrillic and Greek
letters, drop emoji and symbols, lowercase, keep `[a-z0-9_]`, collapse repeated
`_`, at most 20 characters. If nothing is left, it is "viewer" plus 4 digits
from a hash of the channel ID. On a collision it gets a short number. Stream
names go through the word filter too, and a blocked one becomes viewer plus
digits. The same name on YouTube and on Twitch gets a suffix too, so names stay
unique across platforms. The stream name is the only name shown on stream, in
chat lines, cursor chips and votes, and it stays the same per channel ID for
the whole stream. `!report <name>` folds its argument the same way and matches stream
names, or an unambiguous prefix of at least 4 characters. Nobody dodges a
report with emoji, accents or look-alike letters.

**Big changes** are revert, unrevert, reset, reboot, OS switch, save, load and
time-out. They skip the vote only when the asker is the only person active in
chat. Even then a switch or load hibernates the old system, and a revert, load
or reset can be undone, so nothing is lost.
Otherwise a vote opens, sized to activity:

| change | people needed |
| --- | --- |
| revert, unrevert, save | 10% of active, rounded, at least 2, at most 6 |
| time-out | 10% of active, rounded, at least 3, at most 8 |
| reset, reboot, OS switch, load | 15% of active, rounded, at least 3, at most 10 |

A vote never needs more people than are active. With 40 active, a revert
needs 4 and a reset 6. The sizes for save and load are proposed, not decided.

**Votes** are invisible until needed. People agree by repeating the same
command, `!revert` for example, or with `!yes <id>`. `!no <id>` counts
against. Casting a vote makes no chat line. Late, duplicate and new-account
votes are silently not counted. Vote ids wrap at 1000, so vote 2145 shows as
#145. A vote runs 30 seconds.

At most 2 votes run at once. The second shows as a slim one-line row. A third
request gets "two votes are running, try again when one ends". Something that
just passed a vote can't be voted on again for 60 seconds.

**Complaints.** `!report <name>` opens a time-out vote. If it passes, that
person is timed out for 10 minutes through `liveChatBans`. Alone in chat, a
report goes to the mods instead of timing anyone out.

**Mods and owners.** On YouTube and on Twitch alike, a channel moderator is a
mod and the channel owner is the host. Mods can pass or veto any vote with
`!pass <id>` and `!veto <id>`, can blank the stage, see
[Protection](#protection), and are never counted as new accounts. The owner's
chat commands run as the host's: no votes, no limits.

## Snapshots

Chat can roll a guest back to any kept snapshot, memory included, so it comes
back with the same windows open. Taking a snapshot must not freeze the stream.

**Schedule.** Every minute for the last 15 minutes, every 10 minutes for 3
hours, every hour for 24 hours, plus the base of each OS, which is never
deleted: its base state at the desktop, see Base states below. That keeps 57 per guest. All of it is config. Going back to the base
is a reset: `!revert base` is the same command as `!reset`, with the same vote.

**Bookmarks.** `!save <name>`, or `!bookmark <name>`, keeps a VM's state
under a name, filed under the system the VM runs. Each system has its own 5.
The same name on that system replaces the old one; otherwise, when that
system's 5 are full, the vote replaces its oldest and says so. `!load <name>`
looks on the system your VM runs first, then on the other systems. Loading
one from another system switches the VM's OS and loads it in one go, with one
vote, hibernating the old state. Both are big changes. Bookmark names are
folded like stream names and go through the word filter. They are 12
characters at most, `bookmarks.nameMax` in `config/limits.js`; a longer name
is refused with "name too long · 12 at most", not cut. The rolling snapshots
above stay as they are.

**Unrevert.** Before any revert, `!load`, `!reset` or `!unrevert`, the VM's
current state is saved as its undo point. After a revert, load or unrevert it
lasts 10 minutes. After a reset it is also the system's own undo point, and it
stays until that system's next reset. Loading a bookmark of a system that is
hibernated doesn't throw the hibernation away: it becomes a second undo point
of that system, which lasts 10 minutes like the VM's and never replaces the
reset's. `!unrevert` goes back to the VM's undo point while it lasts, and
after that to the newest undo point of the system the VM runs. There is one of
each kind, so `!unrevert` twice goes back and forth. It is voted like a
revert, and no vote when alone. It uses the same live-snapshot path as the
rolling snapshots, so there is no extra pause.

**How.** Ordinary precopy migration to a file, with QEMU's
`pause-before-switchover` capability. No root needed. Per the 11.1 source:

1. vmctl sets `downtime-limit` to one frame and runs `migrate` to a file in
   `data/`. The guest keeps running while QEMU copies RAM, going round again
   for pages the guest dirtied meanwhile.
2. When what's left fits the downtime limit, `migration_completion_precopy`
   stops the VM. Stopping drains and flushes every disk, as `do_vm_stop` in
   `system/cpus.c` shows.
3. `migration_switchover_prepare` parks in the `pre-switchover` state and
   drops QEMU's big lock, so QMP answers while the guest stands still.
4. vmctl swaps a fresh disk overlay in right there with `blockdev-snapshot`,
   then sends `migrate-continue`. QEMU writes the device state and finishes
   the file. The overlay, `state/ov-<time>.qcow2`, is made before the pause,
   with `qemu-img create -b ../run.qcow2`, a relative backing name, and then
   `blockdev-add`. `blockdev-snapshot-sync` would write the sandbox path,
   `/vm/run.qcow2`, as the backing name, and that doesn't resolve on the host.
5. vmctl sends `cont`. `qmp_cont` in `monitor/qmp-cmds.c` takes the disks back
   after a completed migration, and the guest runs on.
6. `run.qcow2` is now frozen at the snapshot, under the overlay. Core copies
   it to `state/<id>.qcow2` with `cp --reflink=always`, which is instant on
   btrfs and shares all the data, and points the copy at `../base.qcow2` with
   `qemu-img rebase -u`. That copy is the snapshot's disk, standing on its own
   on the base.
7. vmctl merges the overlay's few writes since the pause back into
   `run.qcow2` with an active `block-commit`, while the guest runs, and the
   overlay file is deleted. The chain stays `base.qcow2 ← run.qcow2` however
   many snapshots are taken.

The pause is steps 2 to 5. Steps 6 and 7 run with the guest going. If the
merge fails, the overlay stays on top until the next snapshot or the next stop
merges it. Reflink copies are required: core checks for them at start and
won't run without them.

Each snapshot is three files in `data/<os>/state/`: `<id>.mig` for RAM and
devices, `<id>.qcow2` for the disk and `<id>.png`, a `screendump` thumbnail.
The id says what it is, so a restart finds them all again: `r-<time>` for
rolling snapshots, `u<vm>-<time>` for a VM's undo point, `s-<time>` for the
state before a system's reset, `h-<time>` for a kept hibernation, and
`b-<name>-<time>` for bookmarks. `hib.mig` is the system's hibernation. Half-written files are
deleted at start. Measure it as the gap between QEMU's `STOP` and
`RESUME` events. The target is under one frame, 16.7 ms at 60 fps. A desktop
guest changes little memory per second, so the last round is small. A game
that rewrites memory constantly may never get under the limit. S1 measures all
of this, on Vista and again on Windows 10, which is heavier. The pause goes to
the logs, not the stream.

**Measured so far**, on the host with a real sandboxed QEMU 11.1 and a blank
guest (SeaBIOS, no OS):

| what | result |
| --- | --- |
| QMP round trip | median 0.22 ms, p95 0.5 ms |
| live snapshot inside bubblewrap | works: precopy to file with `mapped-ram`, `pause-before-switchover`, overlay swapped in the pause |
| overlay swap with `blockdev-snapshot` | 1.3 ms |
| guest pause, `STOP` to `RESUME` | 15 to 16.7 ms |
| QEMU's own downtime | 7 to 8 ms |
| state file | 2.2 GB apparent, 1.9 MB on disk |

That is at the one-frame target on an idle guest. A busy Vista still needs S1.
The whole snapshot, with the reflink copy and the merge back, took 224 ms on
the same blank guest, measured once by hand.

`background-snapshot` would pause only for device state, which is shorter. It
needs userfaultfd, see [Host](#host), and it gives no moment where QMP can
snapshot the disk inside the pause. `pause-before-switchover` gives exactly
that moment.

**Size.** With `mapped-ram`, every RAM page has a fixed offset in the file, so
a page sent twice overwrites itself instead of growing the file. The file is
sparse: zero pages aren't stored at all, and btrfs zstd compresses the rest. A
busy guest's snapshot is still up to the size of its RAM. Worst case, Vista at
2 GiB every minute writes 2.9 TB a day, enough to wear out a consumer SSD
within a year. Measure real sizes in S1, and stretch the one-minute tier if
they come out big.

**Disk budget**, per system: the rolling snapshots, the base, a hibernated
state, an undo point per VM, its own two undo points, and its 5 bookmarks. Under the disk
cap in [Protection](#protection) the oldest go first.
`snapshots.diskCapGiB` in `config/limits.js`, 400, caps what snapshots and
hibernations take together. `snapshots.diskFloorGiB`, 100, is the free space
always left on the disk. Past either, core deletes the oldest rolling snapshots
and kept hibernations, and the chat log says "Disk nearly full · old snapshots
cleared". Bookmarks, the VMs' undo points, the states from before a reset and
live hibernations are never deleted for space. Under the floor with nothing
left to delete, snapshots stop with "Snapshots off · disk full" and
start again with "Snapshots back on". Sizes are counted per file, so data that
reflinked copies share counts more than once and the budget errs high. Both
numbers are first guesses.

**Memory.** A hibernated guest uses no RAM: its QEMU process exits and the
state lives on disk, so zram isn't needed for it. KSM would merge identical
pages between the two running guests, but switching it on needs root, so it
stays off.

**Restore.** Start a fresh QEMU with the snapshot's disk and `-incoming` from
its RAM file. That takes seconds. Meanwhile the guest's screen greys out with
a small "loading the snapshot" label. Core first takes the undo point, then
stops the guest, or hibernates it if the snapshot is of another system. It
puts a reflink copy of `<id>.qcow2` in place as that system's `run.qcow2`,
starts QEMU with `-incoming defer` and feeds it `<id>.mig` with
`migrate-incoming`. If that fails, it loads the undo point back, and failing
that boots the old system's disk cold. A bookmark loaded over a hibernation
keeps it as the system's undo point, see Unrevert above.

**World saves (Minecraft).** A guest on the GPU can't be migrated, so it has
no RAM to save. Each of its snapshots is a world save instead. The game saves
its open world, copies it inside itself as `vmstream-worlds/<id>` and syncs,
all through its helper (`WORLD SAVE`). Then core reflinks its disk, which now
holds the copy, as `<id>.qcow2` in a pause of a moment. `<id>.json` names the
copy and the world. There is no `.mig`. A copy shares every file that hasn't
changed since the previous copy of the same world (hard links), so it costs
only what changed.

Loading one takes one of two paths. If the machine is running and its disk
still has the copy, the game closes its world (the usual Save and Quit) and
opens the copy (`WORLD LOAD`). That takes about ten seconds and nothing
restarts. Otherwise the snapshot's disk goes in place and boots cold, and the
game opens the copy once its helper answers, about a minute in all. Switching
Minecraft away saves the world and stops QEMU. `hib.json` names the copy, and
switching back boots cold and opens it. It has no base state, so `!reset` is a
cold boot to the title screen. Saves of RAM made before it had the GPU still
load as they were made, in software. So does a disk made before it, whose helper
may have no world saves. A disk made on the GPU says so in `run.gpu.json` beside
it, so it stays on the GPU after the image is rebuilt. `core/slots.js`
`variant()` decides which.

**Base states.** `bin/vmstream base <os>`, or `--all`, saves a system at its
ready desktop, so its first start, `!reset` and `!revert base` resume it in
a few seconds instead of booting cold. It boots the system cold with core's
own command line and sandbox, on its own reflink of the image and in a unit of
its own (`vmstream-base-<os>-vm1`). It waits for the guest helper to answer
(Windows, Android), then for the screen to stay the same for 10 s, not
counting the bands at the top and bottom where the clocks are. It sets the
guest's clock and saves the machine like a hibernation. Four files go beside
`base.qcow2`, which stays untouched:

- `base.state`: RAM and devices.
- `base.state.qcow2`: what that boot wrote, an overlay on `base.qcow2`.
- `base.state.png`: the stage's base card shows it.
- `base.state.json`: where the pointer was, and what the state was made with.

A reset puts a reflink of `base.state.qcow2` in place as `run.qcow2` and
resumes `base.state`, the same way as a snapshot. Core does that only while
the files, `base.qcow2` included, are the ones it was made with, and QEMU's
version and the system's command line (memory, CPUs, devices) are the same.
Otherwise it boots cold, and its log says why: "VM1: vista boots cold:
base.qcow2 was rebuilt after its base state was made; `bin/vmstream base
vista` makes a new one". So after rebuilding an image, or changing its
profile in `config/guests.js`, make its base state again. `base` refuses
while core runs that system or while its image is being built.

**Rebuilding an image.** Every disk of a system's machines (`run.qcow2`, the
snapshots, bookmarks, undo points, hibernations, the base state's disk) is an
overlay on its `base.qcow2`, so a new image may never simply replace it. A
rebuild over an existing image (`images/windows/build.mjs <os> --replace`)
leaves `base.qcow2.new`. Then, with that system on no VM, `node
images/swapbase.mjs <os>` keeps the old image as `base-<date>.qcow2` (a hard
link), points every existing disk at it, and puts the new one in place;
`bin/vmstream base <os>` makes the base state from it. Everything saved before
keeps its old install; a reset or a fresh machine gets the new one. Core keeps
a disk on its own image when it copies it between `run.qcow2` and `state/`.

## Guests

A guest is whatever system the owner gives it on the setup page: an installer or
live ISO, or a disk image. Each one is a folder, `data/<id>/`, with its
`system.json` (`config/systems.js` reads them). The hardware follows from what
it is (`config/hardware.js`): a 98 gets a Cirrus card, a Sound Blaster and a PS/2
mouse; XP an AC97 and an RTL8139; Vista and 7 an AC97; 8 and later a Q35 board
and 4 GiB; Android virtio and 2 GiB; SteamOS UEFI and 6 GiB. A `vm` block in
`system.json` overrides any of it.

| how | for | what happens |
| --- | --- | --- |
| install | Windows Vista and later | installs itself from an answer file, offline, local account |
| hand | 95, 98, 2000, XP, 2003, anything unknown | boots the installer with an empty disk; the owner clicks through in the setup page, then presses Installed. 2000, XP and 2003 get an answer file on a floppy (WINNT.SIF), so they only ask for a product key, if none was given |
| live | Linux, Android, Tiny Core | the ISO stays in the CD drive and the RAM state is the base: no install. Android-x86 answers its first question (which home app) itself, on its Alt+F1 root console; BlissOS has none, so the owner does |
| disk | a disk image (SteamOS's, a VM's) | boots it as it is |

Games are packs (`packs/<id>/pack.json`): Minecraft, Super Mario 64 and Chess
come with it, each a small NixOS that boots into the game.

**PS/2 pointers.** 98 and TempleOS have no absolute pointer, so vmctl moves a
PS/2 mouse and keeps track of where it is by adding up its own moves, one
packet at a time (QEMU holds only five, and merges the rest into the next
event). That is exact as long as the guest doesn't accelerate and the pointer
never runs into an edge, from a known start: the middle of the screen after
TempleOS boots (`bootCentred` in `config/guests.js`, with `mouseScale` for
its half a pixel per count). Every snapshot, bookmark and hibernation keeps
where the pointer was in a small `.json` beside its state, and loading it puts
that back; core also keeps it in the slot's run dir every 5 s, for a core
restart that takes the guest over. Without a known start (98 after a cold
boot), the first move pins the pointer to the bottom-right corner, which can
be a few pixels off. Checked in a dry run on TempleOS: after a reset, a
`!load` and a `!revert`, its own arrow lands on the clicked square's centre.

Any VM can run any of them, switched with `!os` on the VM you're on. Each VM
has its own machine of every system, so several can run the same one. Windows 11 installs without its TPM
and Secure Boot checks.

**Windows 10.** The base image is installed offline with a local account, and
never sees the internet. It is trimmed: search indexing, scheduled scans,
telemetry and Store updates are off, so it idles quietly and snapshots stay
short. It is heavier than the others, so its snapshot pauses get measured
again in S1.

**Sound.** Each guest gets the one sound card its own drivers know, output
only: AC97 for Vista, Intel HD Audio (ICH9, output-only codec) for 10 and
Android, a Sound Blaster 16 for 98, and the PC speaker for TempleOS. The images
are installed with that card in place, so no "new hardware" wizard shows up on
stream, and a snapshot taken with another card doesn't resume. How the sound
leaves the sandbox is under [Streaming](#streaming).

**Clocks.** A guest's clock stands still while its state is saved, so after a
resume it is as far behind as the state is old. The guest helper sets it from
the host's: at once after every resume (a switch back, `!revert`, `!load`,
`!unrevert`, a `!reset` to the base state), after a cold boot as soon as the
helper answers, and every 10 minutes against drift. A guest that won't take it is logged once.

**Shutting down.** Chat can shut a guest down from inside, with Start, Shut
Down or Alt+F4 on the desktop. QEMU runs with `-no-shutdown`, so the guest
only stops; core resets it, it boots from its disk, and chat is told "VM1 ·
Windows Vista was shut down · starting again". A QEMU that ends by itself is
started again the same way. Nothing is lost that wasn't lost by shutting down.

**Licences.** Each Windows needs its own licence. An unactivated one runs out
its activation grace period, and going back to its base resets that clock.

Open for each guest: which display device gives a 960x720 custom mode, among
std VGA, Cirrus and `vmware-svga` with the old VMware driver, and whether the
USB tablet works for absolute input.

## Protection

Protection comes first. A broken guest is cheap because snapshots undo it. What
is expensive is something on stream that earns the channel a strike, a guest
used to hurt someone else, or chat reaching the host. Assume every guest is
hostile, since whoever types in chat controls it.

VM escapes are rare but real. In 2015 VENOM, a bug in QEMU's floppy
controller, let a guest run code on the host with the privileges of the QEMU
process. That's why QEMU gets only the devices a guest uses, runs in a sandbox
that sees almost nothing, and has seccomp on top. An escape should land
somewhere with nothing to take.

**No internet, unless the owner opens it.** Guests sit on a private LAN that
reaches nothing but the other guest and the apps share, see [Network](#network).
A guest with internet is an open browser on stream and a free anonymous proxy
for anyone in chat, so it is off by default. The owner can open the web on the
setup page, and then only through core's proxy (`core/netproxy.js`, at
`10.0.2.100:3128` in every guest): web ports only (80 and 443), names only, never
a private or local address, and either a list of sites or whatever a family DNS
filter resolves. While it is open, the stage blurs a VM that shows nudity, and
any picture of one in chat or the snapshots: a small image model (NSFWJS's
MobileNetV2 on TensorFlow.js, in `stage/vendor`) checks each VM every 1.5 s in a
worker on the stage page itself, so nothing is sent anywhere
(`stage/page/js/nsfw.js`).

**Mining pays nothing.** A miner in a guest can't reach the internet, so it
has no pool to send work to. CPU and memory caps stop it from slowing the
host, and no guest has a GPU.

**Nothing shared with the host.** No shared folders, no clipboard, no USB
passthrough, no audio input, and no socket to the host's PipeWire: guest sound
goes out through a FIFO only, see [Streaming](#streaming). Only the devices a
guest needs.

**QEMU in a box.** Each guest's QEMU runs as your user, from a systemd user
service, inside bubblewrap:

- `bwrap --unshare-all --die-with-parent --new-session --cap-drop ALL` gives it
  its own user, PID, network, IPC and mount namespaces. It can't see or signal
  your user's other processes. Escaping QEMU must give it no network beyond the
  private LAN.
- Its filesystem is `/nix/store` read-only, `~/proj/vmstream/data` read-write,
  `/dev/kvm` and a private `/tmp`. The rest of your user's home, the session bus and
  the Wayland socket don't exist in there.
- `-sandbox on,obsolete=deny,elevateprivileges=allow,resourcecontrol=deny`
  turns on QEMU's own seccomp filter. Spawning stays allowed because the apps
  share's guestfwd starts a connector per connection, and set*id calls are
  allowed because libslirp's child calls setsid() before it runs the
  connector (with `deny`, every apps connection died). They can't raise
  anything: bubblewrap already runs QEMU as your user in its own user namespace,
  with no capabilities and no_new_privs.
- `MemoryMax` and `CPUQuota` on the user service, so a guest can't starve the
  renderer, the encoder or the desktop.
- QMP and VNC are unix sockets in `data/`, never TCP ports.

Not firejail. It's a setuid-root program, so it needs root to install, and it
has had local root holes of its own, CVE-2022-31214 among them. bubblewrap does
the same job with unprivileged user namespaces, which work on the host.

What this gives up against a separate system user: an escape that also breaks
out of the namespaces lands as your user. That takes a QEMU bug and a kernel bug.

**The apps share in a box.** The share runs in bubblewrap too. It sees no host
files except its own cache directory. It is read-only, for example anonymous
FTP that allows only `LIST` and `RETR`, so no `STOR`, `DELE`, `MKD`, `RNFR` or
`SITE`. Names on the share map to catalogue ids, never to host paths, so there
is no path to traverse. Its network is in [Network](#network).

**The bot in a box.** The core process, with the bot inside it, and the stage
server run as user services in their own bubblewrap sandbox. It sees the repo and `data/`,
for the sockets and snapshots, and nothing else of your user's. The stage page and
its websocket listen on 127.0.0.1 only. Stream keys and API tokens live in
`~/.config/vmstream/keys`, outside the repo, which only this sandbox mounts.
They are never logged, and never go in a URL shown anywhere.

**Software rendering, except Minecraft.** virgl hands a guest's OpenGL to the
host driver. That is far more code for a hostile guest to poke at than a plain
framebuffer, and virglrenderer has a history of security bugs. So every guest
renders in software but one. Minecraft ran 13 to 22 frames a second on llvmpipe
with 4 cores, and chat called it laggy. On the host's GPU it holds its 30 fps cap
and its QEMU uses a few percent of a core. The review that let it through:

- Chat can't run code in that guest. It is the game and nothing else: no
  desktop, no terminal, no Apps drive, no internet. Chat's input reaches only
  the game, and the game's commands (`/give`, `/tp`) don't run programs. To
  send the GPU a crafted command stream, someone would have to break the game
  first, then the guest's Mesa or kernel, and only then virglrenderer.
- virglrenderer runs inside that guest's QEMU, in the same box as every guest:
  bubblewrap with its own network namespace, QEMU's seccomp filter, the same
  memory and CPU limits. The box gains only the GPU's device nodes (the render
  node, `nvidia0`, `nvidiactl`), the read-only `/sys` entries that name the
  GPU, and the driver's libraries from the store. No X or Wayland socket.
- A virglrenderer bug lands as your user inside that box, where a QEMU bug lands for
  any other guest.
- It is a profile flag, `gpu` in `config/guests.js`. Only Minecraft has it.
  Its mod caps the game at 30 fps and 6 chunks, so the renderer and NVENC keep
  their share of the card.

The price is state. QEMU can't save a guest with a virgl GPU, so Minecraft's
undo points, bookmarks and hibernations are world saves, see
[Snapshots](#snapshots).

**Disk can't fill up.** `data/` sits inside your user's home, so a runaway snapshot
schedule would fill the home too. The snapshotter has a total size cap and
stops taking snapshots when free space drops under a floor. It deletes the
oldest first and says so in the chat log. The apps cache has its own size cap.

**Word filter.** Everything that would be typed into a guest goes through it:
`!t` and `!s`, letter keys, combos. It folds the text first: NFKD, strip
accents and zero-width characters, map look-alike Cyrillic and Greek letters
and leetspeak, drop punctuation inside a word, join runs of pieces of 2 letters
or fewer ("i d i o t", "id i ot"), collapse repeats. It also checks against the
word the guest is in the middle of, so a word can't be spelled one key or one
message at a time. The list is a separate file that reloads at runtime, plus an
allow-list for real words that contain a listed one. A blocked command shows as
`!t ····` with "blocked word, not typed (1 of 3)", and nothing gets typed. The
third strike in 10 minutes is a time-out. Links, e-mail addresses and phone
numbers are blocked too. Paint and similar can't be filtered, which is what
mods and the panic button are for.

**Panic.** A mod command and a hotkey on the host both swap the stage for a
"be right back" card at once. The guest keeps running behind it. Then a mod
revert, or a vote.

**Inside the guest.** Chat uses a standard, non-admin Windows account, with
shutdown, log-off and drive formatting hidden by policy. This is where keys
get blocked. The bot blocks none. Only the guest helper has admin.

**Black screen.** A guest whose own screen stays black has stopped drawing,
most often a window bomb typed into cmd (`for /l %x in (0,0,0) do start`,
`%0|%0`) that fills Windows' desktop heap. Nobody can fix what they can't see,
so core does (core/blackguard.js): every 15 s it looks at each guest's screen,
after 45 s of black it taps Shift in case a screen saver blanked it, and after
90 s it takes the VM back to its newest snapshot from before, "VM1 back 3 min ·
it went black". `!unrevert` brings the black state back. Black again within 10
minutes goes further back, and with nothing older the system starts over.
Minecraft opts out: it is black while it loads. A guest that crashes outright
boots again by itself (core/slots.js).

**Audit log.** Every command, accepted or not, goes to an append-only log with
the viewer's channel ID and a timestamp. Mods use it to review bans and
appeals. It holds nothing else about viewers.

**Updates.** QEMU comes from pinned nixpkgs. Watch QEMU security advisories and bump
on every fix that touches a device we expose.

## Host console

**Taking a VM.** The host can take a VM. While they hold it, chat's keys,
clicks and big changes for that VM are refused with "host has VM1", and chat's
waiting commands for it are dropped. The tile shows a "Host" badge, with one
system line each way: "Host has VM1" and "VM1 back to chat".

**The console** is a page at `/host`, served by the stage server. The renderer
loads `/` only. It listens on 127.0.0.1 only, and its URL carries a random token
that `bin/vmstream start` and `status` print. It shows the stream view plus:

- an input box that runs chat commands as host, with no votes and no limits
- direct mouse and keyboard on a taken VM, only while the host holds it
- buttons for take and release, restart, reset, revert, switch OS, pause chat
  input, and time out from the report list
- "go live" and "stop" for each destination in `config/outputs.js`
- a live preview of exactly what goes out, from the relay

Pausing chat input ignores chat commands until it is switched back, with one
system line each way.

## Streaming

No OBS. The stream is built from small parts, each its own process, so an
output can be added or changed without touching the rest. YouTube is the main
platform. Twitch is optional and can run at the same time.

| part | what it does |
| --- | --- |
| render | A headless browser renders the stage page offscreen at 2560x1440, 60 fps, on the GPU. Spike S5 picks how. |
| audio | Each guest's sound card writes into a FIFO in its sandbox. Core mixes the two into one steady stream, encoded to AAC. |
| encode | NVENC on an NVIDIA card, one encode per quality profile. Outputs that share a profile share its encode. |
| relay | mediamtx on 127.0.0.1 only. It also gives the host console a live preview of exactly what goes out. |
| outputs | One small `ffmpeg -c copy` process per destination, listed in `config/outputs.js`. |

**Profiles.** YouTube gets 1440p60 H.264 at about 16 to 24 Mbps. Twitch gets
1080p60 at about 6 to 8 Mbps, encoded only while Twitch is on. `h264_nvenc`
and `hevc_nvenc` are present on the host, and a 5 s 1440p60 test encode ran.

**Rendering.** Spike S5 measures three ways and keeps the one with the fewest
dropped frames for the least CPU and GPU: Chromium in a headless wlroots
compositor, captured over PipeWire; Chromium driven frame by frame with the
DevTools protocol's `beginFrame`; or GStreamer's `wpesrc`, which renders with
WPE WebKit.

**Sound.** No guest gets a PipeWire or PulseAudio socket. Each one's QEMU
uses the `wav` backend, which has no input side, and writes 48 kHz stereo
16-bit samples into `/run/vm/audio.fifo` in its sandbox, which is
`$XDG_RUNTIME_DIR/vmstream/vm<n>/audio.fifo` outside. Core holds each FIFO
open for reading all the time, so QEMU never waits to open it. It adds the two
VMs up, 20 ms at a time, with silence for a guest that is quiet, paused or
switched off, and writes raw PCM into `$XDG_RUNTIME_DIR/vmstream/audio/mix.pcm`,
another FIFO, whenever something reads it. It keeps 30 ms in hand from each
guest against timer jitter, and drops back to that when more than 120 ms
piles up, so sound never stays late. The sound cards are output only, one per
system, the one its drivers know: AC97 for Vista, Intel HD Audio (ICH9) with
an output-only codec for 10 and Android, a Sound Blaster 16 for 98 and the PC
speaker for TempleOS.

`out/` takes the mix with `audio.source: 'mix'` in `config/outputs.js`.
The encoder doesn't read the FIFO itself: a small pump in `out/`'s own
process holds it open and serves ffmpeg a steady stream on a unix socket, by
its own clock, with what core wrote or silence while there is none. So the
encoder never waits for core: with core stopped, frozen or restarting, the
picture goes on and the sound is silent (checked by freezing core for 4 s in a
dry run: no gap in either). And core never waits for `out/`: its writes don't
block, and what nobody reads is dropped. In a dry run, TempleOS's `Beep`
reaches the stand-in platform about 80 ms behind the picture.

The mixer runs on a thread of its own in core. QEMU writes into its FIFO from
its main loop and waits when the pipe is full, so a mixer on core's main thread
would freeze a guest playing sound whenever that thread stalled for more than a
third of a second. Checked in a dry run by blocking core's main thread for 2 s
in the middle of a 4 s TempleOS tone: QEMU never waited, and the tone reached
the stand-in platform whole. The picture of the guest does pause for those 2 s,
since the stage's VNC bridge runs on core's main thread.

**Outputs.** YouTube over RTMPS, Twitch over RTMP. `config/outputs.js` is
hot-reloaded: adding or removing a destination starts or stops only its own
process, and the others keep streaming. The host console has "go live" and
"stop" for each one.

**Keys.** Stream keys and API tokens live in `~/.config/vmstream/keys`, outside
the repo. They are never logged, and never go in a URL shown anywhere, the
host console's included.

## Network

The VMs sit on one private L2 segment, so they can play LAN games together.
It must not reach the host's network or the internet. Guests can talk to each
other and to the apps share's FTP port, and nothing else.

The segment is a hub (core/lanhub.js): a QEMU with no machine at all, only
QEMU's own net hub with a port for each VM slot, each a unix datagram socket.
A guest's second NIC sends to its slot's port, and the hub passes every frame
on to all the other ports. It runs sandboxed like a guest, with no network and
no KVM, sees only the LAN's sockets, and lives in a unit of its own, so a core
restart leaves the LAN up. Places can swap (a `!close`), the LAN doesn't care.

Each system has its own MAC on that segment, made from its name, the same in
every VM. A saved state keeps the MAC its NIC had, so with a MAC per VM a
state made in VM1 and loaded in VM2 would share it with VM1's guest. Two VMs
running the same system would share a MAC, so the later one starts off the LAN.

Suggested setup:

- A host bridge with no uplink and no host IP, so the host itself isn't
  reachable from it.
- `ip_forward` off, and nftables dropping any forwarding.
- No NAT and no default route for the guests.
- DHCP from a tiny dnsmasq in its own network namespace, DHCP only, no DNS
  forwarding.
- The apps share is the only other thing on the segment. It runs in its own
  network namespace, with a veth into the bridge and forwarding off. Its
  fetcher runs in a network namespace of its own through pasta, with nftables
  rules there that block loopback and private ranges. It fetches over HTTPS
  only.

A bridge and nftables rules on the host need root to set up, which goes
against [Nothing needs root](#host). A setup without root is proposed in
[Open questions](#open-questions). TempleOS has no networking at all, so it
gets neither the LAN nor the Apps drive.

**Minecraft on the LAN.** Every VM can run Minecraft at once, and all start from
one saved game, so they would have the same address and the same player. After
every start and resume core tells each game's helper which slot it is in (`LAN
1` to `LAN 4`, profile `lanPerSlot`); a root service in the image gives its LAN
card 10.77.0.1 to 10.77.0.4, and the game plays as player1 to player4. The
helper opens every world to LAN as soon as the player is in it, and stops it
asking Mojang to verify who joins, since nobody can offline; only the other VMs
can reach it. Its Apps drive card stays down.

**Checking it.** From each guest:

- `ping 1.1.1.1` fails.
- Pinging the host's LAN IP fails.
- The other guest and the share's FTP port answer.
- Any other port on the share fails.
- DHCP gives an address and no default gateway.

## App catalogue

Chat can install apps, only from a list we control, and only with ordinary
input.

**The list.** The catalogue is only a list, thousands of entries for Windows
installers and Android APKs. Each entry has an id, a name, a version, the
file's upstream URL and a pinned SHA-256. We don't host or mirror the files.

**The Apps drive.** Every guest has the catalogue mounted as a read-only FTP
drive, "Apps" on the desktop, served by the apps share, for example at
`ftp://apps/windows/`. Each system sees its own view of it. Explorer and
Internet Explorer open it in passive mode. Windows' own `ftp.exe` only does
active mode, so it can't use the share. Each Windows image needs "Use Passive
FTP" switched on and a hosts entry that maps `apps` to 10.0.2.100. On Android
an FTP file manager opens the share, not an app of our own; which one isn't
picked yet. A file is fetched from its upstream URL the first time a guest
opens it, checked against its pinned hash, then kept in a small, size-capped
cache. Nothing is fetched or installed ahead of time. How the share is locked
down is in [Protection](#protection) and [Network](#network).

**Installing** works the normal way. `!p Apps` opens the drive.
`!p VLC media player` opens the file, like a double-click. The host fetches it
once and checks the hash, then the app's own setup window appears, and
`!p Install` runs it. There is no install command, no vote and no install
limit. The read-only drive and snapshots are the protection. Uninstalling is a
revert.

The share streams the file to the guest while it downloads, and holds back the
last 256 KiB until the hash checks out. So Explorer's own copy dialog shows
real progress, and a file that fails the check never arrives whole. The fetch
isn't in a chat line, and nothing pops up over the guest.

An entry gets in only if every rule holds.

**Windows.** A household name. Family friendly, with no chat, social features
or web browsing inside it. Its licence allows installing and showing it on a
public stream. It works offline on that Windows version. The installer comes
from the publisher and its hash is pinned. 7-Zip, VLC and Notepad++ pass, since
they're open source. Check which release still runs on each guest.

**Android.** Rated Everyone or PEGI 3. No account needed, works offline.
Catalogue APKs come from the publisher's own channel. The image has Google Play
Services but the Play Store is off, so an app that insists on the Store fails.
The guest is x86 and the image adds no ARM translation, so an app with only ARM
code doesn't run.

## Games

Games are in, installed from the Apps drive like any app. Guests always run in
real time. Fast action games are hard to play through chat because of stream
delay; slow or turn-based games, like Solitaire, Minesweeper and Chess Titans,
suit it best.

**Mouse-look.** 3D games want relative mouse input, which a USB tablet doesn't
give. Game guests also get a PS/2 mouse, and `!look` sends relative moves to
it.

**3D.** Guests render in software, see [Protection](#protection). Frame rate
matters less than it sounds, since chat sees everything seconds late anyway.
Windows 10 is the best fit: Direct3D 10 and 11 run in software through its
built-in WARP, and OpenGL runs through Mesa's llvmpipe `opengl32.dll` dropped
in, so Luanti, or Minecraft if the owner provides a licence, runs slowly but
runs. Ways to get more, in order:

1. Software rendering in the guest, at its 960x720 or 1024x768, scaled up to
   the tile. Spike S4 measures it, on Windows 10 first.
2. virgl on the host GPU, only if software is unplayable and only after a
   security review. Minecraft has it, see [Protection](#protection).
3. A second GPU and the IOMMU switched on, passed through to one guest. Real 3D
   for every game, at the price of a GPU and a guest that talks to real
   hardware.

**Minecraft.** A system of its own (images/minecraft/): the game on a small
Linux, offline (the owner's Microsoft account only proves they own the game), drawn on the host's GPU through
virgl, the one guest that is (see [Protection](#protection)). Its undo points
and bookmarks are world saves, see [Snapshots](#snapshots). Its helper mod tells core whether the game has the mouse
and how long a block takes, and presses menu buttons and items by name (`!p
Options`, `!p torch`). Java runs only there, never on the Apps drive. Luanti,
the free block game, is on the Apps drive for Windows 10 and Android.

## Up to four VMs

One by default; the setup page allows up to four (settings `limits.vms.max`), each
with its own memory. VM1 starts as the system it ran last (else the first one set
up), and `!join 2` opens VM2, `!join 3` VM3 once VM2 is open, and so on. The
open VMs are always VM1 to VMn: `!close` of one before the last has the last
move over into its place (core swaps the places of the two slots; nothing is
copied), and the next `!join` opens what the closed one ran. One nobody uses
for a while closes by itself. Any VM can run any guest:

- `!os <name>` switches the VM you're on, by vote when others are active.
- Each VM has its own machine of every system (`data/<os>@vm<n>/`), so several can run the same one.
- The system switched away from is hibernated, not deleted. `!os <old>` brings
  it back.
- `!reset`, or `!revert base`, goes back to the base snapshot, the last card
  in the VM's snapshot stack. The old state is kept as the system's undo point
  until its next reset, and `!unrevert` brings it back.
- `!load <name>` brings back a bookmark, switching OS if needed.

Viewers pick a VM with `!join 1` to `!join 4`, and each VM has its own
queue. They all share a private LAN, so they can play LAN games together, see
[Network](#network). The layouts and the moves between them are in
[The stage](#the-stage).

Each VM needs its own guest memory, 1 to 4 GiB. The other cost is
readability: a 1280x960 tile has under half the pixels of the 1920x1440 one,
and a 960x720 one a quarter.

## Build order

Spikes first. Each answers a question the design depends on.

| spike | question | done when |
| --- | --- | --- |
| S1 | Snapshots with a consistent disk and a pause under one frame, from inside the sandbox? | A sandboxed Vista guest snapshots every minute for an hour, every `STOP` to `RESUME` gap stays under 16.7 ms, five random restores boot clean, and sizes are written down. Then the same on Windows 10. |
| S2 | Vista at 960x720 with absolute input? | The guest runs at 960x720, or 1024x768 if no custom mode works, `usb-tablet` clicks land where aimed, and noVNC shows it in a page. |
| S4 | Is a 3D game playable in software? | Luanti's frame rate is measured on Windows 10 with WARP and llvmpipe, at the guest's mode, and chat can play it. Otherwise the next path in [Games](#games) has been tried. |
| S5 | Which renderer keeps 2560x1440 at 60 fps? | Chromium in a headless wlroots compositor over PipeWire, Chromium with CDP `beginFrame`, and GStreamer `wpesrc` each render the stage page for 10 minutes into NVENC. Dropped frames and CPU and GPU cost are written down, and one is picked. |

**Phase 1.** One Vista guest. Chat to QMP. The stage at 2560x1440 with viewer
cursors, aiming aids, chat log, keyboard, How to play card and snapshots.
Votes for revert, reset, reboot and time-out. Snapshots. Hot swapping of the
page and the bot. The streaming pipeline from [Streaming](#streaming), with
the S5 renderer, NVENC, the relay and a YouTube output. Twitch chat and a
Twitch output can come in phase 1 too, since both are optional. Everything in [Protection](#protection). Done after a
one-hour test stream with friends with no visible freeze and no big change
made without a vote while others were active.

**Phase 2.** The private LAN, the apps share and the Apps drive, the guest
helper with `!press`, and VM2 with 98 once the owner has its product key. XP
is dropped.

**Phase 3.** Android, Windows 10 and TempleOS, and 3D games on whichever S4
path won.

## Code

`bot/` holds the rules and does no chat or QEMU I/O of its own: `parser`,
`gate`, `arbiter` and `turns`, `votes`, `wordfilter`, `names`, `people`,
`machines` and `snapshots`. Its state is all in the object `state.js`
describes, which core keeps; a new version that needs more adds it in
`upgradeState()`. Core implements the ports in `bot/ports.js` and feeds chat
to `gate.handle()`.

`ingest/` reads chat and times people out: `youtube.js` and `twitch.js`, with
`index.js` starting whichever `config/chat.js` turns on. Network access goes
through a small interface, so the tests run on recorded fixtures and never
touch the network. The host console calls `gate.hostTake()`,
`hostRelease()`, `hostRun()`, `hostPauseChat()` and `hostTimeOut()`.

`bin/vmstream` starts and stops the whole thing as systemd user units, which
outlive the terminal and restart on failure: `vmstream-core` (`node
core/main.js`), `vmstream-out` (`node out/index.js`) and `vmstream-apps`
(`node share/launch.js`, the guests' Apps drive; not with fake guests), plus
`vmstream-sink`, a second local mediamtx standing in for YouTube, during a
dry run. The dry run gives `out/` a generated copy of `config/outputs.js`
whose only destination is that stand-in, so it can't reach a platform. With
no guest image yet it runs fake guests: small VNC servers on the VMs' sockets
that chat's clicks paint on. `live youtube on|off` flips `enabled` in
`config/outputs.js`, after checking the key file is there and private.

`core/` drives the VMs and serves the stage. `main.js` starts everything:
config, ingest, the bot's gate, the VM slots and the stage server
(`stage/server.js`, in the same process), ticks the votes every second and
takes the rolling snapshots on the schedule. One process keeps both kinds of
hot swapping: the page's files swap in the browser, the bot's code in
`botloader.js`, and the stage's state and the VMs never restart for either.
It tells the stage everything the page draws: the bot's lines, votes, cursors
and hints through the Stage port; the pointer and keys as vmctl sends them,
with who sent them; which system runs where; each change's progress line;
snapshots, the undo point and bookmarks; and the active count. `slots.js` starts, switches, hibernates and
stops each slot's QEMU. `snapshots.js` takes, finds, restores and prunes
snapshots. `actions.js` carries out the bot's big changes, one at a time per
VM; if one fails, chat gets "VM1 · switch failed" and the bot is told what
really runs. `ports.js` has the guest keyboard and mouse the bot uses, and the
host console's. `fake.js` has the fake disk, launcher and vmctl, for the
tests and for `--fake-guests`. `base.js` makes the base states for
`bin/vmstream base`, with `slots.js` in a data folder of its own.
`botloader.js` reloads `bot/`: it imports every file again under a new
version, builds a new gate over the same state and hands the VMs' turns over.
`disk.js` wraps `qemu-img` and reflink copies, `launch.js` starts each
QEMU as a transient systemd user service, and `vmctl.js`, `qmp.js`,
`qemu.js` and `sandbox.js` are the QEMU side. Run it with
`node core/main.js` inside `nix-shell`. `bot/` reloads a moment after a file
there is saved, and SIGHUP reloads it at once. Status lines for the host, such
as "bot code refused", go to the log for now. SIGINT or SIGTERM
hibernates every VM first. SIGUSR2 leaves them running, and the next start
takes them over, which is how a change to core itself goes in without the
guests noticing. `!press` works on the systems with a guest helper once it
runs in them; on TempleOS the chat line says it can't press by name there.

Config lives in `config/`: `limits.js`, `aliases.js`, `catalogue.js` and
`words.txt`, next to core's `guests.js`. The bot reloads them when they
change, see [Hot swapping](#hot-swapping). A change to `guests.js` applies the
next time that system boots.

Tests use Node's own runner, with no npm packages:
`node --test 'bot/**/*.test.js' 'ingest/**/*.test.js'`, and inside
`nix-shell` `node --test 'tests/core/*.test.js'`. The core tests run the
orchestrator on fakes, a live reload of `bot/` with a turn in flight, and a
real sandboxed QEMU with blank disks: two live snapshots, a switch to another
system and back, a revert to the first snapshot and its undo, a reset and its
undo, and a restart that takes the guest over, in about 6 seconds. They
skip without KVM or reflink copies. `VMSTREAM_E2E=1 node --test
tests/core/dryrun.test.js` runs `bin/vmstream dry-run --fake-guests` end to
end on the GPU and checks that what the host console does shows up in the
frames arriving at the stand-in. On Node 24, `node --test bot/` doesn't
look inside a directory, so give it the pattern.

## Decisions

Made at the start:

- QEMU/KVM on the host, not VirtualBox, for short-pause snapshots and held
  buttons over QMP.
- Nothing needs root, the network bridge aside. Everything runs as your user,
  sandboxed with bubblewrap.
- Everything viewers see is one HTML/JS page at 2560x1440. No OBS: a headless
  browser renders it on the GPU, NVENC encodes it, and one small process per
  destination sends it out.
- YouTube is the main platform. Twitch is optional and can run at the same
  time, for chat and for the stream. Outputs are modular.
- Chat is read without npm packages or API quota; time-outs use the official
  APIs. Owners are the host and moderators are mods, on both platforms.
- Hot swapping. The page holds no state and can be reloaded or restyled
  mid-stream. The bot's code and config, such as commands, limits, vote sizes
  and the catalogue, reload without restarting and without losing queues,
  votes, names or strikes. One process, with state kept in core.
- One VM by default, up to four as a setting. Each can run any system set up, several the same one. A system that is switched away from,
  reset or replaced by a load is kept, not deleted: switched away, it is
  hibernated; reset, or with a bookmark loaded over its hibernation, its state
  becomes its undo point.
- Five named bookmarks per system, on top of the rolling snapshots. Names
  are 12 characters at most.
  A revert or load can be undone for 10 minutes with `!unrevert`, a reset
  until that system's next reset.
- Guests run at 1024x768, or 960x720 with a custom mode, scaled up to the
  tile.
- A plain, neutral overlay. osu! inspires the cursor and nothing else. Rail
  text at least 16 px, no status by colour alone, no debug numbers on stream.
- Everyday input needs no vote. A turn runs to the end until someone else
  waits, then gets 3 s before it pauses for them. Every command has a hard
  ceiling, about 10 s of VM time at most.
- One stream name per channel ID, folded from the YouTube name. Reports match
  stream names.
- Everything typed into a guest goes through a folding word filter, with a
  time-out on the third strike in 10 minutes.
- Big changes need a vote sized to activity, unless the asker is the only one
  active. At most two votes at once.
- No install command. The catalogue is a list of upstream URLs and pinned
  hashes, not files. Guests see it as a read-only Apps drive, and each file is
  fetched on first open, checked and cached. Chat installs with ordinary
  input. The read-only drive and snapshots are the protection.
- Guests have no internet unless the owner opens it (web only, through core's
  proxy, a site list or a family DNS filter, with the nudity blur). The VMs
  share a private LAN that reaches only each other and the apps share.
- Guests render in software, but Minecraft, on virgl after a security review
  (Protection). Passthrough only after one of its own.
- VM data lives in `data/` (or `$VMSTREAM_DATA`).
- Games are in, from the Apps drive, always in real time. No Linux guest, no
  shared Minecraft account. Luanti is the free option.
- The host can take a VM, and has a console on localhost that skips votes and
  limits.
- Each Windows guest needs its own licence.

## Open questions

- How short the switchover pause gets on a busy guest. S1.
- Display drivers and custom modes for each guest. S2.
- YouTube's web chat endpoint is unofficial and can change without notice. If
  it breaks, the fallback is the official `liveChatMessages.list` and its
  quota.
- Which renderer S5 picks.
- The exact bitrates within the profile ranges, after a test stream.
- The suggested network needs root once, for the host bridge and the nftables
  rules, against [Nothing needs root](#host). Proposal, not decided: each guest
  gets QEMU user-mode networking with `restrict=on`, so no outbound at all,
  plus `guestfwd` rules that pipe the share's IP and port to a unix socket
  served by the sandboxed apps share: the FTP control port and a small fixed
  PASV port range. A second NIC links the VMs through a hub, with `-netdev dgram`
  over unix sockets (core/lanhub.js). That is pure userspace, works inside
  bubblewrap, and needs no bridge or nftables. Static IPs on that NIC.
- Chat's Windows account isn't an admin, and most setup programs want one.
  Proposal, not decided: chat's account is an admin with UAC on, and chat
  clicks the UAC prompt like any button, since QMP input reaches the secure
  desktop. The guest is isolated and snapshotted anyway. UAC exists on Vista
  and 10; on 98 the account would simply be an admin.
- Vote sizes for `!save` and `!load`.
- When a VM closes by itself. The earlier draft wanted 20 active people for
  ten minutes before VM2 could open, and closed it after ten minutes under ten.
- Which snapshot a bare `!revert` goes back to.
- Which Android file manager opens the apps share. Material Files is likely.

## References

- Jim's bot, [github.com/Jimhasaburger/youtube-chat-vm](https://github.com/Jimhasaburger/youtube-chat-vm),
  `main.py` and `scancodes.json` on `main`, read on 2026-09-24. If we reuse any
  of it, credit him as his README asks.
- osu!'s menu cursor, for the cursor motion.
- QEMU 11.1.0: `qapi/migration.json` for `pause-before-switchover`,
  `mapped-ram`, `downtime-limit` and `background-snapshot`;
  `migration/migration.c` for `migration_completion_precopy` and
  `migration_switchover_prepare`; `system/cpus.c` for `do_vm_stop`;
  `monitor/qmp-cmds.c` for `qmp_cont`; `system/runstate.c` for the
  `postmigrate` to `running` transition; `util/userfaultfd.c` for `uffd_open`.
