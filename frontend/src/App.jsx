// src/App.jsx
//
// Main application shell for the Canadian Census Observatory.
//
// Selection cascade (each step depends on the prior):
//   geo selected → level resolved → themes available → year selected
//     → codes available → map rendered + plots rendered
//
// State lives in a single useReducer (see `reducer` below).
// API calls are in individual useEffect hooks, each dependent on the
// subset of state they need.
import React, { useCallback, useEffect, useEffectEvent, useMemo, useReducer, useRef, useState } from "react";
import * as topojson from "topojson-client";
import {
  AppShell, Group, Stack, Title, Text, TextInput,
  Switch, ScrollArea, Divider, ActionIcon, Button, UnstyledButton,
  Select, SegmentedControl, VisuallyHidden,
  useMantineColorScheme,
} from "@mantine/core";
import {
  IconSun, IconMoon,
  IconInfoCircle,
  IconLock,
} from "@tabler/icons-react";
import { APP_VERSION, APP_LAST_UPDATED, DATA_LAST_UPDATED, geoDisplayName, geoOptionLabel, seriesColors, COLOR_BRAND, COLOR_BRAND_DARK } from "./config";
import { faCircleChevronLeft, faCalendar } from "@fortawesome/free-solid-svg-icons";
import FaIcon from "./FaIcon";
import ChoroplethMap from "./ChoroplethMap";
import HelpOverlay from "./HelpOverlay";

// The static pages are just iframes — no need to ship them in the main chunk.
const Documentation = React.lazy(() => import("./pages/Documentation"));
const About = React.lazy(() => import("./pages/About"));
import CatPlot from "./CatPlot.jsx";
import OrdPlot from "./OrdPlot.jsx";
import NCPlot from "./NCPlot.jsx";
import LongitudinalPlot from "./LongitudinalPlot";
import VariableTree from "./VariableTree";
import PlotsTray, { RAIL_DEFAULT_WIDTH, RAIL_MIN_WIDTH, RAIL_MAX_WIDTH } from "./PlotsTray";
import BivariatePlot from "./BivariatePlot";
import { buildBivariate } from "./bivariate";
import PlotErrorBoundary from "./PlotErrorBoundary";
import UnitCard from "./UnitCard";
import YearCoverage, { AXIS_Y as COVERAGE_AXIS_Y } from "./YearCoverage";
import { API_BASE, apiFetch } from "./data/edition";


// Does search-list entry `g` stand for the unit coded `geosid` in census
// `year`? An era entry (no geouid) carries the code the unit had throughout
// its span. A lineage entry (csd/cd, carries geouid) is filed under its
// last-year member's code, which before 1981 is usually a different place in
// the lineage's earlier censuses (1941's 3508 is Durham, but 3508 is also the
// Leeds lineage's 1981 code), so it stands for that code only in its last year.
function entryIsUnit(g, geosid, year) {
  if (String(g.geosid) !== String(geosid)) return false;
  const y = Number(year);
  if (g.geouid) return y === Number(g.year_max);
  return g.year_min == null || (y >= Number(g.year_min) && y <= Number(g.year_max));
}

// Map data arrives in two parts: geometryPayload ({ fc, level, year }, cached
// per level/year) and valuesPayload ({ rows, t_level, t_denom, ... }, small,
// refetched per variable).  displayValues joins them client-side.

const initialState = {
  geosid: "3506008",  // Ottawa (C) - CSD
  level: 2,
  year: 2021,

  theme: "dnk2",
  themeLabel: "Population Density",
  themeType: "nc",

  t_code: "dnk2",
  codeLabel: "Population Density (sq. km)",
  codeLevel: -1,

  valueMode: "percent",
  useLogScale: false,

  refGeosid: null,
  refLabel: "",
  // "Add a second geography": off hides the second geography and remembers
  // it, like secondOn; picking one (search or Shift+click) turns it on.
  refOn: false,

  // Bivariate map: the second variable (docs/BIVARIATE-MAP.md). The code is
  // the user's pick and outlives a year or level that lacks it, like
  // intendedCode; the map falls back to the first variable alone there.
  secondOn: false,
  theme2: null,
  code2: null,
  code2Label: "",
};

// ── URL state ────────────────────────────────────────────────────────────────
// The view lives in the query string, so it can be bookmarked, shared and
// walked with Back/Forward:
//   y year · l level · g geography · r comparison · t theme · v variable
//   m value mode (raw|percent) · page (docs|about; absent = map)
//   card (focal|ref: the unit view is open for that geography)
//   t2, v2 second theme and variable (bivariate map; absent = off)
// A geosid names a unit only within its year, so g and r are always read
// together with y. A URL with no parameters keeps the defaults above; one
// with parameters means exactly what it says (no r = no comparison).
function viewFromUrl(search) {
  const q = new URLSearchParams(search);
  const page = ["docs", "about"].includes(q.get("page")) ? q.get("page") : "map";
  const card = ["focal", "ref"].includes(q.get("card")) ? q.get("card") : null;
  if (![...q.keys()].length) return { page, card };
  const num = (k) => { const n = Number(q.get(k)); return q.get(k) && Number.isFinite(n) ? n : null; };
  const view = { page, card, geosid: q.get("g") || null, refGeosid: q.get("r") || null };
  if (num("y")) view.year = num("y");
  if (num("l") >= 1 && num("l") <= 5) view.level = num("l");
  if (q.get("t")) view.theme = q.get("t");
  if (q.get("v")) view.t_code = q.get("v");
  if (["raw", "percent"].includes(q.get("m"))) view.valueMode = q.get("m");
  view.theme2 = q.get("t2") || null;
  view.code2 = q.get("v2") || null;
  return view;
}

function viewToSearch(state, page, card = null) {
  const q = new URLSearchParams();
  if (state.year) q.set("y", state.year);
  if (state.level) q.set("l", state.level);
  if (state.geosid) q.set("g", state.geosid);
  if (state.refOn && state.refGeosid) q.set("r", state.refGeosid);
  if (state.theme) q.set("t", state.theme);
  const code = state.intendedCode || state.t_code;   // the user's pick, not a fallback
  if (code) q.set("v", code);
  if (state.valueMode) q.set("m", state.valueMode);
  if (state.secondOn && state.theme2) q.set("t2", state.theme2);
  if (state.secondOn && state.code2) q.set("v2", state.code2);
  if (page && page !== "map") q.set("page", page);
  if (card) q.set("card", card);
  const s = q.toString();
  return s ? `?${s}` : "";
}

// State with a parsed view applied. A theme or variable from the URL arrives
// without its labels; the theme and code lists fill them in when they load,
// and the variable is the intended one, so a year without it shows a
// fallback and restores it where it exists (same rule as a user pick).
function withView(state, view) {
  const next = { ...state };
  for (const k of ["year", "level", "geosid", "refGeosid", "valueMode"]) if (k in view) next[k] = view[k];
  if (view.theme && view.theme !== state.theme) Object.assign(next, { theme: view.theme, themeLabel: "", themeType: null });
  if (view.t_code) {
    if (view.t_code !== state.t_code) Object.assign(next, { t_code: view.t_code, codeLabel: "", codeLevel: null });
    Object.assign(next, { intendedCode: view.t_code, intendedLabel: "" });
  }
  if ("refGeosid" in view && view.refGeosid !== state.refGeosid) next.refLabel = "";
  if ("refGeosid" in view) next.refOn = Boolean(view.refGeosid);
  next.theme2 = view.theme2 ?? null;
  next.code2 = view.code2 ?? null;
  next.secondOn = Boolean(next.theme2 || next.code2);
  if (next.code2 !== state.code2) next.code2Label = "";
  return next;
}

const INITIAL_VIEW = typeof window === "undefined" ? { page: "map" } : viewFromUrl(window.location.search);
const INITIAL_STATE = withView(initialState, INITIAL_VIEW);
const INITIAL_FROM_URL = Boolean(INITIAL_VIEW.geosid || INITIAL_VIEW.refGeosid);

const LEVEL_LABEL = {
  1: "ct",
  2: "csd",
  3: "cd",
  4: "cma",
  5: "pr",
};
// Plain-English plural for the caption shown while no geography is selected.
const LEVEL_NAME = {
  1: "census tracts",
  2: "census subdivisions",
  3: "census divisions",
  4: "metropolitan areas",
  5: "provinces and territories",
};

// Census tracts are the one level whose popups name a metro area rather than a
// province: a tract's name IS its numeric id, so "5550004.01, Ontario" locates
// it only to within a thousand kilometres, while "5550004.01, London" places
// it. Every other level keeps the province.
const CT_LEVEL = 1;
// Levels whose boundaries load by area (CT per CMA, CSD and CD per province),
// and their TopoJSON object names.
const SPLIT_LEVELS = new Set([1, 2, 3]);
const SPLIT_OBJECT = { 1: "ct", 2: "csd", 3: "cd" };



function reducer(state, action) {
  switch (action.type) {
    case "setPlace":
      return { ...state, geosid: action.geosid };
    // The only way the year changes (see changeYear in App): the year and
    // both selections move together, each selection already resolved to its
    // lineage member in the new year (or cleared), so no render ever pairs a
    // code with a year in which it names another place.
    case "changeYear":
      return { ...state, year: action.year, geosid: action.geosid, refGeosid: action.refGeosid, refLabel: action.refLabel ?? "" };
    case "setLevel":
      return { ...state, level: action.level };
    // Back/Forward: the whole view from the URL in one step.
    case "hydrate":
      return withView(state, action.view);
    // Labels for a theme that arrived by URL (setTheme would reset the code).
    case "setThemeMeta":
      return { ...state, themeLabel: action.themeLabel, themeType: action.themeType ?? null };
    case "setTheme":
          return {
            ...state,
            theme: action.theme,
            themeLabel: action.themeLabel ?? state.themeLabel,
            themeType: action.themeType ?? null,
            // Reset the code selection entirely — including codeLevel, which
            // otherwise leaks the previous variable's -1 into
            // isNonCountVariable and churns valueMode (and with it, fetches).
            t_code: null,
            codeLabel: "",
            codeLevel: null,
            intendedCode: null,
            intendedLabel: "",
    };
    case "setCode":
      // `intended` marks an explicit pick in the Variable list. The intent
      // outlives years/levels that lack the variable: the codes effect shows
      // a fallback there and restores the intended code when it exists again.
      return {
        ...state,
        t_code: action.t_code,
        codeLabel: action.codeLabel ?? state.codeLabel,
        codeLevel: action.codeLevel ?? null,
        ...(action.intended ? { intendedCode: action.t_code, intendedLabel: action.codeLabel ?? "" } : {}),
      };
    case "setSecondOn":
      return { ...state, secondOn: action.on };
    case "setTheme2":
      return { ...state, theme2: action.theme, code2: null, code2Label: "" };
    case "setCode2":
      return { ...state, code2: action.code, code2Label: action.label ?? "" };
    case "setValueMode":
      return {
        ...state,
        valueMode: action.valueMode,   // "raw" or "percent"
      };
    case "setLogScale":
      return {
        ...state,
        useLogScale: action.useLogScale,
      };
    // `on` marks a user's pick, which shows the second geography; label
    // bookkeeping re-dispatches without it and leaves refOn alone.
    case "setRefPlace":
      return {
        ...state,
        refGeosid: action.geosid,
        refLabel: action.label ?? "",
        refOn: action.on ?? state.refOn,
      };
    case "setRefOn":
      return { ...state, refOn: action.on };

    default:
      return state;
  }
}

