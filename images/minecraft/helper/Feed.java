package io.vmstream.helper;

import java.io.ByteArrayOutputStream;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.HashMap;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.screens.DeathScreen;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.multiplayer.ClientLevel;
import net.minecraft.client.multiplayer.chat.GuiMessage;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.client.resources.sounds.SoundInstance;
import net.minecraft.client.server.IntegratedServer;
import net.minecraft.commands.arguments.blocks.BlockStateParser;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Holder;
import net.minecraft.core.HolderSet;
import net.minecraft.core.component.DataComponents;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.core.registries.Registries;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.util.Mth;
import net.minecraft.world.Container;
import net.minecraft.world.damagesource.DamageSource;
import net.minecraft.world.effect.MobEffectInstance;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.EntityType;
import net.minecraft.world.entity.EquipmentSlot;
import net.minecraft.world.entity.ExperienceOrb;
import net.minecraft.world.entity.LivingEntity;
import net.minecraft.world.entity.Mob;
import net.minecraft.world.entity.MobCategory;
import net.minecraft.world.entity.NeutralMob;
import net.minecraft.world.entity.OwnableEntity;
import net.minecraft.world.entity.TamableAnimal;
import net.minecraft.world.entity.ai.attributes.Attributes;
import net.minecraft.world.entity.ai.attributes.DefaultAttributes;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.entity.monster.Enemy;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.entity.projectile.Projectile;
import net.minecraft.world.entity.projectile.ProjectileUtil;
import net.minecraft.world.entity.vehicle.VehicleEntity;
import net.minecraft.world.item.BlockItem;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.component.ItemAttributeModifiers;
import net.minecraft.world.item.component.Tool;
import net.minecraft.world.item.crafting.display.FurnaceRecipeDisplay;
import net.minecraft.world.item.crafting.display.RecipeDisplay;
import net.minecraft.world.item.crafting.display.ShapedCraftingRecipeDisplay;
import net.minecraft.world.item.crafting.display.ShapelessCraftingRecipeDisplay;
import net.minecraft.world.item.crafting.display.SlotDisplay;
import net.minecraft.world.item.crafting.display.SlotDisplayContext;
import net.minecraft.world.item.crafting.display.SmithingRecipeDisplay;
import net.minecraft.world.item.crafting.display.StonecutterRecipeDisplay;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.LightLayer;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.level.block.entity.SignBlockEntity;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.Property;
import net.minecraft.world.level.chunk.LevelChunk;
import net.minecraft.world.level.chunk.LevelChunkSection;
import net.minecraft.world.level.chunk.PalettedContainer;
import net.minecraft.world.level.chunk.status.ChunkStatus;
import net.minecraft.world.level.levelgen.Heightmap;
import net.minecraft.world.level.storage.loot.LootParams;
import net.minecraft.world.level.storage.loot.parameters.LootContextParams;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.EntityHitResult;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;
import net.minecraft.world.phys.shapes.VoxelShape;

final class Feed {
    private static final String PORT = System.getProperty("vmhelper.feed", "/dev/virtio-ports/vmstream.feed");
    private static final int MAX_REQUEST = 64 * 1024;
    private static final Gson GSON = new GsonBuilder().disableHtmlEscaping().serializeNulls().create();
    static final int MAX_BOX = 64 * 64 * 64, MAX_CHUNKS_R = 8, MAX_SECTIONS = 64, MAX_ENTITIES = 256, MAX_RAY = 128;
    private static final int MAX_EVENTS = 2000, WATCH_MS = 250, SOUND_R = 48;
    static final int UNLOADED = 0x7fffffff;

    private static volatile boolean connected;
    private static final ArrayDeque<JsonObject> events = new ArrayDeque<>();
    private static int lost;

    static void start() {
        Thread t = new Thread(Feed::serve, "vmhelper-feed");
        t.setDaemon(true);
        t.start();
        Thread w = new Thread(Feed::watchLoop, "vmhelper-feed-watch");
        w.setDaemon(true);
        w.start();
    }

