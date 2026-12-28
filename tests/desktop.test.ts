import { afterEach, describe, expect, it, vi } from "vitest";
import { STANDARD_POOL_KEY } from "../src/gachaCalc";
import type { AccountInfo, AppStore, CharRecord } from "../src/types";

const account: AccountInfo = {
  key: "global_2_42", uid: "123", roleId: "42", nickName: "Tester",
  serverId: "2", serverName: "Asia", provider: "gryphline",
  u8Token: "old-u8", loginToken: "saved-login",
};

const pull: CharRecord = {
  seqId: "20", gachaTs: "1780000000020", poolId: "standard", poolName: "Basic",
  charId: "chr_test", charName: "Original", rarity: 6, isNew: true, isFree: false,
};

// Exercise the real button/file handlers with a serialized, offline Tauri store.
async function openApp(overrides: Partial<AppStore> = {}, syncedDraws: CharRecord[] = []) {
  let saved: AppStore = {
    accounts: [account], activeAccountKey: account.key, poolInfo: {}, theme: "dark",
    records: {
      [account.key]: {
        char: { [STANDARD_POOL_KEY]: [pull] }, weapon: {},
        charRerunCounts: { rerun_chr_a: 50 }, weaponRerunCounts: { rerun_wpn_a: 30 },
      },
    },
    ...overrides,
  };
  const invoke = vi.fn(async (command: string, args: { data?: AppStore; url?: string }) => {
    if (command === "load_store") return structuredClone(saved);
    if (command === "save_store") {
      saved = structuredClone(args.data!);
      return;
    }
    const { pathname: path, searchParams } = new URL(args.url!);
    if (path.endsWith("/grant")) return { status: 0, data: { token: "oauth" } };
    if (path.endsWith("/u8_token_by_uid")) return { status: 0, data: { token: "new-u8" } };
    if (path.endsWith("/query_role_list")) {
      return { status: 0, data: { uid: account.uid, roles: [{ roleId: "42", serverId: "2" }] } };
    }
    if (path.endsWith("/char")) {
      const list = searchParams.get("pool_type") === STANDARD_POOL_KEY ? syncedDraws : [];
      return { code: 0, data: { list, hasMore: false } };
    }
    return { code: 0, data: [] };
  });
  const root = { innerHTML: "" };
  const handlers = new Map<string, (event?: unknown) => Promise<void>>();
  vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke }, addEventListener() {} });
  vi.stubGlobal("document", {
    documentElement: { setAttribute() {}, style: { setProperty() {} } },
    addEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
    getElementById: (id: string) => id === "app" ? root : {
      addEventListener: (_event: string, fn: (event?: unknown) => Promise<void>) => handlers.set(id, fn),
    },
  });
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  await import("../src/main");
  await vi.waitFor(() => expect(handlers.has("btn-sync")).toBe(true));
  return {
    root, store: () => saved, records: () => saved.records[account.key]!,
    sync: () => handlers.get("btn-sync")!(),
    importFile: (data: unknown) => handlers.get("file-import-json")!({
      target: { files: [{ name: "backup.json", text: async () => JSON.stringify(data) }] },
    }),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("desktop account persistence", () => {
  it("retains the login token after manual sync refreshes the U8 token", async () => {
    const app = await openApp();
    await app.sync();
    expect(app.records().lastSyncAt).toBeTruthy();
    expect(app.store().accounts[0]).toMatchObject({ loginToken: "saved-login", u8Token: "new-u8" });
  });

  it("restores cached translations before rendering offline", async () => {
    const names = { "zh-TW": "快取角色", "zh-CN": "缓存角色", en: "Cached", ja: "キャッシュ", ko: "캐시" };
    const remoteCatalog = { items: { chr_test: names }, pools: { test_pool: names } };
    const app = await openApp({ remoteCatalog });
    expect(app.root.innerHTML).toContain("快取角色");
    await app.sync();
    expect(app.store().remoteCatalog).toEqual(remoteCatalog);
  });

  it("merges partial AKEGF files by type and seq_id without replacing the linked account", async () => {
    const app = await openApp();
    const draw = { kind: "draw", pool_id: "standard", rarity: 6, item_name: "Imported" };
    const file = {
      info: { version: "v0.4" },
      endfield: [{ region: "global", server_id: "2", uid: "42", list: [
        { ...draw, seq_id: "10", gacha_ts: 1780000000010 },
        { ...draw, seq_id: "30", gacha_ts: 1780000000030 },
        { ...draw, seq_id: "20", gacha_ts: 1780000000020 },
        { ...draw, record_type: "weapon", pool_id: "wpn", seq_id: "30", gacha_ts: 1780000000030 },
      ] }],
    };
    await app.importFile(file);
    await app.importFile(file);
    const records = app.records();
    expect(records.char[STANDARD_POOL_KEY]!.map(r => r.seqId)).toEqual(["30", "20", "10"]);
    expect(records.char[STANDARD_POOL_KEY]![1]).toEqual(pull);
    expect(records.weapon.wpn).toHaveLength(1);
    expect(records.charRerunCounts).toEqual({ rerun_chr_a: 50 });
    expect(records.weaponRerunCounts).toEqual({ rerun_wpn_a: 30 });
    expect(app.store().accounts).toEqual([account]);
  });

  it("preserves identical draws without seq_id across re-import and sync", async () => {
    const app = await openApp();
    const draw = { kind: "draw", pool_id: "standard", rarity: 4, item_name: "Same", gacha_ts: 1780000000030 };
    const file = {
      info: { version: "v0.4" },
      endfield: [{ region: "global", server_id: "2", uid: "42", list: [draw, draw] }],
    };
    await app.importFile(file);
    await app.importFile(file);
    await app.sync();
    expect(app.records().char[STANDARD_POOL_KEY]!.map(r => r.seqId)).toEqual(["", "", "20"]);
  });

  it("matches each unnumbered draw to one official sequence without double-counting", async () => {
    const synced = ["32", "31"].map(seqId => ({ ...pull, seqId, gachaTs: "1780000000030" }));
    const app = await openApp({}, synced);
    const draw = {
      kind: "draw", pool_id: "standard", item_id: pull.charId, item_name: "Other locale",
      rarity: 6, gacha_ts: 1780000000030,
    };
    const file = {
      info: { version: "v0.4" },
      endfield: [{ region: "global", server_id: "2", uid: "42", list: [draw, draw] }],
    };
    await app.importFile(file);
    await app.sync();
    await app.importFile(file);
    expect(app.records().char[STANDARD_POOL_KEY]).toEqual([...synced, pull]);
  });

  it("keeps equal role IDs on different servers separate and skips reclassified duplicates", async () => {
    const app = await openApp();
    const draw = { kind: "draw", pool_id: "beginner", item_name: "New", seq_id: "20" };
    await app.importFile({
      info: { version: "v0.4" },
      endfield: ["2", "3"].map(server_id => ({ region: "global", server_id, uid: "42", list: [draw] })),
    });
    expect(app.records().char).toEqual({ [STANDARD_POOL_KEY]: [pull] });
    expect(app.store().activeAccountKey).toBe("global_3_42");
    expect(app.store().accounts).toHaveLength(2);
    expect(app.store().accounts[1]?.loginToken).toBeUndefined();
    expect(Object.values(app.store().records.global_3_42!.char).flat()).toHaveLength(1);
  });

  it("merges legacy backups without replacing local tokens or other pools", async () => {
    const app = await openApp();
    const backup = {
      account: { ...account, key: "legacy-key", loginToken: "stale", u8Token: "stale" },
      records: {
        char: { other: [{ ...pull, poolId: "other", seqId: "99" }] }, weapon: {},
        charRerunCounts: { rerun_chr_a: 5, rerun_chr_b: 10 },
      },
    };
    await app.importFile(backup);
    await app.importFile(backup);
    expect(app.records().char.other).toHaveLength(1);
    expect(app.records().char[STANDARD_POOL_KEY]).toEqual([pull]);
    expect(app.records().charRerunCounts).toEqual({ rerun_chr_a: 50, rerun_chr_b: 10 });
    expect(app.store().accounts).toEqual([account]);
  });
});
