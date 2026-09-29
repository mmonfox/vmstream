package io.vmstream.helper;

import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import java.util.Optional;
import java.util.UUID;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.function.BooleanSupplier;
import java.util.regex.Pattern;
import java.util.stream.Stream;

import net.fabricmc.api.ClientModInitializer;
import net.minecraft.client.Minecraft;
import net.minecraft.client.User;
import net.minecraft.client.server.IntegratedServer;
import net.minecraft.server.MinecraftServer;
import net.minecraft.util.HttpUtil;
import net.minecraft.client.server.LanServer;
import net.minecraft.client.gui.screens.multiplayer.JoinMultiplayerScreen;
import net.minecraft.client.gui.screens.multiplayer.ServerSelectionList;
import net.minecraft.client.gui.components.AbstractWidget;
import net.minecraft.client.gui.components.ImageButton;
import net.minecraft.client.gui.components.events.GuiEventListener;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.client.gui.screens.GenericMessageScreen;
import net.minecraft.client.gui.screens.LevelLoadingScreen;
import net.minecraft.client.gui.screens.ProgressScreen;
import net.minecraft.client.multiplayer.ClientLevel;
import net.minecraft.world.level.storage.LevelResource;
import net.minecraft.world.level.gamerules.GameRules;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.ExperienceOrb;
import net.minecraft.world.entity.Mob;
import net.minecraft.world.entity.TamableAnimal;
import net.minecraft.world.entity.item.FallingBlockEntity;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.entity.item.PrimedTnt;
import net.minecraft.client.gui.screens.inventory.AbstractContainerScreen;
import net.minecraft.client.gui.screens.inventory.CreativeModeInventoryScreen;
import net.minecraft.world.item.CreativeModeTab;
import net.minecraft.world.item.CreativeModeTabs;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.inventory.AbstractFurnaceMenu;
import net.minecraft.world.inventory.CraftingContainer;
import net.minecraft.world.inventory.FurnaceFuelSlot;
import net.minecraft.world.inventory.FurnaceResultSlot;
import net.minecraft.world.inventory.ResultSlot;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.ItemUseAnimation;
import net.minecraft.world.food.FoodProperties;
import net.minecraft.core.component.DataComponents;
import net.minecraft.core.BlockPos;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.util.Mth;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.InventoryMenu;
import net.minecraft.world.inventory.CraftingMenu;
import net.minecraft.world.inventory.BlastFurnaceMenu;
import net.minecraft.world.inventory.SmokerMenu;
import net.minecraft.world.inventory.ChestMenu;
import net.minecraft.world.inventory.ShulkerBoxMenu;
import net.minecraft.world.inventory.AnvilMenu;
import net.minecraft.world.inventory.SmithingMenu;
import net.minecraft.world.inventory.GrindstoneMenu;
import net.minecraft.world.inventory.BrewingStandMenu;
import net.minecraft.world.inventory.EnchantmentMenu;
import net.minecraft.world.inventory.BeaconMenu;
import net.minecraft.world.inventory.MerchantMenu;
import net.minecraft.world.inventory.StonecutterMenu;
import net.minecraft.world.inventory.LoomMenu;
import net.minecraft.world.inventory.CartographyTableMenu;
import net.minecraft.world.inventory.CrafterMenu;
import net.minecraft.world.inventory.HopperMenu;
import net.minecraft.world.inventory.DispenserMenu;
import net.minecraft.world.inventory.AbstractMountInventoryMenu;
import net.minecraft.world.inventory.ArmorSlot;
import net.minecraft.world.inventory.NonInteractiveResultSlot;
import net.minecraft.world.inventory.AbstractCraftingMenu;
import net.minecraft.world.inventory.ContainerInput;
import net.minecraft.client.gui.screens.inventory.AbstractRecipeBookScreen;
import net.minecraft.client.gui.screens.inventory.StonecutterScreen;
import net.minecraft.client.gui.screens.inventory.MerchantScreen;
import net.minecraft.client.gui.screens.inventory.LoomScreen;
import net.minecraft.client.gui.screens.inventory.BeaconScreen;
import net.minecraft.client.gui.screens.inventory.AnvilScreen;
import net.minecraft.client.gui.screens.inventory.InventoryScreen;
import net.minecraft.client.gui.screens.recipebook.RecipeBookComponent;
import net.minecraft.client.gui.screens.recipebook.RecipeBookPage;
import net.minecraft.client.gui.screens.recipebook.RecipeButton;
import net.minecraft.client.gui.components.EditBox;
import net.minecraft.world.item.crafting.display.RecipeDisplayEntry;
import net.minecraft.world.item.crafting.display.RecipeDisplayId;
import net.minecraft.world.item.crafting.display.RecipeDisplay;
import net.minecraft.world.item.crafting.display.ShapedCraftingRecipeDisplay;
import net.minecraft.world.item.crafting.display.ShapelessCraftingRecipeDisplay;
import net.minecraft.world.item.crafting.display.SlotDisplayContext;
import net.minecraft.world.item.crafting.Ingredient;
import net.minecraft.world.entity.player.StackedItemContents;
import net.minecraft.core.registries.Registries;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.world.item.enchantment.Enchantment;

public final class VmHelper implements ClientModInitializer {
    private static final String TTY = System.getProperty("vmhelper.tty", "/dev/ttyS0");
    private static final int MAX_LINE = 512;

    @Override
    public void onInitializeClient() {
        Thread t = new Thread(VmHelper::serve, "vmhelper");
        t.setDaemon(true);
        t.start();
        Thread lan = new Thread(VmHelper::offlineLan, "vmhelper-lan");
        lan.setDaemon(true);
        lan.start();
        Thread title = new Thread(VmHelper::titleGuard, "vmhelper-title");
        title.setDaemon(true);
        title.start();
        Feed.start();
    }

    private static final String LAN_FILE = "/run/vmstream-lan/vm";
    private static volatile boolean onLan;

    private static String lan(String arg) throws Exception {
        if (!arg.matches("[1-4]")) return "ERR";
        Files.writeString(Path.of(LAN_FILE), arg + "\n");
        onLan = true;
        return onGameThread(() -> rename("player" + arg));
    }

    private static String rename(String name) {
        Minecraft mc = Minecraft.getInstance();
        if (mc.getUser().getName().equals(name)) return "OK";
        try {
            UUID id = UUID.nameUUIDFromBytes(("OfflinePlayer:" + name).getBytes(StandardCharsets.UTF_8));
            Field f = Minecraft.class.getDeclaredField("user");
            f.setAccessible(true);
            f.set(mc, new User(name, id, "0", Optional.empty(), Optional.empty()));
            return "OK";
        } catch (ReflectiveOperationException | RuntimeException e) {
            return "ERR";
        }
    }