function ResizeHandle({ side, currentWidth, onResize, onCollapse, minWidth = 180, maxWidth = 560 }) {
  const [hovered, setHovered] = useState(false);

  function handleMouseDown(e) {
    const startX = e.clientX;
    const startW = currentWidth;
    let moved = false;

    function onMove(ev) {
      const delta = side === "right" ? ev.clientX - startX : startX - ev.clientX;
      if (Math.abs(delta) > 3) moved = true;
      onResize(Math.max(minWidth, Math.min(maxWidth, startW + delta)));
    }
    function onUp() {
      if (!moved) onCollapse();
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    }
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    e.preventDefault();
  }

  return (
    <div
      onMouseDown={handleMouseDown}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      title="Drag to resize · Click to collapse"
      style={{
        position: "absolute",
        [side === "right" ? "right" : "left"]: 0,
        top: 0, bottom: 0,
        width: 6,
        cursor: "col-resize",
        zIndex: 200,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <div style={{
        width: 3,
        height: 28,
        borderRadius: 2,
        background: hovered ? "var(--mantine-color-blue-6)" : "var(--mantine-color-gray-6)",
        opacity: hovered ? 1 : 0.75,
        transition: "background 0.15s, opacity 0.15s",
        pointerEvents: "none",
      }} />
    </div>
  );
}

const TOPO_OBJECT_BY_LEVEL = { 1: "ct", 2: "csd", 3: "cd", 4: "cma", 5: "pr" };
function expandTopologyLevel(topo, level) {
  const objName = TOPO_OBJECT_BY_LEVEL[level];
  if (!topo || !objName || !topo.objects || !topo.objects[objName]) return null;
  return topojson.feature(topo, topo.objects[objName]);
}

export default function App() {
  const [state, dispatch] = useReducer(reducer, INITIAL_STATE);
  // Live mirror of `state` for async effects: a fetch that resolves after a
  // later dispatch must decide against the CURRENT selection, not the render
  // snapshot it was started from (the codes fetch below is the case that bit:
  // it kept the variable in its stale closure and never dispatched it back).
  const stateRef = useRef(state);
  stateRef.current = state;

  // Treat as non-count if:
  //  - the theme itself is nc, OR
  //  - the selected code has t_level == -1, OR
  //  - it is a theme's total (t_level 0), offered only by total-only themes
  //    (Population, the dwelling counts): a count, but not a share of anything
  const isNonCountVariable =
    state.themeType === "nc" || state.codeLevel === -1 || state.codeLevel === 0;

  const effectiveValueMode = isNonCountVariable ? "raw" : state.valueMode;
  // A new selection resets a plot that failed to draw (PlotErrorBoundary).
  const plotResetKey = `${state.geosid}|${state.refOn && state.refGeosid}|${state.year}|${state.level}|${state.t_code}|${effectiveValueMode}`;

  const logForNc = isNonCountVariable && state.useLogScale;

  // For /api/geos
  const [geoSearch, setGeoSearch] = useState("");
  const [geoOptions, setGeoOptions] = useState([]);
  const [geoStatus, setGeoStatus] = useState("No search yet.");
  
  // For reference geography — free-text search (mirrors focal geo search)
  const [refSearch, setRefSearch] = useState("");
  const [refGeoOptions, setRefGeoOptions] = useState([]);
  const [refGeoStatus, setRefGeoStatus] = useState("Type to search…");

  // Label for the currently selected ref geo (kept so the sentinel item can
  // show it while refGeoOptions is empty between searches).
  const [selectedRefLabel, setSelectedRefLabel] = useState("");

  // GeoJSON Feature for the selected reference geography, fetched individually
  // so it can be displayed at any level regardless of the current map layer.
  const [refPolygon, setRefPolygon] = useState(null);

  // For plot_cat
  const [csPayload, setCsPayload] = useState(null);

  // For longitudinal plot
  const [seriesPayload, setSeriesPayload] = useState(null);

  // Layout state
  const [searchColOpen, setSearchColOpen] = useState(true);
  const [searchColWidth, setSearchColWidth] = useState(340);
  const [activePage, setActivePage] = useState(INITIAL_VIEW.page);
  // Unit view (UnitCard): open for the focal or the comparison geography.
  const [cardFor, setCardFor] = useState(INITIAL_VIEW.card);
  const [showHelpOverlay, setShowHelpOverlay] = useState(false);

  const { colorScheme, toggleColorScheme } = useMantineColorScheme();
  const [showBasemap, setShowBasemap] = useState(true);

  // Each time a zoom button is clicked, its counter increments and ChoroplethMap
  // runs fitBounds for that geography.  Using a counter (not a boolean) means
  // clicking the button twice in a row while the map is unchanged still fires.
  const [focalZoomSeq, setFocalZoomSeq] = useState(0);
  const [refZoomSeq,   setRefZoomSeq]   = useState(0);

  // Tracks which theme has already had its best-code auto-selected, so we
  // only fire once per theme switch rather than on every payload refresh.
  const autoSelectThemeRef = useRef(null);

  // Ref to the plots tray DOM node — used only to anchor the help overlay.
  const plotsTrayRef = useRef(null);
  const [plotsOpen, setPlotsOpen] = useState(true);
  const [plotsWidth, setPlotsWidth] = useState(RAIL_DEFAULT_WIDTH);
  const [yearCoverageOpen, setYearCoverageOpen] = useState(false);
  // The flyout is anchored to its own button rather than to the top of the map,
  // so it does not sit on top of the legend. Measured on open; the map wrapper
  // is the offset parent.
  const yearBtnRef = useRef(null);
  const [coverageTop, setCoverageTop] = useState(120);
  // The strip is an absolutely-positioned SVG, so it needs a pixel width.
  // Track the viewport rather than guessing; the flyout spans the map area.
  const [viewportWidth, setViewportWidth] = useState(() => (typeof window === "undefined" ? 1440 : window.innerWidth));
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Refs to major interface elements, used only to anchor the help overlay's
  // coach marks (getBoundingClientRect() at overlay-open/step time).
  const helpGeoSearchRef     = useRef(null);
  const helpRefGeoRef        = useRef(null);
  const helpVariableRef      = useRef(null);
  const helpDisplayOptsRef   = useRef(null);
  const helpMapRef           = useRef(null);
  const helpLegendRef        = useRef(null);
  const helpSecondRef        = useRef(null);
  const helpBivariateRef     = useRef(null);

  // The help overlay only makes sense on the map page — close it if the
  // user navigates away while it's open.
  useEffect(() => {
    if (activePage !== "map" && showHelpOverlay) setShowHelpOverlay(false);
  }, [activePage, showHelpOverlay]);

  // Label for the currently selected geo (kept so Select can display it when geosid
  // is set externally, e.g. by clicking a polygon, before new search results load).
  // (a geography from the URL is named once its search entry is looked up)
  const [selectedGeoLabel, setSelectedGeoLabel] = useState(INITIAL_FROM_URL ? (INITIAL_STATE.geosid ?? "") : "Ottawa (C) - CSD (2001-2021)");

  // Index of the option that represents `geosid` in a search-result list.
  // Several options can share a geosid (one per name era, pre-1981 codes are
  // reused), so prefer the one that stands for this unit in the current year
  // (entryIsUnit); fall back to the first with that geosid. -1 when none.
  const optionIndexFor = (opts, geosid, year) => {
    if (!geosid) return -1;
    // A lineage entry is filed under its last year's code, so in its other
    // years the selected code is not its geosid (Gloucester 1951 is 3504002,
    // its entry 3506006): find it by the unit's geouid, once its lineage
    // lookup has landed (geouidFor). Without this the sentinel item repeated
    // the entry's label.
    const geouid = geouidFor[`${geosid}|${year}`];
    if (geouid) {
      const i = opts.findIndex((g) => g.geouid && String(g.geouid) === String(geouid));
      if (i >= 0) return i;
    }
    const same = opts.map((g, i) => ({ g, i })).filter(({ g }) => String(g.geosid) === String(geosid));
    if (!same.length) return -1;
    const hit = same.find(({ g }) => entryIsUnit(g, geosid, year));
    if (hit) return hit.i;
    // The same code in another era is a different place: never show that
    // entry as the selection (the sentinel item shows the real label instead).
    return same.some(({ g }) => g.year_min != null) ? -1 : same[0].i;
  };

  // Effective reference geography — the user's explicit choice, while the
  // "Add a second geography" toggle is on.
  const effectiveRefGeosid = (state.refOn && state.refGeosid) || null;
  const effectiveRefLabel  = effectiveRefGeosid ? state.refLabel || "" : "";
  // The focal label the plots may show: gated on the geosid so a cleared
  // geography never survives as a name (selectedGeoLabel is kept for the
  // Select's own sentinel item and is not reliable on its own).
  const effectiveFocalLabel = state.geosid ? selectedGeoLabel : "";

  // Clearing a geography has to clear everything that names it: the reducer
  // field, the label the Select and plots display, and the search text.
  // Both Selects' clear buttons and the map's shift+click toggle use these.
  const clearPlace = () => {
    dispatch({ type: "setPlace", geosid: null });
    setSelectedGeoLabel("");
    setGeoSearch("");
  };
  const clearRef = () => {
    dispatch({ type: "setRefPlace", geosid: null, label: "" });
    setSelectedRefLabel("");
    setRefSearch("");
  };

  // Apply a search-list entry as the focal or comparison geography.
  // Entries come in two kinds: a lineage entry (csd/cd, carries `geouid`,
  // spans every census the place exists in, geosid = its last-year member)
  // and an era entry (one code, the years in which it named this place).
  // For a lineage entry in a year inside its span the current year's member
  // is looked up; otherwise, for the focal geography, the year moves to the
  // entry's last year so the map shows the place that was picked.
  // Latest pick per box: a lineage lookup that resolves after a newer pick
  // in the same box is dropped (review 5.3).
  const pickSeq = useRef({ focal: 0, ref: 0 });
  const selectSearchEntry = (found, which) => {
    const seq = ++pickSeq.current[which];
    const current = () => pickSeq.current[which] === seq;
    const label = geoOptionLabel(found.label, found.geosid);
    const y = Number(stateRef.current.year);
    const inSpan = found.year_max == null || (y >= Number(found.year_min) && y <= Number(found.year_max));
    const apply = (geosid) => {
      if (which === "focal") {
        dispatch({ type: "setPlace", geosid });
        setSelectedGeoLabel(label);
        setGeoSearch(label);
      } else {
        dispatch({ type: "setRefPlace", geosid, label, on: true });
        setSelectedRefLabel(label);
        setRefSearch(label);
      }
    };
    setYearNotice("");
    if (found.geouid && inSpan && y !== Number(found.year_max)) {
      getLineage(found.geosid, found.year_max).then((l) => {
        if (!current()) return;
        const m = l?.members?.find((x) => Number(x.time) === y);
        apply(m ? m.geosid : found.geosid);
      });
      return;
    }
    if (which === "focal" && found.year_max != null && !inSpan) {
      // Prefer the latest year in the span that carries the current variable,
      // so the variable survives the jump (New Toronto 1931-1961: density has
      // no 1961 CSD polygons, so land on 1951, not 1961 and a reset variable).
      // The jump goes through changeYear with the focal unit already
      // resolved, so the comparison follows its own lineage to that year.
      const lo = Number(found.year_min), hi = Number(found.year_max);
      const withVar = codeYears.available.map(Number).filter((t) => t >= lo && t <= hi);
      const target = withVar.length ? Math.max(...withVar) : hi;
      const jump = (geosid) => changeYear(target, { focal: { geosid: String(geosid), label } });
      if (found.geouid && target !== hi) {
        getLineage(found.geosid, hi).then((l) => {
          if (!current()) return;
          const m = l?.members?.find((x) => Number(x.time) === target);
          jump(m ? m.geosid : found.geosid);
        });
      } else {
        jump(found.geosid);
      }
      return;
    }
    apply(found.geosid);
  };



  // Debounced geography search — fires 300 ms after the user stops typing
useEffect(() => {
  let cancelled = false;

  // If the user hasn't typed anything yet, clear list + show hint
  if (geoSearch.trim() === "") {
    setGeoOptions([]);
    setGeoStatus("Type at least 1 character to search.");
    return () => {
      cancelled = true;
    };
  }

  const timeoutId = setTimeout(async () => {
    setGeoStatus("Loading...");
    try {
      const url = new URL(`${API_BASE}/api/geos`);
      url.searchParams.set("q", geoSearch.trim());

      const res = await apiFetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const geos = await res.json();
      if (cancelled) return;

      setGeoOptions(geos);
      setGeoStatus(
        geos.length === 0
          ? "No matches."
          : `Showing ${geos.length} matches.`
      );
    } catch (err) {
      console.error(err);
      if (!cancelled) {
        setGeoStatus(`Error loading geos: ${err.message}`);
      }
    }
  }, 300); // 300ms debounce

  return () => {
    cancelled = true;
    clearTimeout(timeoutId);
  };
}, [geoSearch]);

// Debounced reference geography search — identical pattern to focal geo search
useEffect(() => {
  let cancelled = false;

  if (refSearch.trim() === "") {
    setRefGeoOptions([]);
    setRefGeoStatus("Type to search…");
    return () => { cancelled = true; };
  }

  const timeoutId = setTimeout(async () => {
    setRefGeoStatus("Loading...");
    try {
      const url = new URL(`${API_BASE}/api/geos`);
      url.searchParams.set("q", refSearch.trim());
      const res = await apiFetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const geos = await res.json();
      if (cancelled) return;
      setRefGeoOptions(geos);
      setRefGeoStatus(geos.length === 0 ? "No matches." : `Showing ${geos.length} matches.`);
    } catch (err) {
      console.error(err);
      if (!cancelled) setRefGeoStatus(`Error loading geos: ${err.message}`);
    }
  }, 300);

  return () => {
    cancelled = true;
    clearTimeout(timeoutId);
  };
}, [refSearch]);

// --- Fetch the reference geography polygon whenever the selection or year changes ---
useEffect(() => {
  const geosid = effectiveRefGeosid;
  if (!geosid || !state.year) {
    setRefPolygon(null);
    return;
  }
  let cancelled = false;
  apiFetch(`${API_BASE}/api/geo-polygon?geosid=${encodeURIComponent(geosid)}&year=${state.year}`)
    .then(r => r.ok ? r.json() : null)
    .then(data => { if (!cancelled) setRefPolygon(data ?? null); })
    .catch(() => { if (!cancelled) setRefPolygon(null); });
  return () => { cancelled = true; };
}, [effectiveRefGeosid, state.year]);

// --- Fetch level metadata when place or year changes ---
// levelFor records which geosid state.level was resolved for, so downstream
// fetch effects can skip the window where a new geography is selected but the
// level in state still belongs to the previous one (previously this fired
// wrong-level plot/map requests that were immediately superseded).
const [levelFor, setLevelFor] = useState(INITIAL_STATE.geosid);

useEffect(() => {
  if (!state.geosid || !state.year) return;
  const controller = new AbortController();

  async function fetchLevel() {
    try {
      const url = new URL(`${API_BASE}/api/level`);
      url.searchParams.set("geosid", state.geosid);
      url.searchParams.set("year", String(state.year));

      const res = await apiFetch(url, { signal: controller.signal });
      if (!res.ok) {
        console.error("Level fetch failed:", res.status);
        return;
      }

      const meta = await res.json();
      // meta.level should be 1–5 from hlook
      dispatch({ type: "setLevel", level: meta.level });
      setLevelFor(state.geosid);
      if (import.meta.env.DEV) console.log("Level meta:", meta);
    } catch (err) {
      if (err.name !== "AbortError") console.error("Error fetching level:", err);
    }
  }

  fetchLevel();
  return () => controller.abort();
}, [state.geosid, state.year]);


// --- Fetch topics for this place+level, keep theme if still valid ---
const [topicOptions, setTopicOptions] = useState([]);

// Fetch themes when level or year changes
useEffect(() => {
  // A newer level/year supersedes this request: its answer must not set the
  // options or move the theme (review 5.3).
  let cancelled = false;
  async function fetchThemes() {
    if (!state.level || !state.year) {
      setTopicOptions([]);
      return;
    }

    try {
      const url = new URL(`${API_BASE}/api/themes`);
      url.searchParams.set("level", String(state.level));
      url.searchParams.set("year", String(state.year || 2021));

      if (import.meta.env.DEV) console.log("Fetching themes with", { level: state.level, year: state.year || 2021 });

      const res = await apiFetch(url);
      if (!res.ok) {
        console.error("Theme fetch failed:", res.status);
        setTopicOptions([]);
        return;
      }

      // ✅ EXPECT: [{ t_theme, t_themedescr, t_type }, ...]
      const themes = await res.json();
      if (cancelled) return;

      // ✅ Normalize once for consistent frontend shape.
      // Dedupe by t_theme defensively: a duplicate option value makes
      // Mantine's Select throw and white-screens the whole app (seen with
      // "lnof" in 2016 from an upstream all_descr data issue).
      const seenThemes = new Set();
      const opts = [];
      for (const t of themes) {
        if (seenThemes.has(t.t_theme)) continue;
        seenThemes.add(t.t_theme);
        opts.push({
          value: t.t_theme,
          label: t.t_themedescr,
          t_type: t.t_type ?? null,
        });
      }

      setTopicOptions(opts);

      const availableThemes = opts.map((t) => t.value);

      // ✅ Pick theme to use (keep current if still valid)
      const currentTheme = stateRef.current.theme;
      const newTheme =
        currentTheme && availableThemes.includes(currentTheme)
          ? currentTheme
          : availableThemes.length > 0
          ? availableThemes[0]
          : null;

      // A theme from the URL is valid but has no label yet.
      if (newTheme === currentTheme && newTheme != null && !stateRef.current.themeLabel) {
        const selected = opts.find((t) => t.value === newTheme);
        dispatch({ type: "setThemeMeta", themeLabel: selected?.label ?? newTheme, themeType: selected?.t_type ?? null });
      }

      if (newTheme !== currentTheme && newTheme != null) {
        const selected = opts.find((t) => t.value === newTheme);
        const themeLabel = selected?.label ?? newTheme;
        const themeType  = selected?.t_type ?? null;

        // ✅ IMPORTANT: now setting themeType in reducer
        dispatch({
          type: "setTheme",
          theme: newTheme,
          themeLabel,
          themeType,
        });
      }
    } catch (err) {
      console.error("Error fetching themes:", err);
      setTopicOptions([]);
    }
  }

  fetchThemes();
  return () => { cancelled = true; };
}, [state.level, state.year]);

// Available years for the selected geography (from hlook, independent of theme)
// Lineage (geouid) of the selected primary and comparison units, from the
// concordance (CSD and CD, 1851-2021). A lineage lists the member geosid in
// every census the place exists in, so a year change can follow the PLACE
// instead of keeping the code, which before 1981 belongs to a different unit
// each census. Refs, not state: nothing renders from them directly.
// Without a level the server takes the unit's own level from hlook (then
// tries csd and cd), which is right for any unit; state.level is only the
// focal unit's level once /api/level has resolved it (levelFor), so it is
// never a default here.
// Lineages by code AND year (a code names one unit only in its own year),
// shared as promises so a year change awaits the prefetch instead of racing
// it. No lineage (ct, cma, pr) comes back as null and is cached; a network failure
// is dropped so the next call retries.
const lineageCache = useRef(new Map());
// The resolved geouid of each code|year looked up, for render-time use: the
// geography Selects find a lineage entry by it (optionIndexFor). The focal
// and comparison selections are always looked up (the prefetch below).
const [geouidFor, setGeouidFor] = useState({});
const getLineage = (geosid, year, level = null) => {
  const key = `${geosid}|${year}`;
  const cache = lineageCache.current;
  if (!cache.has(key)) {
    if (cache.size >= 200) cache.delete(cache.keys().next().value);
    const p = apiFetch(`${API_BASE}/api/lineage?geosid=${encodeURIComponent(geosid)}&year=${year}${level ? `&level=${level}` : ""}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((lin) => {
        if (lin?.geouid) setGeouidFor((m) => (m[key] === lin.geouid ? m : { ...m, [key]: lin.geouid }));
        return lin;
      })
      .catch(() => { cache.delete(key); return null; });
    cache.set(key, p);
  }
  return cache.get(key);
};
// The focal unit's level, only once it is known to belong to this geosid.
const focalLevel = (geosid) => (levelFor === geosid ? stateRef.current.level : null);

// The search-list entry for a unit picked on the map in `year`, and the
// options it was found among (handed to the Select so it can display it).
// A lineage entry is filed under its last-year code, so the unit's lineage is
// looked up and its entry searched for under that code; failing that, an era
// entry under the clicked code itself. `found` is null when neither exists,
// and the caller keeps the map's own name.
const findEntryForUnit = async (geosid, year) => {
  const lin = await getLineage(geosid, year);
  const last = lin?.members?.find((m) => Number(m.time) === Number(lin.last_year));
  const ids = [...new Set([String(geosid), last ? String(last.geosid) : null].filter(Boolean))];
  const lists = await Promise.all(ids.map((id) =>
    apiFetch(`${API_BASE}/api/geos?q=${encodeURIComponent(id)}`).then((r) => (r.ok ? r.json() : []))));
  // A code search finds every entry that ever used the code, in any year:
  // other places (Darlington's 1911 code was Kitley's and Ernestown's in other
  // censuses). Only the entries that are this unit in `year` are kept, so the
  // Select lists the clicked place and nothing else.
  const isThisUnit = (g) =>
    (lin && g.geouid && String(g.geouid) === String(lin.geouid)) || entryIsUnit(g, geosid, year);
  const seen = new Set();
  const matches = lists.flat().filter((g) => {
    const k = `${g.geosid}|${g.label}`;
    if (seen.has(k) || !isThisUnit(g)) return false;
    seen.add(k);
    return true;
  });
  const found =
    (lin && matches.find((g) => g.geouid && String(g.geouid) === String(lin.geouid))) ||
    matches[0] ||
    null;
  return { matches, found };
};
// Prefetch each selection's lineage so a year change rarely waits on it.
useEffect(() => {
  if (state.geosid) getLineage(state.geosid, stateRef.current.year, levelFor === state.geosid ? stateRef.current.level : null);
}, [state.geosid, state.year, levelFor]);
useEffect(() => {
  if (effectiveRefGeosid) getLineage(effectiveRefGeosid, stateRef.current.year);
}, [effectiveRefGeosid, state.year]);

// Years in which a code names the same unit as in `year` (the lineage's
// years, or for levels without a lineage the code's era). [] = unknown.
const fetchGeoYears = (geosid, year, level = null) =>
  apiFetch(`${API_BASE}/api/geoyears?geosid=${encodeURIComponent(geosid)}&year=${year}${level ? `&level=${level}` : ""}`)
    .then((r) => (r.ok ? r.json() : []))
    .then((ys) => ys.map(Number))
    .catch(() => []);

// The search list's label (lin.label) names the unit as a search or map pick
// does; the census-year name is the fallback, and the plots panel shows it
// where it differs (censusName).
const lineageLabel = (lin, m) =>
  lin.label ??
  `${m.geoname ?? m.geosid} - ${(LEVEL_LABEL[lin.level] ?? "").toUpperCase()} (${lin.first_year === lin.last_year ? lin.first_year : `${lin.first_year}-${lin.last_year}`})`;

// One line under the Year field explaining a selection the year change
// dropped ("… has no unit in 1991"); cleared by the next year change.
const [yearNotice, setYearNotice] = useState("");

// changeYear: the ONLY way the year changes (Year pulldown, coverage strip,
// search-entry jumps, and the effects that move the year when a geography or
// theme lacks it). Codes are reused for other places in any period (pre-1981
// sequences, Quebec 1991, Nunavut 2001), so before the year moves, each
// selection is resolved to its unit in the new year:
//   lineage member exists      -> swap to it (same unit, maybe a new code)
//   lineage lacks the year     -> clear the selection, say so
//   no lineage (ct, cma, pr)   -> keep the code only within its era
// The lineage is awaited (cached, normally prefetched), and the year and both
// selections land in one dispatch. `focal` overrides the focal unit when the
// caller has already resolved it (a search entry picked outside its span).
// A newer call, or a selection changed meanwhile, discards an older one.
const yearChangeSeq = useRef(0);
const changeYear = async (year, { focal } = {}) => {
  const y = Number(year);
  if (!Number.isFinite(y)) return;
  const cur = stateRef.current;
  if (y === Number(cur.year) && !focal) return;
  const seq = ++yearChangeSeq.current;
  // -> undefined: keep; null: clear; {geosid, label}: swap
  const resolve = async (geosid, level) => {
    if (!geosid) return undefined;
    const lin = await getLineage(geosid, cur.year, level);
    if (lin?.members?.length) {
      const m = lin.members.find((x) => Number(x.time) === y);
      if (!m) return null;
      return String(m.geosid) === String(geosid) ? undefined : { geosid: String(m.geosid), label: lineageLabel(lin, m) };
    }
    const years = await fetchGeoYears(geosid, cur.year, level);
    return years.length > 0 && !years.includes(y) ? null : undefined;
  };
  const [f, r] = await Promise.all([
    focal ?? resolve(cur.geosid, focalLevel(cur.geosid)),
    resolve(cur.refGeosid),
  ]);
  if (seq !== yearChangeSeq.current) return;
  const now = stateRef.current;
  if (now.geosid !== cur.geosid || now.refGeosid !== cur.refGeosid) return;

  const geosid = f === undefined ? cur.geosid : (f?.geosid ?? null);
  const refGeosid = r === undefined ? cur.refGeosid : (r?.geosid ?? null);
  const refLabel = r === undefined ? cur.refLabel : (r?.label ?? "");
  dispatch({ type: "changeYear", year: y, geosid, refGeosid, refLabel });

  // Mantine only re-syncs a searchable Select's text when its value string
  // changes; across lineage swaps the value is often the same sentinel, so
  // the text is set here or the box goes blank.
  if (f !== undefined) {
    setSelectedGeoLabel(f?.label ?? "");
    setGeoSearch(f?.label ?? "");
  }
  if (r !== undefined) {
    setSelectedRefLabel(r?.label ?? "");
    setRefSearch(r?.label ?? "");
  }
  const dropped = [
    f === null && cur.geosid ? `${selectedGeoLabel || cur.geosid} (primary)` : null,
    r === null && cur.refGeosid ? `${cur.refLabel || cur.refGeosid} (comparison)` : null,
  ].filter(Boolean);
  setYearNotice(dropped.length ? `${dropped.join(" and ")} did not exist in ${y}; cleared.` : "");
};

// ── URL sync (see viewFromUrl) ───────────────────────────────────────────────
// Picking another place or page adds a history entry, so Back returns to it;
// everything else (year, variable, mode, a lineage swap on a year change)
// replaces the current entry, so Back is not a walk through every tweak.
const urlSeenRef = useRef({ geosid: INITIAL_STATE.geosid, year: INITIAL_STATE.year, page: INITIAL_VIEW.page, card: INITIAL_VIEW.card });
const fromHistoryRef = useRef(false);
useEffect(() => {
  const seen = urlSeenRef.current;
  urlSeenRef.current = { geosid: state.geosid, year: state.year, page: activePage, card: cardFor };
  const search = viewToSearch(state, activePage, cardFor);
  if (search === window.location.search) { fromHistoryRef.current = false; return; }
  const newPlace = state.geosid !== seen.geosid && state.year === seen.year;
  // Opening a card is a step Back should undo; closing one is not.
  const push = !fromHistoryRef.current && (newPlace || activePage !== seen.page || (cardFor && cardFor !== seen.card));
  fromHistoryRef.current = false;
  const url = `${window.location.pathname}${search}${window.location.hash}`;
  if (push) window.history.pushState(null, "", url); else window.history.replaceState(null, "", url);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the URL fields are the deps
}, [state.year, state.level, state.geosid, state.refGeosid, state.refOn, state.theme, state.t_code, state.intendedCode, state.valueMode, state.secondOn, state.theme2, state.code2, activePage, cardFor]);

// Names for the search boxes when the view came from the URL (first load, or
// Back/Forward): the entry for each unit IN ITS YEAR (a lineage entry is
// filed under its last-year code, which findEntryForUnit resolves).
const [labelRequest, setLabelRequest] = useState(INITIAL_FROM_URL ? 1 : 0);
useEffect(() => {
  if (!labelRequest) return;
  const { geosid, refGeosid, year } = stateRef.current;
  let cancelled = false;
  const nameOf = async (g) => {
    const { found } = await findEntryForUnit(g, year);
    return found ? geoOptionLabel(found.label, found.geosid) : g;
  };
  (async () => {
    if (geosid) {
      const label = await nameOf(geosid);
      if (cancelled || stateRef.current.geosid !== geosid) return;
      setSelectedGeoLabel(label); setGeoSearch(label);
    } else { setSelectedGeoLabel(""); setGeoSearch(""); }
    if (refGeosid) {
      const label = await nameOf(refGeosid);
      if (cancelled || stateRef.current.refGeosid !== refGeosid) return;
      dispatch({ type: "setRefPlace", geosid: refGeosid, label });
      setSelectedRefLabel(label); setRefSearch(label);
    } else { setSelectedRefLabel(""); setRefSearch(""); }
  })();
  return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per URL arrival
}, [labelRequest]);

useEffect(() => {
  const onPop = () => {
    const view = viewFromUrl(window.location.search);
    fromHistoryRef.current = true;
    yearChangeSeq.current++;             // drop a year change still resolving
    setYearNotice("");
    dispatch({ type: "hydrate", view });
    setActivePage(view.page);
    setCardFor(view.card ?? null);
    setLabelRequest((n) => n + 1);
  };
  window.addEventListener("popstate", onPop);
  return () => window.removeEventListener("popstate", onPop);
}, []);

const [geoYears, setGeoYears] = useState([]);
const currentFocalLevel = useEffectEvent((geosid) => focalLevel(geosid));
const adoptGeoYears = useEffectEvent((years) => {
  setGeoYears(years);
  if (years.length > 0 && !years.includes(Number(state.year))) changeYear(Math.max(...years));
});
useEffect(() => {
  if (!state.geosid) { setGeoYears([]); return; }
  // Anchor on the year in force when the geography was chosen: the server
  // returns only the years in which this code names the same place (pre-1981
  // codes are reused), so the Year pulldown cannot wander into another unit.
  const anchorYear = stateRef.current.year ?? state.year;
  // The level is sent only once it is known to be THIS unit's (state.level
  // still holds the previous geography's level until /api/level answers);
  // without it the server reads the unit's level from hlook.
  let cancelled = false;
  fetchGeoYears(state.geosid, anchorYear, currentFocalLevel(state.geosid))
    .then(years => {
      if (!cancelled) adoptGeoYears(years);
    });
  return () => { cancelled = true; };
  // state.year is a dependency on purpose: picking an entry that reuses the
  // current code in another era (Barton 1861 -> Beckwith 1891, both 3540002)
  // changes the year but not the geosid, and the years must follow the era.
}, [state.geosid, state.year]);


// Per-variable year coverage: which census years carry THIS t_code, and which
// census years exist at all for the level. /api/years is theme-level and so
// overstates coverage for any variable narrower than its theme.
const [codeYears, setCodeYears] = useState({ census: [], available: [] });
useEffect(() => {
  // Deliberately sticky. Changing the year clears codeOptions, which nulls
  // t_code for a beat before the new codes land (see the default-code effect);
  // wiping coverage on that transient would unmount the flyout and disable its
  // button mid-interaction. Keeping the last-known values costs one fetch of
  // staleness and keeps the panel steady while the user works in it.
  if (!state.level || !state.t_code) return;
  const controller = new AbortController();
  const url = new URL(`${API_BASE}/api/code-years`);
  url.searchParams.set("level", String(state.level));
  url.searchParams.set("t_code", state.t_code);
  apiFetch(url, { signal: controller.signal })
    .then(r => r.ok ? r.json() : { census: [], available: [] })
    .then(d => setCodeYears({ census: d.census ?? [], available: d.available ?? [],
                              derived: d.derived ?? [], parentOnly: d.parentOnly ?? [], forCode: state.t_code }))
    .catch(err => { if (err.name !== "AbortError") console.error("[code-years]", err); });
  return () => controller.abort();
}, [state.level, state.t_code]);

// Which levels carry the current variable in the current year: the Level
// control enables exactly these. Sticky on the transient null t_code for the
// same reason as codeYears above.
const [codeLevels, setCodeLevels] = useState([]);
useEffect(() => {
  if (!state.t_code || !state.year) return;
  const controller = new AbortController();
  const url = new URL(`${API_BASE}/api/code-levels`);
  url.searchParams.set("t_code", state.t_code);
  url.searchParams.set("year", String(state.year));
  apiFetch(url, { signal: controller.signal })
    .then(r => r.ok ? r.json() : { levels: [] })
    .then(d => setCodeLevels((d.levels ?? []).map(Number)))
    .catch(err => { if (err.name !== "AbortError") console.error("[code-levels]", err); });
  return () => controller.abort();
}, [state.t_code, state.year]);

// The second variable's options and years, keyed so a stale answer is never
// read as the current one. Its years narrow availableYears below.
// The bivariate view needs Display options on Percent. The choice of second
// variable stays in state, so switching back to Percent restores it.
// Comparison takes a percentage or a non-count measure (median, average,
// density, rate: a nc theme or a t_level -1 code) on either axis, never a
// count: counts mostly track population size. A total (t_level 0) is a count.
const firstIsMeasure = state.themeType === "nc" || state.codeLevel === -1;
const secondAllowed = effectiveValueMode === "percent" || firstIsMeasure;
const secondActive = state.secondOn && secondAllowed;
const secondCode = secondActive ? state.code2 : null;
const code2Key = secondActive && state.level && state.year && state.theme2 ? `${state.level}|${state.year}|${state.theme2}` : null;
const [code2Result, setCode2Result] = useState({ key: null, options: [] });
const code2Options = useMemo(() => (code2Result.key === code2Key ? code2Result.options : []), [code2Result, code2Key]);
useEffect(() => {
  if (!code2Key) return;
  const controller = new AbortController();
  const url = new URL(`${API_BASE}/api/codes`);
  url.searchParams.set("level", String(state.level));
  url.searchParams.set("year", String(state.year));
  url.searchParams.set("t_theme", state.theme2);
  apiFetch(url.toString(), { signal: controller.signal })
    .then((r) => (r.ok ? r.json() : []))
    .then((d) => setCode2Result({ key: code2Key, options: d ?? [] }))
    .catch((err) => { if (err.name !== "AbortError") { console.error("[codes2]", err); setCode2Result({ key: code2Key, options: [] }); } });
  return () => controller.abort();
}, [code2Key, state.level, state.year, state.theme2]);

const [code2Years, setCode2Years] = useState({ key: null, available: [] });
useEffect(() => {
  if (!state.level || !secondCode) return;
  const key = `${state.level}|${secondCode}`;
  const controller = new AbortController();
  const url = new URL(`${API_BASE}/api/code-years`);
  url.searchParams.set("level", String(state.level));
  url.searchParams.set("t_code", secondCode);
  apiFetch(url, { signal: controller.signal })
    .then((r) => (r.ok ? r.json() : { available: [] }))
    .then((d) => setCode2Years({ key, available: d.available ?? [] }))
    .catch((err) => { if (err.name !== "AbortError") console.error("[code-years2]", err); });
  return () => controller.abort();
}, [state.level, secondCode]);

const [yearOptions, setYearOptions] = useState([]);
// Keep the current year if the theme has it; otherwise move to the latest year
// that has both the theme AND the selected place, through changeYear so the
// selections follow their lineage.
const followThemeYears = useEffectEvent((years) => {
  if (years.length > 0 && !years.includes(Number(state.year))) {
    const geoSet = new Set(geoYears.map(Number));
    const both = years.filter((y) => geoSet.has(y));
    changeYear(Math.max(...(both.length ? both : years)));
  }
});

useEffect(() => {
  let cancelled = false;   // see the themes effect
  async function fetchYears() {
    if (!state.level || !state.theme) {
      setYearOptions([]);
      return;
    }

    try {
      const url = new URL(`${API_BASE}/api/years`);
      url.searchParams.set("level", String(state.level));
      url.searchParams.set("t_theme", state.theme);

      if (import.meta.env.DEV) console.log("Fetching years with", { level: state.level, t_theme: state.theme });

      const res = await apiFetch(url);
      if (!res.ok) {
        console.error("Year fetch failed:", res.status);
        setYearOptions([]);
        return;
      }

      const years = (await res.json()).map(Number); // normalize to numbers
      if (cancelled) return;
      setYearOptions(years);

      followThemeYears(years);
    } catch (err) {
      console.error("Error fetching years:", err);
      setYearOptions([]);
    }
  }

  fetchYears();
  return () => { cancelled = true; };
}, [state.level, state.theme]);

// The single definition of "which years can I pick" — the Year pulldown and the
// coverage strip both read this, so they can never disagree.
//
// Narrowest-wins, but never to nothing: each filter is only applied when it
// leaves something behind, which preserves the old pulldown's behaviour of
// falling back rather than presenting an empty list.
// themeYears: the years the THEME (and the selected geography) exist in.
// This is what the Year list offers, so a year is never unreachable just
// because the current variable is missing there (project-lead decision,
// 2026-09-09: such years are dimmed, and picking one shows a fallback).
const themeYears = useMemo(() => {
  let years = (state.theme && yearOptions.length > 0) ? yearOptions : geoYears;
  years = years.map(Number);
  if (geoYears.length > 0) {
    const geoSet = new Set(geoYears.map(Number));
    const narrowed = years.filter(y => geoSet.has(y));
    if (narrowed.length > 0) years = narrowed;
  }
  return [...new Set(years)].sort((a, b) => a - b);
}, [state.theme, yearOptions, geoYears]);
// availableYears: themeYears that also carry the current variable (coverage
// summary, coverage strip, search-entry year jumps).
const availableYears = useMemo(() => {
  let years = themeYears;
  if (codeYears.available.length > 0) {
    const codeSet = new Set(codeYears.available.map(Number));
    const narrowed = years.filter(y => codeSet.has(y));
    if (narrowed.length > 0) years = narrowed;
  }
  if (secondCode && code2Years.key === `${state.level}|${secondCode}` && code2Years.available.length > 0) {
    const set2 = new Set(code2Years.available.map(Number));
    const narrowed = years.filter(y => set2.has(y));
    if (narrowed.length > 0) years = narrowed;
  }
  return years;
}, [themeYears, codeYears, secondCode, code2Years, state.level]);
const availableYearSet = useMemo(() => new Set(availableYears), [availableYears]);

// One line of plain text under the closed Year field, so the coverage fact is
// legible without opening anything.
// Map area minus the flyout's own inset and padding.
// Map area, less the flyout inset (12 + 20), the pointer (8), and the
// panel's own horizontal padding (28).
// The rail keeps at least 320px of map beside it. Clamped here rather than
// written back into plotsWidth, so widening the window restores the width the
// user actually chose.
const effectivePlotsWidth = Math.min(
  plotsWidth,
  RAIL_MAX_WIDTH,
  Math.max(RAIL_MIN_WIDTH, viewportWidth - (searchColOpen ? searchColWidth : 0) - 320),
);

const coverageWidth = Math.max(320, viewportWidth - (searchColOpen ? searchColWidth : 0) - (plotsOpen ? effectivePlotsWidth : 0) - 12 - 20 - 8 - 28);

const coverageSummary = useMemo(() => {
  const census = codeYears.census;
  // Counts availableYears, not codeYears.available: the strip and the pulldown
  // both offer the narrowed set (variable AND geography AND theme), so the
  // sentence has to describe that same set or it contradicts what is on screen.
  if (census.length === 0 || availableYears.length === 0) return null;
  const span = availableYears.length === 1
    ? `${availableYears[0]}`
    : `${availableYears[0]}\u2013${availableYears[availableYears.length - 1]}`;
  return `${availableYears.length} of ${census.length} census years carry ${secondCode ? "both variables" : "this variable"} (${span}).`;
}, [codeYears, availableYears, secondCode]);

// The chosen variable's value this year is a derived subtotal: say what it sums.
const derivedNote = useMemo(() => {
  if (codeYears.forCode !== state.t_code) return null;
  const d = (codeYears.derived ?? []).find((x) => Number(x.time) === Number(state.year));
  if (!d) return null;
  const parts = d.parts.map((p) => p.t_name).join(" + ");
  return `${state.codeLabel} is not published in ${state.year}; shown as the sum of ${parts}.`;
}, [codeYears, state.t_code, state.year, state.codeLabel]);

// Census years without the variable where only a broader group containing it
// is published, grouped by that group: "1961, 1971: only Chinese languages".
const parentOnlyGroups = useMemo(() => {
  if (codeYears.forCode !== state.t_code) return [];
  const groups = new Map();
  for (const p of codeYears.parentOnly ?? []) {
    if (!groups.has(p.t_code)) groups.set(p.t_code, { t_code: p.t_code, t_name: p.t_name, years: [] });
    groups.get(p.t_code).years.push(Number(p.time));
  }
  return [...groups.values()];
}, [codeYears, state.t_code]);

const [codeOptions, setCodeOptions] = useState([]);
// True from the moment a codes fetch starts until it settles. While it is
// set, the default-code effect below must not touch the selection: the
// options list is empty only because it is being refetched, not because the
// variable has ceased to exist (a year change with a variable that exists in
// both years used to lose it exactly this way).
const [codesLoading, setCodesLoading] = useState(false);
// The level|theme|year the options in codeOptions belong to. The clear and
// the loading flag below land a render late: in the same pass as a theme
// change, the default-code effect still sees the old theme's list, and used
// to select its first variable under the new theme (a stray values and
// cs-plot fetch, a 404 for a total-only theme). It acts only on a list that
// matches the current selection.
const codesForRef = useRef(null);

useEffect(() => {
  const key = `${state.level}|${state.theme}|${state.year}`;
  const landOptions = (opts) => { codesForRef.current = key; setCodeOptions(opts); };
  // Need level, theme, and year before we can load codes
  if (!state.level || !state.theme || !state.year) {
    landOptions([]);
    setCodesLoading(false);
    return;
  }

  // Clear immediately: leaving the previous theme's options in place lets the
  // default-code effect below resurrect the OLD theme's t_code mid-cascade,
  // firing a values/series fetch that is instantly superseded. The loading
  // flag keeps that effect from reading the empty list as "no variable".
  codesForRef.current = null;
  setCodeOptions([]);
  setCodesLoading(true);

  let cancelled = false;

  async function fetchCodes() {
    try {
      const url = new URL(`${API_BASE}/api/codes`);
      url.searchParams.set("level", String(state.level));
      url.searchParams.set("year", String(state.year));
      url.searchParams.set("t_theme", state.theme);

      const res = await apiFetch(url.toString());
      if (!res.ok) {
        console.error("Failed to fetch codes", res.status, res.statusText);
        if (!cancelled) landOptions([]);
        return;
      }

      // expect [{ t_code, t_name, t_level }, ...]
      const data = await res.json();
      if (cancelled) return;

      // Decide against the selection as it is NOW, not as it was when this
      // effect started (dispatches may have landed during the await).
      const cur = stateRef.current;

      if (!data || data.length === 0) {
        // clear code if nothing is available
        if (cur.t_code !== null || cur.codeLabel !== "" || cur.codeLevel !== null) {
          dispatch({
            type: "setCode",
            t_code: null,
            codeLabel: "",
            codeLevel: null,
          });
        }
        landOptions(data || []);
        return;
      }

      const availableCodes = data.map((d) => d.t_code);

      // Restore the user's intended variable when this level/year carries it
      // again; else keep the current code if still valid; else fall back to
      // the theme's first variable (the caption under Variable says so).
      const newCode =
        cur.intendedCode && availableCodes.includes(cur.intendedCode)
          ? cur.intendedCode
          : cur.t_code && availableCodes.includes(cur.t_code)
            ? cur.t_code
            : data[0].t_code;

      // only dispatch if something actually changed or label/level is missing
      if (newCode !== cur.t_code || !cur.codeLabel || cur.codeLevel == null) {
        const selected = data.find((d) => d.t_code === newCode);
        dispatch({
          type: "setCode",
          t_code: newCode,
          codeLabel: selected?.t_name ?? newCode,
          codeLevel: selected?.t_level ?? null,
        });
      }
      // Options land after the selection is settled, so the default-code
      // effect sees a list that already contains the current t_code.
      landOptions(data);
    } catch (err) {
      console.error("Error fetching codes:", err);
      if (!cancelled) {
        landOptions([]);
      }
    } finally {
      if (!cancelled) setCodesLoading(false);
    }
  }

  fetchCodes();

  return () => {
    cancelled = true;
  };
}, [state.level, state.theme, state.year]);



useEffect(() => {
  // A refetch is in flight, or the list is still another selection's: it says
  // nothing about whether the current variable exists in the new
  // level/theme/year. Wait for it.
  if (codesLoading || codesForRef.current !== `${state.level}|${state.theme}|${state.year}`) return;

  if (!codeOptions || codeOptions.length === 0) {
    // no codes for this theme/year/level → clear t_code
    if (state.t_code !== null) {
      dispatch({ type: "setCode", t_code: null, codeLabel: "", codeLevel: null });
    }
    return;
  }

  // The intended variable wins whenever the list carries it (same order as
  // the codes effect); then the current code if still valid.
  const intended = state.intendedCode && codeOptions.find((c) => c.t_code === state.intendedCode);
  if (intended && intended.t_code !== state.t_code) {
    dispatch({ type: "setCode", t_code: intended.t_code, codeLabel: intended.t_name ?? intended.t_code, codeLevel: intended.t_level ?? null });
    return;
  }
  const hasCurrent = codeOptions.some(
    (c) => c.t_code === state.t_code
  );
  if (hasCurrent) return;

  // Otherwise, default to the first code in the list — with its label and
  // level, so the reducer does not null codeLevel behind the selection.
  const first = codeOptions[0];
  dispatch({
    type: "setCode",
    t_code: first.t_code,
    codeLabel: first.t_name ?? first.t_code,
    codeLevel: first.t_level ?? null,
  });
}, [codeOptions, codesLoading, state.level, state.theme, state.year, state.t_code, state.intendedCode, dispatch]);

// The variable on screen is a stand-in for the one the user picked.
const codeFallback = Boolean(state.intendedCode && state.t_code && state.t_code !== state.intendedCode);

// ── Map data: geometry + values fetched separately ───────────────────────────
// Geometry for a (level, year) is static and multi-MB; values for a
// (level, year, t_code) are a few hundred KB.  Fetching them separately means
// changing the variable, year-within-level, or percent/absolute mode never
// re-downloads geometry, and the browser's HTTP cache (plus this in-memory
// cache) makes revisiting a level instant.
const [geometryPayload, setGeometryPayload] = useState(null); // { fc, level, year }
const [valuesPayload, setValuesPayload] = useState(null);     // { rows, t_level, t_denom, level, year, code }
const geometryCacheRef = useRef(new Map());                   // "level|year" → FeatureCollection
const GEOMETRY_CLIENT_CACHE_MAX = 6;

// Per-year TopoJSON bundle cache: one topology holds every level of a census
// year with shared arcs, so switching levels within a year expands locally
// (~10 ms) instead of fetching multi-MB GeoJSON.  `null` marks a year whose
// bundle 404'd — those years fall back to /api/geometry permanently.
const topologyCacheRef = useRef(new Map());                   // year → Topology | null
const TOPOLOGY_CLIENT_CACHE_MAX = 4;

// --- Fine levels, loaded by area -------------------------------------------------
// Census tract boundaries ship as one TopoJSON file per CMA, CSDs and CDs as
// one per province (tools/topology-split.mjs); a year's base bundle holds the
// provinces and CMAs. At a split level the map loads the parts whose extent
// intersects the view plus the parts of the selected geographies, and more as
// the user pans. A level's part index ({ key: [w, s, e, n] }) is empty for
// data built before the split; the level then comes from the base bundle
// (the generic path below).
const [viewport, setViewport] = useState(null);                // { bounds: [w, s, e, n], initial }, from the map
const handleViewport = useCallback((bounds, initial) => setViewport({ bounds, initial }), []);
// The map settled its zoom for a selection without moving (it was already in
// view): the starting view is then the real one.
const handleSelectionSettled = useCallback(
  () => setViewport((v) => (v?.initial ? { ...v, initial: false } : v)), []);
const partIndexRef = useRef(new Map());                        // "year|level" → Promise<{ key: bbox }>
const partFeaturesRef = useRef(new Map());                     // "year|level" → Map<key, Feature[]>
const PART_SETS_KEPT = 4;

function getPartIndex(year, level) {
  const cache = partIndexRef.current;
  const k = `${year}|${level}`;
  if (!cache.has(k)) {
    cache.set(k, apiFetch(`${API_BASE}/api/parts?year=${year}&level=${level}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d?.parts ?? {})
      .catch(() => {
        cache.delete(k); // retry next time
        return {};
      }));
  }
  return cache.get(k);
}

const bboxesIntersect = (a, b) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
// The part a geography belongs to at a split level, or null when its id has
// another level's shape: tract ids carry a decimal part and start with their
// CMA code (5350001.00); CSD (7-digit) and CD (4-digit) ids start with their
// province code; a non-numeric id ("DISP") is its own part.
function partOf(level, geosid) {
  if (!geosid) return null;
  const id = String(geosid);
  if (level === CT_LEVEL) return id.includes(".") ? id.slice(0, 3) : null;
  if (!/^\d+$/.test(id)) return id;
  return id.length === (level === 2 ? 7 : 4) ? id.slice(0, 2) : null;
}
// CT → CMA name for the whole level, fetched once per year while tracts are
// showing. The map's polygons come from the static per-year TopoJSON bundles,
// whose feature properties carry prname only, so the metro names cannot ride
// along with the geometry and are fetched beside it instead. Nothing is
// requested at any other level.
const [ctCmaNames, setCtCmaNames] = useState(null);
const ctCmaCacheRef = useRef(new Map());                      // year → names

useEffect(() => {
  if (state.level !== CT_LEVEL || !state.year) {
    setCtCmaNames(null);
    return;
  }
  const cached = ctCmaCacheRef.current.get(state.year);
  if (cached) {
    setCtCmaNames(cached);
    return;
  }
  const ac = new AbortController();
  apiFetch(`${API_BASE}/api/ct-cma?year=${state.year}`, { signal: ac.signal })
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (!data?.names) return;
      ctCmaCacheRef.current.set(state.year, data.names);
      setCtCmaNames(data.names);
    })
    .catch((err) => {
      // Losing this only costs the tract popups their metro name; they fall
      // back to the province, so it is never worth surfacing as an error.
      if (err.name !== "AbortError") console.warn("[ct-cma] fetch failed", err);
    });
  return () => ac.abort();
}, [state.level, state.year]);

