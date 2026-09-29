# vmstream

Chat plays real computers. People in your YouTube, Twitch or Kick chat type commands like `!c C7` or
`!t hello`, and virtual machines on your PC do them.

![Chat draws a house in Tux Paint on Vista, next to Windows 10 running ClassiCube](docs/demo.webp)

- It runs Windows 98 to 11, Linux, Android, SteamOS, TempleOS and games like Minecraft. One VM at a
  time by default, up to four.
- Drop an ISO on the setup page and vmstream figures out what it is. Windows XP to 11 installs by
  itself.
- Drop an .exe, .apk or .zip and every VM that can run it gets it on its Apps drive.
- Each viewer has their own cursor. The chat log shows a picture of what each command did.
- Big changes need a vote. vmstream saves a snapshot every minute, so chat can undo anything.
- Turns, rate limits and time-outs stop one person from wrecking it.
- The VMs share a private LAN, so LAN games work.
- The VMs are offline unless you open the web. Then they go through a family-safe DNS filter, and the
  stage blurs any VM that shows nudity. That check runs in the stage page, so nothing leaves your PC.
- After 15 quiet minutes the VMs go to sleep and free their memory.

![Four VMs at once: Windows 10, Vista, Ubuntu and TempleOS](docs/four-vms.webp)

## Chat commands

| Command | What it does |
| --- | --- |
| `!c C7` | Click square C7. `!grid` shows the squares. |
| `!dc C7`, `!rc C7` | Double click, right click |
| `!d C7 F9` | Drag from C7 to F9 |
| `!scroll C7 up 3` | Scroll up 3 notches over C7 |
| `!t hello`, `!s hello` | Type, or type and press Enter |
| `!k esc`, `!k ctrl+c` | Press keys. `!keys` lists every key name. |
| `!p Recycle Bin` | Click a button or icon by its name |
| `!os <system>` | Switch system, after a vote |
| `!join 2`, `!close 2` | Open or close another VM |
| `!reset`, `!reboot` | Start fresh, or restart |
| `!revert 3m` | Go back 3 minutes |
| `!yes 4`, `!no 4` | Vote yes or no on change #4 |
| `!report name` | Start a vote to time someone out |
| `!walk 2`, `!mine log`, `!craft torch` | Walk, mine and craft in Minecraft |

The stage shows viewers the commands that fit what's on screen.

## Run it

You need Linux with KVM, and 1 to 4 GB of RAM for each VM.

With Docker:

```sh
docker compose up -d
docker compose logs vmstream | grep setup
```

Open the setup link from the log. The first start takes about 20 minutes, because it builds QEMU with
vmstream's patches. Later starts take seconds. vmstream keeps everything in `./data`. With Podman, use
`podman-compose`.

With Nix:

```sh
nix-shell --run 'bin/vmstream start'
```

`bin/vmstream status` prints the setup link. `bin/vmstream stop` puts the VMs to sleep. Without a user
systemd, `bin/vmstream run` runs everything in the foreground.

To try the stage without any VMs, run this with Node 24 and open <http://127.0.0.1:8420>. A fake chat
plays on stand-in screens.

```sh
node stage/server.js --demo
```

## Set it up

The setup page has everything, and it saves as you go.

| Page | What you set |
| --- | --- |
| Stream | OBS or straight to YouTube, Twitch and Kick, how many VMs chat can open, background music |
| Chat | Your YouTube, Twitch and Kick channels |
| Systems & games | Add an ISO or disk image, or download a free one: Android 7 to 13, Ubuntu, Tiny Core, TempleOS |
| Programs | Files for the Apps drive, and which systems get each one |
| Internet | Off, a list of allowed sites, or the web through a DNS filter |
| Rules | Commands per person, when an unused VM closes, when everything sleeps |
| Look | A theme and your own CSS |

For OBS, add a Browser source with `http://127.0.0.1:8080/?audio=1` at 1920×1080 and tick "Control
audio via OBS". Streaming straight to the platforms needs Nix and an NVIDIA card.

Most systems set themselves up. Some ask a question first, like BlissOS asking which home app to use.
Answer it in the live view on the setup page and press **Save as base**. `!reset` always goes back to
that base.

Settings live in `data/settings.json`, on top of the defaults in `config/`. Stream keys live in
`~/.config/vmstream/keys/`, or `data/config/vmstream/keys/` in Docker. Only your user can read them.

## Games

Each game is a pack in `packs/`.

- Minecraft needs a Microsoft account that owns Minecraft: Java Edition. Sign in on the setup page.
  vmstream checks the account at every start and once a day. The sign-in also needs a Microsoft app
  ID that Minecraft accepts. Register an app at <https://portal.azure.com>, ask Mojang for access at
  <https://aka.ms/mce-reviewappid>, then put the ID on the setup page or in `$VMSTREAM_MSA_CLIENT_ID`.
- vmstream builds Super Mario 64 from your own ROM. Upload it on the setup page.
- In Chess, chat plays White against GNU Chess.

To make your own pack, copy `packs/chess`. Its `pack.json` says what the game is, what chat calls it
and what VM it needs. `images/chess/default.nix` starts the game full screen through `images/kiosk.nix`.

## Troubleshooting

- Lost the setup link? Run `docker compose logs vmstream | grep setup` or `bin/vmstream status`.
- No `/dev/kvm`, or no access to it? Turn on virtualization, VT-x or AMD-V, in your BIOS. Outside
  Docker, add yourself to the `kvm` group.
- The container stops with "Can't mount proc"? Keep the three `security_opt` lines in
  `docker-compose.yml`. Each VM runs in its own sandbox inside the container and needs them.
- OBS shows the stage but plays no sound? Tick "Control audio via OBS" and use the link that ends in
  `?audio=1`.

## More

- [docs/DESIGN.md](docs/DESIGN.md) explains how it works and why.
- [share/README.md](share/README.md) covers the Apps drive.
- [packs/](packs/) holds the games.

## Licence

BSD 2-Clause, see [LICENSE](LICENSE). The systems and games you run keep their own licences. So does
everything in `stage/vendor/`: noVNC, TensorFlow.js, the NSFWJS model, Lucide icons and the fonts. Each
has its licence file next to it.