    private static void offlineLan() {
        while (true) {
            try {
                Thread.sleep(1000);
                Minecraft.getInstance().execute(() -> {
                    Minecraft mc = Minecraft.getInstance();
                    lockSettings(mc);
                    IntegratedServer s = mc.getSingleplayerServer();
                    if (s == null) return;
                    s.execute(() -> guardServer(s));
                    if (onLan && !s.isPublished() && mc.player != null && mc.level != null) {
                        s.publishServer(MinecraftServer.MultiplayerScope.LAN, HttpUtil.getAvailablePort());
                    }
                    if (s.isPublished() && s.usesAuthentication()) s.setUsesAuthentication(false);
                });
            } catch (Exception e) {
            }
        }
    }

    private static final int MAX_RANDOM_TICK = 10;
    private static final int MAX_TNT = 64, MAX_FALLING = 200, MAX_ITEMS = 400, MAX_ORBS = 200, MAX_MOBS = 300;

    private static void guardServer(IntegratedServer s) {
        try {
            var players = s.getPlayerList();
            boolean perms = false;
            if (s.getWorldData().isAllowCommands()) { s.setWorldAllowCommands(false); perms = true; }
            if (players.isAllowCommandsForAllPlayers()) { players.setAllowCommandsForAllPlayers(false); perms = true; }
            if (s.commandsAllowedForOtherPlayers()) { s.setCommandsAllowedForOtherPlayers(false); perms = true; }
            for (ServerPlayer p : players.getPlayers()) {
                if (players.isOp(p.nameAndId())) { players.deop(p.nameAndId()); perms = true; }
            }
            if (perms) for (ServerPlayer p : players.getPlayers()) players.sendPlayerPermissionLevel(p);
            GameRules rules = s.getGameRules();
            if (rules.get(GameRules.RANDOM_TICK_SPEED) > MAX_RANDOM_TICK) rules.set(GameRules.RANDOM_TICK_SPEED, MAX_RANDOM_TICK, s);
            for (ServerLevel level : s.getAllLevels()) capEntities(level);
        } catch (RuntimeException e) {
        }
    }

    private static void capEntities(ServerLevel level) {
        List<net.minecraft.world.entity.Entity> tnt = new ArrayList<>(), falling = new ArrayList<>(), items = new ArrayList<>(), orbs = new ArrayList<>(), mobs = new ArrayList<>();
        for (net.minecraft.world.entity.Entity e : level.getAllEntities()) {
            if (e.isRemoved()) continue;
            if (e instanceof PrimedTnt) tnt.add(e);
            else if (e instanceof FallingBlockEntity) falling.add(e);
            else if (e instanceof ItemEntity) items.add(e);
            else if (e instanceof ExperienceOrb) orbs.add(e);
            else if (e instanceof Mob m && !m.hasCustomName() && !(m instanceof TamableAnimal t && t.isTame())) mobs.add(e);
        }
        trim(tnt, MAX_TNT);
        trim(falling, MAX_FALLING);
        trim(items, MAX_ITEMS);
        trim(orbs, MAX_ORBS);
        trim(mobs, MAX_MOBS);
    }

    private static void trim(List<net.minecraft.world.entity.Entity> list, int max) {
        if (list.size() <= max) return;
        list.sort(Comparator.comparingInt(net.minecraft.world.entity.Entity::getId));
        for (net.minecraft.world.entity.Entity e : list.subList(max, list.size())) e.discard();
    }

    private static void hideButtons(Minecraft mc) {
        if (!(mc.gui.screen() instanceof TitleScreen screen)) return;
        for (AbstractWidget w : widgets(screen.children())) {
            String label = norm(labelOf(screen, w));
            if (label.equals("quit game") || label.equals("minecraft realms")) { w.visible = false; w.active = false; }
        }
    }

    private static final int MAX_FPS = 30, MAX_CHUNKS = 6;

    private static void lockSettings(Minecraft mc) {
        var o = mc.options;
        boolean changed = false;
        if (o.framerateLimit().get() > MAX_FPS) { o.framerateLimit().set(MAX_FPS); changed = true; }
        if (o.renderDistance().get() > MAX_CHUNKS) { o.renderDistance().set(MAX_CHUNKS); changed = true; }
        if (o.simulationDistance().get() > MAX_CHUNKS) { o.simulationDistance().set(MAX_CHUNKS); changed = true; }
        if (changed) o.save();
    }

    private static void serve() {
        while (true) {
            try (InputStream in = new FileInputStream(TTY); OutputStream out = new FileOutputStream(TTY)) {
                StringBuilder line = new StringBuilder();
                int b;
                while ((b = in.read()) >= 0) {
                    if (b == '\n' || b == '\r') {
                        if (line.length() > 0) {
                            String reply = answer(line.toString());
                            out.write((reply + "\n").getBytes(StandardCharsets.UTF_8));
                            out.flush();
                            line.setLength(0);
                        }
                    } else if (line.length() < MAX_LINE) {
                        line.append((char) b);
                    }
                }
            } catch (IOException e) {
            }
            try {
                Thread.sleep(1000);
            } catch (InterruptedException e) {
                return;
            }
        }
    }

    static String answer(String req) {
        String tag = "";
        if (req.startsWith("#")) {
            int sp = req.indexOf(' ');
            if (sp < 0) return req + " ERR";
            tag = req.substring(0, sp + 1);
            req = req.substring(sp + 1);
        }
        String cmd = req.contains(" ") ? req.substring(0, req.indexOf(' ')) : req;
        String arg = req.contains(" ") ? req.substring(req.indexOf(' ') + 1).trim() : "";
        String out;
        try {
            switch (cmd.toUpperCase(Locale.ROOT)) {
                case "PING" -> out = "PONG vmhelper-minecraft 1";
                case "FIND" -> out = onGameThread(() -> find(arg));
                case "MINE" -> out = onGameThread(VmHelper::mine);
                case "STATE" -> out = onGameThread(VmHelper::state);
                case "SLOTS" -> out = onGameThread(VmHelper::slots);
                case "TURN" -> out = onGameThread(() -> turn(arg));
                case "LAN" -> out = lan(arg);
                case "FPS" -> out = onGameThread(() -> "FPS " + Minecraft.getInstance().getFps());
                case "VIEW" -> out = onGameThread(() -> "VIEW " + Minecraft.getInstance().options.fov().get());
                case "USE" -> out = onGameThread(VmHelper::use);
                case "CRAFT" -> out = craft(arg);
                case "WORLD" -> out = world(arg);
                default -> out = "ERR";
            }
        } catch (Exception e) {
            out = "ERR";
        }
        return tag + out;
    }

    private static final int USE_MARGIN_MS = 150;

    private static String use() {
        Minecraft mc = Minecraft.getInstance();
        if (mc.player == null) return "USE 0";
        ItemStack it = mc.player.getMainHandItem();
        if (it.isEmpty()) it = mc.player.getOffhandItem();
        if (it.isEmpty()) return "USE 0";
        ItemUseAnimation how = it.getUseAnimation();
        if (how != ItemUseAnimation.EAT && how != ItemUseAnimation.DRINK) return "USE 0";
        FoodProperties food = it.get(DataComponents.FOOD);
        if (food != null && !mc.player.canEat(food.canAlwaysEat())) return "USE 0";
        int ticks = it.getUseDuration(mc.player);
        return ticks > 0 ? "USE " + (ticks * 50L + USE_MARGIN_MS) : "USE 0";
    }

