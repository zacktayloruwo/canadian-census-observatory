// src/VariableTree.jsx
// The Variable box: a searchable pulldown that shows a theme's categories as a
// tree. Level-1 categories show first; a group with sub-categories has a
// chevron that opens it in place (click it, or ArrowRight / ArrowLeft on the
// highlighted row). Typing searches every depth and lists each match with the
// groups above it. Under the box, a breadcrumb names the groups above the
// chosen variable; each step selects that group.
//
// options: [{ t_code, t_name, t_level, t_parent?, derived?, derived_status? }]
// (from /api/codes). Without t_parent (a database built before the tree
// columns) every option is a root and the box is a plain searchable list.

import { useEffect, useMemo, useRef, useState } from "react";
import { Combobox, InputBase, Group, Text, UnstyledButton, useCombobox } from "@mantine/core";
import { IconChevronRight, IconChevronDown } from "@tabler/icons-react";

const byName = (a, b) =>
  (a.t_name ?? a.t_code).localeCompare(b.t_name ?? b.t_code, "en", { sensitivity: "base" });

function buildTree(options) {
  const byCode = new Map(options.map((o) => [o.t_code, o]));
  const parentOf = new Map();
  const kids = new Map();
  for (const o of options) {
    const p = o.t_parent && o.t_parent !== o.t_code && byCode.has(o.t_parent) ? o.t_parent : null;
    parentOf.set(o.t_code, p);
  }
  // Break any cycle (a data error) by cutting the link that closes it.
  for (const o of options) {
    const seen = new Set([o.t_code]);
    let p = parentOf.get(o.t_code);
    while (p) {
      if (seen.has(p)) { parentOf.set(o.t_code, null); break; }
      seen.add(p);
      p = parentOf.get(p);
    }
  }
  for (const o of options) {
    const p = parentOf.get(o.t_code) ?? "__root";
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(o);
  }
  for (const list of kids.values()) list.sort(byName);
  const ancestors = (code) => {
    const out = [];
    for (let p = parentOf.get(code); p; p = parentOf.get(p)) out.unshift(p);
    return out;
  };
  return { byCode, kids, ancestors };
}

