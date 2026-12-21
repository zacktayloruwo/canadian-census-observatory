// frontend/src/data/routes.js
//
// The Express API of the server version (unicen_js/backend/server.js, commit
// 9bb5619), ported to run inside the browser against DuckDB-WASM. The route
// bodies are copied verbatim from server.js wherever possible, behind a tiny
// Express-shaped shim (app.get / req.query / res.status().json()), so the
// two versions can be diffed and kept in step. Edited or rewritten parts:
//
//   - start-up: hlook, lineage, themes (and geos, lazily) come from readJson (hlook and
//     lineage as pre-extracted column-wise JSON), not the fs or DuckDB
//   - /api/themes: ORDER BY added so tied descriptions sort deterministically
//   - geometry (/api/topology, /api/geometry, /api/boundaries,
//     /api/geo-polygon) is cut from the static TopoJSON bundles instead of the
//     WKB geoms table, which is not shipped
//   - dropped: /api/map-data (legacy), /api/topics and /api/ref-options
//     (unused by the frontend), and all HTTP middleware
//
// The module is isomorphic: tools/compare.mjs runs it in Node against the same
// Parquet files through @duckdb/node-api to check it against the live server.
//
// createApi({ duckAll, readJson, readTopology, log? }) → { handle(path, query) }
//   duckAll(sql, params)  → Promise<row objects>, numbers not BigInts
//   readJson(name)        → Promise<parsed JSON: geos | themes | hlook | lineage>
//   readTopology(year, level?, key?) → Promise<topology | null>: the year's
//                           base bundle, or one area part of a split level
//   topologyParts(year, level) → { key: { bbox } } parts of a split level
//                           ("ct", "csd", "cd"); {} when it isn't split
//   handle(...)           → Promise<{ status, body }>

import { feature as topoFeature } from "topojson-client";