    private static String onGameThread(java.util.function.Supplier<String> f) throws Exception {
        return Minecraft.getInstance().submit(f).get(2, TimeUnit.SECONDS);
    }

    private static final Pattern COPY_ID = Pattern.compile("[a-z0-9-]{1,64}");
    private static final Pattern LEVEL_ID = Pattern.compile("[^/\\\\\\x00]{1,255}");
    private static final int KEEP_COPIES = 80;

    private static Path copies() {
        return Minecraft.getInstance().gameDirectory.toPath().resolve("vmstream-worlds");
    }

    private static String world(String arg) throws Exception {
        String[] a = arg.split(" ", 2);
        String op = a[0].toUpperCase(Locale.ROOT), copy = a.length > 1 ? a[1].trim() : "";
        if (op.equals("LOAD") && copy.equals("-")) return worldLoad(null);
        if (!COPY_ID.matcher(copy).matches()) return "ERR";
        return switch (op) {
            case "SAVE" -> worldSave(copy);
            case "LOAD" -> worldLoad(copy);
            case "DROP" -> { deleteTree(copies().resolve(copy)); yield "OK"; }
            default -> "ERR";
        };
    }

    private static String worldSave(String copy) throws Exception {
        Minecraft mc = Minecraft.getInstance();
        IntegratedServer s = mc.getSingleplayerServer();
        if (s == null) return "WORLD -";
        if (!s.isRunning() || mc.level == null || mc.player == null) return "ERR BUSY";
        Path dir = copies().resolve(copy), part = copies().resolve(copy + ".part");
        Files.createDirectories(copies());
        deleteTree(part);
        String level = s.submit(() -> {
            try {
                s.saveEverything(true, true, true);
                Path world = s.getWorldPath(LevelResource.ROOT).toAbsolutePath().normalize();
                String name = world.getFileName().toString();
                copyWorld(world, part.resolve("world"), newestCopy(name, copy));
                Files.writeString(part.resolve("level"), name + "\n");
                return name;
            } catch (IOException e) {
                throw new java.io.UncheckedIOException(e);
            }
        }).get(60, TimeUnit.SECONDS);
        deleteTree(dir);
        Files.move(part, dir, StandardCopyOption.ATOMIC_MOVE);
        sync();
        prune();
        return "WORLD " + level;
    }

    private static Path newestCopy(String level, String except) throws IOException {
        Path best = null;
        long bestAt = Long.MIN_VALUE;
        try (Stream<Path> all = Files.list(copies())) {
            for (Path d : (Iterable<Path>) all::iterator) {
                String n = d.getFileName().toString();
                if (n.endsWith(".part") || n.equals(except) || !Files.isRegularFile(d.resolve("level"))) continue;
                if (!Files.readString(d.resolve("level")).trim().equals(level)) continue;
                long at = Files.getLastModifiedTime(d).toMillis();
                if (at > bestAt) { best = d.resolve("world"); bestAt = at; }
            }
        }
        return best;
    }

    private static void copyWorld(Path from, Path to, Path linkFrom) throws IOException {
        try (Stream<Path> all = Files.walk(from)) {
            for (Path src : (Iterable<Path>) all::iterator) {
                Path rel = from.relativize(src), dst = to.resolve(rel.toString());
                if (Files.isDirectory(src)) { Files.createDirectories(dst); continue; }
                if (rel.toString().equals("session.lock") || !Files.isRegularFile(src)) continue;
                Path old = linkFrom == null ? null : linkFrom.resolve(rel.toString());
                if (old != null && Files.isRegularFile(old)) {
                    BasicFileAttributes x = Files.readAttributes(src, BasicFileAttributes.class), y = Files.readAttributes(old, BasicFileAttributes.class);
                    if (x.size() == y.size() && x.lastModifiedTime().equals(y.lastModifiedTime())) {
                        Files.createLink(dst, old);
                        continue;
                    }
                }
                Files.copy(src, dst, StandardCopyOption.COPY_ATTRIBUTES);
            }
        }
    }

    private static String worldLoad(String copy) throws Exception {
        Minecraft mc = Minecraft.getInstance();
        Path dir = copy == null ? null : copies().resolve(copy);
        String level = null;
        if (dir != null) {
            if (!Files.isRegularFile(dir.resolve("level")) || !Files.isDirectory(dir.resolve("world"))) return "ERR NOCOPY";
            level = Files.readString(dir.resolve("level")).trim();
            if (!LEVEL_ID.matcher(level).matches() || level.equals(".") || level.equals("..")) return "ERR";
        }
        if (!waitFor(() -> mc.gui.overlay() == null && !loading(mc.gui.screen()), 150)) return "ERR BUSY";
        boolean open = Minecraft.getInstance().submit(() -> mc.level != null).get(2, TimeUnit.SECONDS);
        if (open) mc.submit(() -> mc.disconnectFromWorld(ClientLevel.DEFAULT_QUIT_MESSAGE)).get(120, TimeUnit.SECONDS);
        if (!waitFor(() -> mc.level == null && mc.getSingleplayerServer() == null, 120)) return "ERR BUSY";
        if (level == null) {
            if (!(mc.gui.screen() instanceof TitleScreen)) mc.submit(() -> mc.gui.setScreen(new TitleScreen())).get(5, TimeUnit.SECONDS);
            return "OK";
        }
        Path saves = mc.getLevelSource().getBaseDir(), world = saves.resolve(level).normalize();
        if (!world.getParent().equals(saves.normalize())) return "ERR";
        deleteTree(world);
        copyTree(dir.resolve("world"), world);
        final String id = level;
        mc.submit(() -> mc.createWorldOpenFlows().openWorld(id, () -> mc.gui.setScreen(new TitleScreen()))).get(10, TimeUnit.SECONDS);
        return waitFor(() -> mc.player != null && mc.level != null && mc.getSingleplayerServer() != null && !loading(mc.gui.screen()), 150) ? "OK" : "ERR";
    }

    private static boolean loading(Screen s) {
        return s instanceof LevelLoadingScreen || s instanceof GenericMessageScreen || s instanceof ProgressScreen;
    }

    private static boolean waitFor(BooleanSupplier ok, int seconds) throws Exception {
        long end = System.nanoTime() + seconds * 1_000_000_000L;
        while (System.nanoTime() < end) {
            try {
                if (Minecraft.getInstance().submit(ok::getAsBoolean).get(5, TimeUnit.SECONDS)) return true;
            } catch (java.util.concurrent.TimeoutException e) {
            }
            Thread.sleep(500);
        }
        return false;
    }

    private static void copyTree(Path from, Path to) throws IOException {
        try (Stream<Path> all = Files.walk(from)) {
            for (Path src : (Iterable<Path>) all::iterator) {
                Path dst = to.resolve(from.relativize(src).toString());
                if (Files.isDirectory(src)) Files.createDirectories(dst);
                else Files.copy(src, dst, StandardCopyOption.COPY_ATTRIBUTES);
            }
        }
    }