const showingGeometry = useEffectEvent((level, year) => (
  geometryPayload && geometryPayload.level === level && geometryPayload.year === year
));
useEffect(() => {
  // The levelFor guard only matters while a selected geography's level is
  // still resolving; with no geography selected (geosid null) the map should
  // keep displaying the current level.
  if (!state.level || !state.year) return;
  if (state.geosid && levelFor !== state.geosid) return;

  const key = `${state.level}|${state.year}`;
  // Already showing this level/year — nothing to do.
  if (showingGeometry(state.level, state.year)) {
    return;
  }
  const cached = geometryCacheRef.current.get(key);
  if (cached) {
    setGeometryPayload({ fc: cached, level: state.level, year: state.year });
    return;
  }

  const controller = new AbortController();
  (async () => {
    try {
      const finish = (fc) => {
        const cache = geometryCacheRef.current;
        cache.set(key, fc);
        while (cache.size > GEOMETRY_CLIENT_CACHE_MAX) {
          cache.delete(cache.keys().next().value);
        }
        setGeometryPayload({ fc, level: state.level, year: state.year });
      };

      // A level split by area: the loader effect below builds its layer;
      // here only the base bundle is fetched, for the province overlay.
      const splitByArea = SPLIT_LEVELS.has(state.level)
        && Object.keys(await getPartIndex(state.year, state.level)).length > 0;

      // 1) Preferred path: the year's TopoJSON bundle (all levels, shared arcs).
      const topoCache = topologyCacheRef.current;
      let topo = topoCache.get(state.year);
      if (topo === undefined) {
        const topoRes = await apiFetch(
          // DATA_LAST_UPDATED in the URL: a data rebuild changes the bundles
          // but not their address, and browsers held the old ones for a day
          // (seen 2026-09-12: pre-1912 provinces cached over the rebuilt 1911).
          `${API_BASE}/api/topology?year=${state.year}&v=${DATA_LAST_UPDATED}`,
          { signal: controller.signal }
        );
        if (topoRes.ok) {
          topo = await topoRes.json();
        } else {
          topo = null; // 404 → no bundle for this year; remember and fall back
          if (topoRes.status !== 404) {
            console.warn("Topology fetch failed:", topoRes.status);
          }
        }
        topoCache.set(state.year, topo);
        while (topoCache.size > TOPOLOGY_CLIENT_CACHE_MAX) {
          topoCache.delete(topoCache.keys().next().value);
        }
      }
      if (splitByArea) return;
      if (topo) {
        const fc = expandTopologyLevel(topo, state.level);
        if (fc) {
          finish(fc);
          return;
        }
        console.warn("Topology bundle lacks level", state.level, "— falling back");
      }

      // 2) Fallback: per-(level, year) GeoJSON — unchanged legacy path.
      const url = new URL(`${API_BASE}/api/geometry`);
      url.searchParams.set("level", String(state.level));
      url.searchParams.set("year", String(state.year));
      const res = await apiFetch(url, { signal: controller.signal });
      if (!res.ok) {
        console.error("Geometry fetch failed:", res.status);
        setGeometryPayload(null);
        return;
      }
      finish(await res.json());
    } catch (err) {
      if (err.name !== "AbortError") {
        console.error("Error fetching geometry:", err);
        setGeometryPayload(null);
      }
    }
  })();
  return () => controller.abort();
}, [state.level, state.year, state.geosid, levelFor]);

