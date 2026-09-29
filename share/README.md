# Apps share

The read-only "Apps" FTP drive every guest sees. It serves the entries in
`config/catalogue.js`, fetches each file from its upstream URL the first time a
guest opens it, checks it against the pinned size and SHA-256, and keeps it in a
size-capped cache. A few files are built on this host instead (see Local files).
Node 24, no npm packages.

| file | does |
| --- | --- |
| `ftp.js` | the FTP server: sessions, passive data ports, replies |
| `vfs.js` | the virtual tree: `/windows/<kind>/<file>`, `/android/<kind>/<file>` (kind: `games`, `programs`, `music`, `pictures`), path rules, LIST/MLSD formats |
| `catalogue.js` | loads, checks and hot-reloads `config/catalogue.js`; one view per guest system |
| `cache.js` | `data/apps-cache/`: verified files named by hash, LRU under a cap |
| `localfiles.js` | `data/apps-local/`: files built here, served only while they match their pin |
| `local/*.mjs` | the builds of those files, from pinned inputs (`local/lib.mjs`: downloads, zips) |
| `fetcher.js` | the fetcher process, the only part with a network; `pin` to hash a new entry |
| `main.js` | the FTP server process |
| `launch.js` | starts both processes, each in its own bubblewrap |

## How guests reach it

Each guest's QEMU uses user networking with `restrict=on`. Its `guestfwd`
rules send every TCP connection to `10.0.2.100:21` and `10.0.2.100:30000`
to `30009` through `socat - UNIX-CONNECT:/run/apps/<port>.sock` inside the
guest's sandbox (see `core/qemu.js`). The share listens on those unix sockets
and never opens a TCP port. The guest thinks it talks to `10.0.2.100`.

On the host, under `$XDG_RUNTIME_DIR/vmstream/apps/`:

```
apps/21.sock, apps/30000.sock ... 30009.sock           every entry (for today's core)
apps/<system>/21.sock, 30000.sock ... 30009.sock       only that system's entries
```

`<system>` is a `config/guests.js` id: `win98`, `xp`, `vista`, `win10`,
`android`. TempleOS has no network and no drive. Each view has its own 10
data ports.

## Running

Inside `nix-shell`: node has to come from `/nix/store`, and bwrap, pasta and nft
from its PATH.

```
systemd-run --user --unit vmstream-apps -p MemoryMax=512M -p CPUQuota=100% \
  -p TasksMax=64 -p Restart=on-failure -- node share/launch.js
```

`launch.js` creates `data/apps-cache`, `data/apps-local`, `$XDG_RUNTIME_DIR/vmstream/apps` and
`$XDG_RUNTIME_DIR/vmstream/apps-fetch`. It then starts the fetcher and the
server, and exits when either one does, so the unit restarts both. Don't delete
`apps/` or its subdirectories while guests run: their sandboxes bind those
directories, not the socket files, so a restarted share is picked up but a new
directory isn't.

## Sandbox

Two processes, so that the one with a network writes no files, and the one
that writes files has no network.

**Server**, which talks to hostile guests. It has no network namespace access
at all: unix sockets on bind mounts are the only way in or out. It sees:

- `/nix/store`, read-only
- its code and `config/`, read-only
- `data/apps-cache`, read-write
- `data/apps-local`, read-only
- the apps socket dir, read-write
- the fetcher's socket dir, read-only

It sees nothing else of yours.

```
bwrap --unshare-all --die-with-parent --new-session --clearenv --cap-drop ALL \
  --ro-bind /nix/store /nix/store --proc /proc --dev /dev --tmpfs /tmp --setenv HOME /tmp \
  --ro-bind ~/proj/vmstream/share /app/share --ro-bind ~/proj/vmstream/config /app/config \
  --bind ~/proj/vmstream/data/apps-cache /cache \
  --bind $XDG_RUNTIME_DIR/vmstream/apps /run/apps \
  --ro-bind ~/proj/vmstream/data/apps-local /local \
  --ro-bind $XDG_RUNTIME_DIR/vmstream/apps-fetch /run/fetch \
  --chdir / \
  -- /nix/store/…-nodejs-24…/bin/node /app/share/main.js \
     --sockets /run/apps --cache /cache --fetcher /run/fetch/fetch.sock \
     --catalogue /app/config/catalogue.js --local /local --ip 10.0.2.100 --ports 21,30000,…,30009
```