    private static void deleteTree(Path p) throws IOException {
        if (!Files.exists(p, java.nio.file.LinkOption.NOFOLLOW_LINKS)) return;
        try (Stream<Path> all = Files.walk(p)) {
            for (Path x : (Iterable<Path>) all.sorted(Comparator.reverseOrder())::iterator) Files.delete(x);
        }
    }

    private static void prune() throws IOException {
        List<Path> all = new ArrayList<>();
        try (Stream<Path> l = Files.list(copies())) {
            l.filter((d) -> !d.getFileName().toString().endsWith(".part")).forEach(all::add);
        }
        all.sort(Comparator.comparingLong((Path d) -> { try { return Files.getLastModifiedTime(d).toMillis(); } catch (IOException e) { return 0L; } }).reversed());
        for (Path d : all.subList(Math.min(KEEP_COPIES, all.size()), all.size())) deleteTree(d);
    }

    private static void sync() throws Exception {
        new ProcessBuilder("/run/current-system/sw/bin/sync").inheritIO().start().waitFor(60, TimeUnit.SECONDS);
    }

    private static String norm(String s) {
        String n = s.trim().toLowerCase(Locale.ROOT);
        if (n.endsWith("...")) n = n.substring(0, n.length() - 3).trim();
        else if (n.endsWith("…")) n = n.substring(0, n.length() - 1).trim();
        if (n.endsWith(":")) n = n.substring(0, n.length() - 1).trim();
        return n;
    }

    private static String find(String name) {
        Minecraft mc = Minecraft.getInstance();
        Screen screen = mc.gui.screen();
        String want = norm(name);
        if (want.isEmpty()) return "NONE";
        if (screen == null) return hotbar(mc, want);
        String button = button(mc, screen, want);
        if (!button.equals("NONE")) return button;
        if (screen instanceof JoinMultiplayerScreen js) return lanWorld(mc, js, want);
        return screen instanceof AbstractContainerScreen<?> cs ? item(mc, cs, want) : "NONE";
    }

    private static String button(Minecraft mc, Screen screen, String want) {
        if (want.equals("recipes") || want.equals("book")) want = "recipe book";
        AbstractWidget exact = null, prefix = null;
        for (AbstractWidget w : widgets(screen.children())) {
            if (!w.visible || !w.isActive()) continue;
            String label = norm(labelOf(screen, w));
            if (label.isEmpty()) continue;
            if (label.equals(want) && exact == null) exact = w;
            else if (label.startsWith(want) && prefix == null) prefix = w;
        }
        AbstractWidget w = exact != null ? exact : prefix;
        if (w == null) return "NONE";
        int k = mc.getWindow().getGuiScale();
        String label = labelOf(screen, w).replace('\n', ' ').replace('|', '/');
        return "BOX " + w.getX() * k + " " + w.getY() * k + " " + w.getWidth() * k + " " + w.getHeight() * k + " button|" + label;
    }

    private static String labelOf(Screen screen, AbstractWidget w) {
        String label = w.getMessage().getString();
        if (label.isBlank() && screen instanceof AbstractContainerScreen<?> && w instanceof ImageButton) return "Recipe Book";
        return label;
    }

    private static String lanWorld(Minecraft mc, JoinMultiplayerScreen js, String want) {
        try {
            Field lf = JoinMultiplayerScreen.class.getDeclaredField("serverSelectionList");
            lf.setAccessible(true);
            ServerSelectionList list = (ServerSelectionList) lf.get(js);
            Field df = ServerSelectionList.NetworkServerEntry.class.getDeclaredField("serverData");
            df.setAccessible(true);
            for (ServerSelectionList.Entry e : list.children()) {
                if (!(e instanceof ServerSelectionList.NetworkServerEntry n)) continue;
                String motd = ((LanServer) df.get(n)).getMotd();
                String m = norm(motd);
                if (!want.equals("lan") && !want.equals("lan world") && !m.equals(want) && !m.contains(want)) continue;
                int k = mc.getWindow().getGuiScale();
                return "BOX " + n.getX() * k + " " + n.getY() * k + " " + n.getWidth() * k + " " + n.getHeight() * k + " list item|" + clean(motd);
            }
        } catch (ReflectiveOperationException | RuntimeException e) {
            return "NONE";
        }
        return "NONE";
    }

    private static String hotbar(Minecraft mc, String want) {
        if (mc.player == null) return "NONE";
        int exact = -1, prefix = -1;
        for (int i = 0; i < 9; i++) {
            ItemStack it = mc.player.getInventory().getItem(i);
            if (it.isEmpty()) continue;
            String n = norm(it.getHoverName().getString());
            if (n.equals(want) && exact < 0) exact = i;
            else if (n.startsWith(want) && prefix < 0) prefix = i;
        }
        int i = exact >= 0 ? exact : prefix;
        if (i < 0) return "NONE";
        return "SLOT " + (i + 1) + "|" + clean(mc.player.getInventory().getItem(i).getHoverName().getString());
    }

    private static String item(Minecraft mc, AbstractContainerScreen<?> cs, String want) {
        Slot exact = null, prefix = null;
        for (Slot slot : cs.getMenu().slots) {
            if (!slot.isActive() || slot.getItem().isEmpty()) continue;
            String n = norm(slot.getItem().getHoverName().getString());
            if (n.equals(want) && exact == null) exact = slot;
            else if (n.startsWith(want) && prefix == null) prefix = slot;
        }
        Slot slot = exact != null ? exact : prefix;
        if (slot == null) return "NONE";
        int left, top;
        try {
            left = field(cs, "leftPos");
            top = field(cs, "topPos");
        } catch (ReflectiveOperationException e) {
            return "NONE";
        }
        int k = mc.getWindow().getGuiScale();
        return "BOX " + (left + slot.x) * k + " " + (top + slot.y) * k + " " + 16 * k + " " + 16 * k + " slot|" + clean(slot.getItem().getHoverName().getString());
    }

    private static int field(AbstractContainerScreen<?> cs, String name) throws ReflectiveOperationException {
        java.lang.reflect.Field f = AbstractContainerScreen.class.getDeclaredField(name);
        f.setAccessible(true);
        return f.getInt(cs);
    }

    private static String clean(String s) {
        return s.replace('\n', ' ').replace('|', '/');
    }

    private static List<AbstractWidget> widgets(List<? extends GuiEventListener> children) {
        java.util.ArrayList<AbstractWidget> all = new java.util.ArrayList<>();
        for (GuiEventListener c : children) {
            if (c instanceof AbstractWidget w) all.add(w);
            if (c instanceof net.minecraft.client.gui.components.events.ContainerEventHandler h) all.addAll(widgets(h.children()));
        }
        return all;
    }

    static final List<String> ROLES = List.of("grid", "input", "template", "base", "addition", "ingredient", "bottle", "lapis", "payment", "fuel", "result", "store", "other", "armor", "offhand");

