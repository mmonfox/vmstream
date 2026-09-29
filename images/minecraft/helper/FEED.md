# The game feed

Everything the game knows, for code on the host (the bot's Minecraft player, bot/player/): the mod
(helper/Feed.java) reads and reports, and never plays. What the player does goes through chat's own
commands (!look, !walk, !mine, !craft ...), so viewers see every move and the stream's rules (rate
limits, votes) hold for it too. The feed is complete on purpose: the player's logic changes in node.js
only (hot-reloaded), never here.

The helper's serial port (COM1, VmHelper's other commands) stays as it is: core asks it twice a second
whether the game has the mouse, and a large answer there would hold that up.

## Transport

- A virtio-serial port named `vmstream.feed`: `/dev/virtio-ports/vmstream.feed` in the guest (the
  player's alone, a udev rule), `/run/vm/feed.sock` in the VM's sandbox (core/qemu.js, only on the GPU),
  a unix socket core connects to (core/feed.js). The bot asks through its port `feed(q, args)`.
- JSON lines, UTF-8, one object per line: a request at most 64 KiB, an answer at most 16 MiB.
- Host to game: `{"id": 7, "q": "status"}`, with the query's arguments beside `q`.
- Game to host: `{"id": 7, "ok": ...}` or `{"id": 7, "err": "why"}`. Nothing comes unasked: events wait
  for `events`.
- Positions are `[x, y, z]`: blocks as integers, entities and the player as numbers with 3 decimals.
  Angles in degrees, the game's own: yaw 0 south, 90 west, 180 (-180) north, -90 east; pitch -90 up, 90 down.
- Ids are the game's (`minecraft:oak_log`); block states as the game writes them
  (`minecraft:oak_log[axis=y]`).
- Reads run on the game's thread (the server's, for what only the server has) and are bounded (see
  each query), so the feed can't stall the game. Most queries need a world open (`err: no world open`).
- Slots are numbered as chat types them (VmHelper SLOTS): the hotbar 1-9, the inventory 10-36.

## Queries