// Province overlay from the same bundle (avoids the separate /api/boundaries
// download).  Derived after geometryPayload so it tracks the resolved year.
const provincesFC = useMemo(() => {
  if (!state.year) return null;
  const topo = topologyCacheRef.current.get(state.year);
  return topo ? expandTopologyLevel(topo, 5) : null;
  // geometryPayload dependency: the cache ref isn't reactive; geometry
  // resolution is the signal that the year's bundle (or its absence) is known.
  // eslint-disable-next-line react-hooks/exhaustive-deps
}, [state.year, geometryPayload]);

// Area loader: fetch the parts of a split level the view (and the selected
// geographies) need, then publish every part loaded so far for the year and
// level as the layer. Its key changes with the number of parts loaded, so the
// map remounts the layer when more arrive.
useEffect(() => {
  if (!SPLIT_LEVELS.has(state.level) || !state.year) return;
  if (state.geosid && levelFor !== state.geosid) return;
  const year = state.year, level = state.level;
  const objName = SPLIT_OBJECT[level];
  let cancelled = false;
  (async () => {
    const index = await getPartIndex(year, level);
    if (cancelled || !Object.keys(index).length) return; // level in the base bundle
    const sets = partFeaturesRef.current;
    const setKey = `${year}|${level}`;
    if (!sets.has(setKey)) sets.set(setKey, new Map());
    while (sets.size > PART_SETS_KEPT) sets.delete(sets.keys().next().value);
    const store = sets.get(setKey);
    const load = (keys) => Promise.all([...keys].filter((k) => !store.has(k)).map(async (k) => {
      // Per part: one failed part must not discard the others' features
      // (the failure still reaches the load-error banner via apiFetch).
      try {
        const r = await apiFetch(`${API_BASE}/api/topology?year=${year}&level=${level}&part=${encodeURIComponent(k)}&v=${DATA_LAST_UPDATED}`);
        if (!r.ok) return;
        const topo = await r.json();
        store.set(k, topojson.feature(topo, topo.objects[objName]).features);
      } catch (err) {
        console.error(`[geometry] part ${k} failed:`, err);
      }
    }));
    const publish = () => {
      const key = `${objName}${store.size}`;
      setGeometryPayload((prev) =>
        prev && prev.level === level && prev.year === year && prev.key === key
          ? prev
          : { fc: { type: "FeatureCollection", features: [...store.values()].flat() }, level, year, key });
    };
    const selected = [state.geosid, effectiveRefGeosid].map((g) => partOf(level, g)).filter((k) => k && index[k]);
    // At start-up the map still shows its national view and is about to zoom
    // to the selected geography: load only that geography's part until the
    // zoom is settled (the zoom's moveend, or handleSelectionSettled when it
    // doesn't move, re-runs this effect), rather than every part the national
    // view touches.
    if (viewport?.initial && selected.length) {
      await load(selected);
      if (!cancelled) publish();
      return;
    }
    const inView = Object.keys(index).filter((k) => viewport && bboxesIntersect(index[k], viewport.bounds));
    await load(new Set([...selected, ...inView]));
    if (cancelled) return;
    publish();
  })().catch((err) => console.error("[geometry] area loading failed:", err));
  return () => { cancelled = true; };
}, [state.level, state.year, state.geosid, levelFor, effectiveRefGeosid, viewport]);