    static String kindOf(AbstractContainerMenu m) {
        if (m instanceof InventoryMenu) return "inventory";
        if (m instanceof CraftingMenu) return "crafting";
        if (m instanceof BlastFurnaceMenu) return "blast_furnace";
        if (m instanceof SmokerMenu) return "smoker";
        if (m instanceof AbstractFurnaceMenu) return "furnace";
        if (m instanceof ChestMenu || m instanceof ShulkerBoxMenu) return "chest";
        if (m instanceof AnvilMenu) return "anvil";
        if (m instanceof SmithingMenu) return "smithing";
        if (m instanceof GrindstoneMenu) return "grindstone";
        if (m instanceof BrewingStandMenu) return "brewing";
        if (m instanceof EnchantmentMenu) return "enchanting";
        if (m instanceof BeaconMenu) return "beacon";
        if (m instanceof MerchantMenu) return "merchant";
        if (m instanceof StonecutterMenu) return "stonecutter";
        if (m instanceof LoomMenu) return "loom";
        if (m instanceof CartographyTableMenu) return "cartography";
        if (m instanceof CrafterMenu) return "crafter";
        if (m instanceof HopperMenu) return "hopper";
        if (m instanceof DispenserMenu) return "dispenser";
        if (m instanceof AbstractMountInventoryMenu) return "horse";
        return "other";
    }

    static String roleOf(String kind, Slot s, int own) {
        if (s instanceof ArmorSlot) return "armor";
        if (s.container instanceof Inventory) return s.getContainerSlot() == Inventory.SLOT_OFFHAND ? "offhand" : "armor";
        if (s instanceof ResultSlot || s instanceof FurnaceResultSlot || s instanceof NonInteractiveResultSlot) return "result";
        if (s.container instanceof CraftingContainer) return "grid";
        if (s instanceof FurnaceFuelSlot) return "fuel";
        return roleOf(kind, own);
    }

    static String roleOf(String kind, int own) {
        return switch (kind) {
            case "furnace", "blast_furnace", "smoker" -> "input";
            case "chest", "hopper", "dispenser", "creative" -> "store";
            case "anvil", "cartography" -> own == 0 ? "input" : own == 1 ? "addition" : "result";
            case "smithing" -> own == 0 ? "template" : own == 1 ? "base" : own == 2 ? "addition" : "result";
            case "grindstone" -> own < 2 ? "input" : "result";
            case "brewing" -> own < 3 ? "bottle" : own == 3 ? "ingredient" : "fuel";
            case "enchanting" -> own == 0 ? "input" : "lapis";
            case "beacon" -> "payment";
            case "merchant" -> own < 2 ? "payment" : "result";
            case "stonecutter" -> own == 0 ? "input" : "result";
            case "loom" -> own < 3 ? "input" : "result";
            case "horse" -> own < 2 ? "armor" : "store";
            default -> "other";
        };
    }

    static int[] numberOwn(String[] roles, int[] xs, int[] ys, int first) {
        Integer[] order = new Integer[roles.length];
        for (int i = 0; i < order.length; i++) order[i] = i;
        java.util.Arrays.sort(order, Comparator.<Integer>comparingInt(i -> rank(roles[i])).thenComparingInt(i -> ys[i]).thenComparingInt(i -> xs[i]));
        int[] n = new int[roles.length];
        for (int k = 0; k < order.length; k++) n[order[k]] = first + k;
        return n;
    }

    private static int rank(String role) {
        int r = ROLES.indexOf(role);
        return r < 0 ? ROLES.size() : r;
    }

    static String entry(int n, int x, int y, int size, int count, String role, String item) {
        String it = clean(item == null ? "" : item).trim();
        return n + " " + x + " " + y + " " + size + " " + count + " @" + role + (it.isEmpty() ? "" : " " + it);
    }

    private record Choice(int x, int y, int size, String label) { }

    static String slotsLine() {
        return slots();
    }

    private static String slots() {
        Minecraft mc = Minecraft.getInstance();
        if (!(mc.gui.screen() instanceof AbstractContainerScreen<?> cs)) return "NONE";
        int left, top;
        try {
            left = field(cs, "leftPos");
            top = field(cs, "topPos");
        } catch (ReflectiveOperationException e) {
            return "NONE";
        }
        int k = mc.getWindow().getGuiScale();
        String kind = cs instanceof CreativeModeInventoryScreen ? "creative" : kindOf(cs.getMenu());
        ItemStack held = cs.getMenu().getCarried();
        StringBuilder out = new StringBuilder("SLOTS ").append(kind).append(" 0 0 0 ").append(held.isEmpty() ? 0 : held.getCount())
            .append(' ').append(held.isEmpty() ? "" : clean(held.getHoverName().getString()));
        List<String> entries = new ArrayList<>();
        List<Slot> own = new ArrayList<>();
        for (Slot slot : cs.getMenu().slots) {
            int i = slot.getContainerSlot();
            boolean mine = slot.container instanceof Inventory && i >= 0 && i < 36;
            if (!mine) own.add(slot);
            if (!mine || !slot.isActive()) continue;
            ItemStack it = slot.getItem();
            entries.add(entry(i + 1, (left + slot.x) * k, (top + slot.y) * k, 16 * k, it.isEmpty() ? 0 : it.getCount(), i < 9 ? "hotbar" : "inv", it.isEmpty() ? "" : it.getHoverName().getString()));
        }
        List<Slot> shown = new ArrayList<>();
        List<String> shownRoles = new ArrayList<>();
        for (int j = 0; j < own.size(); j++) {
            if (!own.get(j).isActive()) continue;
            shown.add(own.get(j));
            shownRoles.add(roleOf(kind, own.get(j), j));
        }
        String[] roles = shownRoles.toArray(new String[0]);
        int[] xs = shown.stream().mapToInt((sl) -> sl.x).toArray(), ys = shown.stream().mapToInt((sl) -> sl.y).toArray();
        int[] numbers = numberOwn(roles, xs, ys, 37);
        int next = 37 + shown.size();
        for (int j = 0; j < shown.size(); j++) {
            Slot slot = shown.get(j);
            ItemStack it = slot.getItem();
            entries.add(entry(numbers[j], (left + slot.x) * k, (top + slot.y) * k, 16 * k, it.isEmpty() ? 0 : it.getCount(), roles[j], it.isEmpty() ? "" : it.getHoverName().getString()));
        }
        for (Choice c : choices(mc, cs, left, top)) entries.add(entry(next++, c.x() * k, c.y() * k, c.size() * k, 0, "button", c.label()));
        for (String e : entries) out.append('|').append(e);
        return out.toString();
    }