    private static void serve() {
        while (true) {
            try (RandomAccessFile port = new RandomAccessFile(PORT, "rw")) {
                InputStream in = new FileInputStream(port.getFD());
                OutputStream out = new FileOutputStream(port.getFD());
                ByteArrayOutputStream line = new ByteArrayOutputStream();
                boolean tooLong = false;
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) > 0) {
                    connected = true;
                    for (int i = 0; i < n; i++) {
                        byte b = buf[i];
                        if (b != '\n') {
                            if (line.size() < MAX_REQUEST) line.write(b); else tooLong = true;
                            continue;
                        }
                        String reply = tooLong ? "{\"err\":\"request too long\"}" : handle(line.toString(StandardCharsets.UTF_8));
                        out.write((reply + "\n").getBytes(StandardCharsets.UTF_8));
                        out.flush();
                        line.reset();
                        tooLong = false;
                    }
                }
            } catch (IOException e) {
            }
            connected = false;
            reset();
            try {
                Thread.sleep(2000);
            } catch (InterruptedException e) {
                return;
            }
        }
    }

    private static void reset() {
        sent.clear();
        synchronized (events) { events.clear(); lost = 0; }
    }

    static String handle(String text) {
        JsonObject res = new JsonObject();
        try {
            JsonObject req = JsonParser.parseString(text).getAsJsonObject();
            if (req.has("id")) res.add("id", req.get("id"));
            String q = req.has("q") ? req.get("q").getAsString() : "";
            res.add("ok", query(q, req));
        } catch (Ask e) {
            res.addProperty("err", e.getMessage());
        } catch (Exception e) {
            res.addProperty("err", e.getClass().getSimpleName() + (e.getMessage() == null ? "" : ": " + e.getMessage()));
        }
        return GSON.toJson(res);
    }

    static final class Ask extends RuntimeException {
        Ask(String why) { super(why, null, false, false); }
    }

    private static JsonElement query(String q, JsonObject a) throws Exception {
        return switch (q) {
            case "hello" -> game(Feed::hello);
            case "status" -> game(Feed::status);
            case "world" -> game(Feed::world);
            case "sections" -> game(() -> sections(a));
            case "blocks" -> game(() -> blocks(a));
            case "heightmap" -> game(() -> heightmap(a));
            case "entities" -> game(() -> entities(a));
            case "look" -> game(() -> look(a));
            case "ray" -> game(() -> ray(a));
            case "screen" -> game(Feed::screen);
            case "biome" -> game(() -> biome(a));
            case "shapes" -> game(() -> shapes(a));
            case "registry" -> registry(a);
            case "containers" -> containers(a);
            case "drops" -> drops(a);
            case "events" -> takeEvents();
            default -> throw new Ask("unknown q " + q);
        };
    }

    private static <T> T game(Supplier<T> f) throws Exception {
        return unwrap(() -> Minecraft.getInstance().submit(f).get(5, TimeUnit.SECONDS));
    }

    private static <T> T server(IntegratedServer s, Supplier<T> f) throws Exception {
        return unwrap(() -> s.submit(f).get(10, TimeUnit.SECONDS));
    }

    interface Wait<T> { T get() throws Exception; }

    private static <T> T unwrap(Wait<T> w) throws Exception {
        try {
            return w.get();
        } catch (java.util.concurrent.ExecutionException e) {
            if (e.getCause() instanceof Exception c) throw c;
            throw e;
        }
    }

    private static ClientLevel level() {
        ClientLevel l = Minecraft.getInstance().level;
        if (l == null) throw new Ask("no world open");
        return l;
    }

    private static LocalPlayer player() {
        LocalPlayer p = Minecraft.getInstance().player;
        if (p == null) throw new Ask("no world open");
        return p;
    }

    private static final Map<BlockState, String> STATE_NAMES = new ConcurrentHashMap<>();

    static String state(BlockState s) {
        return STATE_NAMES.computeIfAbsent(s, BlockStateParser::serialize);
    }

    static String id(Block b) { return BuiltInRegistries.BLOCK.getKey(b).toString(); }
    static String id(Item i) { return BuiltInRegistries.ITEM.getKey(i).toString(); }
    static String id(EntityType<?> t) { return BuiltInRegistries.ENTITY_TYPE.getKey(t).toString(); }

    static JsonArray pos(BlockPos p) {
        JsonArray a = new JsonArray();
        a.add(p.getX()); a.add(p.getY()); a.add(p.getZ());
        return a;
    }

    static JsonArray vec(Vec3 v) {
        JsonArray a = new JsonArray();
        a.add(r3(v.x)); a.add(r3(v.y)); a.add(r3(v.z));
        return a;
    }

    static double r3(double d) { return Math.round(d * 1000.0) / 1000.0; }

    private static BlockPos blockArg(JsonObject a, String key) {
        JsonArray p = a.getAsJsonArray(key);
        if (p == null || p.size() != 3) throw new Ask(key + " must be [x, y, z]");
        return new BlockPos(p.get(0).getAsInt(), p.get(1).getAsInt(), p.get(2).getAsInt());
    }

    private static Vec3 vecArg(JsonObject a, String key) {
        JsonArray p = a.getAsJsonArray(key);
        if (p == null || p.size() != 3) throw new Ask(key + " must be [x, y, z]");
        return new Vec3(p.get(0).getAsDouble(), p.get(1).getAsDouble(), p.get(2).getAsDouble());
    }

    private static int intArg(JsonObject a, String key, int dflt, int min, int max) {
        int v = a.has(key) ? a.get(key).getAsInt() : dflt;
        return Math.max(min, Math.min(max, v));
    }

    private static boolean boolArg(JsonObject a, String key) {
        return a.has(key) && a.get(key).getAsBoolean();
    }

    static JsonObject stack(ItemStack it, int n) {
        if (it == null || it.isEmpty()) return null;
        JsonObject o = new JsonObject();
        if (n > 0) o.addProperty("n", n);
        o.addProperty("id", id(it.getItem()));
        o.addProperty("count", it.getCount());
        if (it.isDamageableItem()) {
            o.addProperty("damage", it.getDamageValue());
            o.addProperty("max", it.getMaxDamage());
        }
        if (it.has(DataComponents.CUSTOM_NAME)) o.addProperty("name", it.getHoverName().getString());
        var ench = it.getEnchantments();
        if (!ench.isEmpty()) {
            JsonObject e = new JsonObject();
            for (var en : ench.entrySet()) e.addProperty(en.getKey().getRegisteredName(), en.getIntValue());
            o.add("enchantments", e);
        }
        return o;
    }

    static final class Rle {
        private final ByteArrayOutputStream out = new ByteArrayOutputStream();
        private int value = -1, run = 0;

        void add(int v) {
            if (v == value) { run++; return; }
            flush();
            value = v;
            run = 1;
        }

        private void flush() {
            if (run == 0) return;
            varint(run);
            varint(value);
        }

        private void varint(int v) {
            while ((v & ~0x7f) != 0) { out.write((v & 0x7f) | 0x80); v >>>= 7; }
            out.write(v);
        }

        String done() {
            flush();
            run = 0;
            return Base64.getEncoder().encodeToString(out.toByteArray());
        }
    }

    static final class Palette {
        final Map<BlockState, Integer> ids = new IdentityHashMap<>();
        final JsonArray names = new JsonArray();

        int of(BlockState s) {
            Integer i = ids.get(s);
            if (i != null) return i;
            ids.put(s, ids.size());
            names.add(state(s));
            return ids.size() - 1;
        }
    }

    private static JsonObject hello() {
        Minecraft mc = Minecraft.getInstance();
        JsonObject o = new JsonObject();
        o.addProperty("feed", 1);
        o.addProperty("game", mc.getLaunchedVersion());
        o.addProperty("player", mc.getUser().getName());
        IntegratedServer s = mc.getSingleplayerServer();
        o.addProperty("singleplayer", s != null);
        o.addProperty("inWorld", mc.level != null && mc.player != null);
        if (s != null) {
            o.addProperty("world", s.getWorldData().getLevelName());
            o.addProperty("lan", s.isPublished());
        }
        return o;
    }

    private static JsonObject status() {
        Minecraft mc = Minecraft.getInstance();
        LocalPlayer p = mc.player;
        ClientLevel l = mc.level;
        JsonObject o = new JsonObject();
        o.addProperty("inWorld", p != null && l != null);
        o.addProperty("screen", screenName(mc.gui.screen()));
        o.addProperty("play", mc.gui.screen() == null && mc.mouseHandler.isMouseGrabbed());
        if (p == null || l == null) return o;
        o.add("pos", vec(p.position()));
        o.add("eye", vec(p.getEyePosition()));
        o.add("block", pos(p.blockPosition()));
        o.add("vel", vec(p.getDeltaMovement()));
        o.addProperty("yaw", r3(Mth.wrapDegrees(p.getYRot())));
        o.addProperty("pitch", r3(p.getXRot()));
        o.addProperty("onGround", p.onGround());
        o.addProperty("inWater", p.isInWater());
        o.addProperty("underWater", p.isUnderWater());
        o.addProperty("inLava", p.isInLava());
        o.addProperty("inPowderSnow", p.isInPowderSnow);
        o.addProperty("onFire", p.isOnFire());
        o.addProperty("fireTicks", p.getRemainingFireTicks());
        o.addProperty("sneaking", p.isShiftKeyDown());
        o.addProperty("crouching", p.isCrouching());
        o.addProperty("sprinting", p.isSprinting());
        o.addProperty("swimming", p.isSwimming());
        o.addProperty("flying", p.getAbilities().flying);
        o.addProperty("fallFlying", p.isFallFlying());
        o.addProperty("climbing", p.onClimbable());
        o.addProperty("bumped", p.horizontalCollision);
        o.addProperty("sleeping", p.isSleeping());
        o.addProperty("dead", p.isDeadOrDying());
        o.addProperty("health", r3(p.getHealth()));
        o.addProperty("maxHealth", r3(p.getMaxHealth()));
        o.addProperty("absorption", r3(p.getAbsorptionAmount()));
        o.addProperty("food", p.getFoodData().getFoodLevel());
        o.addProperty("saturation", r3(p.getFoodData().getSaturationLevel()));
        o.addProperty("air", p.getAirSupply());
        o.addProperty("maxAir", p.getMaxAirSupply());
        JsonObject xp = new JsonObject();
        xp.addProperty("level", p.experienceLevel);
        xp.addProperty("progress", r3(p.experienceProgress));
        xp.addProperty("total", p.totalExperience);
        o.add("xp", xp);
        o.addProperty("armour", p.getArmorValue());
        JsonArray effects = new JsonArray();
        for (MobEffectInstance e : p.getActiveEffects()) {
            JsonObject eo = new JsonObject();
            eo.addProperty("id", e.getEffect().getRegisteredName());
            eo.addProperty("level", e.getAmplifier() + 1);
            eo.addProperty("ticks", e.getDuration());
            effects.add(eo);
        }
        o.add("effects", effects);
        o.addProperty("gamemode", mc.gameMode == null ? null : mc.gameMode.getPlayerMode().getName());
        o.addProperty("selected", p.getInventory().getSelectedSlot() + 1);
        o.add("inventory", inventory(p));
        o.add("offhand", stack(p.getOffhandItem(), 0));
        JsonObject armour = new JsonObject();
        armour.add("head", stack(p.getItemBySlot(EquipmentSlot.HEAD), 0));
        armour.add("chest", stack(p.getItemBySlot(EquipmentSlot.CHEST), 0));
        armour.add("legs", stack(p.getItemBySlot(EquipmentSlot.LEGS), 0));
        armour.add("feet", stack(p.getItemBySlot(EquipmentSlot.FEET), 0));
        o.add("armourSlots", armour);
        o.add("cursor", stack(p.containerMenu.getCarried(), 0));
        o.addProperty("fallDistance", r3(p.fallDistance));
        o.addProperty("attackCooldown", r3(p.getAttackStrengthScale(0f)));
        o.addProperty("using", p.isUsingItem() ? id(p.getUseItem().getItem()) : null);
        o.addProperty("dimension", l.dimension().identifier().toString());
        BlockPos at = p.blockPosition(), eyeAt = BlockPos.containing(p.getEyePosition());
        o.addProperty("biome", l.getBiome(at).getRegisteredName());
        JsonObject light = new JsonObject();
        light.addProperty("sky", l.getBrightness(LightLayer.SKY, eyeAt));
        light.addProperty("block", l.getBrightness(LightLayer.BLOCK, eyeAt));
        o.add("light", light);
        o.addProperty("canSeeSky", l.canSeeSky(eyeAt));
        o.addProperty("standingOn", state(l.getBlockState(at.below())));
        o.addProperty("feetIn", state(l.getBlockState(at)));
        o.addProperty("headIn", state(l.getBlockState(eyeAt)));
        Entity v = p.getVehicle();
        o.addProperty("vehicle", v == null ? null : id(v.getType()));
        JsonObject hurt = new JsonObject();
        hurt.addProperty("ticks", p.hurtTime);
        LivingEntity by = p.getLastHurtByMob();
        hurt.addProperty("by", by == null ? null : id(by.getType()));
        hurt.addProperty("byId", by == null ? null : by.getId());
        DamageSource src = lastDamage(p);
        hurt.addProperty("source", src == null ? null : src.getMsgId());
        o.add("hurt", hurt);
        var spawn = l.getRespawnData();
        o.add("worldSpawn", pos(spawn.pos()));
        ServerPlayer sp = serverPlayer();
        if (sp != null) {
            var rc = sp.getRespawnConfig();
            o.add("bedSpawn", rc == null ? null : pos(rc.respawnData().pos()));
        }
        return o;
    }

    private static JsonArray inventory(Player p) {
        JsonArray a = new JsonArray();
        var items = p.getInventory().getNonEquipmentItems();
        for (int i = 0; i < items.size(); i++) {
            JsonObject s = stack(items.get(i), i + 1);
            if (s != null) a.add(s);
        }
        return a;
    }

    private static ServerPlayer serverPlayer() {
        Minecraft mc = Minecraft.getInstance();
        IntegratedServer s = mc.getSingleplayerServer();
        if (s == null || mc.player == null) return null;
        return s.getPlayerList().getPlayer(mc.player.getUUID());
    }

    private static DamageSource lastDamage(LocalPlayer p) {
        ServerPlayer sp = serverPlayer();
        DamageSource d = sp != null ? sp.getLastDamageSource() : null;
        return d != null ? d : p.getLastDamageSource();
    }

    private static String screenName(Screen s) {
        return s == null ? null : s.getClass().getSimpleName();
    }

    private static JsonObject world() {
        Minecraft mc = Minecraft.getInstance();
        ClientLevel l = level();
        JsonObject o = new JsonObject();
        o.addProperty("tick", l.getGameTime());
        long time = l.getDefaultClockTime();
        o.addProperty("clock", time);
        o.addProperty("dayTime", Math.floorMod(time, 24000L));
        o.addProperty("day", Math.floorDiv(time, 24000L));
        o.addProperty("moon", (int) Math.floorMod(Math.floorDiv(time, 24000L), 8L));
        o.addProperty("dark", l.isDarkOutside());
        o.addProperty("skyDarken", l.getSkyDarken());
        o.addProperty("raining", l.isRaining());
        o.addProperty("thundering", l.isThundering());
        o.addProperty("difficulty", l.getDifficulty().getSerializedName());
        o.addProperty("hardcore", l.getLevelData().isHardcore());
        o.addProperty("dimension", l.dimension().identifier().toString());
        o.add("spawn", pos(l.getRespawnData().pos()));
        o.addProperty("seaLevel", l.getSeaLevel());
        o.addProperty("minY", l.getMinY());
        o.addProperty("maxY", l.getMaxY());
        o.addProperty("viewChunks", mc.options.getEffectiveRenderDistance());
        IntegratedServer s = mc.getSingleplayerServer();
        if (s != null) {
            JsonObject rules = new JsonObject();
            var gr = s.getGameRules();
            gr.availableRules().forEach(r -> rules.addProperty(r.id(), gr.getAsString(r)));
            o.add("rules", rules);
        }
        return o;
    }

    private static final Map<Long, Integer> sent = new ConcurrentHashMap<>();

    private static long key(int cx, int cy, int cz) {
        return ((long) (cx & 0x3fffff) << 42) | ((long) (cy & 0xfffff) << 22) | (cz & 0x3fffff);
    }

    private static Field containerData;
    private static Method dataStorage, dataPalette;
    private static boolean reflectFailed;

    static int fingerprint(LevelChunkSection sec) {
        PalettedContainer<BlockState> pc = sec.getStates();
        if (!reflectFailed) {
            try {
                if (containerData == null) {
                    containerData = PalettedContainer.class.getDeclaredField("data");
                    containerData.setAccessible(true);
                    Class<?> dc = containerData.getType();
                    dataStorage = dc.getDeclaredMethod("storage");
                    dataStorage.setAccessible(true);
                    dataPalette = dc.getDeclaredMethod("palette");
                    dataPalette.setAccessible(true);
                }
                Object data = containerData.get(pc);
                var storage = (net.minecraft.util.BitStorage) dataStorage.invoke(data);
                var palette = (net.minecraft.world.level.chunk.Palette<?>) dataPalette.invoke(data);
                int h = Arrays.hashCode(storage.getRaw()) * 31 + storage.getBits();
                for (int i = 0; i < palette.getSize(); i++) h = h * 31 + System.identityHashCode(palette.valueFor(i));
                return h;
            } catch (ReflectiveOperationException | RuntimeException e) {
                reflectFailed = true;
            }
        }
        int h = 1;
        for (int y = 0; y < 16; y++) for (int z = 0; z < 16; z++) for (int x = 0; x < 16; x++) h = h * 31 + System.identityHashCode(sec.getBlockState(x, y, z));
        return h;
    }

    private static JsonObject sections(JsonObject a) {
        ClientLevel l = level();
        LocalPlayer p = player();
        int r = intArg(a, "r", 4, 0, MAX_CHUNKS_R);
        int max = intArg(a, "max", 32, 1, MAX_SECTIONS);
        if (boolArg(a, "reset")) sent.clear();
        int minSec = l.getMinSectionY(), maxSec = l.getMaxSectionY();
        int ymin = Math.max(minSec, a.has("ymin") ? Math.floorDiv(a.get("ymin").getAsInt(), 16) : minSec);
        int ymax = Math.min(maxSec, a.has("ymax") ? Math.floorDiv(a.get("ymax").getAsInt(), 16) : maxSec);
        int pcx = p.blockPosition().getX() >> 4, pcz = p.blockPosition().getZ() >> 4;
        JsonArray out = new JsonArray();
        boolean more = false;
        Set<Long> near = new HashSet<>();
        for (int ring = 0; ring <= r; ring++) {
            for (int dx = -ring; dx <= ring; dx++) {
                for (int dz = -ring; dz <= ring; dz++) {
                    if (Math.max(Math.abs(dx), Math.abs(dz)) != ring) continue;
                    int cx = pcx + dx, cz = pcz + dz;
                    LevelChunk ch = l.getChunkSource().getChunk(cx, cz, ChunkStatus.FULL, false);
                    if (ch == null || ch.isEmpty()) continue;
                    near.add(key(cx, 0, cz));
                    if (more) continue;
                    for (int cy = ymin; cy <= ymax; cy++) {
                        LevelChunkSection sec = ch.getSection(ch.getSectionIndexFromSectionY(cy));
                        long k = key(cx, cy, cz);
                        int fp = fingerprint(sec);
                        Integer was = sent.get(k);
                        if (was != null && was == fp) continue;
                        if (out.size() >= max) { more = true; break; }
                        out.add(section(sec, cx, cy, cz));
                        sent.put(k, fp);
                    }
                }
            }
        }
        JsonArray gone = new JsonArray();
        Set<Long> goneChunks = new HashSet<>();
        for (Long k : sent.keySet()) {
            long chunk = k & ~(0xfffffL << 22);
            if (near.contains(chunk)) continue;
            sent.remove(k);
            if (goneChunks.add(chunk)) {
                JsonArray c = new JsonArray();
                c.add(signed22((int) (k >>> 42)));
                c.add(signed22((int) (k & 0x3fffff)));
                gone.add(c);
            }
        }
        JsonObject o = new JsonObject();
        o.addProperty("tick", l.getGameTime());
        o.add("sections", out);
        o.add("gone", gone);
        o.addProperty("more", more);
        return o;
    }

    private static int signed22(int v) {
        v &= 0x3fffff;
        return (v & 0x200000) != 0 ? v - 0x400000 : v;
    }

    private static JsonObject section(LevelChunkSection sec, int cx, int cy, int cz) {
        JsonObject o = new JsonObject();
        JsonArray at = new JsonArray();
        at.add(cx); at.add(cy); at.add(cz);
        o.add("at", at);
        Palette pal = new Palette();
        Rle rle = new Rle();
        if (sec.hasOnlyAir()) {
            BlockState air = sec.getBlockState(0, 0, 0);
            int v = pal.of(air);
            for (int i = 0; i < 4096; i++) rle.add(v);
        } else {
            for (int y = 0; y < 16; y++) for (int z = 0; z < 16; z++) for (int x = 0; x < 16; x++) rle.add(pal.of(sec.getBlockState(x, y, z)));
        }
        o.add("palette", pal.names);
        o.addProperty("data", rle.done());
        return o;
    }

    private static JsonObject blocks(JsonObject a) {
        ClientLevel l = level();
        BlockPos f = blockArg(a, "from"), t = blockArg(a, "to");
        BlockPos lo = new BlockPos(Math.min(f.getX(), t.getX()), Math.min(f.getY(), t.getY()), Math.min(f.getZ(), t.getZ()));
        BlockPos hi = new BlockPos(Math.max(f.getX(), t.getX()), Math.max(f.getY(), t.getY()), Math.max(f.getZ(), t.getZ()));
        long w = hi.getX() - lo.getX() + 1L, h = hi.getY() - lo.getY() + 1L, d = hi.getZ() - lo.getZ() + 1L;
        if (w * h * d > MAX_BOX) throw new Ask("box too big: at most " + MAX_BOX + " blocks");
        boolean light = boolArg(a, "light");
        Palette pal = new Palette();
        Rle data = new Rle(), sky = light ? new Rle() : null, blk = light ? new Rle() : null;
        BlockPos.MutableBlockPos m = new BlockPos.MutableBlockPos();
        for (int y = lo.getY(); y <= hi.getY(); y++) {
            for (int z = lo.getZ(); z <= hi.getZ(); z++) {
                for (int x = lo.getX(); x <= hi.getX(); x++) {
                    m.set(x, y, z);
                    data.add(l.isLoaded(m) ? pal.of(l.getBlockState(m)) : UNLOADED);
                    if (light) {
                        sky.add(l.getBrightness(LightLayer.SKY, m));
                        blk.add(l.getBrightness(LightLayer.BLOCK, m));
                    }
                }
            }
        }
        JsonObject o = new JsonObject();
        o.add("from", pos(lo));
        JsonArray size = new JsonArray();
        size.add(w); size.add(h); size.add(d);
        o.add("size", size);
        o.add("palette", pal.names);
        o.addProperty("unloaded", UNLOADED);
        o.addProperty("data", data.done());
        if (light) {
            o.addProperty("sky", sky.done());
            o.addProperty("block", blk.done());
        }
        return o;
    }

    private static JsonObject heightmap(JsonObject a) {
        ClientLevel l = level();
        LocalPlayer p = player();
        int r = intArg(a, "r", 4, 0, MAX_CHUNKS_R);
        String kind = a.has("kind") ? a.get("kind").getAsString() : "surface";
        Heightmap.Types type = switch (kind) {
            case "surface" -> Heightmap.Types.WORLD_SURFACE;
            case "motion" -> Heightmap.Types.MOTION_BLOCKING;
            case "leaves" -> Heightmap.Types.MOTION_BLOCKING_NO_LEAVES;
            case "floor" -> Heightmap.Types.OCEAN_FLOOR;
            default -> throw new Ask("kind: surface, motion, leaves or floor");
        };
        int x0 = ((p.blockPosition().getX() >> 4) - r) * 16, z0 = ((p.blockPosition().getZ() >> 4) - r) * 16;
        int size = (2 * r + 1) * 16;
        Rle ys = new Rle();
        int minY = l.getMinY();
        for (int z = z0; z < z0 + size; z++) for (int x = x0; x < x0 + size; x++) ys.add(l.getHeight(type, x, z) - minY);
        JsonObject o = new JsonObject();
        JsonArray from = new JsonArray();
        from.add(x0); from.add(z0);
        o.add("from", from);
        o.addProperty("size", size);
        o.addProperty("base", minY);
        o.addProperty("y", ys.done());
        return o;
    }

    static String kind(Entity e) {
        if (e instanceof Player) return "player";
        if (e instanceof ItemEntity) return "item";
        if (e instanceof ExperienceOrb) return "xp";
        if (e instanceof Projectile) return "projectile";
        if (e instanceof VehicleEntity) return "vehicle";
        if (e instanceof Enemy) return "hostile";
        if (e instanceof NeutralMob) return "neutral";
        if (e instanceof Mob) return "passive";
        return "other";
    }

    private static JsonObject entity(Entity e, Vec3 from) {
        JsonObject o = new JsonObject();
        o.addProperty("id", e.getId());
        o.addProperty("type", id(e.getType()));
        o.addProperty("kind", kind(e));
        if (e.hasCustomName() || e instanceof Player) o.addProperty("name", e.getName().getString());
        o.add("pos", vec(e.position()));
        o.addProperty("dist", r3(e.position().distanceTo(from)));
        o.add("vel", vec(e.getDeltaMovement()));
        o.addProperty("yaw", r3(Mth.wrapDegrees(e.getYRot())));
        o.addProperty("pitch", r3(e.getXRot()));
        o.addProperty("width", r3(e.getBbWidth()));
        o.addProperty("height", r3(e.getBbHeight()));
        o.addProperty("onGround", e.onGround());
        o.addProperty("inWater", e.isInWater());
        o.addProperty("onFire", e.isOnFire());
        if (e instanceof LivingEntity le) {
            o.addProperty("health", r3(le.getHealth()));
            o.addProperty("max", r3(le.getMaxHealth()));
            o.addProperty("baby", le.isBaby());
            o.addProperty("hurt", le.hurtTime);
            o.add("holding", stack(le.getMainHandItem(), 0));
            o.addProperty("armour", le.getArmorValue());
        }
        if (e instanceof Mob m) {
            LivingEntity t = m.getTarget();
            o.addProperty("target", t == null ? null : t.getId());
            o.addProperty("aggressive", m.isAggressive());
        }
        if (e instanceof TamableAnimal ta) o.addProperty("tamed", ta.isTame());
        if (e instanceof OwnableEntity ow && ow.getOwner() != null) o.addProperty("owner", ow.getOwner().getName().getString());
        if (e instanceof ItemEntity ie) {
            o.add("item", stack(ie.getItem(), 0));
            o.addProperty("age", ie.getAge());
        }
        if (e instanceof ExperienceOrb xo) o.addProperty("value", xo.getValue());
        Entity v = e.getVehicle();
        if (v != null) o.addProperty("riding", v.getId());
        return o;
    }

    private static JsonArray entities(JsonObject a) {
        ClientLevel l = level();
        LocalPlayer p = player();
        int r = intArg(a, "r", 32, 1, 128);
        int max = intArg(a, "max", 128, 1, MAX_ENTITIES);
        Vec3 at = p.position();
        List<Entity> list = l.getEntities(p, new AABB(at, at).inflate(r), e -> e.position().distanceToSqr(at) <= (double) r * r);
        list.sort((x, y) -> Double.compare(x.position().distanceToSqr(at), y.position().distanceToSqr(at)));
        JsonArray out = new JsonArray();
        for (Entity e : list) {
            if (out.size() >= max) break;
            out.add(entity(e, at));
        }
        return out;
    }

    private static JsonObject blockHit(ClientLevel l, LocalPlayer p, BlockHitResult b, Vec3 from) {
        BlockPos pos = b.getBlockPos();
        BlockState s = l.getBlockState(pos);
        JsonObject o = new JsonObject();
        o.add("pos", pos(pos));
        o.addProperty("face", b.getDirection().getName());
        o.add("at", vec(b.getLocation()));
        o.addProperty("state", state(s));
        o.addProperty("dist", r3(b.getLocation().distanceTo(from)));
        float perTick = s.getDestroyProgress(p, l, pos);
        o.addProperty("breakMs", perTick > 0 ? Math.min((long) Math.ceil(1.0 / perTick) * 50, 3_600_000L) : -1);
        o.addProperty("tool", p.hasCorrectToolForDrops(s));
        return o;
    }

    private static JsonObject look(JsonObject a) {
        Minecraft mc = Minecraft.getInstance();
        ClientLevel l = level();
        LocalPlayer p = player();
        Vec3 eye = p.getEyePosition();
        JsonObject o = new JsonObject();
        o.addProperty("yaw", r3(Mth.wrapDegrees(p.getYRot())));
        o.addProperty("pitch", r3(p.getXRot()));
        if (!a.has("reach")) {
            HitResult hit = mc.hitResult;
            if (hit instanceof BlockHitResult b && hit.getType() == HitResult.Type.BLOCK) o.add("block", blockHit(l, p, b, eye));
            if (hit instanceof EntityHitResult eh) o.add("entity", entity(eh.getEntity(), eye));
            if (mc.crosshairPickEntity != null && !o.has("entity")) o.add("entity", entity(mc.crosshairPickEntity, eye));
            return o;
        }
        double reach = Math.max(0.5, Math.min(MAX_RAY, a.get("reach").getAsDouble()));
        Vec3 to = eye.add(p.getViewVector(1f).scale(reach));
        return along(l, p, eye, to, o);
    }

    private static JsonObject ray(JsonObject a) {
        ClientLevel l = level();
        LocalPlayer p = player();
        Vec3 from = vecArg(a, "from"), to = vecArg(a, "to");
        if (from.distanceTo(to) > MAX_RAY) throw new Ask("ray too long: at most " + MAX_RAY + " blocks");
        return along(l, p, from, to, new JsonObject());
    }

    private static JsonObject along(ClientLevel l, LocalPlayer p, Vec3 from, Vec3 to, JsonObject o) {
        BlockHitResult b = l.clip(new ClipContext(from, to, ClipContext.Block.OUTLINE, ClipContext.Fluid.NONE, p));
        Vec3 end = to;
        if (b.getType() == HitResult.Type.BLOCK) {
            o.add("block", blockHit(l, p, b, from));
            end = b.getLocation();
        }
        BlockHitResult fl = l.clip(new ClipContext(from, to, ClipContext.Block.OUTLINE, ClipContext.Fluid.ANY, p));
        if (fl.getType() == HitResult.Type.BLOCK && !l.getFluidState(fl.getBlockPos()).isEmpty()) {
            JsonObject f = new JsonObject();
            f.add("pos", pos(fl.getBlockPos()));
            f.addProperty("state", state(l.getBlockState(fl.getBlockPos())));
            f.addProperty("dist", r3(fl.getLocation().distanceTo(from)));
            o.add("fluid", f);
        }
        AABB box = new AABB(from, end).inflate(1.0);
        EntityHitResult eh = ProjectileUtil.getEntityHitResult(l, p, from, end, box, e -> !e.isSpectator() && e.isPickable(), 0f);
        if (eh != null) o.add("entity", entity(eh.getEntity(), from));
        return o;
    }

    private static JsonObject screen() {
        Minecraft mc = Minecraft.getInstance();
        Screen s = mc.gui.screen();
        JsonObject o = new JsonObject();
        o.addProperty("open", screenName(s));
        o.addProperty("title", s == null ? null : s.getTitle().getString());
        o.addProperty("play", s == null && mc.mouseHandler.isMouseGrabbed());
        if (s instanceof DeathScreen) o.addProperty("dead", true);
        String slots = VmHelper.slotsLine();
        o.addProperty("slots", slots.equals("NONE") ? null : slots);
        return o;
    }

    private static JsonObject biome(JsonObject a) {
        ClientLevel l = level();
        BlockPos p = a.has("pos") ? blockArg(a, "pos") : player().blockPosition();
        var b = l.getBiome(p);
        JsonObject o = new JsonObject();
        o.addProperty("id", b.getRegisteredName());
        o.addProperty("temperature", r3(b.value().getBaseTemperature()));
        o.addProperty("rain", b.value().hasPrecipitation());
        o.addProperty("snow", b.value().coldEnoughToSnow(p, l.getSeaLevel()));
        return o;
    }

    private static JsonObject shapes(JsonObject a) {
        ClientLevel l = level();
        JsonArray want = a.getAsJsonArray("states");
        if (want == null || want.size() > 512) throw new Ask("states: a list of at most 512");
        JsonObject o = new JsonObject();
        for (JsonElement e : want) {
            String name = e.getAsString();
            try {
                BlockState s = BlockStateParser.parseForBlock(l.registryAccess().lookupOrThrow(Registries.BLOCK), name, false).blockState();
                o.add(name, boxes(s.getCollisionShape(l, BlockPos.ZERO)));
            } catch (Exception ex) {
                o.add(name, JsonNull.INSTANCE);
            }
        }
        return o;
    }

    static JsonArray boxes(VoxelShape shape) {
        JsonArray a = new JsonArray();
        for (AABB b : shape.toAabbs()) {
            JsonArray x = new JsonArray();
            x.add(r3(b.minX)); x.add(r3(b.minY)); x.add(r3(b.minZ)); x.add(r3(b.maxX)); x.add(r3(b.maxY)); x.add(r3(b.maxZ));
            a.add(x);
        }
        return a;
    }

    private static IntegratedServer serverOrAsk() {
        IntegratedServer s = Minecraft.getInstance().getSingleplayerServer();
        if (s == null) throw new Ask("no server here (a LAN guest): ask the VM that hosts the world");
        return s;
    }

    private static JsonArray containers(JsonObject a) throws Exception {
        Minecraft mc = Minecraft.getInstance();
        IntegratedServer s = serverOrAsk();
        int r = intArg(a, "r", 16, 1, 32);
        var dim = game(() -> level().dimension());
        BlockPos at = game(() -> player().blockPosition());
        return server(s, () -> {
            ServerLevel l = s.getLevel(dim);
            if (l == null) throw new Ask("no such level on the server");
            JsonArray out = new JsonArray();
            for (int cx = (at.getX() - r) >> 4; cx <= (at.getX() + r) >> 4; cx++) {
                for (int cz = (at.getZ() - r) >> 4; cz <= (at.getZ() + r) >> 4; cz++) {
                    LevelChunk ch = l.getChunkSource().getChunkNow(cx, cz);
                    if (ch == null) continue;
                    for (BlockEntity be : ch.getBlockEntities().values()) {
                        BlockPos p = be.getBlockPos();
                        if (p.distSqr(at) > (double) r * r) continue;
                        JsonObject o = new JsonObject();
                        o.add("pos", pos(p));
                        o.addProperty("type", BuiltInRegistries.BLOCK_ENTITY_TYPE.getKey(be.getType()).toString());
                        o.addProperty("state", state(be.getBlockState()));
                        if (be instanceof Container c) {
                            JsonArray items = new JsonArray();
                            for (int i = 0; i < c.getContainerSize(); i++) {
                                JsonObject it = stack(c.getItem(i), 0);
                                if (it == null) continue;
                                it.addProperty("slot", i);
                                items.add(it);
                            }
                            o.addProperty("size", c.getContainerSize());
                            o.add("items", items);
                        }
                        if (be instanceof net.minecraft.world.level.block.entity.AbstractFurnaceBlockEntity f) furnace(f, o);
                        if (be instanceof SignBlockEntity sign) {
                            JsonArray lines = new JsonArray();
                            for (var line : sign.getFrontText().getMessages(false)) lines.add(line.getString());
                            o.add("text", lines);
                        }
                        out.add(o);
                    }
                }
            }
            return out;
        });
    }

    private static void furnace(net.minecraft.world.level.block.entity.AbstractFurnaceBlockEntity f, JsonObject o) {
        try {
            for (String name : List.of("litTimeRemaining", "litTotalTime", "cookingTimer", "cookingTotalTime")) {
                Field fld = net.minecraft.world.level.block.entity.AbstractFurnaceBlockEntity.class.getDeclaredField(name);
                fld.setAccessible(true);
                o.addProperty(name, fld.getInt(f));
            }
        } catch (ReflectiveOperationException | RuntimeException e) {
        }
    }

    private static JsonObject drops(JsonObject a) throws Exception {
        IntegratedServer s = serverOrAsk();
        String name = a.has("state") ? a.get("state").getAsString() : "";
        String tool = a.has("tool") ? a.get("tool").getAsString() : "";
        var dim = game(() -> level().dimension());
        return server(s, () -> {
            ServerLevel l = s.getLevel(dim);
            BlockState st;
            try {
                st = BlockStateParser.parseForBlock(l.registryAccess().lookupOrThrow(Registries.BLOCK), name, false).blockState();
            } catch (Exception e) {
                throw new Ask("no block state " + name);
            }
            ItemStack held = ItemStack.EMPTY;
            if (!tool.isEmpty()) {
                var item = BuiltInRegistries.ITEM.getOptional(net.minecraft.resources.Identifier.parse(tool));
                if (item.isEmpty()) throw new Ask("no item " + tool);
                held = new ItemStack(item.get());
            }
            Map<String, int[]> seen = new TreeMap<>();
            ServerPlayer sp = serverPlayer();
            BlockPos at = sp != null ? sp.blockPosition() : BlockPos.ZERO;
            for (int roll = 0; roll < 16; roll++) {
                LootParams.Builder b = new LootParams.Builder(l)
                        .withParameter(LootContextParams.ORIGIN, Vec3.atCenterOf(at))
                        .withParameter(LootContextParams.TOOL, held.copy())
                        .withOptionalParameter(LootContextParams.THIS_ENTITY, sp);
                Map<String, Integer> got = new HashMap<>();
                for (ItemStack it : st.getDrops(b)) got.merge(id(it.getItem()), it.getCount(), Integer::sum);
                for (String k : seen.keySet()) got.putIfAbsent(k, 0);
                for (var e : got.entrySet()) {
                    int v = e.getValue();
                    int[] mm = seen.get(e.getKey());
                    if (mm == null) seen.put(e.getKey(), new int[] { roll == 0 ? v : 0, v });
                    else { mm[0] = Math.min(mm[0], v); mm[1] = Math.max(mm[1], v); }
                }
            }
            JsonObject o = new JsonObject();
            for (var e : seen.entrySet()) {
                JsonArray mm = new JsonArray();
                mm.add(e.getValue()[0]); mm.add(e.getValue()[1]);
                o.add(e.getKey(), mm);
            }
            return o;
        });
    }

    private static JsonElement registry(JsonObject a) throws Exception {
        String what = a.has("what") ? a.get("what").getAsString() : "";
        return switch (what) {
            case "blocks" -> blockTable();
            case "items" -> itemTable(game(() -> level().fuelValues()));
            case "entities" -> entityTable();
            case "recipes" -> recipes();
            case "biomes" -> names(game(() -> level().registryAccess()).lookupOrThrow(Registries.BIOME).listElements().map(h -> h.getRegisteredName()).toList());
            case "effects" -> effectTable();
            case "enchantments" -> enchantmentTable(game(() -> level().registryAccess()));
            default -> throw new Ask("what: blocks, items, recipes, entities, biomes, effects or enchantments");
        };
    }

    private static JsonArray names(List<String> list) {
        JsonArray a = new JsonArray();
        for (String s : list) a.add(s);
        return a;
    }

    private static <T> JsonArray tags(Holder.Reference<T> h) {
        JsonArray a = new JsonArray();
        h.tags().map(t -> t.location().toString()).sorted().forEach(a::add);
        return a;
    }

    private static JsonArray blockTable() {
        var l = net.minecraft.world.level.EmptyBlockGetter.INSTANCE;
        JsonArray out = new JsonArray();
        for (Block b : BuiltInRegistries.BLOCK) {
            BlockState s = b.defaultBlockState();
            JsonObject o = new JsonObject();
            o.addProperty("id", id(b));
            o.addProperty("name", b.getName().getString());
            o.addProperty("default", state(s));
            JsonObject props = new JsonObject();
            for (Property<?> p : b.getStateDefinition().getProperties()) props.add(p.getName(), values(p));
            o.add("states", props);
            o.addProperty("hardness", b.defaultDestroyTime());
            o.addProperty("resistance", b.getExplosionResistance());
            o.addProperty("needsTool", s.requiresCorrectToolForDrops());
            o.addProperty("solid", s.isSolid());
            o.addProperty("blocksMotion", s.blocksMotion());
            o.addProperty("full", s.isCollisionShapeFullBlock(l, BlockPos.ZERO));
            o.addProperty("opaque", s.isSolidRender());
            o.addProperty("replaceable", s.canBeReplaced());
            o.addProperty("liquid", s.liquid());
            o.addProperty("fluid", s.getFluidState().isEmpty() ? null : BuiltInRegistries.FLUID.getKey(s.getFluidState().getType()).toString());
            o.addProperty("light", s.getLightEmission());
            o.addProperty("flammable", s.ignitedByLava());
            o.addProperty("gravity", b instanceof net.minecraft.world.level.block.FallingBlock);
            o.addProperty("blockEntity", s.hasBlockEntity());
            o.addProperty("friction", b.getFriction());
            o.addProperty("speedFactor", b.getSpeedFactor());
            o.addProperty("jumpFactor", b.getJumpFactor());
            o.addProperty("dynamicShape", b.hasDynamicShape());
            Item item = b.asItem();
            o.addProperty("item", item == net.minecraft.world.item.Items.AIR ? null : id(item));
            o.add("collision", boxes(s.getCollisionShape(l, BlockPos.ZERO)));
            o.add("tags", tags(b.builtInRegistryHolder()));
            out.add(o);
        }
        return out;
    }

    private static <T extends Comparable<T>> JsonArray values(Property<T> p) {
        JsonArray a = new JsonArray();
        for (T v : p.getPossibleValues()) a.add(p.getName(v));
        return a;
    }

    private static JsonArray itemTable(net.minecraft.world.level.block.entity.FuelValues fuels) {
        JsonArray out = new JsonArray();
        for (Item item : BuiltInRegistries.ITEM) {
            ItemStack it = new ItemStack(item);
            JsonObject o = new JsonObject();
            o.addProperty("id", id(item));
            o.addProperty("name", it.getHoverName().getString());
            o.addProperty("stack", it.getMaxStackSize());
            if (it.isDamageableItem()) o.addProperty("durability", it.getMaxDamage());
            Tool tool = it.get(DataComponents.TOOL);
            if (tool != null) {
                JsonObject t = new JsonObject();
                t.addProperty("speed", tool.defaultMiningSpeed());
                t.addProperty("damagePerBlock", tool.damagePerBlock());
                JsonArray rules = new JsonArray();
                for (Tool.Rule r : tool.rules()) {
                    JsonObject ro = new JsonObject();
                    ro.add("blocks", holderSet(r.blocks()));
                    r.speed().ifPresent(sp -> ro.addProperty("speed", sp));
                    r.correctForDrops().ifPresent(c -> ro.addProperty("correct", c));
                    rules.add(ro);
                }
                t.add("rules", rules);
                o.add("tool", t);
            }
            var food = it.get(DataComponents.FOOD);
            if (food != null) {
                JsonObject f = new JsonObject();
                f.addProperty("nutrition", food.nutrition());
                f.addProperty("saturation", food.saturation());
                f.addProperty("always", food.canAlwaysEat());
                o.add("food", f);
            }
            var eq = it.get(DataComponents.EQUIPPABLE);
            if (eq != null) o.addProperty("equip", eq.slot().getName());
            ItemAttributeModifiers mods = it.get(DataComponents.ATTRIBUTE_MODIFIERS);
            if (mods != null && !mods.modifiers().isEmpty()) {
                JsonObject m = new JsonObject();
                for (var e : mods.modifiers()) m.addProperty(e.attribute().getRegisteredName(), r3(e.modifier().amount()));
                o.add("attributes", m);
            }
            int fuel = fuels.burnDuration(it);
            if (fuel > 0) o.addProperty("fuel", fuel);
            if (item instanceof BlockItem bi) o.addProperty("block", id(bi.getBlock()));
            o.add("tags", tags(item.builtInRegistryHolder()));
            out.add(o);
        }
        return out;
    }

    private static JsonElement holderSet(HolderSet<Block> set) {
        var tag = set.unwrapKey();
        if (tag.isPresent()) return new com.google.gson.JsonPrimitive("#" + tag.get().location());
        JsonArray a = new JsonArray();
        for (Holder<Block> h : set) a.add(h.getRegisteredName());
        return a;
    }

    @SuppressWarnings("unchecked")
    private static JsonArray entityTable() {
        JsonArray out = new JsonArray();
        for (EntityType<?> t : BuiltInRegistries.ENTITY_TYPE) {
            JsonObject o = new JsonObject();
            o.addProperty("id", id(t));
            o.addProperty("name", t.getDescription().getString());
            MobCategory c = t.getCategory();
            o.addProperty("category", c.getName());
            o.addProperty("width", t.getWidth());
            o.addProperty("height", t.getHeight());
            o.addProperty("fireImmune", t.fireImmune());
            if (DefaultAttributes.hasSupplier(t)) {
                var sup = DefaultAttributes.getSupplier((EntityType<? extends LivingEntity>) t);
                if (sup.hasAttribute(Attributes.MAX_HEALTH)) o.addProperty("health", sup.getBaseValue(Attributes.MAX_HEALTH));
                if (sup.hasAttribute(Attributes.ATTACK_DAMAGE)) o.addProperty("attack", sup.getBaseValue(Attributes.ATTACK_DAMAGE));
                if (sup.hasAttribute(Attributes.MOVEMENT_SPEED)) o.addProperty("speed", sup.getBaseValue(Attributes.MOVEMENT_SPEED));
            }
            out.add(o);
        }
        return out;
    }

    private static JsonArray effectTable() {
        JsonArray out = new JsonArray();
        for (var h : BuiltInRegistries.MOB_EFFECT.listElements().toList()) {
            JsonObject o = new JsonObject();
            o.addProperty("id", h.getRegisteredName());
            o.addProperty("name", h.value().getDisplayName().getString());
            o.addProperty("kind", h.value().getCategory().name().toLowerCase(java.util.Locale.ROOT));
            out.add(o);
        }
        return out;
    }

    private static JsonArray enchantmentTable(net.minecraft.core.RegistryAccess ra) {
        JsonArray out = new JsonArray();
        for (var h : ra.lookupOrThrow(Registries.ENCHANTMENT).listElements().toList()) {
            JsonObject o = new JsonObject();
            o.addProperty("id", h.getRegisteredName());
            o.addProperty("name", h.value().description().getString());
            o.addProperty("max", h.value().getMaxLevel());
            out.add(o);
        }
        return out;
    }

    private static JsonArray recipes() throws Exception {
        IntegratedServer s = Minecraft.getInstance().getSingleplayerServer();
        if (s == null) return game(Feed::bookRecipes);
        var dim = game(() -> level().dimension());
        var got = server(s, () -> Map.entry(SlotDisplayContext.fromLevel(s.getLevel(dim)), List.copyOf(s.getRecipeManager().getRecipes())));
        var ctx = got.getKey();
        JsonArray out = new JsonArray();
        for (var h : got.getValue()) {
            for (RecipeDisplay d : h.value().display()) {
                JsonObject o = display(d, ctx);
                if (o == null) continue;
                o.addProperty("id", h.id().identifier().toString());
                o.addProperty("type", BuiltInRegistries.RECIPE_TYPE.getKey(h.value().getType()).toString());
                out.add(o);
            }
        }
        return out;
    }

    private static JsonArray bookRecipes() {
        LocalPlayer p = player();
        var ctx = SlotDisplayContext.fromLevel(level());
        JsonArray out = new JsonArray();
        for (var collection : p.getRecipeBook().getCollections()) {
            for (var e : collection.getRecipes()) {
                JsonObject o = display(e.display(), ctx);
                if (o == null) continue;
                o.addProperty("id", "book:" + e.id().index());
                out.add(o);
            }
        }
        return out;
    }

    private static JsonObject display(RecipeDisplay d, net.minecraft.util.context.ContextMap ctx) {
        JsonObject o = new JsonObject();
        switch (d) {
            case ShapedCraftingRecipeDisplay s -> {
                o.addProperty("kind", "shaped");
                o.addProperty("width", s.width());
                o.addProperty("height", s.height());
                o.add("ingredients", slots(s.ingredients(), ctx));
            }
            case ShapelessCraftingRecipeDisplay s -> {
                o.addProperty("kind", "shapeless");
                o.add("ingredients", slots(s.ingredients(), ctx));
            }
            case FurnaceRecipeDisplay f -> {
                o.addProperty("kind", "cooking");
                o.add("ingredients", slots(List.of(f.ingredient()), ctx));
                o.addProperty("time", f.duration());
                o.addProperty("xp", f.experience());
            }
            case StonecutterRecipeDisplay s -> {
                o.addProperty("kind", "stonecutting");
                o.add("ingredients", slots(List.of(s.input()), ctx));
            }
            case SmithingRecipeDisplay s -> {
                o.addProperty("kind", "smithing");
                o.add("ingredients", slots(List.of(s.template(), s.base(), s.addition()), ctx));
            }
            default -> {
                return null;
            }
        }
        ItemStack result = d.result().resolveForFirstStack(ctx);
        if (result.isEmpty()) return null;
        JsonObject r = new JsonObject();
        r.addProperty("id", id(result.getItem()));
        r.addProperty("count", result.getCount());
        o.add("result", r);
        ItemStack station = d.craftingStation().resolveForFirstStack(ctx);
        o.addProperty("station", station.isEmpty() ? null : id(station.getItem()));
        return o;
    }

    private static JsonArray slots(List<SlotDisplay> list, net.minecraft.util.context.ContextMap ctx) {
        JsonArray a = new JsonArray();
        for (SlotDisplay sd : list) {
            JsonArray choices = new JsonArray();
            Set<String> seen = new HashSet<>();
            for (ItemStack it : sd.resolveForStacks(ctx)) if (!it.isEmpty() && seen.add(id(it.getItem()))) choices.add(id(it.getItem()));
            a.add(choices);
        }
        return a;
    }

    private static void event(String ev, JsonObject o) {
        if (!connected) return;
        o.addProperty("ev", ev);
        ClientLevel l = Minecraft.getInstance().level;
        if (l != null) o.addProperty("tick", l.getGameTime());
        synchronized (events) {
            if (events.size() >= MAX_EVENTS) { events.pollFirst(); lost++; }
            events.addLast(o);
        }
    }

    private static JsonObject takeEvents() {
        JsonObject o = new JsonObject();
        JsonArray a = new JsonArray();
        synchronized (events) {
            for (JsonObject e : events) a.add(e);
            events.clear();
            o.addProperty("lost", lost);
            lost = 0;
        }
        o.add("events", a);
        return o;
    }

    private static void watchLoop() {
        while (true) {
            try {
                Thread.sleep(WATCH_MS);
                if (connected) Minecraft.getInstance().execute(Feed::watch);
            } catch (InterruptedException e) {
                return;
            } catch (RuntimeException e) {
            }
        }
    }

    private static float lastHealth = -1;
    private static int lastFood = -1, lastXp = -1;
    private static boolean lastDead, lastSleeping, soundHooked;
    private static String lastScreen, lastDim;
    private static Map<String, Integer> lastItems = Map.of();
    private static Set<String> lastEffects = Set.of();
    private static GuiMessage lastMsg;
    private static Field chatMessages;

    private static void watch() {
        Minecraft mc = Minecraft.getInstance();
        try {
            hookSound(mc);
            chat(mc);
            String screen = screenName(mc.gui.screen());
            if (!java.util.Objects.equals(screen, lastScreen)) {
                JsonObject o = new JsonObject();
                o.addProperty("open", screen);
                o.addProperty("was", lastScreen);
                event("screen", o);
                lastScreen = screen;
            }
            LocalPlayer p = mc.player;
            if (p == null || mc.level == null) { lastHealth = -1; return; }
            String dim = mc.level.dimension().identifier().toString();
            if (!dim.equals(lastDim)) {
                if (lastDim != null) { JsonObject o = new JsonObject(); o.addProperty("id", dim); event("dimension", o); }
                lastDim = dim;
            }
            float hp = p.getHealth();
            if (lastHealth >= 0 && hp < lastHealth) {
                JsonObject o = new JsonObject();
                o.addProperty("amount", r3(lastHealth - hp));
                o.addProperty("health", r3(hp));
                DamageSource src = lastDamage(p);
                o.addProperty("source", src == null ? null : src.getMsgId());
                Entity by = src == null ? null : src.getEntity();
                o.addProperty("attacker", by == null ? null : id(by.getType()));
                o.addProperty("attackerId", by == null ? null : by.getId());
                event("damage", o);
            } else if (lastHealth >= 0 && hp > lastHealth) {
                JsonObject o = new JsonObject();
                o.addProperty("amount", r3(hp - lastHealth));
                o.addProperty("health", r3(hp));
                event("heal", o);
            }
            lastHealth = hp;
            int food = p.getFoodData().getFoodLevel();
            if (lastFood >= 0 && food != lastFood) { JsonObject o = new JsonObject(); o.addProperty("food", food); o.addProperty("was", lastFood); event("food", o); }
            lastFood = food;
            int xp = p.experienceLevel;
            if (lastXp >= 0 && xp != lastXp) { JsonObject o = new JsonObject(); o.addProperty("level", xp); event("xp", o); }
            lastXp = xp;
            boolean dead = p.isDeadOrDying();
            if (dead != lastDead) event(dead ? "death" : "respawn", new JsonObject());
            lastDead = dead;
            boolean sleeping = p.isSleeping();
            if (sleeping != lastSleeping) event(sleeping ? "sleep" : "wake", new JsonObject());
            lastSleeping = sleeping;
            Map<String, Integer> items = new HashMap<>();
            var inv = p.getInventory();
            for (int i = 0; i < inv.getContainerSize(); i++) {
                ItemStack it = inv.getItem(i);
                if (!it.isEmpty()) items.merge(id(it.getItem()), it.getCount(), Integer::sum);
            }
            if (!items.equals(lastItems)) {
                JsonObject d = new JsonObject();
                Set<String> all = new HashSet<>(items.keySet());
                all.addAll(lastItems.keySet());
                for (String k : all) {
                    int diff = items.getOrDefault(k, 0) - lastItems.getOrDefault(k, 0);
                    if (diff != 0) d.addProperty(k, diff);
                }
                if (!lastItems.isEmpty() || !items.isEmpty()) { JsonObject o = new JsonObject(); o.add("changed", d); event("inventory", o); }
                lastItems = items;
            }
            Set<String> effects = new HashSet<>();
            for (MobEffectInstance e : p.getActiveEffects()) effects.add(e.getEffect().getRegisteredName());
            if (!effects.equals(lastEffects)) {
                JsonObject o = new JsonObject();
                JsonArray on = new JsonArray(), off = new JsonArray();
                for (String e : effects) if (!lastEffects.contains(e)) on.add(e);
                for (String e : lastEffects) if (!effects.contains(e)) off.add(e);
                o.add("on", on);
                o.add("off", off);
                event("effects", o);
                lastEffects = effects;
            }
        } catch (RuntimeException e) {
        }
    }

    @SuppressWarnings("unchecked")
    private static void chat(Minecraft mc) {
        try {
            if (chatMessages == null) {
                chatMessages = net.minecraft.client.gui.components.ChatComponent.class.getDeclaredField("allMessages");
                chatMessages.setAccessible(true);
            }
            List<GuiMessage> all = (List<GuiMessage>) chatMessages.get(mc.gui.hud.getChat());
            if (all.isEmpty()) { lastMsg = null; return; }
            List<GuiMessage> fresh = new ArrayList<>();
            for (GuiMessage m : all) {
                if (m == lastMsg || fresh.size() >= 50) break;
                fresh.add(m);
            }
            boolean first = lastMsg == null && fresh.size() == all.size() && all.size() > 1;
            lastMsg = all.get(0);
            if (first) return;
            for (int i = fresh.size() - 1; i >= 0; i--) {
                GuiMessage m = fresh.get(i);
                JsonObject o = new JsonObject();
                o.addProperty("text", m.content().getString());
                o.addProperty("from", m.source() == null ? null : m.source().name().toLowerCase(java.util.Locale.ROOT));
                event("msg", o);
            }
        } catch (ReflectiveOperationException | RuntimeException e) {
        }
    }

    private static void hookSound(Minecraft mc) {
        if (soundHooked || mc.getSoundManager() == null) return;
        mc.getSoundManager().addListener((SoundInstance s, net.minecraft.client.sounds.WeighedSoundEvents w, float range) -> {
            LocalPlayer p = Minecraft.getInstance().player;
            if (p == null || !connected) return;
            Vec3 at = new Vec3(s.getX(), s.getY(), s.getZ());
            if (!s.isRelative() && at.distanceTo(p.position()) > SOUND_R) return;
            JsonObject o = new JsonObject();
            o.addProperty("id", s.getIdentifier().toString());
            o.add("pos", s.isRelative() ? null : vec(at));
            o.addProperty("category", s.getSource().getName());
            if (w != null && w.getSubtitle() != null) o.addProperty("subtitle", w.getSubtitle().getString());
            event("sound", o);
        });
        soundHooked = true;
    }
}