const showingValues = useEffectEvent((level, year, code) => (
  valuesPayload && valuesPayload.level === level && valuesPayload.year === year && valuesPayload.code === code
));
useEffect(() => {
  if (!state.level || !state.t_code || !state.year) {
    setValuesPayload(null);
    return;
  }
  // Mid-transition (a newly selected geography whose level hasn't resolved
  // yet): keep the previous values on screen rather than clearing — clearing
  // here flashed every polygon to "no data" on each polygon click.
  if (state.geosid && levelFor !== state.geosid) return;
  // Values depend only on (level, year, t_code) — a same-level geography
  // change needs no refetch at all.
  if (showingValues(state.level, state.year, state.t_code)) {
    return;
  }

  const controller = new AbortController();
  (async () => {
    try {
      const url = new URL(`${API_BASE}/api/values`);
      url.searchParams.set("level", String(state.level));
      url.searchParams.set("year", String(state.year));
      url.searchParams.set("t_code", state.t_code);
      const res = await apiFetch(url, { signal: controller.signal });
      if (!res.ok) {
        console.error("Values fetch failed:", res.status);
        setValuesPayload(null);
        return;
      }
      const data = await res.json();
      setValuesPayload({
        rows: data.rows ?? [],
        t_level: data.t_level ?? null,
        t_denom: data.t_denom ?? null,
        level: state.level,
        year: state.year,
        code: state.t_code,
      });
    } catch (err) {
      if (err.name !== "AbortError") {
        console.error("Error fetching values:", err);
        setValuesPayload(null);
      }
    }
  })();
  return () => controller.abort();
}, [state.level, state.year, state.t_code, state.geosid, levelFor]);

// The second variable's values, on the first's conditions. A failed fetch still
// lands as a payload so the map falls back instead of waiting for it forever.
const [values2Payload, setValues2Payload] = useState(null);
useEffect(() => {
  if (!state.level || !state.year || !secondCode) return;
  if (state.geosid && levelFor !== state.geosid) return;
  const landed = { level: state.level, year: state.year, code: secondCode };
  const controller = new AbortController();
  const url = new URL(`${API_BASE}/api/values`);
  url.searchParams.set("level", String(state.level));
  url.searchParams.set("year", String(state.year));
  url.searchParams.set("t_code", secondCode);
  apiFetch(url, { signal: controller.signal })
    .then(async (res) => {
      if (!res.ok) return setValues2Payload({ ...landed, rows: [], failed: true });
      const data = await res.json();
      setValues2Payload({ ...landed, rows: data.rows ?? [], t_denom: data.t_denom ?? null, t_level: data.t_level ?? null });
    })
    .catch((err) => { if (err.name !== "AbortError") setValues2Payload({ ...landed, rows: [], failed: true }); });
  return () => controller.abort();
}, [state.level, state.year, secondCode, state.geosid, levelFor]);

// Displayed value per geosid, derived locally.  The percent/absolute toggle
// (and any future transform) is pure client-side math over raw + denominator —
// no network round trip, no layer rebuild.
const displayValues = useMemo(() => {
  if (!valuesPayload) return null;
  // The server sends t_denom only when this year's rows can be a percent
  // (any category level, real denominator code), so it alone decides.
  const canPercent = !!valuesPayload.t_denom;
  const usePercent = effectiveValueMode === "percent" && canPercent;
  const m = new Map();
  for (const r of valuesPayload.rows) {
    const raw = r.raw_value != null ? Number(r.raw_value) : null;
    const denom = r.denom_value != null ? Number(r.denom_value) : null;
    let value = raw;
    if (usePercent) {
      value = raw != null && denom ? (raw * 100) / denom : null;
    }
    m.set(String(r.geosid), value);
  }
  return m;
}, [valuesPayload, effectiveValueMode]);

// The first variable follows Display options; the second is always a
// percent when it can be one (a comparison never takes a count), else a
// non-count measure in its own units.
const yPercent = !!values2Payload?.t_denom;
const theme2Type = topicOptions.find((t) => t.value === state.theme2)?.t_type ?? null;
// A category this year can't turn into a percent (no denominator) would be a
// raw count: it is not compared (secondNotice says why).
const secondIsCount = Boolean(values2Payload && !values2Payload.failed && theme2Type !== "nc" &&
  values2Payload.t_level != null && Number(values2Payload.t_level) >= 0 && !values2Payload.t_denom);
const xPercent = effectiveValueMode === "percent" && !!valuesPayload?.t_denom;
const display2Values = useMemo(() => {
  if (!values2Payload) return null;
  const m = new Map();
  for (const r of values2Payload.rows) {
    const raw = r.raw_value != null ? Number(r.raw_value) : null;
    const denom = r.denom_value != null ? Number(r.denom_value) : null;
    m.set(String(r.geosid), yPercent ? (raw != null && denom ? (raw * 100) / denom : null) : raw);
  }
  return m;
}, [values2Payload, yPercent]);

// Atomic map view: geometry and values are committed to the map TOGETHER,
// and only when they describe the same (level, year).  While a level or year
// change is in flight the previous consistent pair stays on screen, so the
// map never paints a freshly mounted layer with no values (the "no data"
// flash) — it swaps once, fully colored, when both pieces are ready.
const mapViewRef = useRef(null);
const wantSecond = Boolean(secondCode && secondCode !== state.t_code);
const secondReady = !wantSecond || Boolean(
  values2Payload && display2Values &&
  values2Payload.code === secondCode &&
  values2Payload.level === state.level &&
  values2Payload.year === state.year
);
const mapView = useMemo(() => {
  if (
    geometryPayload &&
    valuesPayload &&
    displayValues &&
    secondReady &&
    geometryPayload.level === valuesPayload.level &&
    geometryPayload.year === valuesPayload.year
  ) {
    mapViewRef.current = {
      geometry: geometryPayload.fc,
      geometryKey: geometryPayload.key ?? "",
      values: displayValues,
      values2: wantSecond ? display2Values : null,
      bivariate: wantSecond && !secondIsCount ? buildBivariate(displayValues, display2Values, 4) : null,
      secondFailed: wantSecond && Boolean(values2Payload?.failed),
      level: geometryPayload.level,
      year: geometryPayload.year,
    };
  }
  return mapViewRef.current;
}, [geometryPayload, valuesPayload, displayValues, secondReady, wantSecond, secondIsCount, display2Values, values2Payload]);
const mapBivariate = mapView?.bivariate?.usable ? mapView.bivariate : null;

// The name a selected unit carried in the shown census, for the plots panel
// when it differs from the search-list label's name (Whitbourne (T) is
// "Unorganized - Rural Part" in 1961). Read from the map's own features, so
// only while the map shows the selection's year; types such as "(T)" and
// letter case do not count as a difference.
const censusNames = useMemo(() => {
  const out = { focal: null, ref: null };
  if (!mapView || mapView.year !== state.year) return out;
  const base = (t) => String(t ?? "").replace(/\s+-\s+(CSD|CD|CMA|PR|CT)\b.*$/, "")
    .replace(/\s*\([^)]*\)\s*$/, "").trim().toLowerCase();
  const nameOf = (geosid, label) => {
    if (!geosid || !label) return null;
    const f = mapView.geometry.features.find((x) => String(x.properties?.geosid) === String(geosid));
    const name = f?.properties?.geoname;
    return name && base(name) !== base(label) ? name : null;
  };
  return { focal: nameOf(state.geosid, effectiveFocalLabel), ref: nameOf(effectiveRefGeosid, effectiveRefLabel) };
}, [mapView, state.year, state.geosid, effectiveFocalLabel, effectiveRefGeosid, effectiveRefLabel]);
const [biCell, setBiCell] = useState(null);   // legend cell in focus: { i, j } | null

// A pick from the URL has no label until a list carries it; once one has, the
// label is kept for the years that lack the variable.
const code2Listed = code2Options.find((c) => c.t_code === state.code2)?.t_name;
useEffect(() => {
  if (code2Listed && code2Listed !== state.code2Label) dispatch({ type: "setCode2", code: state.code2, label: code2Listed });
}, [code2Listed, state.code2, state.code2Label]);
const code2Name = code2Listed ?? (state.code2Label || "the second variable");
const firstName = state.codeLabel || state.t_code || "the first variable";
// Why the map is showing one variable although a second is chosen, if it is.
const secondNotice = (() => {
  if (!secondCode) return null;
  if (secondCode === state.t_code) return "Choose a different second variable: this is the same as the first.";
  const b = mapView?.bivariate;
  if (mapView?.secondFailed) return `Couldn't load ${code2Name}. Showing ${firstName} alone.`;
  if (secondIsCount) return `${code2Name[0].toUpperCase()}${code2Name.slice(1)} can't be shown as a percent in ${state.year}. Showing ${firstName} alone.`;
  if (!b || b.usable) return null;
  if (b.reason === "empty") return `${code2Name[0].toUpperCase()}${code2Name.slice(1)} is not tabulated for ${LEVEL_NAME[state.level]} in ${state.year}. Showing ${firstName} alone until a year that carries it.`;
  const who = b.unusable === "first" ? firstName : b.unusable === "second" ? code2Name : "These variables";
  return `${who}: too few places differ to compare. Showing ${firstName} alone.`;
})();
const sameThemeNote = secondCode && state.theme2 === state.theme && state.themeType !== "nc"
  ? "Two categories of one total are partly related by construction."
  : null;