    private static List<Choice> choices(Minecraft mc, AbstractContainerScreen<?> cs, int left, int top) {
        List<Choice> out = new ArrayList<>();
        try {
            if (cs instanceof AbstractRecipeBookScreen<?>) {
                RecipeBookComponent<?> book = (RecipeBookComponent<?>) get(AbstractRecipeBookScreen.class, cs, "recipeBookComponent");
                if (book != null && book.isVisible()) {
                    RecipeBookPage page = (RecipeBookPage) get(RecipeBookComponent.class, book, "recipeBookPage");
                    @SuppressWarnings("unchecked")
                    List<RecipeButton> buttons = (List<RecipeButton>) get(RecipeBookPage.class, page, "buttons");
                    for (RecipeButton b : buttons) {
                        if (b.visible) out.add(new Choice(b.getX(), b.getY(), b.getHeight(), made(b.getDisplayStack())));
                    }
                }
            }
            if (cs instanceof StonecutterScreen && cs.getMenu() instanceof StonecutterMenu m && m.hasInputItem()) {
                int start = (int) get(StonecutterScreen.class, cs, "startIndex");
                var entries = m.getVisibleRecipes().entries();
                var ctx = SlotDisplayContext.fromLevel(mc.level);
                for (int i = start; i < Math.min(entries.size(), start + 12); i++) {
                    int j = i - start;
                    out.add(new Choice(left + 52 + (j % 4) * 16, top + 14 + (j / 4) * 18, 16, made(entries.get(i).recipe().optionDisplay().resolveForFirstStack(ctx))));
                }
            }
            if (cs.getMenu() instanceof EnchantmentMenu m) {
                var ids = mc.level.registryAccess().lookupOrThrow(Registries.ENCHANTMENT).asHolderIdMap();
                for (int i = 0; i < 3; i++) {
                    if (m.costs[i] <= 0) continue;
                    var clue = m.enchantClue[i] >= 0 ? ids.byId(m.enchantClue[i]) : null;
                    String what = clue != null ? Enchantment.getFullname(clue, m.levelClue[i]).getString() + "?" : "an enchantment";
                    out.add(new Choice(left + 60, top + 14 + 19 * i, 19, what + " · level " + m.costs[i] + ", " + (i + 1) + " lapis"));
                }
            }
            if (cs instanceof MerchantScreen && cs.getMenu() instanceof MerchantMenu m) {
                Object[] buttons = (Object[]) get(MerchantScreen.class, cs, "tradeOfferButtons");
                int scroll = (int) get(MerchantScreen.class, cs, "scrollOff");
                var offers = m.getOffers();
                for (int i = 0; i < buttons.length; i++) {
                    if (!(buttons[i] instanceof AbstractWidget b) || !b.visible || i + scroll >= offers.size()) continue;
                    var o = offers.get(i + scroll);
                    String pay = made(o.getCostA()) + (o.getCostB().isEmpty() ? "" : " + " + made(o.getCostB()));
                    out.add(new Choice(b.getX(), b.getY(), b.getHeight(), pay + " → " + made(o.getResult()) + (o.isOutOfStock() ? " (sold out)" : "")));
                }
            }
            if (cs instanceof LoomScreen && cs.getMenu() instanceof LoomMenu m && (boolean) get(LoomScreen.class, cs, "displayPatterns")) {
                int start = (int) get(LoomScreen.class, cs, "startRow") * 4;
                var patterns = m.getSelectablePatterns();
                for (int i = start; i < Math.min(patterns.size(), start + 16); i++) {
                    int j = i - start;
                    String name = patterns.get(i).value().assetId().getPath().replace('_', ' ');
                    out.add(new Choice(left + 60 + (j % 4) * 14, top + 13 + (j / 4) * 14, 14, name));
                }
            }
            if (cs instanceof BeaconScreen) {
                @SuppressWarnings("unchecked")
                List<Object> buttons = (List<Object>) get(BeaconScreen.class, cs, "beaconButtons");
                for (Object o : buttons) {
                    if (!(o instanceof AbstractWidget b) || !b.visible || !b.active) continue;
                    String label = b.getMessage().getString().trim();
                    out.add(new Choice(b.getX(), b.getY(), b.getHeight(), label.isEmpty() ? "effect" : label));
                }
            }
            if (cs instanceof CreativeModeInventoryScreen) {
                Method tx = CreativeModeInventoryScreen.class.getDeclaredMethod("getTabX", CreativeModeTab.class);
                Method ty = CreativeModeInventoryScreen.class.getDeclaredMethod("getTabY", CreativeModeTab.class);
                tx.setAccessible(true);
                ty.setAccessible(true);
                List<Choice> tabs = new ArrayList<>();
                for (CreativeModeTab tab : CreativeModeTabs.tabs()) {
                    if (!tab.shouldDisplay()) continue;
                    tabs.add(new Choice(left + (int) tx.invoke(cs, tab), top + (int) ty.invoke(cs, tab), 26, tab.getDisplayName().getString()));
                }
                tabs.sort(Comparator.comparingInt(Choice::y).thenComparingInt(Choice::x));
                out.addAll(tabs);
                EditBox search = (EditBox) get(CreativeModeInventoryScreen.class, cs, "searchBox");
                if (search != null && search.visible) out.add(new Choice(search.getX(), search.getY(), search.getHeight(), "search"));
            }
            if (cs instanceof AnvilScreen) {
                EditBox name = (EditBox) get(AnvilScreen.class, cs, "name");
                if (name != null && name.visible && name.active) out.add(new Choice(name.getX(), name.getY(), name.getHeight(), "rename"));
            }
        } catch (ReflectiveOperationException | RuntimeException e) {
        }
        return out;
    }

    private static String made(ItemStack it) {
        if (it == null || it.isEmpty()) return "";
        String name = it.getHoverName().getString();
        return it.getCount() > 1 ? it.getCount() + " " + name : name;
    }

    private static Object get(Class<?> owner, Object o, String name) throws ReflectiveOperationException {
        Field f = owner.getDeclaredField(name);
        f.setAccessible(true);
        return f.get(o);
    }

    private static void titleGuard() {
        while (true) {
            try {
                Thread.sleep(150);
                Minecraft.getInstance().execute(() -> hideButtons(Minecraft.getInstance()));
            } catch (Exception e) {
            }
        }
    }

    private static final int CRAFT_MAX = 64;
    private static final Pattern CRAFT_ARG = Pattern.compile("(.{1,60}?)(?:\\s+(\\d{1,3}))?");

    private record CraftPlan(int container, int resultSlot, RecipeDisplayId id, String name, boolean opened, String answer) { }