**Fetcher**, which talks to upstream servers. It writes nothing but its one
socket. It sees `/nix/store`, its code and `config/`, and
`share/sandbox/resolv.conf`, all read-only. Node's bundled CA list stands in
for the host's. Its network is a namespace of its own, and it goes through three
layers:

1. **pasta** makes a user and network namespace and relays outbound connections
   through the host's sockets. Nothing maps back to the host:
   - `--no-map-gw`: the gateway isn't the host
   - `-t -u -T -U none`: no port forwarding either way, so the host's loopback
     ports don't show up on the namespace's loopback
   - `-4`: IPv4 only, since the host has only ULA IPv6
   - the namespace's address, `10.0.3.2`, isn't the host's, so the host's LAN IP
     is just another blocked address
   - DNS goes to `169.254.53.53`, which pasta relays to the host's first
     nameserver
2. **nft**, run by `sh` as root of that namespace, loads
   `share/sandbox/fetcher.nft`. Outbound, it allows DNS to `169.254.53.53` and
   TCP port 443 to public addresses, and nothing else. It rejects:
   - 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24,
     192.168/16, 198.18/15, multicast and 240/4
   - `::` and `::1`, v4-mapped, fc00::/7, fe80::/10 and ff00::/8

   The rules reject rather than silently drop. Nothing leaves the namespace
   either way, but connect() fails at once with EHOSTUNREACH instead of hanging.
   Inbound, only established traffic gets in.
3. **bwrap** then shares that namespace (`--share-net`), inside a user namespace
   of its own, with every capability dropped. The fetcher can't change the rules:
   the test tries `nft flush ruleset` from inside and is refused.

```
pasta --config-net --quiet -4 -a 10.0.3.2 -n 24 -g 10.0.3.1 --no-map-gw \
    -t none -u none -T none -U none --dns-forward 169.254.53.53 \
    --no-dhcp --no-ndp --no-dhcpv6 --no-ra --no-icmp -- \
  /bin/sh -c 'nft="$1"; rules="$2"; shift 2; "$nft" -f "$rules" && exec "$@"' fetcher-init \
    /nix/store/…-nftables-…/bin/nft ~/proj/vmstream/share/sandbox/fetcher.nft \
  bwrap --unshare-all --die-with-parent --new-session --clearenv --cap-drop ALL \
    --ro-bind /nix/store /nix/store --proc /proc --dev /dev --tmpfs /tmp --setenv HOME /tmp \
    --share-net --unshare-user --uid 1000 --gid 1000 \
    --ro-bind ~/proj/vmstream/share /app/share --ro-bind ~/proj/vmstream/config /app/config \
    --ro-bind ~/proj/vmstream/share/sandbox/resolv.conf /etc/resolv.conf \
    --bind $XDG_RUNTIME_DIR/vmstream/apps-fetch /run/fetch \
    --chdir / \
    -- /nix/store/…-nodejs-24…/bin/node --use-bundled-ca /app/share/fetcher.js serve \
       --socket /run/fetch/fetch.sock --catalogue /app/config/catalogue.js
```

The server sends the fetcher a catalogue id and hash, never a URL. The fetcher
looks the URL up in its own copy of the catalogue. It follows at most 5
redirects, https only, and refuses IP literals, `localhost` and URLs with
credentials. It sends back exactly the listed number of bytes or fails. The
server hashes as it writes to `cache/tmp/`, and renames the file into the cache
only when size and hash match.