// Rows for the non-count histogram (NCPlot): geoname from geometry properties,
// value from the local join.  Derived from the committed map view so the
// histogram stays consistent with what the map shows during transitions.
const ncRows = useMemo(() => {
  if (!mapView) return null;
  const rows = mapView.geometry.features.map((f) => {
    const p = f.properties || {};
    return {
      geosid: p.geosid,
      geoname: p.geoname,
      prname: ctCmaNames?.[String(p.geosid)] ?? p.prname,
      value: mapView.values.get(String(p.geosid)) ?? null,
    };
  });
  // Split levels load by area, so the layer can hold only some units: the
  // histogram still covers every unit with a value (the id stands in for the
  // name of one not loaded yet; a tract's name is its number anyway).
  if (SPLIT_LEVELS.has(mapView.level)) {
    const have = new Set(rows.map((r) => String(r.geosid)));
    for (const [geosid, value] of mapView.values) {
      if (!have.has(String(geosid))) {
        rows.push({ geosid, geoname: String(geosid), prname: ctCmaNames?.[String(geosid)] ?? null, value });
      }
    }
  }
  return rows;
}, [mapView, ctCmaNames]);

useEffect(() => {
  // Only run this for categorical variables; a total-only theme (its total,
  // t_level 0, is the variable) has no categories to plot. Wait for the
  // theme's codes (codeLevel null until they land) to know which it is.
  if ((state.themeType !== "cat" && state.themeType !== "catm") || state.codeLevel == null || state.codeLevel === 0) {
    setCsPayload(null);
    return;
  }

  // Need these to be defined — and state.level must belong to the current
  // geosid (levelFor) so we never fire a wrong-level request mid-cascade.
  if (!state.level || !state.year || !state.theme || !state.geosid || levelFor !== state.geosid) {
    setCsPayload(null);
    return;
  }
  // A cleared comparison must vanish now, not when the refetch lands (or
  // never, if it fails): strip the old ref series from the payload in place.
  if (!effectiveRefGeosid) setCsPayload((p) => (p && p.ref ? { ...p, ref: null } : p));

  const controller = new AbortController();

  async function fetchCatPlot() {
    try {
      const url = new URL(`${API_BASE}/api/cs-plot`); // <-- change path if needed
      url.searchParams.set("level", String(state.level));
      url.searchParams.set("year", String(state.year));
      url.searchParams.set("t_theme", state.theme);
      url.searchParams.set("geosid", state.geosid);
      if (effectiveRefGeosid) {
        url.searchParams.set("ref_geosid", effectiveRefGeosid);
      }

      const res = await apiFetch(url, { signal: controller.signal });
      if (!res.ok) {
        console.error("cs-plot fetch failed, status:", res.status);
        setCsPayload(null);
        return;
      }

      const data = await res.json();
      if (import.meta.env.DEV) console.log("[cs-plot] frontend data:", data);

      // Very light sanity check: must have categories
      if (data && Array.isArray(data.categories) && data.categories.length > 0) {
        setCsPayload(data);
      } else {
        setCsPayload(null);
      }
    } catch (err) {
      if (err.name !== "AbortError") {
        console.error("cs-plot fetch error:", err);
        setCsPayload(null);
      }
    }
  }

  fetchCatPlot();
  return () => controller.abort();
}, [
  state.themeType,
  state.codeLevel,
  state.level,
  state.year,
  state.theme,
  state.geosid,
  levelFor,
  effectiveRefGeosid,
]);


const [osPayload, setOsPayload] = useState(null);

useEffect(() => {
  // Only relevant for ordinal / ordered categorical themes
  if (state.themeType !== "ord" && state.themeType !== "ordc") {
    setOsPayload(null);
    return;
  }

  // Need these to be defined — and state.level must belong to the current
  // geosid (levelFor) so we never fire a wrong-level request mid-cascade.
  if (!state.level || !state.year || !state.theme || !state.geosid || levelFor !== state.geosid) {
    setOsPayload(null);
    return;
  }
  if (!effectiveRefGeosid) setOsPayload((p) => (p && p.ref ? { ...p, ref: null } : p));

  const controller = new AbortController();

  async function fetchOrdPlot() {
    try {
      const url = new URL(`${API_BASE}/api/os-plot`);
      url.searchParams.set("level", String(state.level));
      url.searchParams.set("year", String(state.year));
      url.searchParams.set("t_theme", state.theme);
      url.searchParams.set("geosid", state.geosid);
      if (effectiveRefGeosid) {
        url.searchParams.set("ref_geosid", effectiveRefGeosid);
      }

      const res = await apiFetch(url, { signal: controller.signal });
      if (!res.ok) {
        console.error("os-plot fetch failed, status:", res.status);
        setOsPayload(null);
        return;
      }

      const data = await res.json();
      if (import.meta.env.DEV) console.log("[os-plot] frontend data:", data);

      if (
        data &&
        Array.isArray(data.categories) &&
        data.categories.length > 0
      ) {
        // Store raw backend shape; we'll wrap labels when we render
        setOsPayload(data);
      } else {
        setOsPayload(null);
      }
    } catch (err) {
      if (err.name !== "AbortError") {
        console.error("os-plot fetch error:", err);
        setOsPayload(null);
      }
    }
  }

  fetchOrdPlot();
  return () => controller.abort();
}, [
  state.themeType,
  state.level,
  state.year,
  state.theme,
  state.geosid,
  levelFor,
  effectiveRefGeosid,
]);

// Reset auto-select guard whenever the theme changes so the next payload
// load triggers a fresh best-code selection.
useEffect(() => {
  autoSelectThemeRef.current = null;
}, [state.theme]);

// Auto-select the variable with the highest focal value — categorical themes.
// csPayload.categories includes t_code + focal_pct per category.
const autoSelectFromCs = useEffectEvent(() => {
  if (!csPayload?.categories?.length) return;
  if (autoSelectThemeRef.current === state.theme) return;
  autoSelectThemeRef.current = state.theme;

  const best = csPayload.categories.reduce((a, b) =>
    (Number(b.focal_pct) || 0) > (Number(a.focal_pct) || 0) ? b : a
  );

  if (best.t_code && best.t_code !== state.t_code) {
    const found = codeOptions.find((c) => c.t_code === best.t_code);
    dispatch({
      type: "setCode",
      t_code: best.t_code,
      codeLabel: found?.t_name ?? best.t_name ?? best.t_code,
      codeLevel: found?.t_level ?? null,
    });
  }
});
useEffect(() => { autoSelectFromCs(); }, [csPayload]);

// Auto-select the variable with the highest focal value — ordinal themes.
// osPayload.categories contains t_name labels; match back via codeOptions.
const autoSelectFromOs = useEffectEvent(() => {
  if (!osPayload?.focal?.length) return;
  if (!codeOptions?.length) return;
  if (autoSelectThemeRef.current === state.theme) return;
  autoSelectThemeRef.current = state.theme;

  const focalNums = osPayload.focal.map((v) =>
    v != null && Number.isFinite(Number(v)) ? Number(v) : -Infinity
  );
  const maxIdx = focalNums.indexOf(Math.max(...focalNums));

  if (maxIdx >= 0 && maxIdx < osPayload.categories.length) {
    const bestName = osPayload.categories[maxIdx];
    const found = codeOptions.find((c) => c.t_name === bestName);
    if (found && found.t_code !== state.t_code) {
      dispatch({
        type: "setCode",
        t_code: found.t_code,
        codeLabel: found.t_name ?? found.t_code,
        codeLevel: found.t_level ?? null,
      });
    }
  }
});
useEffect(() => { autoSelectFromOs(); }, [osPayload, codeOptions]);

// NOTE: valueMode is no longer force-normalized when the variable's nc-ness
// changes.  state.valueMode holds the user's preference; effectiveValueMode
// (derived above) governs display.  The old normalization effect dispatched
// mid-cascade and triggered redundant full map refetches.

    const [ncRefValue, setNcRefValue] = useState(null);

    useEffect(() => {
      // Only fetch a non-count reference value when:
      // - this is a non-count theme OR a non-count category, AND
      // - we have refGeosid, year, and t_code.
      if (
        !isNonCountVariable ||
        !effectiveRefGeosid ||
        !state.year ||
        !state.t_code
      ) {
        setNcRefValue(null);
        return;
      }

      const controller = new AbortController();

      async function fetchNcRef() {
        try {
          const url = new URL(`${API_BASE}/api/nc-ref-value`);
          url.searchParams.set("geosid", effectiveRefGeosid);
          url.searchParams.set("year", String(state.year));
          url.searchParams.set("t_code", state.t_code);
          // Only reached for non-count variables, which are always raw.
          url.searchParams.set("value_mode", "raw");

          const res = await apiFetch(url.toString(), { signal: controller.signal });
          if (!res.ok) {
            console.error(
              "nc-ref-value failed:",
              res.status,
              await res.text()
            );
            setNcRefValue(null);
            return;
          }

          const payload = await res.json();

          // payload looks like { value, raw_value, denom_value }
          const v =
            payload && payload.value != null
              ? Number(payload.value)
              : null;

          setNcRefValue(Number.isFinite(v) ? v : null);
        } catch (err) {
          if (err.name !== "AbortError") {
            console.error("Error fetching nc-ref-value:", err);
            setNcRefValue(null);
          }
        }
      }

      fetchNcRef();

      return () => controller.abort();
    }, [
      isNonCountVariable,
      effectiveRefGeosid,
      state.year,
      state.t_code,
    ]);

  useEffect(() => {
  // Need at least focal geosid, year and t_code
  if (!state.geosid || !state.year || !state.t_code) {
    setSeriesPayload(null);
    return;
  }

  const controller = new AbortController();

  async function fetchSeries() {
    try {
      const url = new URL(`${API_BASE}/api/series`);
      url.searchParams.set("focal_geosid", state.geosid);
      if (effectiveRefGeosid) {
        url.searchParams.set("ref_geosid", effectiveRefGeosid);
      }
      url.searchParams.set("year", String(state.year));
      url.searchParams.set("t_code", state.t_code);
      url.searchParams.set("value_mode", effectiveValueMode);

      if (import.meta.env.DEV) console.log("[series] fetching", { focal_geosid: state.geosid, ref_geosid: effectiveRefGeosid, year: state.year, t_code: state.t_code, value_mode: effectiveValueMode });

      const res = await apiFetch(url, { signal: controller.signal });
      if (!res.ok) {
        console.error(
          "/api/series failed:",
          res.status,
          await res.text()
        );
        setSeriesPayload(null);
        return;
      }

      const data = await res.json();
      setSeriesPayload(data);
    } catch (err) {
      if (err.name !== "AbortError") {
        console.error("Error fetching series:", err);
        setSeriesPayload(null);
      }
    }
  }

  fetchSeries();
  return () => controller.abort();
}, [
  state.geosid,
  effectiveRefGeosid,
  state.year,
  state.t_code,
  effectiveValueMode,
]);