    private static String craft(String arg) throws Exception {
        java.util.regex.Matcher a = CRAFT_ARG.matcher(arg.trim());
        if (!a.matches()) return "ERR";
        String want = norm(a.group(1));
        int count = a.group(2) == null ? 0 : Math.min(CRAFT_MAX, Integer.parseInt(a.group(2)));
        if (want.isEmpty() || (a.group(2) != null && count < 1)) return "ERR";
        Minecraft mc = Minecraft.getInstance();
        CraftPlan plan = mc.submit(() -> planCraft(mc, want)).get(5, TimeUnit.SECONDS);
        if (plan.answer() != null) {
            if (plan.opened()) mc.submit(() -> closeOpened(mc)).get(2, TimeUnit.SECONDS);
            return plan.answer();
        }
        int made = 0;
        String name = plan.name();
        try {
            while (made == 0 || made < count) {
                boolean placed = mc.submit(() -> {
                    if (!craftableNow(mc, plan.id())) return false;
                    mc.gameMode.handlePlaceRecipe(plan.container(), plan.id(), false);
                    return true;
                }).get(2, TimeUnit.SECONDS);
                if (!placed) break;
                ItemStack result = ItemStack.EMPTY;
                for (int i = 0; i < 40 && result.isEmpty(); i++) {
                    Thread.sleep(50);
                    result = mc.submit(() -> mc.player.containerMenu.getSlot(plan.resultSlot()).getItem().copy()).get(2, TimeUnit.SECONDS);
                }
                if (result.isEmpty()) break;
                final ItemStack took = result;
                name = took.getHoverName().getString();
                mc.submit(() -> mc.gameMode.handleContainerInput(plan.container(), plan.resultSlot(), 0, ContainerInput.QUICK_MOVE, mc.player)).get(2, TimeUnit.SECONDS);
                boolean gone = false;
                for (int i = 0; i < 40 && !gone; i++) {
                    Thread.sleep(50);
                    gone = mc.submit(() -> {
                        ItemStack now = mc.player.containerMenu.getSlot(plan.resultSlot()).getItem();
                        return now.isEmpty() || now != took && !ItemStack.matches(now, took);
                    }).get(2, TimeUnit.SECONDS);
                }
                if (!gone) break;
                made += took.getCount();
            }
        } finally {
            if (plan.opened()) mc.submit(() -> closeOpened(mc)).get(2, TimeUnit.SECONDS);
        }
        return made > 0 ? "CRAFT " + made + " " + clean(name) : "ERR";
    }

    private static CraftPlan planCraft(Minecraft mc, String want) {
        if (mc.player == null || mc.gameMode == null) return new CraftPlan(0, 0, null, null, false, "ERR");
        boolean opened = false;
        if (mc.gui.screen() == null) {
            mc.gui.setScreen(new InventoryScreen(mc.player));
            opened = true;
        }
        if (!(mc.player.containerMenu instanceof AbstractCraftingMenu menu)) return new CraftPlan(0, 0, null, null, opened, "ERR");
        var ctx = SlotDisplayContext.fromLevel(mc.level);
        StackedItemContents have = new StackedItemContents();
        mc.player.getInventory().fillStackedContents(have);
        menu.fillCraftSlotsStackedContents(have);
        List<RecipeDisplayEntry> exact = new ArrayList<>(), starts = new ArrayList<>(), contains = new ArrayList<>();
        for (var collection : mc.player.getRecipeBook().getCollections()) {
            for (RecipeDisplayEntry e : collection.getRecipes()) {
                if (!(e.display() instanceof ShapedCraftingRecipeDisplay) && !(e.display() instanceof ShapelessCraftingRecipeDisplay)) continue;
                List<ItemStack> results = e.resultItems(ctx);
                if (results.isEmpty()) continue;
                ItemStack r = results.get(0);
                String name = norm(r.getHoverName().getString());
                String id = norm(BuiltInRegistries.ITEM.getKey(r.getItem()).getPath().replace('_', ' '));
                if (name.equals(want) || id.equals(want)) exact.add(e);
                else if (name.startsWith(want) || id.startsWith(want)) starts.add(e);
                else if (name.contains(want) || id.contains(want)) contains.add(e);
            }
        }
        List<RecipeDisplayEntry> found = !exact.isEmpty() ? exact : !starts.isEmpty() ? starts : contains;
        if (found.isEmpty()) return new CraftPlan(0, 0, null, null, opened, "NONE");
        boolean table = false;
        RecipeDisplayEntry lacking = null;
        for (RecipeDisplayEntry e : found) {
            boolean fits = fits(e.display(), menu.getGridWidth(), menu.getGridHeight());
            boolean can = e.canCraft(have);
            if (fits && can) {
                String name = e.resultItems(ctx).get(0).getHoverName().getString();
                return new CraftPlan(menu.containerId, menu.getResultSlot().index, e.id(), name, opened, null);
            }
            if (!fits && can) table = true;
            if (fits && lacking == null) lacking = e;
        }
        if (table) return new CraftPlan(0, 0, null, null, opened, "TABLE");
        return new CraftPlan(0, 0, null, null, opened, "NEED " + missing(mc, lacking != null ? lacking : found.get(0), menu));
    }

    private static boolean fits(RecipeDisplay d, int w, int h) {
        if (d instanceof ShapedCraftingRecipeDisplay s) return s.width() <= w && s.height() <= h;
        if (d instanceof ShapelessCraftingRecipeDisplay s) return s.ingredients().size() <= w * h;
        return false;
    }

    private static boolean craftableNow(Minecraft mc, RecipeDisplayId id) {
        if (!(mc.player.containerMenu instanceof AbstractCraftingMenu menu)) return false;
        StackedItemContents have = new StackedItemContents();
        mc.player.getInventory().fillStackedContents(have);
        menu.fillCraftSlotsStackedContents(have);
        for (var collection : mc.player.getRecipeBook().getCollections()) {
            for (RecipeDisplayEntry e : collection.getRecipes()) if (e.id().equals(id)) return e.canCraft(have);
        }
        return false;
    }

    static String missing(Minecraft mc, RecipeDisplayEntry e, AbstractCraftingMenu menu) {
        var ctx = SlotDisplayContext.fromLevel(mc.level);
        Map<net.minecraft.world.item.Item, Integer> have = new HashMap<>();
        java.util.function.Consumer<ItemStack> count = (it) -> { if (!it.isEmpty()) have.merge(it.getItem(), it.getCount(), Integer::sum); };
        for (int i = 0; i < 36; i++) count.accept(mc.player.getInventory().getItem(i));
        for (Slot s : menu.getInputGridSlots()) count.accept(s.getItem());
        Map<String, Integer> lack = new java.util.LinkedHashMap<>();
        for (Ingredient ing : e.craftingRequirements().orElse(List.of())) {
            net.minecraft.world.item.Item got = null;
            for (var h : have.entrySet()) if (h.getValue() > 0 && ing.test(new ItemStack(h.getKey()))) { got = h.getKey(); break; }
            if (got != null) have.merge(got, -1, Integer::sum);
            else {
                ItemStack shown = ing.display().resolveForFirstStack(ctx);
                lack.merge(shown.isEmpty() ? "ingredient" : norm(shown.getHoverName().getString()), 1, Integer::sum);
            }
        }
        if (lack.isEmpty()) return "ingredients";
        return lack.entrySet().stream().limit(3).map((x) -> x.getValue() + " " + x.getKey()).collect(java.util.stream.Collectors.joining(", "));
    }

    private static Void closeOpened(Minecraft mc) {
        if (mc.gui.screen() instanceof InventoryScreen && mc.player != null) mc.player.closeContainer();
        return null;
    }

    private static final int SEE_BLOCKS = 8;
    private static final double SEE_FAR = 24;