export async function createApi({ duckAll, readJson, readTopology, topologyParts = () => ({}), log = () => {} }) {
  // ── Express-shaped shim ────────────────────────────────────────────────────
  const ROUTES = new Map();
  const app = { get: (p, h) => ROUTES.set(p, h) };

  function handleError(res, err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  }

  // Does all_descr carry the variable tree (t_parent) and the derived-subtotal
  // flags (data prep 2026-12-20)? Checked once; an export built before then
  // still works, with level-1 variables only and no derived marks.
  let hasTreePromise = null;
  function hasTree() {
    hasTreePromise ??= duckAll(
      "SELECT count(*) AS n FROM information_schema.columns WHERE table_name = 'all_descr' AND column_name IN ('t_parent', 'derived')"
    ).then((r) => Number(r[0]?.n) === 2).catch(() => false);
    return hasTreePromise;
  }

  // For the year pulldown and the time chart, two notes on a variable's years:
  //   derived     years whose value data prep built as the sum of published
  //               parts: [{ time, status, parts: [{ t_code, t_name }] }]
  //   parentOnly  census years without the variable where a group containing
  //               it is published: [{ time, t_code, t_name }] (the nearest such
  //               group; e.g. Mandarin -> Chinese languages in 1961)
  async function codeYearNotes(levelStr, t_code, census, available) {
    const derivedRows = await duckAll(
      `SELECT time, derived_status, derived_parts FROM all_descr
        WHERE level = ? AND t_code = ? AND derived ORDER BY time`, [levelStr, t_code]);
    const derived = [];
    for (const r of derivedRows) {
      const codes = String(r.derived_parts ?? "").split(" ").filter(Boolean);
      const names = codes.length
        ? await duckAll(
            `SELECT t_code, any_value(t_name) AS t_name FROM all_descr
              WHERE level = ? AND time = ? AND t_code IN (${codes.map(() => "?").join(",")})
              GROUP BY t_code ORDER BY min(rowid)`,
            [levelStr, r.time, ...codes])
        : [];
      const byCode = new Map(names.map((n) => [n.t_code, n.t_name]));
      derived.push({ time: Number(r.time), status: r.derived_status,
                     // In the table's own order (75 to 79, 80 to 84, ...), not the code's.
                     parts: [...byCode.keys(), ...codes.filter((c) => !byCode.has(c))]
                       .map((c) => ({ t_code: c, t_name: byCode.get(c) ?? c })) });
    }

    // Groups containing the variable, nearest first: climb t_parent (any year)
    // to the theme total, which is not a group the variable could be shown as.
    const depth = new Map();
    let frontier = [t_code];
    for (let d = 1; d <= 6 && frontier.length; d++) {
      const rows = await duckAll(
        `SELECT DISTINCT a.t_parent AS p FROM all_descr a
          JOIN all_descr b ON b.level = a.level AND b.t_code = a.t_parent AND b.time = a.time AND b.t_level >= 1
          WHERE a.level = ? AND a.t_code IN (${frontier.map(() => "?").join(",")})
            AND a.t_parent IS NOT NULL AND a.t_parent <> 'noncount'`,
        [levelStr, ...frontier]);
      frontier = rows.map((r) => r.p).filter((p) => p && !depth.has(p) && p !== t_code);
      for (const p of frontier) depth.set(p, d);
    }
    const have = new Set(available);
    const missing = census.filter((y) => !have.has(y));
    const parentOnly = [];
    if (depth.size && missing.length) {
      const rows = await duckAll(
        `SELECT time, t_code, any_value(t_name) AS t_name FROM all_descr
          WHERE level = ? AND t_level >= 1
            AND t_code IN (${[...depth.keys()].map(() => "?").join(",")})
            AND time IN (${missing.map(() => "?").join(",")})
          GROUP BY time, t_code`,
        [levelStr, ...depth.keys(), ...missing]);
      const best = new Map();
      for (const r of rows) {
        const t = Number(r.time), cur = best.get(t);
        if (!cur || depth.get(r.t_code) < depth.get(cur.t_code)) best.set(t, { time: t, t_code: r.t_code, t_name: r.t_name });
      }
      parentOnly.push(...[...best.values()].sort((a, b) => a.time - b.time));
    }
    return { derived, parentOnly };
  }

  // ── Start-up data (server.js loaded these from disk / DuckDB) ─────────────
  // hlook and the lineage concordance arrive pre-extracted as column-wise
  // JSON ({ column: [values] }, tools/export-data.mjs); expanded here into the
  // same row objects server.js got from its SELECTs.
  const columnsToRows = (cols) => {
    const names = Object.keys(cols);
    const n = names.length ? cols[names[0]].length : 0;
    const rows = new Array(n);
    for (let i = 0; i < n; i++) {
      const row = {};
      for (const k of names) row[k] = cols[k][i];
      rows[i] = row;
    }
    return rows;
  };
  log("startup:begin");
  const [THEMES, hlookCols, lineageCols] = await Promise.all(
    ["themes", "hlook", "lineage"].map((name) => readJson(name))
  );
  log("startup:fetched");
  // The search index (geos.json, 4.4 MB) is read on the first /api/geos call,
  // keeping it off the start-up path.
  let geoDataPromise = null;
  const loadGeoData = () => (geoDataPromise ??= readJson("geos").then((rawGeos) => rawGeos.map((row) => ({
    geosid: row.geosid ?? row.id ?? row.t_code ?? row.geo_id ?? row.code,
    label: row.label ?? row.name ?? row.geo_label ?? row.title,
    year_min: row.year_min != null ? Number(row.year_min) : null,
    year_max: row.year_max != null ? Number(row.year_max) : null,
    geouid: row.geouid != null && row.geouid !== "" ? String(row.geouid) : null,
  }))).catch((err) => { geoDataPromise = null; throw err; }));

  let HLOOK       = [];
  let HLOOK_MAP   = new Map();    // "year:geosid"       -> row (level unknown to the caller)
  let HLOOK_BY_LEVEL = new Map(); // "year:level:geosid" -> row (exact)
  let HLOOK_YEARS = new Map();
  // A geosid is meant to be unique within a census year across all levels, but
  // two known cases break that: 1996 CT rows that carry CMA codes, and the
  // disputed area DISP at csd/cd/pr. Lookups that know the level use
  // HLOOK_BY_LEVEL. For the rest, a collision is settled by this fixed level
  // priority, never by table scan order.
  const LEVEL_PRIORITY = { 2: 0, 3: 1, 4: 2, 5: 3, 1: 4 };
  {
    const rows = columnsToRows(hlookCols);
    HLOOK = rows;
    const rank = (r) => LEVEL_PRIORITY[Number(r.level)] ?? 9;
    for (const row of rows) {
      HLOOK_BY_LEVEL.set(`${row.year}:${row.level}:${row.geosid}`, row);
      const key = `${row.year}:${row.geosid}`;
      const prev = HLOOK_MAP.get(key);
      if (!prev || rank(row) < rank(prev)) HLOOK_MAP.set(key, row);
      if (!HLOOK_YEARS.has(row.geosid)) HLOOK_YEARS.set(row.geosid, new Set());
      HLOOK_YEARS.get(row.geosid).add(row.year);
    }
    for (const [g, years] of HLOOK_YEARS) HLOOK_YEARS.set(g, [...years].sort((a, b) => a - b));
  }
  // Census years the data knows; other years are refused before any cache
  // (as in server.js).
  const CENSUS_YEARS = new Set(HLOOK.map((r) => Number(r.year)));
  // Optional `level` query parameter as a number 1-5, else null.
  const levelParam = (v) => { const n = Number(v); return n >= 1 && n <= 5 ? n : null; };
  // The denominator t_code when a variable can be shown as a percent, else
  // null. Categories (t_level >= 1; 2-4 are nested sub-categories in the v3
  // build, and one code's t_level can change between years) carry the theme
  // total as t_denom. Other rows carry sentinels ("noncount" at -1, "total" at
  // 0, "ERROR - No total…") that are never a denominator.
  const percentDenom = (t_level, t_denom) =>
    Number(t_level) >= 1 && t_denom && t_denom !== "noncount" && t_denom !== "total" && !String(t_denom).startsWith("ERROR")
      ? String(t_denom) : null;
  log("startup:hlook");

  const VALID_THEMES = new Set(THEMES.filter((t) => t.weight !== "drop").map((t) => t.t_theme));
  const THEME_BY_ID = new Map(THEMES.map((t) => [t.t_theme, t]));

  // ── lineage, hlook helpers (verbatim, server.js 237-316) ──
  // --- geouid lineage concordance (CSD and CD, 1851-2021) ---
  // census/final/concordance (contract section 5), loaded by data-prep step 13
  // as table geouid_concordance. Before 1981 a geosid is reused for a different
  // place every census, so "same code" is not "same place"; the concordance
  // gives the lineage (geouid) a unit belongs to and its member in every other
  // census. Absent table (v2/legacy DB): the maps stay empty and every caller
  // falls back to the same-code era rule.
  const LINEAGE_BY_KEY  = new Map(); // "level:time:geosid" -> row
  const LINEAGE_MEMBERS = new Map(); // geouid -> [{time, geosid, geoname, status}] sorted by time
  async function loadLineage() {
    // (port: rows from lineage.json instead of the geouid_concordance table)
    const rows = lineageCols ? columnsToRows(lineageCols) : null;
    if (!rows || rows.length === 0) { console.log("No geouid_concordance table — lineage lookups off"); return; }
    for (const r of rows) {
      const row = { level: Number(r.level), time: Number(r.time), geosid: String(r.geosid),
                    geouid: String(r.geouid), status: r.status, geoname: r.geoname };
      LINEAGE_BY_KEY.set(`${row.level}:${row.time}:${row.geosid}`, row);
      if (!LINEAGE_MEMBERS.has(row.geouid)) LINEAGE_MEMBERS.set(row.geouid, []);
      LINEAGE_MEMBERS.get(row.geouid).push(row);
    }
    for (const m of LINEAGE_MEMBERS.values()) m.sort((a, b) => a.time - b.time);
    console.log(`Loaded ${rows.length} lineage rows (${LINEAGE_MEMBERS.size} geouids)`);
  }
  // The lineage a (geosid, year) belongs to, or null. Level comes from hlook
  // when not given (concordance covers csd = 2, cd = 3 and pr = 5).
  function lineageFor(geosid, year, level = null) {
    const gStr = String(geosid).trim();
    const y = Number(year);
    // Without a level, take hlook's; a unit-year with data but no boundary
    // (csd 1961/1971 have no polygon layer) has no hlook row, so then try the
    // levels the concordance covers.
    const lv = level != null ? Number(level) : Number(HLOOK_MAP.get(`${y}:${gStr}`)?.level);
    const candidates = lv ? [lv] : [2, 3];
    for (const l of candidates) {
      const row = LINEAGE_BY_KEY.get(`${l}:${y}:${gStr}`);
      if (row) return { ...row, members: LINEAGE_MEMBERS.get(row.geouid) || [] };
    }
    return null;
  }

  function getGeoMeta(year, geosid, level = null) {
    if (level != null) return HLOOK_BY_LEVEL.get(`${year}:${level}:${geosid}`) || null;
    return HLOOK_MAP.get(`${year}:${geosid}`) || null;
  }

  // Level 1 (CT) — see the level map at the top of this file.
  const CT_LEVEL = 1;

  // The wider place a geography sits in, for labelling it in a popup.
  //
  // The province is the right context for a municipality or a county, but not
  // for a census tract: a tract's name IS its numeric id, so "5550004.01,
  // Ontario" locates it only to within a thousand kilometres. Tracts exist only
  // inside metropolitan areas, so the CMA is the name that actually places one.
  // Falls back to the province for the handful of tract rows with no CMA on
  // file (35 of 47,624 in the current hlook).
  function contextName(row) {
    if (!row) return null;
    if (Number(row.level) === CT_LEVEL && row.cmaname) return row.cmaname;
    return row.prname || null;
  }

  // geoname plus its context, the form every popup label takes.
  function labelWithContext(row, fallback) {
    if (!row) return fallback == null ? null : String(fallback);
    const geoName = row.geoname || row.geoname_full || null;
    const context = contextName(row);
    if (geoName && context) return `${geoName}, ${context}`;
    if (geoName) return geoName;
    if (context) return context;
    return fallback == null ? String(row.geosid) : String(fallback);
  }

  function getLevelForGeosid(year, geosid, fallbackLevel) {
    const meta = getGeoMeta(year, geosid);
    if (meta && meta.level != null) {
      return Number(meta.level);
    }
    return fallbackLevel;
  }

  // ── lookup routes (verbatim, server.js 401-565) ──
  // --- GEO API: /api/geos?q=searchTerm ---
  app.get("/api/geos", async (req, res) => {
    const GEO_DATA = await loadGeoData(); // (port: loaded lazily)
    const q = (req.query.q || "").toLowerCase().trim();

    let results = GEO_DATA;

    if (q) {
      results = GEO_DATA.filter((row) => {
        const label = (row.label || "").toLowerCase();
        const idStr = String(row.geosid || "").toLowerCase();
        return label.includes(q) || idStr.includes(q);
      });
    }

    // Exact-id matches first: a CD code such as 3506 is a substring of every
    // CSD code in that division, and the 200-row cap would otherwise drop the
    // CD's own entries (the map-click label lookup relies on them).
    if (q) {
      const exact = results.filter((row) => String(row.geosid || "").toLowerCase() === q);
      if (exact.length) results = exact.concat(results.filter((row) => String(row.geosid || "").toLowerCase() !== q));
    }
    // return at most 200 matches
    results = results.slice(0, 200);

    // make sure the API returns consistent structure
    results = results.map((row) => ({
      geosid: row.geosid,
      label: row.label,
      year_min: row.year_min ?? null,
      year_max: row.year_max ?? null,
      geouid: row.geouid ?? null,
    }));

    res.json(results);
  });

  // GET /api/meta?year=&geosid= → geoname + level from HLOOK_MAP (fast, in-memory)
  app.get("/api/meta", (req, res) => {
    const { year, geosid } = req.query;
    if (!year || !geosid) {
      return res.status(400).json({ error: "year and geosid are required" });
    }

    const row = getGeoMeta(Number(year), geosid);
    if (!row) return res.status(404).json({ error: "not found" });

    res.json({
      level: row.level,
      geoname: row.geoname,
    });
  });

  // GET /api/ping → health check
  app.get("/api/ping", (req, res) => {
    res.json({ status: "ok", message: "backend is running" });
  });

  // --- Level API: /api/level?year=YYYY&geosid=... ---
  app.get("/api/level", (req, res) => {
    const year = Number(req.query.year);
    const geosid = req.query.geosid;

    if (!year || !geosid) {
      return res
        .status(400)
        .json({ error: "year and geosid are required" });
    }

    const row = getGeoMeta(year, geosid, levelParam(req.query.level));

    if (!row) {
      return res.status(404).json({
        error: "No level metadata found for this (year, geosid)",
      });
    }

    // Return just what you care about for now
    res.json({
      year: row.year,
      geosid: row.geosid,
      level: row.level,
      geoname: row.geoname,
      prabbr: row.prabbr,
      prname: row.prname,
    });
  });

  // GET /api/ct-cma?year=2021 → { year, names: { <ct geosid>: "<CMA name>" } }
  //
  // Census tracts are the one level whose popups name a metro area rather than a
  // province (see contextName). The map tooltip needs that name for whichever
  // tract the pointer is over, and the polygons it draws come from the static
  // per-year TopoJSON bundles, whose feature properties carry prname only and
  // are produced outside this service. So the whole level's names are served
  // once per year instead — an in-memory filter over HLOOK, ~6k entries that
  // gzip to a few tens of kB, fetched only while the CT level is selected.
  app.get("/api/ct-cma", (req, res) => {
    const year = req.query.year ? Number(req.query.year) : null;
    if (!year || Number.isNaN(year)) {
      return res.status(400).json({ error: "year is required and must be a number" });
    }
    const names = {};
    for (const row of HLOOK) {
      if (Number(row.year) !== year) continue;
      if (Number(row.level) !== CT_LEVEL) continue;
      if (row.cmaname) names[String(row.geosid)] = row.cmaname;
    }
    res.set("Cache-Control", "public, max-age=3600, must-revalidate");
    res.json({ year, names });
  });

  // GET /api/geoyears?geosid=... → sorted years where this geosid exists in hlook
  // The years in which a geosid names the SAME place as it does in `year`.
  // From 1976 on StatCan codes persist, so that is one era (only spellings
  // change). Before that a code is a per-census sequence — CSD 3506008 is
  // St. Edmunds in 1911 and Ottawa from 2001 — so an era is the run of
  // consecutive censuses carrying the same normalised name. Mirrors the search
  // list's per-era entries (data-prep 04_hlook_v3.R). Without a year, or with
  // a year the code does not exist in, every year is returned (legacy rule).
  function normName(g) {
    return String(g ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  }
  // (server.js eraYears: CT/CMA/PR only; a CSD/CD without a lineage row gets
  // its own year, a code absent in `year` gets none)
  function eraYears(geosid, year, level = null) {
    const gStr = String(geosid).trim();
    const y = Number(year);
    const lv = level != null ? Number(level) : Number(getGeoMeta(y, gStr)?.level);
    const years = (HLOOK_YEARS.get(gStr) || []).filter((t) => !lv || getGeoMeta(t, gStr, lv));
    if (!Number.isFinite(y)) return years;
    if (!years.includes(y)) return [];
    if (lv === 2 || lv === 3) return [y];
    if (y >= 1976) return years.filter((t) => t >= 1976);
    const nameAt = (t) => normName(HLOOK_MAP.get(`${t}:${gStr}`)?.geoname);
    const target = nameAt(y);
    const early = years.filter((t) => t < 1976);
    const i = early.indexOf(y);
    let lo = i, hi = i;
    while (lo > 0 && nameAt(early[lo - 1]) === target) lo--;
    while (hi < early.length - 1 && nameAt(early[hi + 1]) === target) hi++;
    return early.slice(lo, hi + 1);
  }

  // GET /api/geoyears?geosid=...&year=... → years where this geosid names the
  // same place as in `year` (see eraYears); all years when `year` is omitted.
  app.get("/api/geoyears", (req, res) => {
    const { geosid } = req.query;
    if (!geosid) return res.status(400).json({ error: "geosid is required" });
    const year = req.query.year ? Number(req.query.year) : null;
    const level = levelParam(req.query.level);
    const lin = year ? lineageFor(geosid, year, level) : null;
    // only years with an hlook row (a polygon or census data), as in server.js
    if (lin) return res.json(lin.members.filter((m) => getGeoMeta(m.time, m.geosid, lin.level)).map((m) => m.time));
    res.json(eraYears(geosid, year, level));
  });

  // GET /api/lineage?geosid=&year=[&level=] → the geouid lineage this unit
  // belongs to in `year`: {geouid, status, label, first_year, last_year, members:[{time,
  // geosid, geoname, status}]}; null when the concordance has no row for it
  // (always for ct, cma, pr). That is an answer, not a missing resource, so it
  // is a 200: a 404 here logged a console error on every such unit selected.
  // label: the lineage's search-list label (server.js GEO_LABEL_BY_UID). It
  // needs the search index, so the first lineage request loads it.
  let geoLabelByUid = null;
  const labelForUid = async (geouid) => {
    geoLabelByUid ??= new Map((await loadGeoData()).filter((g) => g.geouid).map((g) => [g.geouid, g.label]));
    return geoLabelByUid.get(String(geouid)) ?? null;
  };
  app.get("/api/lineage", async (req, res) => {
    const { geosid } = req.query;
    const year = req.query.year ? Number(req.query.year) : null;
    if (!geosid || !year) return res.status(400).json({ error: "geosid and year are required" });
    const lin = lineageFor(geosid, year, req.query.level || null);
    if (!lin) return res.json(null);
    const members = lin.members.map((m) => ({ time: m.time, geosid: m.geosid, geoname: m.geoname, status: m.status }));
    res.set("Cache-Control", "no-cache");
    res.json({ geouid: lin.geouid, level: lin.level, status: lin.status,
               label: await labelForUid(lin.geouid),
               first_year: members[0]?.time ?? null, last_year: members[members.length - 1]?.time ?? null,
               members });
  });

  // ── unit view (server.js loadEvents, unitView, /api/unit) ──
  // events.json is read on the first /api/unit request, not at start-up; a
  // data release without it (built before the events table existed) gives
  // units with no events.
  let eventsPromise = null;
  // (Promise.resolve first: the browser's readJson throws synchronously for a
  // table the manifest does not list.)
  const eventsByGeouid = () => (eventsPromise ??= Promise.resolve().then(() => readJson("events")).then((cols) => {
    const m = new Map();
    for (const r of columnsToRows(cols)) {
      const e = { ...r, level: Number(r.level), time_from: Number(r.time_from), time_to: Number(r.time_to),
                  share_from: r.share_from == null ? null : Number(r.share_from),
                  share_to: r.share_to == null ? null : Number(r.share_to),
                  review: r.review === true || r.review === "TRUE" };
      for (const g of new Set([e.geouid_from, e.geouid_to])) {
        if (!m.has(g)) m.set(g, []);
        m.get(g).push(e);
      }
    }
    return m;
  }).catch(() => new Map()));

  // GET /api/unit?geosid=&year=[&level=] → everything the unit view shows for
  // one unit (docs/UNIT-LINEAGE-VIEW.md):
  //   { geouid, level, first_year, last_year,
  //     names:     [{ name, from, to }]                  names carried, in order
  //     members:   [{ time, geosid, geoname, status, has_data }]
  //     events:    [{ time_from, time_to, event, direction: in|out|self, tier, review,
  //                   share_from, share_to, note,
  //                   other: { geosid, geoname, geouid, first_year, last_year, time } | null }]
  //     hierarchy: [{ time, pr: {geosid, name}, cd: {geosid, name, geouid} | null,
  //                   cma: {geosid, name} | null }] }
  // Units without a lineage (CT, CMA, PR) get their era as members and no
  // events; geouid is null. 404 when the unit does not exist in `year`.
  async function unitView(geosid, year, level) {
    const lin = lineageFor(geosid, year, level);
    const EVENTS_BY_GEOUID = await eventsByGeouid();   // (port: events.json, loaded on first use)
    const lv = lin ? lin.level : (level ?? Number(getGeoMeta(year, geosid)?.level));
    if (!lin && !getGeoMeta(year, geosid, lv)) return null;
    const members = lin
      ? lin.members.map((m) => ({ time: m.time, geosid: m.geosid, geoname: m.geoname, status: m.status }))
      : eraYears(geosid, year, lv).map((t) => ({ time: t, geosid: String(geosid), geoname: getGeoMeta(t, geosid, lv)?.geoname ?? null, status: null }));
    for (const m of members) m.has_data = Boolean(getGeoMeta(m.time, m.geosid, lv));

    const names = [];
    for (const m of members) {
      const name = m.geoname ?? m.geosid;
      const last = names[names.length - 1];
      if (last && last.name === name) last.to = m.time;
      else names.push({ name, from: m.time, to: m.time });
    }

    const span = (g) => {
      const ms = LINEAGE_MEMBERS.get(g) || [];
      return ms.length ? { first_year: ms[0].time, last_year: ms[ms.length - 1].time } : { first_year: null, last_year: null };
    };
    const events = (lin ? EVENTS_BY_GEOUID.get(lin.geouid) || [] : []).map((e) => {
      const out = e.geouid_from === lin.geouid, inn = e.geouid_to === lin.geouid;
      const direction = out && inn ? "self" : out ? "out" : "in";
      const side = direction === "in"
        ? { geosid: e.geosid_from, geouid: e.geouid_from, time: e.time_from }
        : { geosid: e.geosid_to, geouid: e.geouid_to, time: e.time_to };
      return {
        time_from: e.time_from, time_to: e.time_to, event: e.event, direction,
        tier: e.tier, review: e.review, share_from: e.share_from, share_to: e.share_to, note: e.note || "",
        other: direction === "self" ? null : {
          geosid: side.geosid, geouid: side.geouid, time: side.time,
          geoname: LINEAGE_BY_KEY.get(`${lin.level}:${side.time}:${side.geosid}`)?.geoname ?? null,
          ...span(side.geouid),
        },
      };
    }).sort((a, b) => a.time_from - b.time_from || a.direction.localeCompare(b.direction));

    const hierarchy = members.map((m) => {
      const h = getGeoMeta(m.time, m.geosid, lv);
      const pruid = h?.pruid ?? (lv === 5 ? m.geosid : null);
      const cdId = lv === 2 ? h?.cduid : null;
      const cmaId = (lv === 1 || lv === 2) ? h?.cmauid : null;
      const cdRow = cdId ? getGeoMeta(m.time, cdId, 3) : null;
      const cmaRow = cmaId ? getGeoMeta(m.time, String(cmaId).slice(0, 3), 4) : null;
      return {
        time: m.time,
        pr: pruid ? { geosid: pruid, name: h?.prname ?? getGeoMeta(m.time, pruid, 5)?.geoname ?? null } : null,
        cd: cdRow ? { geosid: cdId, name: cdRow.geoname, geouid: LINEAGE_BY_KEY.get(`3:${m.time}:${cdId}`)?.geouid ?? null } : null,
        cma: cmaRow ? { geosid: cmaRow.geosid, name: cmaRow.geoname } : null,
      };
    });

    return {
      geouid: lin?.geouid ?? null, level: lv,
      first_year: members[0]?.time ?? null, last_year: members[members.length - 1]?.time ?? null,
      names, members, events, hierarchy,
    };
  }
  app.get("/api/unit", async (req, res) => {
    const { geosid } = req.query;
    const year = req.query.year ? Number(req.query.year) : null;
    if (!geosid || !year) return res.status(400).json({ error: "geosid and year are required" });
    const view = await unitView(String(geosid).trim(), year, levelParam(req.query.level));
    if (!view) return res.status(404).json({ error: "no such unit in this year" });
    res.set("Cache-Control", "no-cache");
    res.json(view);
  });

  // ── catalogue routes (verbatim, server.js 606-883) ──
  const LEVEL_CODE = {
    1: "ct",
    2: "csd",
    3: "cd",
    4: "cma",
    5: "pr",
  };

  // GET /api/themes?level=4&year=2021
  // Returns distinct themes for this level + year
  app.get("/api/themes", async (req, res) => {
    const levelNum = Number(req.query.level);
    const year = req.query.year ? Number(req.query.year) : 2021;

    if (!levelNum) {
      return res.status(400).json({ error: "level is required" });
    }
    if (!year || Number.isNaN(year)) {
      return res.status(400).json({ error: "year must be a valid number" });
    }

    const levelStr = LEVEL_CODE[levelNum];
    if (!levelStr) {
      return res
        .status(400)
        .json({ error: `No level code configured for level ${levelNum}` });
    }

    const sql = `
      SELECT DISTINCT t_theme, t_themedescr, t_type
      FROM all_descr
      WHERE level = ?
        AND time  = ?
        AND t_theme IS NOT NULL
      ORDER BY t_theme
    `;
    // ORDER BY added in the port: themes sharing a description (lnmt and lnof
    // in 2016) otherwise tie in the sort below in whatever order DISTINCT
    // produced, which differed between runs.

    log("[themes] levelNum:", levelNum, "levelStr:", levelStr, "year:", year);

    try {
      const rows = await duckAll(sql, [levelStr, year]);

      let themes = rows;

      // Optional: still enforce VALID_THEMES from themes.json
      if (typeof VALID_THEMES !== "undefined") {
        themes = rows
          .filter((r) => VALID_THEMES.has(r.t_theme))
          .sort((a, b) =>
            a.t_themedescr.localeCompare(b.t_themedescr, "en", {
              sensitivity: "base",
            }) || a.t_theme.localeCompare(b.t_theme)
          );
      } else {
        themes = rows.sort((a, b) =>
          a.t_themedescr.localeCompare(b.t_themedescr, "en", {
            sensitivity: "base",
          }) || a.t_theme.localeCompare(b.t_theme)
        );
      }

      // Dedupe by t_theme: all_descr can carry two different descriptions under
      // one theme code (e.g. "lnof" in 2016 is both "First Language (Mother
      // Tongue)" and "First Official Language Spoken"), and duplicate option
      // values hard-crash the frontend's Select. Keep the first, warn upstream.
      const seenThemes = new Set();
      themes = themes.filter((t) => {
        if (seenThemes.has(t.t_theme)) {
          console.warn(`[themes] duplicate t_theme "${t.t_theme}" in all_descr for level=${levelStr} time=${year} — upstream data issue, keeping first row`);
          return false;
        }
        seenThemes.add(t.t_theme);
        return true;
      });

      log("[themes] found", themes.length, "themes");
      res.set("Cache-Control", "no-cache");
      res.json(themes);
    } catch (err) {
      handleError(res, err);
    }
  });

  // GET /api/years?level=4&t_theme=dnk2
  app.get("/api/years", async (req, res) => {
    const levelNum = Number(req.query.level);
    const t_theme = req.query.t_theme;

    if (!levelNum) {
      return res.status(400).json({ error: "level is required" });
    }
    if (!t_theme) {
      return res.status(400).json({ error: "t_theme is required" });
    }

    const levelStr = LEVEL_CODE[levelNum];
    if (!levelStr) {
      return res
        .status(400)
        .json({ error: `No level code configured for level ${levelNum}` });
    }

    const sql = `
      SELECT DISTINCT time
      FROM all_descr
      WHERE level   = ?
        AND t_theme = ?
      ORDER BY time
    `;

    log("[years] levelNum:", levelNum, "levelStr:", levelStr, "t_theme:", t_theme);

    try {
      const rows = await duckAll(sql, [levelStr, t_theme]);

      log("[years] raw rows:", rows);

      const years = rows
        .map((r) => r.time)
        .filter((y) => y != null)
        .sort((a, b) => a - b);

      log("[years] final years:", years);
      res.set("Cache-Control", "no-cache");
      res.json(years);
    } catch (err) {
      handleError(res, err);
    }
  });

  // GET /api/code-levels?t_code=dnk2&year=2021
  // Which geography levels carry THIS variable in THIS year. Drives the Level
  // control in the selector panel: only these levels are enabled, so switching
  // level never loses the current variable or year.
  app.get("/api/code-levels", async (req, res) => {
    const t_code = req.query.t_code;
    const year = req.query.year ? Number(req.query.year) : null;
    if (!t_code) return res.status(400).json({ error: "t_code is required" });
    if (!year || Number.isNaN(year)) {
      return res.status(400).json({ error: "year is required and must be a number" });
    }
    const sql = `
      SELECT DISTINCT level
      FROM all_descr
      WHERE t_code = ?
        AND time   = ?
    `;
    try {
      const rows = await duckAll(sql, [t_code, year]);
      const byStr = Object.fromEntries(Object.entries(LEVEL_CODE).map(([n, s]) => [s, Number(n)]));
      const levels = rows
        .map((r) => byStr[String(r.level)])
        .filter((n) => Number.isInteger(n))
        .sort((a, b) => a - b);
      log("[code-levels]", t_code, year, "->", levels);
      res.set("Cache-Control", "no-cache");
      res.json({ levels });
    } catch (err) {
      handleError(res, err);
    }
  });

  // GET /api/code-years?level=2&t_code=dnk2
  // Which census years carry THIS variable, and which census years exist at all
  // for this level. The year pulldown's coverage strip needs both: the second is
  // the backdrop, the first is what is selectable.
  //
  // Deliberately not driven by a hardcoded 1851..2026 list — `census` is derived,
  // so a new census year appears in the UI as soon as it appears in the data.
  app.get("/api/code-years", async (req, res) => {
    const levelNum = Number(req.query.level);
    const t_code = req.query.t_code;

    if (!levelNum) {
      return res.status(400).json({ error: "level is required" });
    }
    if (!t_code) {
      return res.status(400).json({ error: "t_code is required" });
    }

    const levelStr = LEVEL_CODE[levelNum];
    if (!levelStr) {
      return res
        .status(400)
        .json({ error: `No level code configured for level ${levelNum}` });
    }

    const censusSql = `
      SELECT DISTINCT time
      FROM all_descr
      WHERE level = ?
      ORDER BY time
    `;
    const availableSql = `
      SELECT DISTINCT time
      FROM all_descr
      WHERE level  = ?
        AND t_code = ?
      ORDER BY time
    `;

    log("[code-years] levelNum:", levelNum, "levelStr:", levelStr, "t_code:", t_code);

    try {
      const [censusRows, availableRows] = await Promise.all([
        duckAll(censusSql, [levelStr]),
        duckAll(availableSql, [levelStr, t_code]),
      ]);

      const toYears = (rows) =>
        rows.map((r) => r.time).filter((y) => y != null).map(Number).sort((a, b) => a - b);

      const census = toYears(censusRows);
      const available = toYears(availableRows);

      log("[code-years]", available.length, "of", census.length, "years carry", t_code);
      const notes = (await hasTree()) ? await codeYearNotes(levelStr, t_code, census, available) : {};
      res.set("Cache-Control", "no-cache");
      res.json({ census, available, ...notes });
    } catch (err) {
      handleError(res, err);
    }
  });

  // GET /api/codes?level=4&t_theme=dnk2&year=2021
  // Returns distinct t_code / t_name for this level + theme + year. A theme
  // whose only row is its total (t_level 0: pop_, dwoc, dwpr, dwvc) offers that
  // total, so it maps as a count; the frontend locks Percent for it.
  app.get("/api/codes", async (req, res) => {
    const levelNum = Number(req.query.level);
    const t_theme = req.query.t_theme;
    const year = req.query.year ? Number(req.query.year) : null;

    if (!levelNum) {
      return res.status(400).json({ error: "level is required" });
    }
    if (!t_theme) {
      return res.status(400).json({ error: "t_theme is required" });
    }
    if (!year || Number.isNaN(year)) {
      return res.status(400).json({
        error: "year is required and must be a number",
      });
    }

    const levelStr = LEVEL_CODE[levelNum];
    if (!levelStr) {
      return res.status(400).json({
        error: `No level code configured for level ${levelNum}`,
      });
    }

    // Every category at every depth (t_level >= 1), standalone counts (-1),
    // and a theme's total when it is the theme's only row. With the tree
    // columns the frontend nests categories under t_parent; derived marks a
    // subtotal data prep added as the sum of its published parts.
    const tree = await hasTree();
    const sql = `
      SELECT
        t_code,
        t_name,
        t_level${tree ? ",\n        t_parent,\n        derived,\n        derived_status,\n        derived_parts" : ""}
      FROM all_descr
      WHERE level   = ?
        AND t_theme = ?
        AND time    = ?
        AND t_code IS NOT NULL
        AND (${tree ? "t_level >= 1 OR t_level = -1" : "t_level IN (1, -1)"}
             OR (t_level = 0 AND NOT EXISTS (
                   SELECT 1 FROM all_descr c
                   WHERE c.level = all_descr.level AND c.t_theme = all_descr.t_theme
                     AND c.time = all_descr.time AND (c.t_level >= 1 OR c.t_level = -1))))
      ORDER BY rowid
    `;

    log("[codes] params:", { levelNum, levelStr, t_theme, year });

    if (t_theme && !VALID_THEMES.has(t_theme)) {
      return res.status(400).json({ error: "Invalid t_theme" });
    }

    try {
      const rows = await duckAll(sql, [levelStr, t_theme, year]);

      log("[codes] returning", rows.length, "codes in data order");
      res.set("Cache-Control", "no-cache");
      res.json(rows);
    } catch (err) {
      handleError(res, err);
    }
  });

  // (verbatim, server.js 962-979)
  // Every fact-table query reads only loc = 't' (total) rows: 1921-1961 tables
  // also carry urban / rural (u, rt, rf, rn) breakdowns of the same unit, and
  // summing or joining across them inflated values (Halifax CD 1961, English
  // mother tongue, showed 3000 %). Project-lead decision 2026-09-08.
  // Data responses are sent with Cache-Control: no-cache, i.e. the browser
  // keeps them but revalidates every time against the ETag Express derives
  // from the body (a 304 when nothing changed). They used to carry
  // max-age=3600, which kept a rebuilt database's old numbers on screen for an
  // hour after a deploy (Halifax CD 1961 stayed at 3000 % after the loc fix).
  // Level number → fact table name (used in SQL FROM clauses) and level string
  // (used as the `level` column value in all_descr). Both maps use the same keys.
  const DATA_TABLE = {
    1: "ct",
    2: "csd",
    3: "cd",
    4: "cma",
    5: "pr",
  };

  // ── Geometry from the static TopoJSON bundles (rewritten) ─────────────────
  // server.js built /api/geometry, /api/boundaries and /api/geo-polygon from
  // WKB in the geoms table. The per-year bundles carry the same features
  // (same pipeline output, properties geosid/geoname/prname + flags), so the
  // static version cuts all three from the bundles.
  //
  // The fine levels are split by area (tools/topology-split.mjs): census
  // tracts per CMA, CSDs and CDs per province. A year's base bundle holds the
  // rest; topologyParts(year, level) lists a split level's parts
  // ({ key: { bbox } }), read by readTopology(year, level, key). Data built
  // before a split has the level in the base bundle; it then has no parts and
  // is read from the base bundle as before.
  const TOPOLOGY_CACHE = new Map(); // "year|level|key" → Promise<topology | null>
  function getTopology(year, level = null, key = null) {
    const k = `${year}|${level ?? ""}|${key ?? ""}`;
    if (!TOPOLOGY_CACHE.has(k)) {
      const p = readTopology(year, level, key).catch((err) => {
        TOPOLOGY_CACHE.delete(k); // don't cache transient failures
        throw err;
      });
      TOPOLOGY_CACHE.set(k, p);
      // Base bundles are MB-sized; parts small and numerous.
      while (TOPOLOGY_CACHE.size > 200) TOPOLOGY_CACHE.delete(TOPOLOGY_CACHE.keys().next().value);
    }
    return TOPOLOGY_CACHE.get(k);
  }

  // The part an id belongs to at a split level, or null when the id has the
  // wrong shape for that level (a tract id has a decimal part; CSD ids have
  // 7 digits, CD ids 4; a non-numeric id like "DISP" is its own part).
  const PART_OF = {
    ct: (id) => (id.includes(".") ? id.slice(0, 3) : null),
    csd: (id) => (/^\d{7}$/.test(id) ? id.slice(0, 2) : /^\d+$/.test(id) ? null : id),
    cd: (id) => (/^\d{4}$/.test(id) ? id.slice(0, 2) : /^\d+$/.test(id) ? null : id),
  };

  async function levelCollection(levelNum, year) {
    const code = LEVEL_CODE[levelNum];
    const keys = Object.keys(topologyParts(year, code));
    if (keys.length) {
      const parts = await Promise.all(keys.map((k) => getTopology(year, code, k)));
      return { type: "FeatureCollection",
               features: parts.flatMap((t) => (t ? topoFeature(t, t.objects[code]).features : [])) };
    }
    const topo = await getTopology(year);
    const obj = topo?.objects?.[code];
    if (!obj) return { type: "FeatureCollection", features: [] };
    return topoFeature(topo, obj);
  }

  // GET /api/parts?year=2021&level=2 → { year, level, parts: { key: [w, s, e, n] } }
  // The area parts of a split level in a year and their extents, so the map
  // can load the parts in view. Empty when the level is in the base bundle.
  app.get("/api/parts", (req, res) => {
    const year = req.query.year ? Number(req.query.year) : null;
    const levelNum = Number(req.query.level);
    if (!year || Number.isNaN(year)) {
      return res.status(400).json({ error: "year is required and must be a number" });
    }
    if (!LEVEL_CODE[levelNum]) return res.status(400).json({ error: "valid level (1-5) is required" });
    const parts = Object.fromEntries(
      Object.entries(topologyParts(year, LEVEL_CODE[levelNum])).map(([k, v]) => [k, v.bbox]));
    res.json({ year, level: levelNum, parts });
  });

  // GET /api/topology?year=2021                     the year's base bundle
  // GET /api/topology?year=2021&level=2&part=35     one part of a split level
  app.get("/api/topology", (req, res) => {
    const year = req.query.year ? Number(req.query.year) : null;
    if (!year || Number.isNaN(year)) {
      return res.status(400).json({ error: "year is required and must be a number" });
    }
    if (!CENSUS_YEARS.has(year)) return res.status(404).json({ error: "no census in this year" });
    const code = req.query.level ? LEVEL_CODE[Number(req.query.level)] : null;
    const key = req.query.part ? String(req.query.part) : null;
    if (key && !(code && topologyParts(year, code)[key])) {
      return res.status(404).json({ error: "no such part for this level and year" });
    }
    getTopology(year, key ? code : null, key)
      .then((topo) => topo
        ? res.json(topo)
        : res.status(404).json({ error: "no topology bundle for this year" }))
      .catch((err) => handleError(res, err));
  });

  // GET /api/geometry?level=2&year=2021
  app.get("/api/geometry", (req, res) => {
    const levelNum = Number(req.query.level);
    const year = req.query.year ? Number(req.query.year) : null;
    if (!levelNum || !DATA_TABLE[levelNum]) {
      return res.status(400).json({ error: "valid level (1-5) is required" });
    }
    if (!year || Number.isNaN(year)) {
      return res.status(400).json({ error: "year is required and must be a number" });
    }
    if (!CENSUS_YEARS.has(year)) return res.status(404).json({ error: "no census in this year" });
    levelCollection(levelNum, year).then((fc) => res.json(fc)).catch((err) => handleError(res, err));
  });

  // GET /api/boundaries?level=5&year=2021
  app.get("/api/boundaries", (req, res) => {
    const levelNum = Number(req.query.level) || 5;
    const year     = req.query.year ? Number(req.query.year) : null;
    if (!year || Number.isNaN(year)) {
      return res.status(400).json({ error: "year is required" });
    }
    if (!DATA_TABLE[levelNum]) return res.status(400).json({ error: "valid level (1-5) is required" });
    if (!CENSUS_YEARS.has(year)) return res.status(404).json({ error: "no census in this year" });
    levelCollection(levelNum, year).then((fc) => res.json(fc)).catch((err) => handleError(res, err));
  });

  // GET /api/geo-polygon?geosid=35&year=2021[&level=2]
  // As in server.js: THIS unit in THIS year only (no nearest-year fallback; a
  // code can name another place in another year), at the requested level or
  // else hlook's, since a geosid can repeat across levels within a year.
  app.get("/api/geo-polygon", async (req, res) => {
    const geosid  = String(req.query.geosid  ?? "").trim();
    const yearReq = req.query.year ? Number(req.query.year) : null;

    if (!geosid)                      return res.status(400).json({ error: "geosid is required" });
    if (!yearReq || Number.isNaN(yearReq)) return res.status(400).json({ error: "year is required" });

    const resolvedYear = yearReq;
    const level = levelParam(req.query.level) ?? levelParam(getGeoMeta(resolvedYear, geosid)?.level);
    const onlyCode = level ? LEVEL_CODE[level] : null;

    try {
      // The base bundle first, then the part this id would belong to at each
      // split level (fetched only when such a part exists).
      const sources = [() => getTopology(resolvedYear)];
      for (const [code, partOf] of Object.entries(PART_OF)) {
        if (onlyCode && code !== onlyCode) continue;
        const key = partOf(geosid);
        if (key && topologyParts(resolvedYear, code)[key]) sources.push(() => getTopology(resolvedYear, code, key));
      }
      for (const load of sources) {
        const topo = await load();
        for (const [name, obj] of Object.entries(topo?.objects ?? {})) {
          if (onlyCode && name !== onlyCode) continue;
          const geom = obj.geometries?.find((g) => String(g.properties?.geosid) === geosid);
          if (!geom) continue;
          const meta = getGeoMeta(resolvedYear, geosid, level);
          return res.json({
            type: "Feature",
            properties: { geosid, geoname: meta?.geoname ?? null },
            geometry: topoFeature(topo, geom).geometry,
          });
        }
      }
      return res.status(404).json({ error: "not found" });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ── data routes (verbatim, server.js 1147-1223, 1383-1757, 1838-2214) ──
  // GET /api/values?level=2&year=2021&t_code=agec0004
  // Data values only (no geometry) for a whole level/year/t_code: raw value and
  // denominator value per geosid.  The client computes percent locally from
  // raw/denom, so the percent/absolute toggle needs no round trip at all.
  app.get("/api/values", async (req, res) => {
    const levelNum = Number(req.query.level);
    const year = req.query.year ? Number(req.query.year) : null;
    const t_code = req.query.t_code;

    if (!levelNum || !DATA_TABLE[levelNum]) {
      return res.status(400).json({ error: "valid level (1-5) is required" });
    }
    if (!year || Number.isNaN(year)) {
      return res.status(400).json({ error: "year is required and must be a number" });
    }
    if (!t_code) {
      return res.status(400).json({ error: "t_code is required" });
    }

    const factTable = DATA_TABLE[levelNum];

    try {
      const metaRows = await duckAll(
        `SELECT t_level, t_denom FROM ${factTable} WHERE t_code = ? AND time = ? AND level = ? LIMIT 1`,
        [t_code, year, levelNum]
      );
      const meta = metaRows[0] || {};
      // t_denom uses sentinel strings ("noncount", "") for variables with no
      // real denominator — normalize those to null so we skip the join and the
      // client never tries to compute a percent from them.
      const denomCode = percentDenom(meta.t_level, meta.t_denom);

      let sql, params;
      if (denomCode) {
        sql = `
          SELECT num.geosid, num.val_t AS raw_value, denom.val_t AS denom_value
          FROM ${factTable} AS num
          LEFT JOIN ${factTable} AS denom
            ON num.geosid = denom.geosid
           AND num.time   = denom.time
           AND num.level  = denom.level
           AND denom.t_code = ?
           AND denom.loc = 't'
          WHERE num.t_code = ? AND num.time = ? AND num.level = ? AND num.loc = 't'
        `;
        params = [denomCode, t_code, year, levelNum];
      } else {
        sql = `
          SELECT geosid, val_t AS raw_value
          FROM ${factTable}
          WHERE t_code = ? AND time = ? AND level = ? AND loc = 't'
        `;
        params = [t_code, year, levelNum];
      }

      const rows = await duckAll(sql, params);
      res.set("Cache-Control", "no-cache");
      res.json({
        t_code,
        level: levelNum,
        year,
        t_level: meta.t_level ?? null,
        t_denom: denomCode,
        rows: rows.map((r) => ({
          geosid: r.geosid,
          raw_value: r.raw_value ?? null,
          denom_value: r.denom_value ?? null,
        })),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  async function computeCatDistribution({
    levelNum,
    year,
    t_theme,
    geosid,
  }) {
    const levelStr = LEVEL_CODE[levelNum];
    if (!levelStr) {
      throw new Error(`Unknown level number: ${levelNum}`);
    }

    // fact tables are named the same as levelStr: ct, csd, cd, cma, pr
    const factTable = levelStr;

    // We only need t_level in (0,1): 0 = denominator, 1 = category cells
  const sql = `
    SELECT
      f.geosid,
      f.t_code,
      f.t_level,
      SUM(f.val_t) AS val_t,
      d.t_name
    FROM ${factTable} AS f
    JOIN all_descr AS d
      ON f.t_code = d.t_code
     AND d.level  = ?
     AND d.time   = ?
     AND d.t_theme = ?
    WHERE f.time   = ?
      AND f.level  = ?
      AND f.geosid = ?
      AND f.loc    = 't'
      AND f.t_level IN (0, 1)${await hasTree() ? "\n      AND NOT d.derived" : ""}
    GROUP BY
      f.geosid, f.t_code, f.t_level, d.t_name, d.rowid
    ORDER BY
      d.rowid
  `;

    const rows = await duckAll(sql, [
      levelStr,
      year,
      t_theme,
      year,
      levelNum,
      geosid,
    ]);

    if (!rows.length) {
      return { total: 0, categories: [] };
    }

    const denomRows = rows.filter((r) => Number(r.t_level) === 0);
    const catRows = rows.filter((r) => Number(r.t_level) === 1);

    let total = denomRows.reduce(
      (sum, r) => sum + Number(r.val_t ?? 0),
      0
    );

    // Fallback if no explicit denominator row: sum of categories
    if (!total || !Number.isFinite(total) || total <= 0) {
      total = catRows.reduce(
        (sum, r) => sum + Number(r.val_t ?? 0),
        0
      );
    }

    if (!total || total <= 0 || !catRows.length) {
      return { total: 0, categories: [] };
    }

    const categories = catRows
      .map((r) => {
        const val = Number(r.val_t ?? 0);
        const pct = (val / total) * 100;
        return {
          t_code: r.t_code,
          t_name: r.t_name || r.t_code,
          val_t: val,
          pct,
        };
      })
      .sort((a, b) => b.pct - a.pct);

    return { total, categories };
  }

  // GET /api/cs-plot
  // Query params:
  //   level      (number, focal level)
  //   year       (number)
  //   t_theme    (string)
  //   geosid     (string, focal geo)
  //   ref_geosid (string, optional reference geo)
  //
  // Returns a focal vs reference categorical breakdown for t_theme
  app.get("/api/cs-plot", async (req, res) => {
    const levelNum = Number(req.query.level);
    const year = req.query.year ? Number(req.query.year) : null;
    const t_theme = req.query.t_theme;
    const geosid = req.query.geosid;
    const refGeosid = req.query.ref_geosid || null;

    if (!levelNum) {
      return res.status(400).json({ error: "level is required" });
    }
    if (!year || Number.isNaN(year)) {
      return res
        .status(400)
        .json({ error: "year is required and must be a number" });
    }
    if (!t_theme) {
      return res.status(400).json({ error: "t_theme is required" });
    }
    if (!geosid) {
      return res.status(400).json({ error: "geosid (focal) is required" });
    }

    // Look up t_type from THEMES; we only support cat/catm here
    const themeMeta = THEMES.find((t) => t.t_theme === t_theme) || null;
    const t_type = themeMeta?.t_type || null;

    if (!t_type || (t_type !== "cat" && t_type !== "catm")) {
      // Graceful "not supported" response
      return res.json({
        supported: false,
        type: t_type || null,
        message: "Only cat/catm variables are supported by /api/cs-plot for now.",
      });
    }

    try {
      // Focal distribution
      const focalDist = await computeCatDistribution({
        levelNum,
        year,
        t_theme,
        geosid,
      });

      // No rows for this unit (an unenumerated placeholder, or a place the
      // theme does not cover): an empty answer, as /api/os-plot gives, not
      // a 404, which logged a console error on every such selection.
      if (!focalDist.categories.length) {
        return res.json({ supported: true, type: "cat", categories: [] });
      }

      // Reference: if ref_geosid provided, infer its level from HLOOK
      let refLevelNum = null;
      if (refGeosid) {
        refLevelNum = getLevelForGeosid(year, refGeosid, levelNum);
      }

      let refDist = null;
      if (refGeosid && refLevelNum) {
        refDist = await computeCatDistribution({
          levelNum: refLevelNum,
          year,
          t_theme,
          geosid: refGeosid,
        });
      }

      // Merge focal + ref categories
      const focalMap = new Map(
        focalDist.categories.map((c) => [c.t_code, c])
      );
      const refMap = refDist
        ? new Map(refDist.categories.map((c) => [c.t_code, c]))
        : new Map();

      const allCodes = new Set([
        ...Array.from(focalMap.keys()),
        ...Array.from(refMap.keys()),
      ]);

      let categories = [];
      for (const code of allCodes) {
        const f = focalMap.get(code) || {};
        const r = refMap.get(code) || {};
        const t_name = f.t_name || r.t_name || code;
        const focal_pct =
          typeof f.pct === "number" ? f.pct : null;
        const ref_pct =
          typeof r.pct === "number" ? r.pct : null;

        categories.push({
          t_code: code,
          t_name,
          focal_pct,
          ref_pct,
        });
      }

      // Sort by focal percentage (descending)
      categories.sort(
        (a, b) => (b.focal_pct || 0) - (a.focal_pct || 0)
      );

      // Optional: collapse into top K + "Other"
      const MAX_GROUPS = 6;
      if (categories.length > MAX_GROUPS) {
        const main = categories.slice(0, MAX_GROUPS - 1);
        const rest = categories.slice(MAX_GROUPS - 1);

        const otherFocal = rest.reduce(
          (sum, c) => sum + (c.focal_pct || 0),
          0
        );
        const otherRef = rest.reduce(
          (sum, c) => sum + (c.ref_pct || 0),
          0
        );

        main.push({
          t_code: "__OTHER__",
          t_name: "Other",
          focal_pct: otherFocal || null,
          ref_pct: otherRef || null,
        });

        categories = main;
      }

      // Label focal + ref from hlook
      const focalMeta = getGeoMeta(year, geosid, levelNum);
      const refMeta = refGeosid ? getGeoMeta(year, refGeosid, refLevelNum) : null;

      const focalLabel = labelWithContext(focalMeta, geosid);
      const refLabel = labelWithContext(refMeta, refGeosid);

      const themeLabel =
        themeMeta?.t_themedescr || t_theme;

      res.set("Cache-Control", "no-cache");
      return res.json({
        supported: true,
        type: "cat",
        t_theme,
        themeLabel,
        t_type,
        level: levelNum,
        year,
        focal: {
          geosid,
          label: focalLabel,
        },
        ref: refGeosid
          ? {
              geosid: refGeosid,
              level: refLevelNum,
              label: refLabel,
            }
          : null,
        categories,
      });
    } catch (err) {
      return handleError(res, err);
    }
  });

  // GET /api/os-plot?level=4&year=2021&t_theme=agec&geosid=5550000.00&ref_geosid=35
  // Returns { categories: [labels], focal: [pct], ref: [pct] }
  app.get("/api/os-plot", async (req, res) => {
    const levelNum = Number(req.query.level);
    const year = Number(req.query.year);
    const t_theme = req.query.t_theme;
    const geosid = req.query.geosid;
    const refGeosid = req.query.ref_geosid || null;

    if (!levelNum || Number.isNaN(levelNum)) {
      return res.status(400).json({ error: "level is required and must be numeric" });
    }
    if (!year || Number.isNaN(year)) {
      return res.status(400).json({ error: "year is required and must be numeric" });
    }
    if (!t_theme) {
      return res.status(400).json({ error: "t_theme is required" });
    }
    if (!geosid) {
      return res.status(400).json({ error: "geosid (focal) is required" });
    }

    // Only handle ord/ordc themes
    const themeMeta = THEMES.find((t) => t.t_theme === t_theme);
    const t_type = themeMeta?.t_type ?? null;
    if (t_type !== "ord" && t_type !== "ordc") {
      return res.json({ categories: [], focal: [], ref: [] });
    }

    const factTableFocal = DATA_TABLE[levelNum];
    const levelStrFocal = LEVEL_CODE[levelNum];
    if (!factTableFocal || !levelStrFocal) {
      return res.status(400).json({
        error: `No data table / level code configured for level ${levelNum}`,
      });
    }

    // Compute percentages from raw DB rows (t_level 0 = denom, 1 = category)
    function computeOrdinalDist(rows) {
      if (!rows || rows.length === 0) return [];
      const cats = rows.filter((r) => r.t_level === 1 || r.t_level === "1");
      const totalRow = rows.find((r) => r.t_level === 0 || r.t_level === "0");
      let denom = totalRow?.val_t != null
        ? Number(totalRow.val_t)
        : cats.reduce((acc, r) => acc + (Number(r.val_t) || 0), 0);
      if (!Number.isFinite(denom) || denom <= 0) denom = null;
      return cats
        .map((r) => ({
          t_code: r.t_code,
          t_name: r.t_name,
          rowid: Number(r.rowid) || 0,
          pct: denom && Number.isFinite(Number(r.val_t))
            ? (Number(r.val_t) * 100.0) / denom
            : null,
        }))
        .sort((a, b) => a.rowid - b.rowid);
    }

    // Derived subtotals (data prep) are sums of categories already listed: skip them.
    const tree = await hasTree();

    // SQL for one geosid; factTable is interpolated from the hardcoded DATA_TABLE enum (safe)
    function buildSql(factTable) {
      return `
        SELECT f.geosid, f.t_code, f.t_level, SUM(f.val_t) AS val_t, d.t_name, d.rowid
        FROM ${factTable} AS f
        JOIN all_descr AS d
          ON f.t_code = d.t_code AND d.level = ? AND d.time = ? AND d.t_theme = ?
        WHERE f.time = ? AND f.level = ? AND f.geosid = ? AND f.loc = 't' AND f.t_level IN (0, 1)${tree ? " AND NOT d.derived" : ""}
        GROUP BY f.geosid, f.t_code, f.t_level, d.t_name, d.rowid
        ORDER BY d.rowid;
      `;
    }

    try {
      // Resolve ref level from HLOOK before launching queries
      let refLevelNum = null, factTableRef = null, levelStrRef = null;
      if (refGeosid) {
        const refMeta = getGeoMeta(year, refGeosid);
        refLevelNum = refMeta?.level ?? levelNum;
        factTableRef = DATA_TABLE[refLevelNum];
        levelStrRef = LEVEL_CODE[refLevelNum];
      }

      // Run focal and ref queries in parallel when both are needed
      const focalPromise = duckAll(buildSql(factTableFocal), [
        levelStrFocal, year, t_theme, year, levelNum, geosid,
      ]);
      const refPromise = refGeosid && factTableRef
        ? duckAll(buildSql(factTableRef), [levelStrRef, year, t_theme, year, refLevelNum, refGeosid])
        : Promise.resolve([]);

      const [rowsF, rowsR] = await Promise.all([focalPromise, refPromise]);

      const focalDist = computeOrdinalDist(rowsF);
      const refDist = computeOrdinalDist(rowsR);
      const refMap = new Map(refDist.map((r) => [r.t_code, r]));

      const merged = focalDist
        .map((f) => {
          const r = refMap.get(f.t_code);
          return { t_code: f.t_code, t_name: f.t_name, rowid: f.rowid, focal_pct: f.pct, ref_pct: r?.pct ?? null };
        })
        .sort((a, b) => a.rowid - b.rowid);

      res.set("Cache-Control", "no-cache");
      res.json({
        categories: merged.map((d) => d.t_name),
        // null = no data for that category (drawn as no bar, "NA" in the
        // tooltip); 0 would be read as a real 0% (review 4.4)
        focal: merged.map((d) => d.focal_pct ?? null),
        ref: merged.map((d) => d.ref_pct ?? null),
      });
    } catch (err) {
      return handleError(res, err);
    }
  });

  // GET /api/nc-ref-value?geosid=35&year=2021&t_code=dnk2&value_mode=raw|percent
  app.get("/api/nc-ref-value", async (req, res) => {
    const geosid = req.query.geosid;
    const year = req.query.year ? Number(req.query.year) : null;
    const t_code = req.query.t_code;
    const value_mode = req.query.value_mode || "raw";

    if (!geosid) {
      return res.status(400).json({ error: "geosid is required" });
    }
    if (!year || Number.isNaN(year)) {
      return res
        .status(400)
        .json({ error: "year is required and must be a number" });
    }
    if (!t_code) {
      return res.status(400).json({ error: "t_code is required" });
    }

    // ---- FIND REF ROW IN HLOOK ----
    // O(1) lookup; exact when the caller passes the unit's level.
    const geosidStr = String(geosid).trim();
    const hrow = getGeoMeta(year, geosidStr, levelParam(req.query.level));

    if (!hrow) {
      console.warn("[nc-ref-value] No HLOOK row for", { geosid, year });
      return res
        .status(404)
        .json({ error: "No metadata for ref geosid/year" });
    }

    const levelNum = Number(hrow.level);
    if (!levelNum) {
      return res
        .status(400)
        .json({ error: `HLOOK has no numeric level for ref geosid` });
    }

    // You already have this mapping somewhere for map-data/themes/codes.
    // If not, define it at top-level:
    // const DATA_TABLE = { 1: "ct", 2: "csd", 3: "cd", 4: "cma", 5: "pr" };
    const factTable = DATA_TABLE[levelNum];
    if (!factTable) {
      return res
        .status(400)
        .json({ error: `No data table configured for ref level ${levelNum}` });
    }

    log("[nc-ref-value] geosid:", geosid, "year:", year, "t_code:", t_code, "value_mode:", value_mode, "ref level:", levelNum, "factTable:", factTable);

    // ---- STEP 1: look up t_level and t_denom (same logic as /api/map-data) ----
    const metaSql = `
      SELECT t_level, t_denom
      FROM ${factTable}
      WHERE t_code = ?
        AND time   = ?
        AND level  = ?
      LIMIT 1
    `;

    try {
      const metaRows = await duckAll(metaSql, [t_code, year, levelNum]);

      const meta = metaRows[0] || {};
      const t_level = meta.t_level ?? null;
      const denomCode = meta.t_denom ?? null;

      const wantPercent = value_mode === "percent" && percentDenom(t_level, denomCode) != null;

      log("[nc-ref-value] meta: t_level =", t_level, "t_denom =", denomCode, "will compute percent?", wantPercent);

      let sql;
      let params;

      if (wantPercent) {
        // percent = numerator / denominator * 100 for this single geosid
        sql = `
          SELECT
            num.val_t   AS raw_value,
            denom.val_t AS denom_value,
            CASE
              WHEN denom.val_t IS NULL OR denom.val_t = 0 THEN NULL
              ELSE (num.val_t * 100.0) / denom.val_t
            END AS value
          FROM ${factTable} AS num
          LEFT JOIN ${factTable} AS denom
            ON num.geosid = denom.geosid
           AND num.time   = denom.time
           AND num.level  = denom.level
           AND denom.t_code = ?
           AND denom.loc = 't'
          WHERE num.time   = ?
            AND num.level  = ?
            AND num.t_code = ?
            AND num.geosid = ?
            AND num.loc    = 't'
          LIMIT 1
        `;
        params = [denomCode, year, levelNum, t_code, geosid];
      } else {
        // raw value for this ref geosid
        sql = `
          SELECT
            val_t AS value
          FROM ${factTable}
          WHERE time   = ?
            AND level  = ?
            AND t_code = ?
            AND geosid = ?
            AND loc    = 't'
          LIMIT 1
        `;
        params = [year, levelNum, t_code, geosid];
      }

      const rows = await duckAll(sql, params);

      if (!rows || rows.length === 0) {
        console.warn("[nc-ref-value] No row in fact table for", {
          geosid,
          year,
          t_code,
          levelNum,
        });
        return res.status(404).json({ error: "No data for ref geosid" });
      }

      const row = rows[0];
      // A percent request never falls back to the count: without a usable
      // denominator the value is null (the caller shows no reference line).
      const payload = {
        value: row.value ?? null,
        raw_value: row.raw_value ?? null,
        denom_value: row.denom_value ?? null,
      };

      log("[nc-ref-value] result payload:", payload);
      res.set("Cache-Control", "no-cache");
      res.json(payload);
    } catch (err) {
      handleError(res, err);
    }
  });

  // GET /api/series?focal_geosid=5550000.00&ref_geosid=35&year=2021&t_code=dnk2&value_mode=raw|percent
  app.get("/api/series", (req, res) => {
    const focalGeosid = req.query.focal_geosid;
    const refGeosid = req.query.ref_geosid || null;
    const year = req.query.year ? Number(req.query.year) : null; // used to anchor hlook lookup
    const t_code = req.query.t_code;
    const value_mode = req.query.value_mode || "raw";

    if (!focalGeosid) {
      return res.status(400).json({ error: "focal_geosid is required" });
    }
    if (!year || Number.isNaN(year)) {
      return res
        .status(400)
        .json({ error: "year is required and must be a number" });
    }
    if (!t_code) {
      return res.status(400).json({ error: "t_code is required" });
    }

    const normG = (g) => String(g).trim();

    // The unit in the anchor year only: in another year the same code can be
    // another place, so there is no nearest-year fallback. focal_level /
    // ref_level, when sent, make the lookup exact.
    function findHlookRow(geosid, level) {
      return getGeoMeta(year, normG(geosid), level);
    }

    function labelFromHlookRow(row) {
      return row ? labelWithContext(row) : null;
    }

    const focalH = findHlookRow(focalGeosid, levelParam(req.query.focal_level));
    if (!focalH) {
      console.warn("[series] no HLOOK row for focal", { focalGeosid, year });
      return res.status(404).json({ error: "No metadata for focal geosid" });
    }
    const focalLevel = Number(focalH.level);
    const focalTable = DATA_TABLE[focalLevel];
    if (!focalLevel || !focalTable) {
      return res
        .status(400)
        .json({ error: `No data table configured for focal level ${focalLevel}` });
    }
    const focalLabel = labelFromHlookRow(focalH);

    let refH = null;
    let refLevel = null;
    let refTable = null;
    let refLabel = null;

    if (refGeosid) {
      refH = findHlookRow(refGeosid, levelParam(req.query.ref_level));
      if (!refH) {
        console.warn("[series] no HLOOK row for ref", { refGeosid, year });
      } else {
        refLevel = Number(refH.level);
        refTable = DATA_TABLE[refLevel];
        if (!refTable) {
          console.warn("[series] no fact table for ref level", refLevel);
        } else {
          refLabel = labelFromHlookRow(refH);
        }
      }
    }

    log("[series] params:", { focalGeosid, refGeosid, year, t_code, value_mode, focalLevel, focalTable, refLevel, refTable });

    // Helper: fetch full time series for one (geosid, table). Through the
    // lineage concordance the series follows the PLACE: each census year is
    // read from that year's member geosid (pre-1981 codes are reused), and
    // years outside the lineage are not returned. Without a lineage row the
    // same-code series is used, trimmed to its era (see eraYears).
    //
    // Percent mode reads t_level/t_denom from each year's own row (a code's
    // t_level differs across years), joining each year to its own
    // denominator. If any year can be a percent the series is a percent
    // series, and a year without a usable denominator is left out rather
    // than plotted as a count on a percent axis. If none can (density,
    // medians), the series is the raw values, as in raw mode.
    async function fetchSeriesFor(geosid, levelNum, table) {
      const lin = lineageFor(geosid, year, levelNum);
      const memberOf = lin ? new Map(lin.members.map((m) => [m.time, m.geosid])) : null;
      const memberIds = lin ? [...new Set(lin.members.map((m) => m.geosid))] : [String(geosid)];
      const ph = memberIds.map(() => "?").join(",");
      let rows = await duckAll(`
        SELECT time, geosid, val_t AS raw_value, t_level, t_denom
        FROM ${table}
        WHERE geosid IN (${ph})
          AND t_code = ?
          AND level  = ?
          AND loc    = 't'
        ORDER BY time
      `, [...memberIds, t_code, levelNum]);
      if (memberOf) rows = rows.filter((r) => memberOf.get(Number(r.time)) === String(r.geosid ?? geosid));

      const wantPercent = value_mode === "percent" && rows.some((r) => percentDenom(r.t_level, r.t_denom) != null);
      if (wantPercent) {
        // Denominators by code, passed as parameters (fact files are routed
        // by the t_codes a query names), then joined per row.
        const codes = [...new Set(rows.map((r) => percentDenom(r.t_level, r.t_denom)).filter(Boolean))];
        const denoms = await duckAll(`
          SELECT time, geosid, t_code, val_t
          FROM ${table}
          WHERE geosid IN (${ph})
            AND t_code IN (${codes.map(() => "?").join(",")})
            AND level  = ?
            AND loc    = 't'
        `, [...memberIds, ...codes, levelNum]);
        const dv = new Map();
        for (const d of denoms) {
          const k = `${d.time}|${d.geosid}|${d.t_code}`;
          if (!dv.has(k)) dv.set(k, d.val_t);
        }
        for (const r of rows) r.denom_value = dv.get(`${r.time}|${r.geosid}|${percentDenom(r.t_level, r.t_denom)}`) ?? null;
      }
      log("[series] for", geosid, { value_mode, wantPercent, rows: rows.length });

      // Years whose value is a derived subtotal (sum of published parts).
      const derivedYears = new Set();
      if (await hasTree()) {
        const dr = await duckAll(
          "SELECT DISTINCT time FROM all_descr WHERE level = ? AND t_code = ? AND derived",
          [LEVEL_CODE[levelNum], t_code]);
        for (const r of dr) derivedYears.add(Number(r.time));
      }

      // Filter to finite points and dedupe by time (the source tables can carry
      // more than one row per (geosid, time, t_code); duplicates previously
      // leaked into the chart as repeated points).
      const seen = new Set();
      const series = [];
      for (const r of rows) {
        const time = Number(r.time);
        let value = r.raw_value != null ? Number(r.raw_value) : null;
        if (wantPercent) {
          const d = Number(r.denom_value);
          value = percentDenom(r.t_level, r.t_denom) != null && value != null && Number.isFinite(d) && d !== 0
            ? (value * 100) / d : null;
        }
        if (!Number.isFinite(time) || value == null || !Number.isFinite(value)) continue;
        if (seen.has(time)) continue;
        seen.add(time);
        series.push(derivedYears.has(time) ? { time, value, derived: true } : { time, value });
      }
      return series;
    }

    // Fetch focal and ref series in parallel (previously strictly sequential)
    const focalPromise = fetchSeriesFor(focalGeosid, focalLevel, focalTable);
    const refPromise =
      refGeosid && refTable
        ? fetchSeriesFor(refGeosid, refLevel, refTable).catch((err) => {
            // Return focal series with no ref rather than a hard failure
            console.error("[series] ref fetch failed:", err);
            return null;
          })
        : Promise.resolve(null);

    // A series must not cross into years where the code named another place
    // (pre-1981 code reuse): keep only the era of the anchor year.
    const inEra = (geosid, level, series) => {
      if (lineageFor(geosid, year, level)) return series;          // already lineage-resolved
      const era = new Set(eraYears(geosid, year, level));
      return era.size ? series.filter((p) => era.has(p.time)) : series;
    };
    Promise.all([focalPromise, refPromise])
      .then(([focalSeries, refSeries]) => {
        focalSeries = inEra(focalGeosid, focalLevel, focalSeries);
        if (refSeries) refSeries = inEra(refGeosid, refLevel, refSeries);
        res.set("Cache-Control", "no-cache");
        res.json({
          focal: {
            geosid: focalGeosid,
            level: focalLevel,
            label: focalLabel,
            series: focalSeries,
          },
          ref:
            refSeries != null
              ? {
                  geosid: refGeosid,
                  level: refLevel,
                  label: refLabel,
                  series: refSeries,
                }
              : null,
        });
      })
      .catch((err) => handleError(res, err));
  });

  // ── Dispatch ───────────────────────────────────────────────────────────────
  // Resolves when the handler calls res.json()/res.end(); several handlers
  // (series, topology) answer from a promise chain they don't return.
  function handle(pathname, query = {}) {
    const handler = ROUTES.get(pathname);
    if (!handler) return Promise.resolve({ status: 404, body: { error: `no route ${pathname}` } });
    return new Promise((resolve) => {
      const res = {
        statusCode: 200,
        status(n) { this.statusCode = n; return this; },
        set() { return this; },
        json(body) { resolve({ status: this.statusCode, body }); return this; },
        end() { resolve({ status: this.statusCode, body: null }); return this; },
      };
      Promise.resolve()
        .then(() => handler({ query }, res))
        .catch((err) => handleError(res, err));
    });
  }

  await loadLineage();
  log("startup:lineage");
  return { handle };
}