What's left: a DNS name in the catalogue could still point at a public address
chat shouldn't reach, but only catalogue entries are ever fetched, and only
over port 443.

## FTP

Anonymous only: `USER anonymous` or `USER ftp`, any password. Passive only.

Allowed: USER, PASS, SYST (`215 UNIX Type: L8`), FEAT, OPTS UTF8, HELP, NOOP,
PWD/XPWD, CWD/XCWD, CDUP/XCUP, TYPE A/I/L 8, MODE S, STRU F, PASV
(`227 … (10,0,2,100,117,48)` and on), EPSV (`229 (|||30000|)`), LIST, NLST,
MLSD, MLST, SIZE, MDTM, REST, RETR, ABOR, QUIT. ftp.exe sends the X-forms.

Refused, always 5xx, before or after login:

- writes, `550 read-only`: STOR, STOU, APPE, DELE, MKD/XMKD, RMD/XRMD, RNFR,
  RNTO, ALLO, MFMT, MFCT, MFF, SMNT, CHMOD
- active mode, `502`: PORT, EPRT, LPRT
- everything else, `502` or `500`: SITE, ACCT, REIN, STAT, AUTH, HOST and the
  rest

**Paths** name catalogue entries only. `.` and `..` resolve lexically and stop
at `/`. Backslashes and `%` are ordinary characters, so `..\x` and `%2e%2e`
are names that don't exist. Anything over 255 characters, any control
character (NUL included), non-ASCII text, or more than three levels names
nothing. Lookups try the exact case first, then ignore case. Nothing a guest
sends is echoed in a reply or used as a host path. Cache files are named by
their SHA-256.

**LIST** uses vsftpd's `ls -l` layout, with the year form of the date, which
the wininet, Commons Net and curl parsers all read. Leading options (`LIST -a`,
`LIST -la /windows`) are dropped, and `*` and `?` work in the last part. **RETR**
always sends the exact bytes, in TYPE A too, as vsftpd does by default. **SIZE**
and **MDTM** come from the catalogue, so they need no fetch.

**First open: verify before send.** A guest never gets a byte of a file that
hasn't been checked. Installers keep their code at the start, so any wrong
prefix could be dangerous. On RETR of a file that isn't cached, the share
downloads it into `cache/tmp/`, hashing as it writes. It checks size and
SHA-256, renames it into the cache, and only then opens the data connection.
Nobody reads the temp file. A wrong file never gets past the check: not one
byte of it goes out, whatever its size.

While the file downloads, the RETR gets its reply in one of three ways:

1. **Quiet**, for up to 5 s. Most files are done by then and get a plain 150
   and the file. Failures get a plain `550` or `451`.
2. **Too slow to wait for.** The share estimates the rest from the speed so
   far. If it won't be done within `waitS` (30 min), the guest gets a clean
   `450 <file> is still downloading, open it again in a moment.` with no 150.
   The fetch goes on, and the next open is a cache hit.
3. **Worth waiting for.** A multi-line 150 with a progress line every 3 s,
   ended once the file is checked:

   ```
   150-Fetching vlc-2.2.8-win32.exe from get.videolan.org
    12.3 of 28.5 MB
    20.1 of 28.5 MB
   150 Checked against the list, sending vlc-2.2.8-win32.exe (29868792 bytes).
   226 Transfer complete.
   ```

   If the estimate was wrong and `waitS` runs out, the reply ends
   `150 Still downloading.` and then comes the same 450. Continuation lines
   start with a space, so no parser takes them for the end of the reply. The
   size appears only on the last line, so a 150 that ends in failure reads as
   an empty transfer followed by that failure.

A started fetch always runs to the end: a guest that gave up, timed out or sent
ABOR finds the file cached when it opens it again. Starting fetches is still
capped by `fetchesPerHour` and `fetchesAtOnce`, and a fetch with no new bytes
for 120 s fails. SIZE, LIST and MDTM come from the catalogue, so they never
wait. Two guests opening the same file share one fetch. A failed file is
refused for `retryAfterS` without fetching again.