    private static String turn(String what) {
        Minecraft mc = Minecraft.getInstance();
        if (mc.level == null || mc.player == null) return "NONE";
        String want = norm(what).replace('_', ' ');
        if (want.isEmpty()) return "NONE";
        if (want.equals("tree") || want.equals("trees") || want.equals("wood")) want = "log";
        final String name0 = want;
        float yaw = mc.player.getYRot(), pitch = mc.player.getXRot();
        Float ty = null, tp = null;
        switch (want) {
            case "south" -> { ty = 0f; tp = 0f; }
            case "west" -> { ty = 90f; tp = 0f; }
            case "north" -> { ty = 180f; tp = 0f; }
            case "east" -> { ty = -90f; tp = 0f; }
            case "up" -> { ty = yaw; tp = -90f; }
            case "down" -> { ty = yaw; tp = 90f; }
            case "level", "ahead" -> { ty = yaw; tp = 0f; }
            default -> { }
        }
        String label = want;
        double dist = 0;
        if (ty == null) {
            Vec3 eye = mc.player.getEyePosition();
            Vec3 target = null;
            double best = SEE_FAR;
            for (Entity e : mc.level.entitiesForRendering()) {
                if (e == mc.player || !e.isAlive() || e.isSpectator()) continue;
                String name = e.getName().getString();
                if (!matches(name0, name) && !matches(name0, e.getType().getDescription().getString())) continue;
                Vec3 c = e.getBoundingBox().getCenter();
                double d = eye.distanceTo(c);
                if (d >= best || !onScreen(mc, eye, c) || !sees(mc, eye, c, null)) continue;
                best = d;
                target = c;
                label = name;
            }
            BlockPos at = mc.player.blockPosition();
            Map<Block, Boolean> named = new HashMap<>();
            for (BlockPos p : BlockPos.betweenClosed(at.offset(-SEE_BLOCKS, -SEE_BLOCKS, -SEE_BLOCKS), at.offset(SEE_BLOCKS, SEE_BLOCKS, SEE_BLOCKS))) {
                BlockState st = mc.level.getBlockState(p);
                if (st.isAir()) continue;
                Block b = st.getBlock();
                if (!named.computeIfAbsent(b, x -> matches(name0, x.getName().getString()))) continue;
                if (eye.distanceTo(Vec3.atCenterOf(p)) - 0.9 >= best) continue;
                Vec3 c = seenAt(mc, eye, p);
                if (c == null) continue;
                double d = eye.distanceTo(c);
                if (d >= best || d > SEE_BLOCKS) continue;
                best = d;
                target = c;
                label = b.getName().getString();
            }
            if (target == null) return "NONE";
            double dx = target.x - eye.x, dy = target.y - eye.y, dz = target.z - eye.z;
            ty = (float) Math.toDegrees(Math.atan2(-dx, dz));
            tp = (float) -Math.toDegrees(Math.atan2(dy, Math.hypot(dx, dz)));
            dist = best;
        }
        float dYaw = Mth.wrapDegrees(ty - yaw);
        float dPitch = Math.max(-90f, Math.min(90f, tp)) - pitch;
        return String.format(Locale.ROOT, "TURN %.1f %.1f %.1f|%s", dYaw, dPitch, dist, clean(label));
    }

    private static boolean matches(String want, String name) {
        String n = norm(name);
        if (n.isEmpty()) return false;
        if (n.equals(want) || n.startsWith(want + " ")) return true;
        String one = want.endsWith("s") ? want.substring(0, want.length() - 1) : want;
        for (String w : n.split("[ _]+")) if (w.equals(want) || w.equals(one)) return true;
        return false;
    }

    private static boolean onScreen(Minecraft mc, Vec3 eye, Vec3 to) {
        Vec3 f = mc.player.getViewVector(1f);
        double yaw = Math.toRadians(mc.player.getYRot());
        Vec3 r = new Vec3(Math.cos(yaw), 0, Math.sin(yaw));
        Vec3 u = r.cross(f).normalize();
        Vec3 v = to.subtract(eye);
        double z = v.dot(f);
        if (z <= 0.05) return false;
        double tv = Math.tan(Math.toRadians(mc.options.fov().get()) / 2);
        double th = tv * mc.getWindow().getWidth() / Math.max(1, mc.getWindow().getHeight());
        return Math.abs(v.dot(r)) / z <= th && Math.abs(v.dot(u)) / z <= tv;
    }

    private static Vec3 seenAt(Minecraft mc, Vec3 eye, BlockPos p) {
        Vec3 c = Vec3.atCenterOf(p);
        if (onScreen(mc, eye, c) && sees(mc, eye, c, p)) return c;
        double[][] faces = {
            { 0, eye.y > p.getY() + 1 ? 0.49 : eye.y < p.getY() ? -0.49 : 0, 0 },
            { eye.x > p.getX() + 1 ? 0.49 : eye.x < p.getX() ? -0.49 : 0, 0, 0 },
            { 0, 0, eye.z > p.getZ() + 1 ? 0.49 : eye.z < p.getZ() ? -0.49 : 0 },
        };
        double[] across = { 0, -FACE_SPREAD, FACE_SPREAD };
        for (double[] o : faces) {
            if (o[0] == 0 && o[1] == 0 && o[2] == 0) continue;
            for (double a : across) {
                for (double b : across) {
                    double x = o[0] != 0 ? o[0] : a, y = o[1] != 0 ? o[1] : (o[0] != 0 ? a : b), z = o[2] != 0 ? o[2] : b;
                    Vec3 f = c.add(x, y, z);
                    if (onScreen(mc, eye, f) && sees(mc, eye, f, p)) return f;
                }
            }
        }
        return null;
    }
    private static final double FACE_SPREAD = 0.38;

    private static boolean sees(Minecraft mc, Vec3 eye, Vec3 to, BlockPos block) {
        BlockHitResult hit = mc.level.clip(new ClipContext(eye, to, ClipContext.Block.OUTLINE, ClipContext.Fluid.NONE, mc.player));
        if (block != null) return hit.getType() == HitResult.Type.BLOCK && hit.getBlockPos().equals(block);
        return hit.getType() == HitResult.Type.MISS || hit.getLocation().distanceTo(eye) >= to.distanceTo(eye) - 0.6;
    }

    private static String state() {
        Minecraft mc = Minecraft.getInstance();
        Screen screen = mc.gui.screen();
        if (screen == null && mc.mouseHandler.isMouseGrabbed()) return "PLAY";
        return screen instanceof AbstractContainerScreen<?> ? "ITEMS" : "MENU";
    }

    private static String mine() {
        Minecraft mc = Minecraft.getInstance();
        HitResult hit = mc.hitResult;
        if (mc.level == null || mc.player == null || !(hit instanceof BlockHitResult b) || hit.getType() != HitResult.Type.BLOCK) return "NONE";
        BlockPos pos = b.getBlockPos();
        BlockState state = mc.level.getBlockState(pos);
        if (state.isAir()) return "NONE";
        float perTick = state.getDestroyProgress(mc.player, mc.level, pos);
        if (!(perTick > 0)) return "NEVER";
        long ticks = (long) Math.ceil(1.0 / perTick);
        return "MS " + Math.min(ticks * 50, 3_600_000L);
    }
}