useEffect(() => {
  if (import.meta.env.DEV) {
    window.appDebug = { state, topicOptions, csPayload, osPayload };
  }
}, [state, topicOptions, csPayload, osPayload]);






  return (
    <AppShell
      header={{ height: 48 }}
      navbar={{
        width: searchColWidth,
        breakpoint: "sm",
        collapsed: { desktop: !searchColOpen, mobile: !searchColOpen },
      }}
    >
      {/* ── Skip link: first Tab stop; hidden until focused (theme.css .skip-link) ── */}
      <a
        className="skip-link"
        href="#main-content"
        onClick={(e) => {
          // On the map page go straight to the map, whose arrow keys pan it;
          // otherwise to the start of the main region.
          const target = (activePage === "map" && document.querySelector("#main-content .leaflet-container"))
            || document.getElementById("main-content");
          if (target) { e.preventDefault(); target.focus(); }
        }}
      >{activePage === "map" ? "Skip to map" : "Skip to content"}</a>

      {/* ── Header ── */}
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between">
          <Group gap="xs">
            <Group gap={8} align="baseline" wrap="nowrap">
              <Title
                order={1}
                style={{
                  fontFamily: "'Lora', Georgia, 'Times New Roman', serif",
                  fontWeight: 700,
                  fontSize: "1.75rem",
                  lineHeight: 1.15,
                  letterSpacing: "0.02em",
                  color: colorScheme === "dark" ? COLOR_BRAND_DARK : COLOR_BRAND,
                }}
              >UNI·CEN<VisuallyHidden> Canadian Census Observatory</VisuallyHidden></Title>
              <Text size="md" c="dimmed" visibleFrom="sm" aria-hidden="true" style={{ whiteSpace: "nowrap" }}>Canadian Census Observatory</Text>
            </Group>
          </Group>

          <Group gap="xs">
            <Button
              variant={activePage === "map" ? "filled" : "subtle"}
              size="xs"
              onClick={() => setActivePage("map")}
            >Map</Button>
            <Button
              variant={activePage === "about" ? "filled" : "subtle"}
              size="xs"
              onClick={() => setActivePage("about")}
            >About</Button>
            <Divider orientation="vertical" style={{ height: 38, alignSelf: "center" }} />
            <ActionIcon
              variant="subtle"
              onClick={toggleColorScheme}
              title={colorScheme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
            >
              {colorScheme === "dark" ? <IconSun size={20} /> : <IconMoon size={20} />}
            </ActionIcon>
            <ActionIcon
              variant="subtle"
              onClick={() => setShowHelpOverlay((o) => !o)}
              title="Show interface guide"
            >
              <IconInfoCircle size={20} />
            </ActionIcon>
          </Group>
        </Group>
      </AppShell.Header>

      {/* ── Search column (left) ── */}
      <AppShell.Navbar p="xs">
        <ResizeHandle
          side="right"
          currentWidth={searchColWidth}
          onResize={setSearchColWidth}
          onCollapse={() => setSearchColOpen(o => !o)}
        />
        {/* The panel's own close control. The map-edge filter button brings it
            back; the resize handle also collapses on a click without a drag. */}
        <AppShell.Section>
          <Group justify="space-between" wrap="nowrap" mb={4}>
            <Text size="sm" fw={700}>Select variable, level and year</Text>
            <ActionIcon
              variant="subtle"
              size="sm"
              onClick={() => setSearchColOpen(false)}
              title="Hide the selector panel"
              style={{ color: "var(--mantine-color-blue-6)" }}
            >
              <FaIcon icon={faCircleChevronLeft} size={16} />
            </ActionIcon>
          </Group>
        </AppShell.Section>

        <AppShell.Section grow component={ScrollArea}>
          <Stack gap="sm">

            {/* Select variable */}
            <div ref={helpVariableRef}>
              <Text size="xs" c="dimmed" mb={4}>
                Select a theme and then a variable within that theme. Not all themes and variables exist in all years. Only available combinations will be shown. 
              </Text>
              <Select
                label="Theme"
                size="xs"
                searchable
                value={state.theme || null}
                onChange={(value) => {
                  if (!value) return;
                  const opt = topicOptions.find((o) => o.value === value);
                  dispatch({ type: "setTheme", theme: value, themeLabel: opt?.label ?? value, themeType: opt?.t_type ?? null });
                }}
                data={topicOptions.map((opt) => ({ value: opt.value, label: opt.label }))}
                placeholder="Select theme…"
                nothingFoundMessage="No themes found"
              />

              <VariableTree
                options={codeOptions}
                value={state.t_code || null}
                // Every pick is intended, the re-pick of a shown fallback
                // included: that is how the user adopts it.
                onSelect={(value) => {
                  if (!value) return;
                  const selected = codeOptions.find((c) => c.t_code === value);
                  dispatch({ type: "setCode", t_code: value, codeLabel: selected?.t_name ?? value, codeLevel: selected?.t_level ?? null, intended: true });
                }}
                placeholder={codeOptions.length === 0
                  ? (state.level && state.theme && state.year ? "Loading…" : "Select theme and year first")
                  : "Select variable…"}
                disabled={codeOptions.length === 0}
              />
              {derivedNote && (
                <Text size="xs" c="dimmed" mt={4}>{derivedNote}</Text>
              )}
              {codeFallback && (
                <Text size="xs" c="dimmed" mt={4}>
                  {state.intendedLabel} is not tabulated for {LEVEL_NAME[state.level]} in {state.year}.
                  Showing {state.codeLabel} until a year that carries it is selected.
                </Text>
              )}

              <div ref={helpSecondRef} style={{ marginTop: "var(--mantine-spacing-xs)" }}>
              <Switch
                size="xs"
                label="Compare with a second variable"
                withThumbIndicator={false}
                checked={secondActive}
                disabled={!secondAllowed}
                onChange={(e) => { setBiCell(null); dispatch({ type: "setSecondOn", on: e.currentTarget.checked }); }}
              />
              </div>
              {!secondAllowed && (
                <Text size="xs" c="dimmed" mt={4}>
                  {isNonCountVariable
                    ? "Comparison needs a percentage or a measure such as a median or density, not a count."
                    : "Comparing needs Display options set to Percent."}
                </Text>
              )}
              {secondActive && (
                <div style={{ borderLeft: "2px solid var(--mantine-color-blue-6)", paddingLeft: 8, marginTop: 6 }}>
                  <Select
                    label="Second theme"
                    size="xs"
                    searchable
                    value={state.theme2}
                    onChange={(value) => { if (value) { setBiCell(null); dispatch({ type: "setTheme2", theme: value }); } }}
                    data={topicOptions.map((opt) => ({ value: opt.value, label: opt.label }))}
                    placeholder="Select theme…"
                    nothingFoundMessage="No themes found"
                  />
                  <Select
                    label="Second variable"
                    size="xs"
                    mt={4}
                    searchable
                    allowDeselect={false}
                    value={state.code2}
                    onChange={(value) => {
                      if (!value) return;
                      setBiCell(null);
                      dispatch({ type: "setCode2", code: value, label: code2Options.find((c) => c.t_code === value)?.t_name ?? value });
                    }}
                    data={[
                      ...code2Options
                        // A total (t_level 0) is a count: not comparable.
                        .filter((c) => c.t_code !== state.t_code && Number(c.t_level) !== 0)
                        .sort((a, b) => (a.t_name ?? a.t_code).localeCompare(b.t_name ?? b.t_code, "en", { sensitivity: "base" }))
                        .map((c) => ({ value: c.t_code, label: c.t_name ?? c.t_code })),
                      // Kept selectable where this year lacks it, so the field still names the pick.
                      ...(state.code2 && !code2Options.some((c) => c.t_code === state.code2)
                        ? [{ value: state.code2, label: state.code2Label || state.code2 }] : []),
                    ]}
                    placeholder={state.theme2 ? "Select variable…" : "Select theme first"}
                    disabled={!state.theme2}
                    nothingFoundMessage="No variables found"
                  />
                  {secondNotice && <Text size="xs" c="dimmed" mt={4}>{secondNotice}</Text>}
                  {sameThemeNote && !secondNotice && <Text size="xs" c="dimmed" mt={4}>{sameThemeNote}</Text>}
                </div>
              )}

              {/* Level sits between Variable and Year: the year list depends on
                  it, and the geography search below it is scoped by it. Only
                  levels carrying the current variable in the current year are
                  enabled, so a switch never loses either. Switching clears the
                  selected geographies — their units belong to the old level. */}
              <Text size="xs" fw={600} mt="xs" mb={2}>Level</Text>
              <SegmentedControl
                className="level-control"
                size="xs"
                fullWidth
                color="blue"
                value={state.level ? String(state.level) : null}
                onChange={(v) => {
                  const level = Number(v);
                  if (!level || level === state.level) return;
                  clearPlace();
                  clearRef();
                  dispatch({ type: "setLevel", level });
                }}
                data={[1, 2, 3, 4, 5].map((lv) => ({
                  value: String(lv),
                  label: LEVEL_LABEL[lv].toUpperCase(),
                  disabled: codeLevels.length > 0 && !codeLevels.includes(lv),
                }))}
              />
              <Text size="xs" c="dimmed" mt={4}>
                {state.geosid || effectiveRefGeosid
                  ? "Changing level clears the selected geographies."
                  : `Showing all ${LEVEL_NAME[state.level] ?? LEVEL_LABEL[state.level] ?? "areas"}.${codeLevels.length > 0 && codeLevels.length < 5 ? ` Greyed levels do not carry this variable in ${state.year}.` : ""}`}
              </Text>

              {/* Year stays a pulldown. The button beside it opens the coverage
                  strip, which answers what the pulldown cannot: for this
                  variable, which census years exist at all. */}
              <div style={{ display: "flex", gap: 6, alignItems: "flex-end", marginTop: "var(--mantine-spacing-xs)" }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <Select
                    label="Year"
                    size="xs"
                    searchable
                    value={state.year?.toString() || null}
                    onChange={(value) => { if (value) changeYear(parseInt(value, 10)); }}
                    data={themeYears.map(y => ({ value: y.toString(), label: y.toString(), dim: !availableYearSet.has(y) }))}
                    renderOption={({ option }) => (
                      <Text size="xs" c={option.dim ? "dimmed" : undefined}>
                        {option.label}{option.dim ? " \u00b7 variable not tabulated" : ""}
                      </Text>
                    )}
                    placeholder="No years available"
                    disabled={geoYears.length === 0 && yearOptions.length === 0}
                    nothingFoundMessage="No years found"
                  />
                </div>
                <ActionIcon
                  ref={yearBtnRef}
                  size={30}
                  variant={yearCoverageOpen ? "filled" : "default"}
                  disabled={codeYears.census.length === 0}
                  onClick={() => {
                    const btn = yearBtnRef.current;
                    const map = helpMapRef.current;
                    if (btn && map) {
                      const b = btn.getBoundingClientRect();
                      const m = map.getBoundingClientRect();
                      // Align the strip's AXIS LINE with the button's centre --
                      // the line is what the button is "on", not the panel box.
                      // Panel border (1) + padding-top (8) sit above the strip.
                      const axisOffset = 1 + 8 + COVERAGE_AXIS_Y;
                      const raw = b.top - m.top + b.height / 2 - axisOffset;
                      setCoverageTop(Math.max(12, Math.min(raw, m.height - 120)));
                    }
                    setYearCoverageOpen((o) => !o);
                  }}
                  title="Show which years have data for this variable"
                  style={{ flexShrink: 0 }}
                >
                  <FaIcon icon={faCalendar} size={15} />
                </ActionIcon>
              </div>
              {coverageSummary && (
                <Text size="xs" c="dimmed" mt={5}>{coverageSummary}</Text>
              )}
              {!secondCode && parentOnlyGroups.map((g) => (
                <Text size="xs" c="dimmed" mt={3} key={g.t_code}>
                  {`${g.years.join(", ")}: only `}
                  <UnstyledButton
                    onClick={() => dispatch({ type: "setCode", t_code: g.t_code, codeLabel: g.t_name, codeLevel: null, intended: true })}
                    title={`Show ${g.t_name}`}
                    style={{ fontSize: "inherit", color: "var(--mantine-color-anchor)", textDecoration: "underline", textUnderlineOffset: 2 }}
                  >{g.t_name}</UnstyledButton>
                  {" is published."}
                </Text>
              ))}
              {yearNotice && (
                <Text size="xs" c="orange" mt={5} role="status">{yearNotice}</Text>
              )}
            </div>

            {/*<Divider />*>}

            {/* Focal geography */}
            <div ref={helpGeoSearchRef}>
              <Text size="sm" fw={600} mb={4}>Select geography</Text>
              <Text size="xs" c="dimmed" mb={4}>
                Enter a place name, postal code to find a census tract, or census geography id code (geosid)
              </Text>
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <Select
                    size="xs"
                    aria-label="Select geography"
                    placeholder="Enter place name, postal code, or geosid…"
                    searchable
                    clearable
                    allowDeselect={false}
                    value={
                      state.geosid
                        ? (optionIndexFor(geoOptions, state.geosid, state.year) >= 0
                            ? String(optionIndexFor(geoOptions, state.geosid, state.year))
                            : "__selected__")
                        : null
                    }
                    searchValue={geoSearch}
                    onSearchChange={setGeoSearch}
                    onChange={(val) => {
                      if (!val) { clearPlace(); return; }
                      if (val === "__selected__") return;
                      const found = geoOptions[parseInt(val, 10)];
                      if (found) selectSearchEntry(found, "focal");
                    }}
                    data={[
                      ...(state.geosid && optionIndexFor(geoOptions, state.geosid, state.year) < 0
                        ? [{ value: "__selected__", label: selectedGeoLabel || state.geosid }]
                        : []),
                      ...geoOptions.map((g, i) => ({ value: String(i), label: geoOptionLabel(g.label, g.geosid) })),
                    ]}
                    filter={({ options }) => options}
                    nothingFoundMessage={geoSearch.trim() ? geoStatus : "Type to search…"}
                    comboboxProps={{ zIndex: 1000 }}
                  />
                </div>
                {/* Numbered like the place everywhere it is named (PlaceBadge):
                    a click zooms the map to it. */}
                <ActionIcon
                  size={28}
                  radius="xl"
                  title="Zoom map to geography 1"
                  aria-label="Zoom map to geography 1"
                  disabled={!state.geosid}
                  onClick={() => setFocalZoomSeq(s => s + 1)}
                  style={{
                    flexShrink: 0,
                    backgroundColor: state.geosid ? seriesColors(colorScheme).focal : undefined,
                    color: state.geosid ? "#ffffff" : undefined,
                    border: "none",
                    fontSize: 14,
                    fontWeight: 700,
                  }}
                >
                  1
                </ActionIcon>
                <ActionIcon
                  size={28}
                  // Pressed while its card is open; a second click closes it.
                  variant={cardFor === "focal" ? "filled" : "default"}
                  title={cardFor === "focal" ? "Close the timeline" : "Show this place across census years"}
                  aria-label="Show geography 1 across census years"
                  aria-pressed={cardFor === "focal"}
                  disabled={!state.geosid}
                  onClick={() => setCardFor((c) => (c === "focal" ? null : "focal"))}
                  style={{ borderRadius: 6, flexShrink: 0 }}
                >
                  <IconInfoCircle size={16} />
                </ActionIcon>
              </div>
            </div>

            {/*<Divider />*/}

            {/* Second geography: folds out from its toggle, as the second
                variable does. Off hides it and keeps it (refOn); a pick in the
                box or a Shift+click on the map turns it on. */}
            {/* The Stack's sm gap pulled in to xs: the same gap as between
                Variable and "Compare with a second variable". */}
            <div ref={helpRefGeoRef} style={{ marginTop: "calc(var(--mantine-spacing-xs) - var(--mantine-spacing-sm))" }}>
              <Switch
                size="xs"
                label="Add a second geography"
                withThumbIndicator={false}
                checked={state.refOn}
                onChange={(e) => dispatch({ type: "setRefOn", on: e.currentTarget.checked })}
              />
              {state.refOn && (
              <div style={{ borderLeft: `2px solid ${seriesColors(colorScheme).ref}`, paddingLeft: 8, marginTop: 6 }}>
              <Text size="xs" fw={600}>Second geography</Text>
              <Text size="xs" c="dimmed" mb={4}>
                Shift+click map to set or clear.
              </Text>
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <Select
                    size="xs"
                    aria-label="Second geography"
                    placeholder="Enter place name, postal code, or geosid…"
                    searchable
                    clearable
                    allowDeselect={false}
                    value={
                      state.refGeosid
                        ? (optionIndexFor(refGeoOptions, state.refGeosid, state.year) >= 0
                            ? String(optionIndexFor(refGeoOptions, state.refGeosid, state.year))
                            : "__ref_selected__")
                        : null
                    }
                    searchValue={refSearch}
                    onSearchChange={setRefSearch}
                    onChange={(val) => {
                      if (!val) { clearRef(); return; }
                      if (val === "__ref_selected__") return;
                      const found = refGeoOptions[parseInt(val, 10)];
                      if (found) selectSearchEntry(found, "ref");
                    }}
                    data={[
                      // Sentinel: keep the explicit user selection visible when not in search results
                      ...(state.refGeosid && optionIndexFor(refGeoOptions, state.refGeosid, state.year) < 0
                        ? [{ value: "__ref_selected__", label: selectedRefLabel || state.refLabel || state.refGeosid }]
                        : []),
                      ...refGeoOptions.map((g, i) => ({ value: String(i), label: geoOptionLabel(g.label, g.geosid) })),
                    ]}
                    filter={({ options }) => options}
                    nothingFoundMessage={refSearch.trim() ? refGeoStatus : "Enter place name, postal code, or geosid…"}
                    comboboxProps={{ zIndex: 1000 }}
                  />
                </div>
                <ActionIcon
                  size={28}
                  radius="xl"
                  title="Zoom map to geography 2"
                  aria-label="Zoom map to geography 2"
                  disabled={!effectiveRefGeosid}
                  onClick={() => setRefZoomSeq(s => s + 1)}
                  style={{
                    flexShrink: 0,
                    backgroundColor: effectiveRefGeosid ? seriesColors(colorScheme).ref : undefined,
                    color: effectiveRefGeosid ? "#ffffff" : undefined,
                    border: "none",
                    fontSize: 14,
                    fontWeight: 700,
                  }}
                >
                  2
                </ActionIcon>
                <ActionIcon
                  size={28}
                  // Pressed while its card is open; a second click closes it.
                  variant={cardFor === "ref" ? "filled" : "default"}
                  title={cardFor === "ref" ? "Close the timeline" : "Show this place across census years"}
                  aria-label="Show geography 2 across census years"
                  aria-pressed={cardFor === "ref"}
                  disabled={!effectiveRefGeosid}
                  onClick={() => setCardFor((c) => (c === "ref" ? null : "ref"))}
                  style={{ borderRadius: 6, flexShrink: 0 }}
                >
                  <IconInfoCircle size={16} />
                </ActionIcon>
              </div>
              </div>
              )}
            </div>

            {/*<Divider />*>}

            {/* Toggles */}
            <div ref={helpDisplayOptsRef}>
              <Text size="sm" fw={600} mb={4}>Display options</Text>
              {/* A segmented control rather than a switch: the switch signalled
                  "unavailable" by dimming its own label to #adb5bd (2.07:1), which
                  made the *current* value the least readable text in the panel.
                  Here the disabled half keeps full-contrast text and carries a lock. */}
              <SegmentedControl
                size="xs"
                fullWidth
                color="blue"
                value={effectiveValueMode === "percent" ? "percent" : "raw"}
                onChange={(value) => dispatch({ type: "setValueMode", valueMode: value })}
                data={[
                  { value: "raw", label: "Absolute" },
                  {
                    value: "percent",
                    disabled: isNonCountVariable,
                    label: (
                      <Group gap={5} justify="center" wrap="nowrap">
                        {isNonCountVariable && <IconLock size={12} stroke={2.2} />}
                        <span>Percent</span>
                      </Group>
                    ),
                  },
                ]}
              />
              {isNonCountVariable && (
                <Text size="xs" c="dimmed" mt={4}>
                  {state.codeLevel === 0
                    ? "Percent is unavailable for totals."
                    : "Percent is unavailable for non-count measures."}
                </Text>
              )}

              {/*<Switch
                size="xs"
                mt="xs"
                label={`Scale: ${state.useLogScale && state.valueMode !== "percent" ? "Log" : "Linear"}`}
                checked={state.useLogScale}
                disabled={state.valueMode === "percent"}
                onChange={(e) => dispatch({ type: "setLogScale", useLogScale: e.currentTarget.checked })}
                styles={{ track: { backgroundColor: state.useLogScale ? "var(--mantine-color-red-6)" : "var(--mantine-color-blue-6)", borderColor: state.useLogScale ? "var(--mantine-color-red-6)" : "var(--mantine-color-blue-6)" } }}
              />
              {state.valueMode === "percent" && (
                <Text size="xs" c="dimmed" mt={2}>Log scale available for non-count variables only.</Text>
              )}
              */}

              <Switch
                size="xs"
                mt="xs"
                label="Base map"
                withThumbIndicator={false}
                checked={showBasemap}
                onChange={(e) => setShowBasemap(e.currentTarget.checked)}
              />
            </div>

          </Stack>
        </AppShell.Section>

        {/* Panel foot — reclaims the 22px footer bar the app used to spend on
            rarely-read strings. Full credits are on the About page; the basemap
            credit stays on the map, since ODbL and CARTO both require it to
            remain visible. */}
        <AppShell.Section>
          <Divider mb={8} />
          <Text c="dimmed" style={{ fontSize: 9, lineHeight: 1.45 }}>
            App {APP_VERSION} · updated {APP_LAST_UPDATED}<br />
            Census data updated {DATA_LAST_UPDATED}
          </Text>
        </AppShell.Section>
      </AppShell.Navbar>

      {/* ── Main: map or static pages ── */}
      <AppShell.Main id="main-content" tabIndex={-1} style={{
        paddingTop: "var(--app-shell-header-height)",
        paddingLeft: searchColOpen ? "var(--app-shell-navbar-width)" : 0,
      }}>
        {activePage === "map" ? (
          // position:relative scopes the floating cards to the map area.
          // Explicit height prevents the absolutely-positioned floating cards
          // from creating a scrollable overflow region.
          <div ref={helpMapRef} style={{
            position: "relative",
            height: "calc(100vh - var(--app-shell-header-height))",
            overflow: "hidden",
            display: "flex",
          }}>
          <div style={{ position: "relative", flex: 1, minWidth: 0, height: "100%" }}>
          <ChoroplethMap
            ref={helpLegendRef}
            geometry={mapView?.geometry ?? null}
            geometryKey={mapView?.geometryKey ?? ""}
            onViewportChange={handleViewport}
            onSelectionSettled={handleSelectionSettled}
            values={mapView?.values ?? null}
            values2={mapBivariate ? mapView.values2 : null}
            bivariate={mapBivariate}
            secondLabel={code2Name}
            xPercent={xPercent}
            yPercent={yPercent}
            highlightCell={mapBivariate ? biCell : null}
            onHighlightCell={setBiCell}
            level={mapView?.level ?? null}
            year={mapView?.year ?? null}
            provincesFC={provincesFC}
            ctCmaNames={ctCmaNames}
            theme={state.theme}
            themeLabel={state.themeLabel ?? ""}
            code={state.t_code}
            codeLabel={state.codeLabel ?? ""}
            valueMode={effectiveValueMode}
            useLogScale={logForNc}
            showBasemap={showBasemap}
            layoutKey={`${searchColOpen}-${searchColWidth}-${plotsOpen}-${effectivePlotsWidth}`}
            selectorsOpen={searchColOpen}
            plotsOpen={plotsOpen}
            onOpenSelectors={() => setSearchColOpen(true)}
            onOpenPlots={() => setPlotsOpen(true)}
            // Highlight (and zoom to) the selection only once the map DRAWS the
            // layer of the selected YEAR (mapView, not geometryPayload: the map
            // waits for matching values before it swaps layers). Before 1981 a code names a different
            // place in each census, so applying 1891's geosid to the 1861 layer
            // still on screen would outline — and zoom to — the wrong unit
            // (3540002 is Barton in 1861 and Beckwith in 1891).
            selectedGeosid={mapView?.year === state.year ? state.geosid : null}
            selectedRefGeosid={mapView?.year === state.year ? effectiveRefGeosid : null}
            onSelectGeosid={(geosid, geoname) => {
              // The layer on screen is still the previous year's while a year
              // change loads: its codes name units of THAT year (review 5.4).
              if (mapView?.year !== stateRef.current.year) return;
              dispatch({ type: "setPlace", geosid });
              // Look up the unit's search-list entry so the Select label matches
              // the dropdown format exactly, preventing a search/render cycle.
              findEntryForUnit(geosid, stateRef.current.year)
                .then(({ matches, found }) => {
                  // A later click or search has replaced this unit (review 5.3).
                  if (stateRef.current.geosid !== geosid) return;
                  // No entry for this unit: keep the map's own name.
                  const label = found ? geoOptionLabel(found.label, found.geosid) : (geoname || geosid);
                  if (found) setGeoOptions(matches);
                  setSelectedGeoLabel(label);
                  setGeoSearch(label);
                })
                .catch(() => {
                  if (stateRef.current.geosid !== geosid) return;
                  setSelectedGeoLabel(geoname || geosid);
                  setGeoSearch("");
                });
            }}
            onSelectRefGeosid={(geosid, geoname) => {
              if (mapView?.year !== stateRef.current.year) return;   // see onSelectGeosid
              // Shift+click toggle: re-selecting the shown second geography
              // clears it (a hidden one is shown again instead, below).
              if (effectiveRefGeosid && String(effectiveRefGeosid) === String(geosid)) {
                clearRef();
                return;
              }
              dispatch({ type: "setRefPlace", geosid, label: geoname || geosid, on: true });
              // Same label bookkeeping as the focal handler: resolve the
              // dropdown-format label so the comparison Select displays it.
              findEntryForUnit(geosid, stateRef.current.year)
                .then(({ matches, found }) => {
                  // Cleared or replaced meanwhile: re-dispatching would undo that.
                  if (stateRef.current.refGeosid !== geosid) return;
                  const label = found ? geoOptionLabel(found.label, found.geosid) : (geoname || geosid);
                  if (found) {
                    setRefGeoOptions(matches);
                    dispatch({ type: "setRefPlace", geosid, label: found.label });
                  }
                  setSelectedRefLabel(label);
                  setRefSearch(label);   // see the focal handler: keep Mantine's text in sync
                })
                .catch(() => {
                  if (stateRef.current.refGeosid !== geosid) return;
                  setSelectedRefLabel(geoname || geosid);
                  setRefSearch("");
                });
            }}
            height="calc(100vh - var(--app-shell-header-height))"
            focalZoomSeq={focalZoomSeq}
            refZoomSeq={refZoomSeq}
            refPolygon={refPolygon}
          />

          {/* ── Year coverage flyout ──
              Flies out sideways from the button beside the Year field, across
              almost the full width of the map. Wide, because the buttons need
              the room: at sidebar width the tightest pair of census years
              collides. Carries nothing but the strip — the sidebar already
              states how many years the variable has. */}
          {yearCoverageOpen && (
            <div
              style={{
                position: "absolute",
                left: 12,
                right: 20,
                top: coverageTop,
                zIndex: 1200,
                display: "flex",
                alignItems: "center",
              }}
            >
              {/* Pointer back to the button that opened it. The second path
                  paints over the panel's own left border so the two read as
                  one shape rather than a triangle stuck to a box. */}
              <svg
                width="9"
                height="18"
                viewBox="0 0 9 18"
                style={{ display: "block", marginRight: -1, flexShrink: 0, position: "relative", zIndex: 1 }}
                aria-hidden="true"
              >
                <path d="M9 0L1 9L9 18Z" fill="var(--mantine-color-body)" stroke="var(--mantine-color-default-border)" strokeWidth="1" />
                <path d="M9 1V17" stroke="var(--mantine-color-body)" strokeWidth="2" />
              </svg>

              <div
                style={{
                  flex: 1,
                  minWidth: 0,
                  background: "var(--mantine-color-body)",
                  border: "1px solid var(--mantine-color-default-border)",
                  borderRadius: 10,
                  boxShadow: "rgba(0,0,0,0.22) 0 8px 28px 0",
                  padding: "8px 14px",
                  overflowX: "auto",
                }}
              >
                <YearCoverage
                  census={codeYears.census}
                  available={availableYears}
                  value={state.year}
                  onChange={(y) => changeYear(y)}
                  colorScheme={colorScheme}
                  width={coverageWidth}
                />
              </div>
            </div>
          )}

          </div>{/* end map column */}

          {/* ── Plots rail ── */}
          {plotsOpen && (
          <PlotsTray
            ref={plotsTrayRef}
            onToggle={() => setPlotsOpen(false)}
            width={effectivePlotsWidth}
            onResize={setPlotsWidth}
            colorScheme={colorScheme}
            themeLabel={state.themeLabel || state.theme}
            variableLabel={state.codeLabel}
            focalLabel={geoDisplayName(effectiveFocalLabel)}
            refLabel={geoDisplayName(effectiveRefLabel)}
            focalCensusName={censusNames.focal}
            refCensusName={censusNames.ref}
            year={state.year}
            hasFocal={!!state.geosid}
            hasRef={!!effectiveRefGeosid}
            profile={
              <PlotErrorBoundary resetKey={plotResetKey}>
                {csPayload && !isNonCountVariable && (
                  <CatPlot data={csPayload} hasRef={!!effectiveRefGeosid} />
                )}
                {osPayload && !isNonCountVariable && (
                  <OrdPlot
                    data={{
                      categories: osPayload.categories,
                      focal: osPayload.focal,
                      ref: effectiveRefGeosid ? osPayload.ref : null,
                      focalLabel: geoDisplayName(effectiveFocalLabel) || "Focal geography",
                      refLabel: geoDisplayName(effectiveRefLabel) || "Comparison geography",
                      themeLabel: state.themeLabel || state.theme,
                      year: state.year,
                    }}
                  />
                )}
                {isNonCountVariable && ncRows?.length > 0 && (
                  <NCPlot
                    rows={ncRows}
                    focalGeosid={state.geosid}
                    refGeosid={effectiveRefGeosid}
                    focalLabel={geoDisplayName(effectiveFocalLabel)}
                    refLabel={geoDisplayName(effectiveRefLabel) || "Comparison geography"}
                    refValueOverride={ncRefValue}
                    themeLabel={state.themeLabel ?? ""}
                    codeLabel={state.codeLabel ?? ""}
                    useLogScale={false}
                    year={state.year}
                  />
                )}
                {!csPayload && !osPayload
                  && !(isNonCountVariable && ncRows?.length > 0) && (
                  <Text size="xs" c="dimmed" ta="center" py="sm">
                    Select a geography and variable to see data here.
                  </Text>
                )}
              </PlotErrorBoundary>
            }
            relationship={mapBivariate ? (
              <div ref={helpBivariateRef}>
              <PlotErrorBoundary resetKey={`${plotResetKey}|${secondCode}`}>
                <BivariatePlot
                  bivariate={mapBivariate}
                  geometry={mapView.geometry}
                  xLabel={firstName}
                  yLabel={code2Name}
                  xPercent={xPercent}
                  yPercent={yPercent}
                  focalGeosid={state.geosid}
                  refGeosid={effectiveRefGeosid}
                  highlightCell={biCell}
                  onHighlightCell={setBiCell}
                />
              </PlotErrorBoundary>
              </div>
            ) : null}
            overTime={
              seriesPayload?.focal?.series?.length > 1 ? (
                <PlotErrorBoundary resetKey={plotResetKey}>
                  <LongitudinalPlot
                    seriesPayload={seriesPayload}
                    valueMode={effectiveValueMode}
                    useLogScale={false}
                    censusYears={codeYears.census}
                  />
                </PlotErrorBoundary>
              ) : (
                <Text size="xs" c="dimmed" ta="center" py="sm">
                  No longitudinal data available.
                </Text>
              )
            }
          />
          )}

          <UnitCard
            opened={Boolean(cardFor && (cardFor === "ref" ? effectiveRefGeosid : state.geosid))}
            onClose={() => setCardFor(null)}
            geosid={cardFor === "ref" ? effectiveRefGeosid : state.geosid}
            year={state.year}
            level={cardFor === "focal" && levelFor === state.geosid ? state.level : null}
            accent={seriesColors(colorScheme)[cardFor === "ref" ? "ref" : "focal"]}
            onJumpYear={(y) => changeYear(y)}
            // A grey track: that lineage becomes the primary geography, in the
            // census of the link (Scarborough 1996 from Toronto 2001); the
            // card follows it.
            onOpenNeighbour={cardFor === "focal" ? async (n, lvl) => {
              const span = n.first_year === n.last_year ? `${n.first_year}` : `${n.first_year}-${n.last_year}`;
              const lin = await getLineage(String(n.geosid), n.time, lvl);
              changeYear(n.time, { focal: { geosid: String(n.geosid),
                label: lin?.label ?? `${n.geoname ?? n.geosid} - ${(LEVEL_LABEL[lvl] ?? "").toUpperCase()} (${span})` } });
            } : null}
          />

          {showHelpOverlay && (
            <HelpOverlay
              steps={[
                { ref: helpVariableRef, title: "Theme, variable, level, and year", text: "Choose a census theme, a variable within it, the level of geography to map, and the year. The year list covers every census the theme exists in; years that do not tabulate your variable are dimmed. Choose one anyway and the map shows the theme's first variable, with a note under Variable, until you return to a year that carries yours. Greyed levels lack the variable in the chosen year, and changing level clears the selected geographies." },
                { ref: helpGeoSearchRef, title: "Select geography", text: "Find a place by name, postal code, or census geography id to focus the map on it. Picking a place at another level switches the level. The numbered button zooms the map to it; the place is marked 1 wherever it is named." },
                { ref: helpRefGeoRef, title: "Second geography", text: "Turn on \"Add a second geography\" to compare a second place against the first; it is marked 2 wherever it is named. Shift+click a map area to set it (this turns the toggle on). Turning the toggle off hides the second geography and keeps it for when you turn it back on." },
                { ref: helpDisplayOptsRef, title: "Display options", text: "Switch between percent and absolute values, and toggle the base map on or off." },
                { ref: helpMapRef, title: "The map", text: "Shows the selected variable across the map's geographies, shaded by value. Click a geography to select it." },
                { ref: helpLegendRef, title: "Legend", text: "Shows how map shading maps to values, and how areas with no data are marked. The toggle sets the classes: Deciles splits the places into ten groups of equal size; Percentage shades in fixed ten-point steps (0–10%, 10–20%, … 90–100%), so maps of different variables or years share one scale. Percentage is available when Display options is set to Percent." },
                { ref: plotsTrayRef, title: "Plots", text: "The profile of the selected geography and its change over census years, side by side. Collapse the tray with the chevron to give the map its full height back." },
                { ref: mapBivariate && plotsOpen ? helpBivariateRef : helpSecondRef, calloutHeight: 300, title: "Bivariate view", text: "\"Compare with a second variable\" colours the map by two variables at once. Each is split into four classes at its quartiles, giving 16 colours: teal deepens as the first variable rises, purple as the second rises, and dark means both are high. The plot in the right bar shows one dot per place over those colours, with white lines at the quartiles and a red line of best fit. Hover a band to find its places on the map. Correlations describe places, not individuals. Each variable must be a percentage (Display options set to Percent) or a measure such as a median, average or density; counts are left out because they mostly reflect population size." },
              ]}
              onClose={() => setShowHelpOverlay(false)}
            />
          )}
          </div>

        ) : (
          <React.Suspense fallback={null}>
            {activePage === "docs" ? <Documentation /> : <About />}
          </React.Suspense>
        )}
      </AppShell.Main>

    </AppShell>
  );
}