export default function VariableTree({ options, value, onSelect, placeholder, disabled }) {
  const tree = useMemo(() => buildTree(options || []), [options]);
  const selected = value ? tree.byCode.get(value) : null;
  const selectedLabel = selected?.t_name ?? "";
  const [search, setSearch] = useState(null);   // null: show the selected label, not a query
  // Groups the user opened or closed; the groups above the chosen variable
  // are open unless the user closed them.
  const [opened, setOpened] = useState(() => new Set());
  const [closed, setClosed] = useState(() => new Set());
  const listRef = useRef(null);

  const combobox = useCombobox({
    onDropdownClose: () => { combobox.resetSelectedOption(); setSearch(null); },
    // Open on the chosen variable, scrolled into view.
    onDropdownOpen: () => requestAnimationFrame(() => combobox.selectActiveOption()),
  });

  const expanded = useMemo(() => {
    const out = new Set(opened);
    if (value) for (const a of tree.ancestors(value)) if (!closed.has(a)) out.add(a);
    return out;
  }, [opened, closed, value, tree]);

  const toggle = (code, open) => {
    const willOpen = open ?? !expanded.has(code);
    setOpened((cur) => { const n = new Set(cur); if (willOpen) n.add(code); else n.delete(code); return n; });
    setClosed((cur) => { const n = new Set(cur); if (willOpen) n.delete(code); else n.add(code); return n; });
  };

  const query = (search ?? "").trim().toLowerCase();

  // Rows to show: the open tree, or (while searching) every match at any depth.
  const rows = useMemo(() => {
    if (query) {
      return (options || [])
        .filter((o) => (o.t_name ?? o.t_code).toLowerCase().includes(query))
        .sort(byName)
        .map((o) => ({ o, depth: 0, path: tree.ancestors(o.t_code).map((c) => tree.byCode.get(c)?.t_name ?? c) }));
    }
    const out = [];
    const walk = (parent, depth) => {
      for (const o of tree.kids.get(parent) ?? []) {
        out.push({ o, depth, path: null });
        if (expanded.has(o.t_code)) walk(o.t_code, depth + 1);
      }
    };
    walk("__root", 0);
    return out;
  }, [query, options, tree, expanded]);

  // While typing, highlight the first match so Enter picks it. Runs after the
  // filtered rows render; the index the input's onChange set is pre-filter.
  useEffect(() => {
    if (query) combobox.selectFirstOption();
  }, [query, combobox]);

  const highlighted = () => listRef.current?.querySelector("[data-combobox-selected]")?.getAttribute("data-code");

  const items = rows.map(({ o, depth, path }) => {
    const n = (tree.kids.get(o.t_code) ?? []).length;
    const open = expanded.has(o.t_code);
    return (
      <Combobox.Option value={o.t_code} key={o.t_code} data-code={o.t_code} active={o.t_code === value}
        style={{ paddingLeft: 8 + depth * 14 }}>
        <Group gap={4} wrap="nowrap" align="flex-start">
          {!query && (n > 0 ? (
            <UnstyledButton
              aria-label={`${open ? "Close" : "Open"} ${o.t_name}`}
              aria-expanded={open}
              tabIndex={-1}
              // mousedown, not click: the option would take the click and
              // select the group; the chevron only opens or closes it.
              onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); toggle(o.t_code); }}
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); }}
              style={{ display: "flex", width: 16, height: 18, alignItems: "center", justifyContent: "center", flexShrink: 0 }}
            >
              {open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
            </UnstyledButton>
          ) : <span style={{ width: 16, flexShrink: 0 }} />)}
          <div style={{ minWidth: 0 }}>
            <Text size="xs" fw={o.t_code === value ? 600 : undefined}>
              {o.t_name ?? o.t_code}
              {o.derived && (
                <Text span size="xs" c="dimmed" title="Not published this year: the sum of the published categories inside it">
                  {"  \u03a3"}
                </Text>
              )}
              {!query && n > 0 && <Text span size="xs" c="dimmed">{`  ${n}`}</Text>}
            </Text>
            {path && path.length > 0 && (
              <Text size="xs" c="dimmed" lineClamp={1}>{path.join(" \u203a ")}</Text>
            )}
          </div>
        </Group>
      </Combobox.Option>
    );
  });

  const crumbs = value ? tree.ancestors(value) : [];

  return (
    <div>
      <Combobox
        store={combobox}
        onOptionSubmit={(code) => { onSelect(code); setSearch(null); combobox.closeDropdown(); }}
      >
        <Combobox.Target>
          <InputBase
            label="Variable"
            size="xs"
            mt={4}
            rightSection={<Combobox.Chevron />}
            rightSectionPointerEvents="none"
            disabled={disabled}
            placeholder={placeholder}
            value={search ?? selectedLabel}
            onChange={(e) => { combobox.openDropdown(); setSearch(e.currentTarget.value); }}
            onClick={() => combobox.openDropdown()}
            onFocus={(e) => { combobox.openDropdown(); e.currentTarget.select(); }}
            onBlur={() => { combobox.closeDropdown(); setSearch(null); }}
            onKeyDown={(e) => {
              if (query || !combobox.dropdownOpened) return;
              const code = highlighted();
              if (!code || !(tree.kids.get(code) ?? []).length) return;
              if (e.key === "ArrowRight") { e.preventDefault(); toggle(code, true); }
              if (e.key === "ArrowLeft") { e.preventDefault(); toggle(code, false); }
            }}
          />
        </Combobox.Target>
        <Combobox.Dropdown>
          <Combobox.Options ref={listRef} mah={320} style={{ overflowY: "auto" }}>
            {items.length ? items : <Combobox.Empty>No variables found</Combobox.Empty>}
          </Combobox.Options>
        </Combobox.Dropdown>
      </Combobox>
      {crumbs.length > 0 && (
        <Text size="xs" c="dimmed" mt={3} component="nav" aria-label="Groups containing this variable">
          {crumbs.map((c, i) => (
            <span key={c}>
              {i > 0 && " \u203a "}
              <UnstyledButton
                onClick={() => onSelect(c)}
                title={`Show ${tree.byCode.get(c)?.t_name ?? c}`}
                style={{ fontSize: "inherit", color: "var(--mantine-color-anchor)", textDecoration: "underline", textUnderlineOffset: 2 }}
              >
                {tree.byCode.get(c)?.t_name ?? c}
              </UnstyledButton>
            </span>
          ))}
          {" \u203a"}
        </Text>
      )}
    </div>
  );
}