| q | arguments | ok |
|---|---|---|
| `hello` | | `{feed: 1, game, player, singleplayer, inWorld, world, lan}` |
| `status` | | the player (below); `{inWorld: false, screen, play}` with no world |
| `world` | | `{tick, clock, dayTime (0-23999), day, moon (0-7), dark, skyDarken, raining, thundering, difficulty, hardcore, dimension, spawn, seaLevel, minY, maxY, viewChunks, rules: {id: value}}` (rules: singleplayer) |
| `sections` | `r`: chunks (4, at most 8), `ymin`/`ymax`: blocks, `max`: sections (32, at most 64), `reset` | `{tick, sections: [{at: [cx, cy, cz], palette, data}], gone: [[cx, cz]], more}`: the 16³ sections around the player (the nearest chunks first) that changed since last sent, `data` 4096 palette indices, x fastest then z then y; `gone`: chunks unloaded or out of `r` since. `more`: ask again. The feed remembers what it sent until the host disconnects or asks `reset` |
| `blocks` | `from`, `to` (corners, at most 64³ blocks), `light` | `{from, size: [w, h, d], palette, data, unloaded}`, x fastest then z then y; `unloaded` is the value of a block in a chunk not loaded; with `light`, `sky` and `block` the same way |
| `heightmap` | `r`: chunks, `kind`: `surface` (default), `motion`, `leaves`, `floor` | `{from: [x, z], size, base, y}`: `y` + `base` is the first free block above each column, x fastest |
| `entities` | `r`: blocks (32, at most 128), `max` (128, at most 256) | the nearest first: `[{id, type, kind, name, pos, dist, vel, yaw, pitch, width, height, onGround, inWater, onFire, health, max, baby, hurt, holding, armour, target, aggressive, tamed, owner, item, age, value, riding}]`; `kind`: `hostile`, `neutral`, `passive`, `item`, `xp`, `projectile`, `vehicle`, `player`, `other` |
| `look` | `reach`: blocks (the crosshair's own when left out, at most 128) | `{yaw, pitch, block: {pos, face, at, state, dist, breakMs, tool}, entity, fluid}`: `breakMs` with what is in hand now (-1: never), `tool`: it drops with it |
| `ray` | `from`, `to` (at most 128 apart) | the first block, fluid and entity on the line, as `look` |
| `screen` | | `{open (the screen's class), title, play, dead, slots}`: `slots` the helper's SLOTS line (core/helper.js reads it) or null |
| `biome` | `pos` (the player's when left out) | `{id, temperature, rain, snow}` |
| `shapes` | `states`: at most 512 | `{state: [[x0, y0, z0, x1, y1, z1]]}`: collision boxes, null for a state it can't read |
| `registry` | `what` | the table (below); it doesn't change while the game runs |
| `containers` | `r`: blocks (16, at most 32) | block entities: `{pos, type, state, size, items: [{slot, id, count, ...}], text (signs), litTimeRemaining, cookingTimer... (furnaces)}` (the server's: singleplayer, or the VM hosting the LAN world) |
| `drops` | `state`, `tool`: an item id | `{item: [min, max]}` over 16 rolls of the loot table (the server's) |
| `events` | | `{events: [...], lost}`: what happened since the last `events`, oldest first (at most 2000 kept) |

Run-length coding (`data`, `sky`, `block`, `y`): base64 of varints, pairs of (run length, value), in order.

### The player (`status`)

`{inWorld, screen, play, pos, eye, block, vel, yaw, pitch, onGround, inWater, underWater, inLava,
inPowderSnow, onFire, fireTicks, sneaking, crouching, sprinting, swimming, flying, fallFlying, climbing,
bumped, sleeping, dead, health, maxHealth, absorption, food, saturation, air, maxAir, xp: {level,
progress, total}, armour, effects: [{id, level, ticks}], gamemode, selected (1-9), inventory: [{n, id,
count, damage, max, name, enchantments}], offhand, armourSlots: {head, chest, legs, feet}, cursor,
fallDistance, attackCooldown, using, dimension, biome, light: {sky, block}, canSeeSky, standingOn,
feetIn, headIn, vehicle, hurt: {ticks, by, byId, source}, worldSpawn, bedSpawn}` (bedSpawn: singleplayer)

### The tables (`registry`)

- `blocks`: `{id, name, default, states: {property: [values]}, hardness, resistance, needsTool, solid,
  blocksMotion, full, opaque, replaceable, liquid, fluid, light, flammable, gravity, blockEntity,
  friction, speedFactor, jumpFactor, dynamicShape, item, collision (the default state's; `shapes` for
  others), tags}`: tags carry the rest (`minecraft:mineable/pickaxe`, `minecraft:needs_iron_tool`,
  `minecraft:logs`, `minecraft:climbable`, `minecraft:beds` ...)
- `items`: `{id, name, stack, durability, tool: {speed, damagePerBlock, rules: [{blocks: "#tag" or
  [ids], speed, correct}]}, food: {nutrition, saturation, always}, equip, attributes: {attribute:
  amount}, fuel: ticks, block, tags}`
- `recipes`: `{id, type, kind: shaped|shapeless|cooking|stonecutting|smithing, width, height,
  ingredients: [[ids]], result: {id, count}, station, time, xp}` (a LAN guest: its recipe book's)
- `entities`: `{id, name, category, width, height, fireImmune, health, attack, speed}`
- `biomes`: ids; `effects`: `{id, name, kind}`; `enchantments`: `{id, name, max}`

## Events

Each `{ev, tick, ...}`: `damage` {amount, health, source, attacker, attackerId}, `heal` {amount,
health}, `food` {food, was}, `xp` {level}, `death`, `respawn`, `sleep`, `wake`, `dimension` {id},
`screen` {open, was}, `inventory` {changed: {id: +n / -n}}, `effects` {on, off}, `msg` {text, from:
player|system_server|system_client} (chat lines, death and advancement messages), `sound` {id, pos,
category, subtitle} (within 48 blocks). Kept only while a host is connected.
