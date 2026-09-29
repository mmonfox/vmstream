package io.vmstream.helper;

import java.util.Arrays;

public final class VmHelperTest {
    private static int failed = 0;

    private static void same(Object got, Object want, String what) {
        boolean ok = got instanceof int[] g && want instanceof int[] w ? Arrays.equals(g, w) : String.valueOf(got).equals(String.valueOf(want));
        if (!ok) {
            failed++;
            System.err.println("FAIL " + what + ": got " + (got instanceof int[] g ? Arrays.toString(g) : got) + ", want " + (want instanceof int[] w ? Arrays.toString(w) : want));
        }
    }

    public static void main(String[] args) {
        same(VmHelper.numberOwn(new String[] { "result", "grid", "grid", "grid", "grid", "armor", "armor", "armor", "armor", "offhand" },
            new int[] { 154, 98, 116, 98, 116, 8, 8, 8, 8, 77 }, new int[] { 28, 18, 18, 36, 36, 8, 26, 44, 62, 62 }, 37),
            new int[] { 41, 37, 38, 39, 40, 42, 43, 44, 45, 46 }, "inventory: grid 37-40, result 41, armour 42-45, off hand 46");
        String[] table = new String[10];
        int[] tx = new int[10], ty = new int[10];
        table[0] = "result"; tx[0] = 124; ty[0] = 35;
        for (int i = 0; i < 9; i++) { table[i + 1] = "grid"; tx[i + 1] = 30 + (i % 3) * 18; ty[i + 1] = 17 + (i / 3) * 18; }
        same(VmHelper.numberOwn(table, tx, ty, 37), new int[] { 46, 37, 38, 39, 40, 41, 42, 43, 44, 45 }, "crafting table: grid 37-45, result 46");
        same(VmHelper.numberOwn(new String[] { "input", "fuel", "result" }, new int[] { 56, 56, 116 }, new int[] { 17, 53, 35 }, 37),
            new int[] { 37, 38, 39 }, "furnace");
        String[] brew = new String[5];
        for (int i = 0; i < 5; i++) brew[i] = VmHelper.roleOf("brewing", i);
        same(String.join(",", brew), "bottle,bottle,bottle,ingredient,fuel", "brewing roles");
        same(VmHelper.numberOwn(brew, new int[] { 56, 79, 102, 79, 17 }, new int[] { 51, 58, 51, 17, 17 }, 37),
            new int[] { 38, 40, 39, 37, 41 }, "brewing: ingredient 37, bottles 38-40 in reading order, fuel 41");
        String[] smith = new String[4];
        for (int i = 0; i < 4; i++) smith[i] = VmHelper.roleOf("smithing", i);
        same(String.join(",", smith), "template,base,addition,result", "smithing roles");
        same(VmHelper.roleOf("anvil", 0) + "," + VmHelper.roleOf("anvil", 1) + "," + VmHelper.roleOf("anvil", 2), "input,addition,result", "anvil roles");
        same(VmHelper.roleOf("enchanting", 1), "lapis", "enchanting table's lapis");
        same(VmHelper.roleOf("merchant", 1) + "," + VmHelper.roleOf("merchant", 2), "payment,result", "villager's slots");
        same(VmHelper.roleOf("hopper", 4), "store", "a hopper stores");
        same(VmHelper.roleOf("horse", 0) + "," + VmHelper.roleOf("horse", 2), "armor,store", "a horse's saddle, a donkey's chest");
        same(VmHelper.roleOf("lectern", 0), "other", "anything else");
        same(VmHelper.entry(37, 196, 36, 32, 0, "grid", ""), "37 196 36 32 0 @grid", "an empty slot");
        same(VmHelper.entry(41, 308, 56, 32, 4, "result", "Oak Planks"), "41 308 56 32 4 @result Oak Planks", "a result");
        same(VmHelper.entry(52, 120, 30, 50, 0, "button", "3 Emerald → Bread|x"), "52 120 30 50 0 @button 3 Emerald → Bread/x", "a button's label");
        Feed.Rle rle = new Feed.Rle();
        for (int v : new int[] { 5, 5, 5, 300 }) rle.add(v);
        same(rle.done(), "AwUBrAI=", "feed: run-length coding");
        same(Feed.handle("{\"id\":7,\"q\":\"nope\"}"), "{\"id\":7,\"err\":\"unknown q nope\"}", "feed: an unknown query is turned down, with its id");
        same(Feed.handle("nope").startsWith("{\"err\":"), true, "feed: a line that isn't JSON gets an error, not silence");
        if (failed > 0) {
            System.err.println(failed + " failed");
            System.exit(1);
        }
        System.out.println("VmHelperTest: all passed");
    }
}
