import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_POOL_INFO } from "../src/defaultPoolInfo.ts";
import { ITEM_NAME_I18N, POOL_NAME_I18N } from "../src/itemI18n.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const catalogPath = path.join(rootDir, "data", "eggroll-i18n.json");

const API_BASE = "https://ef-webview.gryphline.com/api/content";
const SERVER_ID = "2";
const LANGS = [
  { api: "zh-tw", locale: "zh-TW" },
  { api: "zh-cn", locale: "zh-CN" },
  { api: "ja-jp", locale: "ja" },
  { api: "en-us", locale: "en" },
  { api: "ko-kr", locale: "ko" },
];

async function fetchPoolRaw(poolId, apiLang) {
  const url = `${API_BASE}?lang=${encodeURIComponent(apiLang)}&pool_id=${encodeURIComponent(poolId)}&server_id=${SERVER_ID}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "EggRoll-Catalog-Updater" },
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (json?.code !== 0 || !json?.data?.pool) return null;
    return json.data.pool;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function findUp6IdsByNames(all, names) {
  const ids = [];
  for (const raw of names) {
    const name = String(raw || "").trim();
    if (!name) continue;
    const found =
      all.find((x) => x && String(x.name || "") === name && Number(x.rarity) === 6) ||
      all.find((x) => x && String(x.name || "") === name);
    if (found?.id) ids.push(String(found.id));
  }
  return Array.from(new Set(ids));
}

function resolveWeaponPoolType(poolId) {
  return String(poolId || "").startsWith("rerun_")
    ? "E_WeaponGachaPoolType_Rerun"
    : "special";
}

function buildCandidatePoolIds(poolInfo, items) {
  const candidates = new Set();

  // 1. Determine highest seen major.minor from special_* / weaponbox_* / weponbox_*
  let maxMajor = 1;
  let maxMinor = 7;
  for (const pid of Object.keys(poolInfo)) {
    const m = pid.match(/^(?:special|weaponbox|weponbox|extra|joint)_(\d+)_(\d+)_\d+$/);
    if (m) {
      const maj = Number(m[1]);
      const min = Number(m[2]);
      if (maj > maxMajor || (maj === maxMajor && min > maxMinor)) {
        maxMajor = maj;
        maxMinor = min;
      }
    }
  }

  const versionPairs = [
    [maxMajor, maxMinor],
    [maxMajor, maxMinor + 1],
    [maxMajor + 1, 0],
  ];
  const prefixes = ["special", "weaponbox", "weponbox", "extra", "joint"];
  for (const [maj, min] of versionPairs) {
    for (const prefix of prefixes) {
      for (let seq = 1; seq <= 4; seq++) {
        candidates.add(`${prefix}_${maj}_${min}_${seq}`);
      }
    }
  }

  // 2. All known character codenames -> rerun_chr_<codename> & rerun_wpn_<codename>
  const codenames = new Set();
  for (const itemId of Object.keys(items)) {
    const m = itemId.match(/^chr_\d+_([a-z0-9]+)$/i);
    if (m) codenames.add(m[1].toLowerCase());
  }
  for (const info of Object.values(poolInfo)) {
    const id = String(info?.up6_id || "");
    const m = id.match(/^chr_\d+_([a-z0-9]+)$/i);
    if (m) codenames.add(m[1].toLowerCase());
  }
  for (const code of codenames) {
    candidates.add(`rerun_chr_${code}`);
    candidates.add(`rerun_wpn_${code}`);
  }

  return Array.from(candidates);
}

async function main() {
  let existing = { poolInfo: {}, items: {}, pools: {} };
  if (fs.existsSync(catalogPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
    } catch {
      existing = { poolInfo: {}, items: {}, pools: {} };
    }
  }

  // Merge built-in defaults + existing remote catalog (never drop historical entries)
  const poolInfo = { ...DEFAULT_POOL_INFO, ...(existing.poolInfo || {}) };
  const items = { ...ITEM_NAME_I18N, ...(existing.items || {}) };
  const pools = { ...POOL_NAME_I18N, ...(existing.pools || {}) };

  const beforeSnapshot = JSON.stringify({ poolInfo, items, pools });

  const candidates = buildCandidatePoolIds(poolInfo, items);
  console.log(`Probing ${candidates.length} candidate pool IDs...`);

  const activePools = [];
  const CONCURRENCY = 8;
  for (let i = 0; i < candidates.length; i += CONCURRENCY) {
    const batch = candidates.slice(i, i + CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (pid) => {
        const pool = await fetchPoolRaw(pid, "zh-tw");
        return pool ? { pid, pool } : null;
      }),
    );
    for (const r of results) {
      if (r) activePools.push(r);
    }
  }

  console.log(`Found ${activePools.length} active pools: ${activePools.map((x) => x.pid).join(", ")}`);

  for (const { pid, pool } of activePools) {
    const gachaType = String(pool.pool_gacha_type || "");
    const all = Array.isArray(pool.all) ? pool.all : [];
    const up6Name = String(pool.up6_name || "").trim();
    let up6Ids = [];

    if (pool.up6_id) {
      up6Ids = [String(pool.up6_id).trim()].filter(Boolean);
    }
    if (up6Ids.length === 0 && gachaType !== "weapon" && String(pool.pool_type || "") === "extra") {
      const names = Array.isArray(pool.rotate_reward_item_list)
        ? pool.rotate_reward_item_list.map((n) => String(n || "").trim().replace(/的信物$/, "").trim())
        : [];
      up6Ids = findUp6IdsByNames(all, names);
    }
    if (up6Ids.length === 0 && up6Name) {
      up6Ids = findUp6IdsByNames(all, [up6Name]);
    }

    const entry = {
      pool_gacha_type: gachaType,
      pool_id: pid,
      pool_name: String(pool.pool_name || ""),
      pool_type: gachaType === "weapon" ? resolveWeaponPoolType(pid) : String(pool.pool_type || ""),
      up6_id: up6Ids.length === 1 ? up6Ids[0] : "",
      ...(up6Ids.length > 1 ? { up6_ids: up6Ids } : {}),
      ...(up6Name ? { up6_name: up6Name } : {}),
      ...(pool.version_num ? { version_num: String(pool.version_num) } : {}),
    };
    poolInfo[pid] = entry;

    // Collect 5-language pool name & 6★ item names
    const poolNameMap = { ...(pools[pid] || {}) };
    if (pool.pool_name) poolNameMap["zh-TW"] = String(pool.pool_name).trim();

    const recordItemsForLocale = (allList, locale) => {
      for (const it of allList) {
        if (!it?.id || !it?.name || Number(it.rarity) !== 6) continue;
        const id = String(it.id).trim();
        const name = String(it.name).trim();
        if (!id || !name) continue;
        items[id] = { ...(items[id] || {}), [locale]: name };
      }
    };
    recordItemsForLocale(all, "zh-TW");

    for (const { api, locale } of LANGS.slice(1)) {
      const localized = await fetchPoolRaw(pid, api);
      if (!localized) continue;
      if (localized.pool_name) poolNameMap[locale] = String(localized.pool_name).trim();
      if (Array.isArray(localized.all)) recordItemsForLocale(localized.all, locale);
    }
    if (Object.keys(poolNameMap).length > 0) {
      pools[pid] = poolNameMap;
    }
  }

  const afterSnapshot = JSON.stringify({ poolInfo, items, pools });
  if (beforeSnapshot === afterSnapshot && fs.existsSync(catalogPath)) {
    console.log("No catalog changes detected.");
    return;
  }

  fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
  fs.writeFileSync(
    catalogPath,
    JSON.stringify(
      {
        updatedAt: new Date().toISOString(),
        poolInfo,
        items,
        pools,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  console.log(`Updated ${catalogPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