| reply | why |
| --- | --- |
| `550` | the file didn't match the list |
| `451` | the download failed |
| `450` | still downloading, or the system's fetch limit for the hour is used up |
| `452` | no room in the cache or on the disk |

**How long clients wait for a reply.** These are from each client's own docs
or source. Only curl was also measured.

| client | waits for a reply | progress lines reset it? | source |
| --- | --- | --- | --- |
| wininet: Explorer and IE on 98 SE (IE 5), XP (IE 6), Vista (IE 7) | 60 min by default, `ReceiveTimeout` under `HKCU\…\Internet Settings` | not documented: the timeout is "to receive a response to a request", on FTP the control channel, so assume no | [KB 181050](https://mskb.pkisolutions.com/kb/181050), [WinINet option flags](https://learn.microsoft.com/en-us/windows/win32/wininet/option-flags) |
| wininet on Windows 10 (IE 11) | not documented: KB 181050 stops at IE 8 | as above | set `ReceiveTimeout` to `3600000` in the Windows 10 image so it's known |
| Material Files 1.7.5 (Apache Commons Net 3.13.0) | no limit: it sets no timeout, and Commons Net's default read timeout is 0, meaning none. Only connect has a 60 s limit. | n/a | [Client.kt](https://raw.githubusercontent.com/zhanghai/MaterialFiles/master/app/src/main/java/me/zhanghai/android/files/provider/ftp/client/Client.kt), [Protocol.kt](https://raw.githubusercontent.com/zhanghai/MaterialFiles/master/app/src/main/java/me/zhanghai/android/files/provider/ftp/client/Protocol.kt), [SocketClient.java](https://raw.githubusercontent.com/apache/commons-net/rel/commons-net-3.13.0/src/main/java/org/apache/commons/net/SocketClient.java) |
| curl 8.22 (tests only) | 60 s, and the CLI can't change it | no: the timer resets only when curl sends a command. Measured: it gave up at 60.1 s inside a multi-line 150. | [CURLOPT_SERVER_RESPONSE_TIMEOUT](https://curl.se/libcurl/c/CURLOPT_SERVER_RESPONSE_TIMEOUT.html), [pingpong.c](https://raw.githubusercontent.com/curl/curl/master/lib/pingpong.c) |

So none of the guest clients is expected to time out before `waitS` (30 min),
and the 450 is only for downloads longer than that. The progress lines help
only clients with a per-read socket timeout, which none of these has. They
cost nothing, and they show the fetch in `ftp.exe` and curl `-v`.

**Limits** per system, in `config/catalogue.js` under `share`, hot-reloaded:
the cache cap, the free-disk floor, fetches at once, new fetches per hour, the
longest wait (`waitS`), sessions, and the idle timeout. One more is for the
whole share: `fetchMaxMbps`, the fetcher's download speed for all fetches
together, in megabits a second (40 by default, 0 for no cap), so a first open
of a big file doesn't take the line from the stream. Also fixed: 1 KiB per command line, 16 queued
commands, 30 s for the data connection, 60 s for an unused PASV.

## Clients

The supported path is Explorer, or IE on 98, in passive mode, and Material
Files on Android.

| client | notes |
| --- | --- |
| Windows 98 IE, XP and Vista Explorer, Windows 10 Explorer | wininet. It uses PASV only when "Use Passive FTP" is on: Internet Options, Advanced, or `HKCU\Software\Microsoft\FTP` `Use PASV`="yes". IE7 and later default to on. Set it in each guest image, and check it there. |
| ftp.exe, command line | Known limit: it has no passive mode, see below. |
| Material Files on Android | Apache Commons Net: MLSD, PASV, TYPE I, UTF-8, REST when FEAT lists it. All handled. See [Android](#android). |
| curl | used to check the server through real socat connectors, see Tests |

The Windows images should map `apps` to `10.0.2.100` in their hosts file, so
`ftp://apps/windows/` works, and put an "Apps" shortcut to it on the desktop.
Each Windows image should also set `ReceiveTimeout` (DWORD, milliseconds) under
`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings` to
`3600000`, so every Windows version waits the documented 60 minutes, including
Windows 10, where the default isn't documented.

### Known limit: ftp.exe

Windows' command-line `ftp.exe` only does active mode, on 98 through 10. It
has no `passive` command, and `quote pasv` doesn't change what it sends for
data. The share is passive only, so from ftp.exe:

- login, `cd`, `pwd` and `quote size <file>` work
- `ls`, `dir`, `get` and `mget` send PORT and get
  `502 Active mode is off, use PASV.`

This stays as it is. Making it work would mean connecting into the guest for
every transfer. QEMU 11.1 could do that through a unix socket with
`hostfwd_add`, driven by core, but that's a second channel between share and
core for a client nobody needs: chat opens the drive in Explorer with
`!p Apps`.

### Android

Android-x86 9 and BlissOS have no FTP client, and Chrome dropped FTP. The
Android image uses **Material Files** (`me.zhanghai.android.files`) as its Apps
drive:

- **Licence and trust.** Free software, GPL-3.0, with no ads, trackers or
  account. It's on F-Droid with no anti-features.
- **Offline.** It doesn't need Google Play Services, which a bare Android-x86
  image lacks.
- **Builds.** Its APKs include x86 and x86_64 code.
- **Version.** F-Droid on 2026-09-24 has 1.7.5 (versionCode 40, 22 Sep 2026),
  which needs Android 6.0+. 1.7.4 needs 5.0+. Android-x86 9 is Android 9.0
  (API 28), so both run. Pin 1.7.5, and pin its APK's SHA-256 when the image
  is built.
- **FTP client** (source read, not run), all within what the share serves:
  - Apache Commons Net, passive mode by default
  - UTF-8 control encoding
  - binary transfers
  - MLSD listings
  - REST when FEAT lists it
  - anonymous login, sent as `anonymous`/`guest`
  - no reply timeout, so it waits out any fetch; see "How long clients wait
    for a reply"

The Android image is set up this way by `images/build.mjs android`
(`images/android.js`):

1. Material Files 1.7.5 from F-Droid, SHA-256 pinned. The build gets it over
   this share, like any app: guestfwd in the production QEMU command line to a
   local share that serves only that APK. The hash is checked on the host and
   again in the guest before `pm install`.
2. Add storage, FTP server, through Material Files' own screens:
   - protocol FTP, host `10.0.2.100`, port 21
   - path `android` (relative, so the drive opens straight on `/android`)
   - authentication Anonymous
   - mode Passive, encoding UTF-8 (its defaults)
   - name `Apps`, added with "Connect and add", so the build fails if the
     share can't be reached
3. "Read remote files for thumbnail" off (`key_read_remote_files_for_thumbnail`
   in its preferences). Otherwise listing the drive would read every APK for
   its icon, which would fetch every file ahead of time and use up the hourly
   fetch limit.
4. Install unknown apps allowed for Material Files (`appops set …
   REQUEST_INSTALL_PACKAGES allow`), so opening an APK from the drive starts
   the package installer. Chat then presses Install like on Windows.
5. An "Apps" item on the first home screen that opens the drive. Material Files'
   own "Create shortcut" labels it `android` (the folder's name) and Launcher3
   puts it on the second screen, so the build writes a Launcher3 shortcut
   labelled `Apps` with the same intent (`PATH_URI=ftp://anonymous@10.0.2.100/android`)
   where the Play Store icon was. `!p Apps` finds it.

Checked by the build: the drive lists the APK; opening it hands it to the
package installer (which is then cancelled); the thumbnail setting is still off
after a reboot. One oddity: a USB-tablet click on the right half of Material
Files' "Install / View" dialog's INSTALL button was ignored, reproducibly, while
a click on its left half, or an injected touch or mouse tap anywhere on it,
worked. Other buttons took tablet clicks everywhere.

## Catalogue

Fields are documented at the top of `config/catalogue.js`: id, name, version,
platform (`windows`, `android`, `music` or `pictures`), folder (`games` or
`programs`; left out for music and pictures), os (the systems it runs on),
filename, url, sha256, size, and an optional date.
Each guest sees its own platform's folder (`/windows` or `/android`, where the
guests' Apps shortcuts open), and in it `games`, `programs`, `music` (songs)
and `pictures` (wallpapers), each once it has something for that guest. Music
and pictures are for every system.
`share/catalogue.js` checks all of them.
The bot's own check (`bot/config.js`) covers id, name, version, os, url and
sha256. To add an entry:

```
node share/fetcher.js pin https://get.videolan.org/vlc/2.2.8/win32/vlc-2.2.8-win32.exe
```

It downloads the file once, keeps nothing, and prints url, sha256 and size.

### Local files

Some files have no upstream of their own: a repack (Luanti with its games and
Mesa), or something taken from our own install media (3D Pinball from the XP
disc). Each is made on this host by a script in `share/local/`, from inputs
that script pins by sha256 (downloads land in `data/apps-build/`, never
served), and written to `data/apps-local/`:

```
node share/local/luanti.mjs    # Luanti-5.17.0-VoxeLibre-Mineclonia.zip, Luanti-games-5.17.0-Android.zip
node share/local/pinball.mjs   # Pinball-XP.zip, from data/iso/ (the XP SP3 disc)
```

Tools such as 7z come from `nix-shell -p`; a script re-runs itself inside one
when a tool is missing. The same inputs and the same Node (its zlib) give the
same bytes, and a script says whether its output matches the pin.

Their entries go in `config/catalogue.js`'s `local` list, not the default
one: they have `local` (the file's name in `data/apps-local/`) instead of a
url, and the bot's check, which reads only the default list, wants a url. They
are pinned by sha256 and size like any other entry. The server sees
`data/apps-local/` read-only, hashes each file when it starts (and again when
one changes), serves a file only while it matches, and never asks the fetcher
for one; the fetcher refuses them too.

## Tests

```
node --test 'share/**/*.test.js'
nix-shell --run "node --test 'share/**/*.test.js'"   # also the real sandboxes: bwrap, pasta, nft
```

No test touches the internet. They cover:

- FTP sessions over unix sockets with a fake fetcher:
  - the whole command set, refused writes, traversal and per-system views
  - PASV data over the second socket
  - cache hit and miss, and the multi-line 150 with progress
  - no byte goes out while the upstream stalls 1000 bytes short; all of it
    after the check
  - not one byte of a same-size wrong file
  - a clean 450 with no 150 for a fetch too slow to wait for; the 150 ending
    in 450 when the estimate was wrong; either way the next open is a cache hit
  - ABOR stopping the wait but not the fetch
  - one fetch for two guests, and the limits
- curl, through a Node TCP-to-unix bridge like guestfwd's (no socat, no
  python):
  - it waits through a multi-line 150 and gets the checked file
  - nothing of a wrong file
  - a clean 450, then the file on the next try
- the cache on its own: LRU, the order surviving a restart, a fetch running on
  after its waiter leaves, and the 120 s stall limit
- the fetcher's socket protocol against a stubbed `fetch`
- the catalogue checks, including against the bot's config loader
- the command lines and the nft rules
- in nix-shell, from inside the real fetcher sandbox:
  - it can't reach listeners on the host's `127.0.0.1` or its LAN IP
  - `::1`, pasta's gateway and each private range are refused
  - port 80 on a public address is refused
  - it has no capabilities, and `nft flush ruleset` fails
- both processes started for real and serving a session

The long-wait figures for curl (60.1 s, then "server response timeout") came
from a one-off run of a 74-second fetch through the same bridge. It's too slow
for the suite.
