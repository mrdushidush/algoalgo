"use client";

// The chart's controls that aren't the canvas: icons, the drawing toolbar,
// the style bar of a selected drawing, the right-click menu, an indicator's
// settings, the legend's rows. PriceChart.tsx holds the state.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DrawingLevel, DrawingOptionDef, DrawingOptionValue, DrawingOptions, IconDef } from "@tradecanvas/commons";
import type { ChartKind } from "@/lib/chart/candles";
import { DRAW_COLORS, type Dash, type DrawColor, type DrawKind, type Drawing, type TcDrawing } from "@/lib/chart/drawings";
import { DEFAULT_PARAMS, paramLimits, type IndParams } from "@/lib/chart/indicators";
import { STUDY, type IndKey, type StudyParams } from "@/lib/chart/studies";
import { tcParams, type TcField, type TcValue } from "@/lib/chart/tc";
import { takesText, tcName, tcOptionDefs, tcOptions, TOOL_BY_KEY, TOOL_GROUPS, toolIcon, type ToolKey } from "@/lib/chart/tcdraw";

export type Tool = "cursor" | ToolKey;

export const KIND_NAMES: Record<DrawKind, string> = {
  hline: "price line",
  vline: "time line",
  trend: "trend line",
  ray: "ray",
  fib: "Fibonacci retracement",
  rect: "rectangle",
};

/** What a drawing is called (the style bar, the menu). */
export const drawingName = (d: Drawing) => (d.kind === "tc" ? tcName(d.type) : KIND_NAMES[d.kind]);

export const CHART_TYPES: { k: ChartKind; label: string; Icon: () => React.ReactElement }[] = [
  { k: "candles", label: "Candles", Icon: CandleIcon },
  { k: "hollow", label: "Hollow candles", Icon: HollowIcon },
  { k: "bars", label: "Bars (OHLC)", Icon: BarsIcon },
  { k: "ha", label: "Heikin Ashi (smoothed; the legend keeps the real prices)", Icon: HaIcon },
  { k: "line", label: "Line", Icon: LineIcon },
  { k: "area", label: "Area", Icon: AreaIcon },
];

/** The CSS variable behind each drawing color. */
export const COLOR_VAR: Record<DrawColor, string> = {
  ink: "var(--ink)",
  accent: "var(--accent)",
  ind1: "var(--ind-1)",
  ind2: "var(--ind-2)",
  up: "var(--up)",
  down: "var(--down)",
};
const COLOR_NAME: Record<DrawColor, string> = { ink: "text color", accent: "blue", ind1: "amber", ind2: "violet", up: "green", down: "red" };

// --- the drawing toolbar (a column left of the chart; a row on phones) ---

/** A tool's icon, from TradeCanvas's set: a 24 px grid, round 1.75 px strokes, dots on its points. */
export function ToolIcon({ type, size = 18 }: { type: string; size?: number }) {
  const i: IconDef | undefined = toolIcon(type);
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {i?.soft && <path d={i.soft} fill="currentColor" fillOpacity={0.22} stroke="none" />}
      {i?.d && <path d={i.d} />}
      {i?.dash && <path d={i.dash} strokeDasharray="2 2.5" />}
      {i?.fills?.map((d, k) => <path key={k} d={d} fill="currentColor" stroke="none" />)}
      {i?.dots?.map(([cx, cy, r = 1.75], k) => <circle key={k} cx={cx} cy={cy} r={r} fill="currentColor" stroke="none" />)}
    </svg>
  );
}

/** A group's tool shown on its button: the one in hand, else the one last picked, else its first. */
function shownTool(g: (typeof TOOL_GROUPS)[number], tool: Tool, picks: Record<string, string>): ToolKey {
  if (g.tools.some((t) => t.k === tool)) return tool as ToolKey;
  const p = picks[g.key];
  return g.tools.some((t) => t.k === p) ? (p as ToolKey) : g.tools[0].k;
}

const toolTitle = (k: ToolKey) => {
  const t = TOOL_BY_KEY.get(k);
  return t ? `${t.label}${t.keys ? ` (${t.keys})` : ""}` : k;
};

export function DrawTools(p: {
  tool: Tool;
  pick: (t: Tool) => void;
  /** The tool each group shows, as last picked from its menu. */
  picks: Record<string, string>;
  setPick: (group: string, k: ToolKey) => void;
  magnet: boolean;
  toggleMagnet: () => void;
  hidden: boolean;
  toggleHidden: () => void;
  count: number;
  removeAll: () => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  height?: number;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<{ g: string; left: number; top: number; below: boolean } | null>(null);
  const close = () => setOpen(null);
  /** A group's menu, beside its button (under it when the bar is a row). */
  const openMenu = (g: string, btn: HTMLElement) => {
    if (open?.g === g) return close();
    const box = (bar.current?.offsetParent as HTMLElement | null)?.getBoundingClientRect();
    const r = btn.getBoundingClientRect();
    if (!box || !bar.current) return;
    const row = getComputedStyle(bar.current).flexDirection === "row";
    setOpen(
      row
        ? { g, left: Math.max(4, r.left - box.left), top: r.bottom - box.top + 4, below: true }
        : { g, left: r.right - box.left + 6, top: r.top - box.top, below: false },
    );
  };
  const group = open ? TOOL_GROUPS.find((g) => g.key === open.g) : null;
  return (
    <>
      <div ref={bar} className="draw-tools" role="toolbar" aria-label="Drawing tools" style={p.height ? { height: p.height } : undefined}>
        {TOOL_GROUPS.map((g) => {
          const k = shownTool(g, p.tool, p.picks);
          const on = p.tool === k;
          const t = TOOL_BY_KEY.get(k)!;
          return (
            <div key={g.key} className="dt-group">
              <button
                aria-pressed={on}
                onClick={() => p.pick(on ? "cursor" : k)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  openMenu(g.key, e.currentTarget);
                }}
                title={`${toolTitle(k)}; the arrow (or a right-click) lists all ${g.label.toLowerCase()}`}
                aria-label={t.label}
              >
                <ToolIcon type={t.type} />
              </button>
              <button
                className="dt-more"
                aria-haspopup="menu"
                aria-expanded={open?.g === g.key}
                onClick={(e) => openMenu(g.key, e.currentTarget.parentElement as HTMLElement)}
                title={`All ${g.label.toLowerCase()}`}
                aria-label={`All ${g.label.toLowerCase()}`}
              >
                <svg width="6" height="6" viewBox="0 0 6 6" aria-hidden>
                  <path d="M6 0V6H0z" fill="currentColor" />
                </svg>
              </button>
            </div>
          );
        })}
        <i className="sep" />
        <button aria-pressed={p.magnet} onClick={p.toggleMagnet} title="Magnet: points snap to the candles' open, high, low or close (hold Ctrl to flip it)" aria-label="Magnet">
          <MagnetIcon />
        </button>
        <button aria-pressed={p.hidden} onClick={p.toggleHidden} disabled={!p.count && !p.hidden} title={p.hidden ? "Show your drawings" : "Hide your drawings"} aria-label={p.hidden ? "Show drawings" : "Hide drawings"}>
          {p.hidden ? <EyeOffIcon /> : <EyeIcon />}
        </button>
        <button onClick={p.undo} disabled={!p.canUndo} title="Undo (Ctrl+Z)" aria-label="Undo">
          <UndoIcon />
        </button>
        <button onClick={p.redo} disabled={!p.canRedo} title="Redo (Ctrl+Y)" aria-label="Redo">
          <UndoIcon flip />
        </button>
        <button onClick={p.removeAll} disabled={!p.count} title={`Remove all ${p.count} drawing${p.count === 1 ? "" : "s"} on this chart (Ctrl+Z brings them back)`} aria-label="Remove all drawings">
          <TrashIcon />
        </button>
      </div>
      {group && open && (
        <ToolMenu
          label={group.label}
          left={open.left}
          top={open.top}
          below={open.below}
          tools={group.tools}
          tool={p.tool}
          close={close}
          bar={bar}
          pick={(k) => {
            p.setPick(group.key, k);
            p.pick(k);
            close();
          }}
        />
      )}
    </>
  );
}

/** A group's tools, under their headings; closes on a click elsewhere or Esc. */
function ToolMenu(p: {
  label: string;
  left: number;
  top: number;
  /** Under its button (a phone's row of tools): it scrolls rather than move up over the row. */
  below: boolean;
  tools: (typeof TOOL_GROUPS)[number]["tools"];
  tool: Tool;
  pick: (k: ToolKey) => void;
  close: () => void;
  bar: React.RefObject<HTMLDivElement | null>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(p.top);
  const [left, setLeft] = useState(p.left);
  const [maxHeight, setMaxHeight] = useState<number | undefined>(undefined);
  const { close, bar } = p;
  useLayoutEffect(() => {
    // Kept inside the chart: moved up when it would run out at the foot (or,
    // under a phone's row of tools, cut short to scroll), and moved left when
    // it would run out at the side.
    const el = ref.current;
    const box = el?.offsetParent as HTMLElement | null;
    if (!el || !box) return;
    if (p.below) {
      setTop(p.top);
      setMaxHeight(Math.max(120, box.clientHeight - p.top - 4));
    } else {
      setMaxHeight(undefined);
      setTop(Math.max(4, Math.min(p.top, box.clientHeight - el.offsetHeight - 4)));
    }
    setLeft(Math.max(4, Math.min(p.left, box.clientWidth - el.offsetWidth - 4)));
    (el.querySelector<HTMLButtonElement>("button[aria-checked=true]") ?? el.querySelector("button"))?.focus({ preventScroll: true });
  }, [p.top, p.left, p.label, p.below]);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      // The bar's own arrow toggles the menu itself.
      if (!ref.current?.contains(t) && !bar.current?.contains(t)) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("keydown", key, true);
    };
  }, [close, bar]);
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const bs = [...(ref.current?.querySelectorAll("button") ?? [])];
    const i = bs.indexOf(document.activeElement as HTMLButtonElement);
    bs[(i + (e.key === "ArrowDown" ? 1 : bs.length - 1)) % bs.length]?.focus();
  };
  return (
    <div ref={ref} className="tool-menu" role="menu" aria-label={p.label} style={{ left, top, maxHeight }} onKeyDown={onKey}>
      {p.tools.map((t) => (
        <div key={t.k} role="none">
          {t.heading && <div className="tm-head">{t.heading}</div>}
          <button role="menuitemradio" aria-checked={p.tool === t.k} onClick={() => p.pick(t.k)}>
            <ToolIcon type={t.type} />
            <span>{t.label}</span>
            {t.keys && <kbd>{t.keys}</kbd>}
          </button>
        </div>
      ))}
    </div>
  );
}

// --- the style bar of a selected drawing ---

export type Place = (w: number, h: number) => { left: number; top: number };

/** A bar over the chart, at the spot place() picks for its measured size. */
export function Floating({ place, className, children, ...rest }: { place: Place; className: string; children: React.ReactNode } & Omit<React.HTMLAttributes<HTMLDivElement>, "style">) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const p = place(el.offsetWidth, el.offsetHeight);
    setPos((was) => (was && Math.abs(was.left - p.left) < 0.5 && Math.abs(was.top - p.top) < 0.5 ? was : p));
  });
  return (
    <div ref={ref} className={className} style={pos ?? { left: 0, top: 0, visibility: "hidden" }} {...rest}>
      {children}
    </div>
  );
}

/** A change to a drawing; `merge`: one undo step with the changes before it of the same key (typing). */
export type ChangeDrawing = (patch: Partial<Drawing>, merge?: string) => void;

export function StyleBar({ d, change, remove, place, settings, focusText }: {
  d: Drawing;
  change: ChangeDrawing;
  remove: () => void;
  place: Place;
  /** Opens its tool's own settings (levels, extend…), when it has any. */
  settings?: () => void;
  /** Put the cursor in its text at once (a text or a note just placed). */
  focusText?: boolean;
}) {
  const color = d.color ?? "ink";
  const dash = d.dash ?? "solid";
  const name = drawingName(d);
  const tc = d.kind === "tc" ? d : null;
  return (
    <Floating className="style-bar" place={place} role="toolbar" aria-label={`The selected ${name}`}>
      <span className="faint sb-name">{name}</span>
      {tc && takesText(tc.type) && <TextField d={tc} change={change} focus={!!focusText} />}
      {DRAW_COLORS.map((k) => (
        <button key={k} className="swatch" aria-pressed={color === k} title={COLOR_NAME[k]} aria-label={`Color: ${COLOR_NAME[k]}`} onClick={() => change({ color: k })}>
          <i style={{ background: COLOR_VAR[k] }} />
        </button>
      ))}
      <i className="sep" />
      {(["solid", "dash", "dot"] as Dash[]).map((k) => (
        <button key={k} aria-pressed={dash === k} title={`${k === "solid" ? "Solid" : k === "dash" ? "Dashed" : "Dotted"} line`} aria-label={`${k} line`} onClick={() => change({ dash: k })}>
          <DashIcon dash={k} />
        </button>
      ))}
      <i className="sep" />
      {tc && settings && Object.keys(tcOptionDefs(tc.type)).length > 0 && (
        <button onClick={settings} title={`${name} settings`} aria-label="Settings">
          <GearIcon />
        </button>
      )}
      <button aria-pressed={!!d.locked} onClick={() => change({ locked: !d.locked })} title={d.locked ? "Unlock: it can be moved again" : "Lock it in place"} aria-label={d.locked ? "Unlock" : "Lock"}>
        <LockIcon open={!d.locked} />
      </button>
      <button onClick={remove} title="Delete (Del)" aria-label="Delete">
        <TrashIcon />
      </button>
    </Floating>
  );
}

/** A drawing's text, written into it as it is typed (one undo step). */
function TextField({ d, change, focus }: { d: TcDrawing; change: ChangeDrawing; focus: boolean }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!focus) return;
    // After the press that placed it, whose default action focuses the chart.
    const t = setTimeout(() => ref.current?.focus({ preventScroll: true }), 0);
    return () => clearTimeout(t);
  }, [focus, d.id]);
  return (
    <input
      ref={ref}
      className="sb-text"
      value={d.text ?? ""}
      placeholder="Add text"
      aria-label="Text"
      maxLength={500}
      onChange={(e) => change({ text: e.target.value || undefined }, `text:${d.id}`)}
      onKeyDown={(e) => {
        if (e.key === "Enter") ref.current?.blur();
      }}
    />
  );
}

// --- the settings of one of TradeCanvas's drawings ---

/** A number box that takes a value once it's a number within the limits. */
function NumBox({ v, min, max, step, set, label }: { v: number; min?: number; max?: number; step?: number; set: (n: number) => void; label: string }) {
  const [text, setText] = useState(String(v));
  useEffect(() => setText((t) => (Number(t) === v ? t : String(v))), [v]);
  return (
    <input
      type="number"
      inputMode="decimal"
      aria-label={label}
      min={min}
      max={max}
      step={step ?? "any"}
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        const n = Number(e.target.value);
        if (e.target.value.trim() !== "" && isFinite(n) && (min == null || n >= min) && (max == null || n <= max)) set(n);
      }}
    />
  );
}

function OptionRow({ k, def, v, set }: { k: string; def: DrawingOptionDef; v: DrawingOptionValue; set: (v: DrawingOptionValue) => void }) {
  if (def.kind === "levels") {
    const levels = (Array.isArray(v) ? v : def.default) as DrawingLevel[];
    const put = (i: number, l: Partial<DrawingLevel>) => set(levels.map((x, j) => (j === i ? { ...x, ...l } : x)));
    return (
      <div className="ds-levels" role="group" aria-label={def.label}>
        <span className="ds-label">{def.label}</span>
        <div className="ds-grid">
          {levels.map((l, i) => (
            <span key={i} className="ds-level">
              <input type="checkbox" checked={l.visible} aria-label={`Show level ${l.value}`} onChange={(e) => put(i, { visible: e.target.checked })} />
              <NumBox v={l.value} step={0.001} set={(n) => put(i, { value: n })} label={`Level ${i + 1}`} />
            </span>
          ))}
        </div>
      </div>
    );
  }
  return (
    <label className="is-row" data-k={k}>
      <span>{def.label}</span>
      {def.kind === "boolean" ? (
        <input type="checkbox" checked={!!v} onChange={(e) => set(e.target.checked)} />
      ) : def.kind === "choice" ? (
        <select value={String(v)} onChange={(e) => set(e.target.value)}>
          {def.choices.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </select>
      ) : def.kind === "number" ? (
        <NumBox v={Number(v)} min={def.min} max={def.max} step={def.step} set={set} label={def.label} />
      ) : (
        <input value={String(v ?? "")} maxLength={200} onChange={(e) => set(e.target.value)} />
      )}
    </label>
  );
}

/** One of TradeCanvas's drawings' own settings: its levels, which way it extends, what its labels show… */
export function DrawSettings({ d, change, reset, close, top }: {
  d: TcDrawing;
  change: (o: DrawingOptions, merge: string) => void;
  reset: () => void;
  close: () => void;
  top: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const defs = tcOptionDefs(d.type);
  const now = tcOptions(d);
  const title = tcName(d.type);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) close();
    };
    document.addEventListener("pointerdown", down, true);
    return () => document.removeEventListener("pointerdown", down, true);
  }, [close]);
  return (
    <div
      ref={ref}
      className="ind-settings draw-settings"
      role="dialog"
      aria-label={`${title} settings`}
      style={{ top }}
      onKeyDown={(e) => {
        if (e.key === "Escape" || (e.key === "Enter" && (e.target as HTMLElement).tagName !== "SELECT")) {
          e.stopPropagation();
          close();
        }
      }}
    >
      <div className="is-title">{title}</div>
      {Object.entries(defs).map(([k, def]) => (
        <OptionRow key={k} k={k} def={def} v={now[k]} set={(v) => change({ [k]: v }, `opts:${d.id}:${k}`)} />
      ))}
      <div className="is-acts">
        <button className="chip" onClick={reset}>
          Defaults
        </button>
        <button className="chip primary" onClick={close}>
          Done
        </button>
      </div>
    </div>
  );
}

// --- menus ---

export type MenuItem = { label: React.ReactNode; kbd?: string; act: () => void; danger?: boolean } | "sep";

/** A menu at (x, y); closes on a click elsewhere or Esc. */
export function Menu({ items, x, y, close, label }: { items: MenuItem[]; x: number; y: number; close: () => void; label: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  useEffect(() => {
    // Kept inside the chart: flipped left or up when it would run out.
    const el = ref.current;
    const box = el?.offsetParent as HTMLElement | null;
    if (!el || !box) return;
    const nx = x + el.offsetWidth > box.clientWidth - 4 ? Math.max(4, x - el.offsetWidth) : x;
    const ny = y + el.offsetHeight > box.clientHeight - 4 ? Math.max(4, y - el.offsetHeight) : y;
    setPos({ x: nx, y: ny });
    el.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
  }, [x, y]);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("keydown", key, true);
    };
  }, [close]);
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const bs = [...(ref.current?.querySelectorAll("button") ?? [])];
    const i = bs.indexOf(document.activeElement as HTMLButtonElement);
    bs[(i + (e.key === "ArrowDown" ? 1 : bs.length - 1)) % bs.length]?.focus();
  };
  return (
    <div ref={ref} className="ctx-menu" role="menu" aria-label={label} style={{ left: pos.x, top: pos.y }} onKeyDown={onKey}>
      {items.map((it, i) =>
        it === "sep" ? (
          <i key={i} className="sep" />
        ) : (
          <button
            key={i}
            role="menuitem"
            className={it.danger ? "danger" : undefined}
            onClick={() => {
              it.act();
              close();
            }}
          >
            <span>{it.label}</span>
            {it.kbd && <kbd>{it.kbd}</kbd>}
          </button>
        ),
      )}
    </div>
  );
}

// --- an indicator's settings ---

export function IndSettings({
  which,
  params,
  change,
  changeTc,
  close,
  top,
}: {
  which: IndKey;
  params: StudyParams;
  change: (p: Partial<IndParams>) => void;
  /** An imported indicator's settings (null: back to its defaults). */
  changeTc: (id: string, p: Record<string, TcValue> | null) => void;
  close: () => void;
  top: number;
}) {
  const sd = STUDY[which];
  const tc = sd?.tc;
  const def = sd?.fields ? { title: sd.title ?? sd.name(params), fields: sd.fields } : null;
  const tcNow = tc ? tcParams(tc, params.tc) : null;
  const ref = useRef<HTMLDivElement>(null);
  const [text, setText] = useState<Record<string, string>>(() =>
    tc ? Object.fromEntries(tc.fields.map((f) => [f.k, String(tcNow![f.k] ?? f.def)])) : Object.fromEntries((def?.fields ?? []).map((f) => [f.k, String(params[f.k])])),
  );
  useEffect(() => {
    ref.current?.querySelector("input")?.select();
    const down = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) close();
    };
    document.addEventListener("pointerdown", down, true);
    return () => document.removeEventListener("pointerdown", down, true);
  }, [close]);
  if (!def && !tc?.fields.length) return null;
  const title = tc ? sd.title ?? sd.name(params) : def!.title;
  const set = (k: keyof IndParams, v: string) => {
    setText((t) => ({ ...t, [k]: v }));
    const n = Number(v);
    const [lo, hi] = paramLimits(k);
    if (v.trim() !== "" && isFinite(n) && n >= lo && n <= hi) change({ [k]: n });
  };
  const setTc = (f: TcField, v: string | boolean) => {
    if (!tc) return;
    if (typeof v === "boolean") return changeTc(tc.id, { [f.k]: v });
    setText((t) => ({ ...t, [f.k]: v }));
    if (f.kind === "pick") {
      const o = f.options?.find((x) => String(x.v) === v);
      if (o) changeTc(tc.id, { [f.k]: o.v });
      return;
    }
    const n = Number(v);
    if (v.trim() === "" || !isFinite(n) || (f.min != null && n < f.min) || (f.max != null && n > f.max)) return;
    changeTc(tc.id, { [f.k]: f.int ? Math.round(n) : n });
  };
  return (
    <div
      ref={ref}
      className="ind-settings"
      role="dialog"
      aria-label={`${title} settings`}
      style={{ top }}
      onKeyDown={(e) => {
        if (e.key === "Escape" || e.key === "Enter") {
          e.stopPropagation();
          close();
        }
      }}
    >
      <div className="is-title">{title}</div>
      {tc
        ? tc.fields.map((f) => (
            <label key={f.k} className="is-row">
              <span>{f.label}</span>
              {f.kind === "pick" ? (
                <select value={text[f.k] ?? ""} onChange={(e) => setTc(f, e.target.value)}>
                  {f.options!.map((o) => (
                    <option key={String(o.v)} value={String(o.v)}>
                      {o.label}
                    </option>
                  ))}
                </select>
              ) : f.kind === "flag" ? (
                <input type="checkbox" checked={!!tcNow![f.k]} onChange={(e) => setTc(f, e.target.checked)} />
              ) : (
                <input type="number" inputMode="decimal" min={f.min} max={f.max} step={f.step ?? "any"} value={text[f.k] ?? ""} onChange={(e) => setTc(f, e.target.value)} />
              )}
            </label>
          ))
        : def!.fields.map((f) => {
            const [lo, hi, dec] = paramLimits(f.k);
            return (
              <label key={f.k} className="is-row">
                <span>{f.label}</span>
                <input type="number" inputMode="decimal" min={lo} max={hi} step={10 ** -dec} value={text[f.k] ?? ""} onChange={(e) => set(f.k, e.target.value)} />
              </label>
            );
          })}
      <div className="is-acts">
        <button
          className="chip"
          onClick={() => {
            if (tc) {
              setText(Object.fromEntries(tc.fields.map((f) => [f.k, String(f.def)])));
              changeTc(tc.id, null);
              return;
            }
            const d: Partial<IndParams> = {};
            for (const f of def!.fields) d[f.k] = DEFAULT_PARAMS[f.k] as never;
            setText(Object.fromEntries(def!.fields.map((f) => [f.k, String(DEFAULT_PARAMS[f.k])])));
            change(d);
          }}
        >
          Defaults
        </button>
        <button className="chip primary" onClick={close}>
          Done
        </button>
      </div>
    </div>
  );
}

// --- the legend's indicator rows: eye, settings, remove (on hover) ---

export function LgLine(p: {
  keyEl: React.ReactNode;
  name: string;
  value: string;
  hidden?: boolean;
  eye?: () => void;
  gear?: () => void;
  remove?: () => void;
}) {
  return (
    <div className={`lg-row lg-ind${p.hidden ? " off" : ""}`}>
      <span>
        {p.keyEl} <span className="k">{p.name}</span> {!p.hidden && <span className="num">{p.value}</span>}
      </span>
      <LgActs {...p} />
    </div>
  );
}

export function LgActs({ name, hidden, eye, gear, remove }: { name: string; hidden?: boolean; eye?: () => void; gear?: () => void; remove?: () => void }) {
  return (
    <span className="lg-acts">
      {eye && (
        <button onClick={eye} title={hidden ? `Show ${name}` : `Hide ${name}`} aria-label={hidden ? `Show ${name}` : `Hide ${name}`}>
          {hidden ? <EyeOffIcon /> : <EyeIcon />}
        </button>
      )}
      {gear && (
        <button onClick={gear} title={`${name} settings`} aria-label={`${name} settings`}>
          <GearIcon />
        </button>
      )}
      {remove && (
        <button onClick={remove} title={`Remove ${name}`} aria-label={`Remove ${name}`}>
          <XIcon />
        </button>
      )}
    </span>
  );
}

// --- icons: small lines in the current text color ---

const ico = { width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
export function CandleIcon() {
  return (
    <svg {...ico}>
      <path d="M5 2v12M11 3v10" />
      <rect x="3.25" y="5" width="3.5" height="5" rx="0.8" fill="currentColor" />
      <rect x="9.25" y="6" width="3.5" height="4" rx="0.8" fill="currentColor" />
    </svg>
  );
}
function HollowIcon() {
  return (
    <svg {...ico}>
      <path d="M5 2v3M5 10v4M11 3v3M11 10v3" />
      <rect x="3.25" y="5" width="3.5" height="5" rx="0.8" />
      <rect x="9.25" y="6" width="3.5" height="4" rx="0.8" fill="currentColor" />
    </svg>
  );
}
function BarsIcon() {
  return (
    <svg {...ico}>
      <path d="M5 2v11M3 5h2M5 10h2M11 4v10M9 11h2M11 6h2" />
    </svg>
  );
}
function HaIcon() {
  return (
    <svg {...ico}>
      <path d="M4 3v10M8 2v10M12 4v10" />
      <rect x="2.5" y="6" width="3" height="5" rx="0.6" fill="currentColor" />
      <rect x="6.5" y="4" width="3" height="5" rx="0.6" fill="currentColor" />
      <rect x="10.5" y="6" width="3" height="5" rx="0.6" />
    </svg>
  );
}
export function LineIcon() {
  return (
    <svg {...ico}>
      <path d="M2 12l3.5-4 3 2.5L14 4" />
    </svg>
  );
}
function AreaIcon() {
  return (
    <svg {...ico}>
      <path d="M2 11l3.5-4 3 2.5L14 3v11H2z" fill="currentColor" fillOpacity="0.25" />
      <path d="M2 11l3.5-4 3 2.5L14 3" />
    </svg>
  );
}
function MagnetIcon() {
  return (
    <svg {...ico}>
      <path d="M4 2.5v5a4 4 0 008 0v-5" />
      <path d="M4 5h2.5M9.5 5H12M6.5 2.5v5a1.5 1.5 0 003 0v-5" />
    </svg>
  );
}
export function EyeIcon() {
  return (
    <svg {...ico}>
      <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="2" />
    </svg>
  );
}
export function EyeOffIcon() {
  return (
    <svg {...ico}>
      <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z" />
      <path d="M2.5 13.5l11-11" />
    </svg>
  );
}
function UndoIcon({ flip }: { flip?: boolean }) {
  return (
    <svg {...ico} style={flip ? { transform: "scaleX(-1)" } : undefined}>
      <path d="M5.5 3.5L2.5 6.5l3 3" />
      <path d="M2.5 6.5H10a3.5 3.5 0 010 7H7" />
    </svg>
  );
}
function TrashIcon() {
  return (
    <svg {...ico}>
      <path d="M2.5 4.5h11M6 4.5V3h4v1.5M4 4.5l.7 9h6.6l.7-9" />
    </svg>
  );
}
function LockIcon({ open }: { open?: boolean }) {
  return (
    <svg {...ico}>
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.2" />
      <path d={open ? "M5.5 7V5a2.5 2.5 0 014.8-1" : "M5.5 7V5a2.5 2.5 0 015 0v2"} />
    </svg>
  );
}
function DashIcon({ dash }: { dash: Dash }) {
  return (
    <svg {...ico}>
      <path d="M2 8h12" strokeDasharray={dash === "dash" ? "3.5 2.5" : dash === "dot" ? "0.1 2.6" : undefined} strokeWidth={dash === "dot" ? 2 : 1.5} />
    </svg>
  );
}
export function GearIcon() {
  return (
    <svg {...ico}>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 1.8v1.8M8 12.4v1.8M1.8 8h1.8M12.4 8h1.8M3.6 3.6l1.3 1.3M11.1 11.1l1.3 1.3M3.6 12.4l1.3-1.3M11.1 4.9l1.3-1.3" />
    </svg>
  );
}
export function XIcon() {
  return (
    <svg {...ico}>
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}
export function CameraIcon() {
  return (
    <svg {...ico}>
      <path d="M2.5 5.5h2l1.2-1.8h4.6l1.2 1.8h2v7h-11z" />
      <circle cx="8" cy="9" r="2.2" />
    </svg>
  );
}
export function FullIcon() {
  return (
    <svg {...ico}>
      <path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" />
    </svg>
  );
}
export function BellIcon() {
  return (
    <svg {...ico}>
      <path d="M4 11V7.5a4 4 0 018 0V11l1.2 1.5H2.8z" />
      <path d="M6.5 14h3" />
    </svg>
  );
}
export function SearchIcon() {
  return (
    <svg {...ico}>
      <circle cx="7" cy="7" r="4.2" />
      <path d="M10.2 10.2L14 14" />
    </svg>
  );
}
export function CaretIcon() {
  return (
    <svg width="9" height="9" viewBox="0 0 10 10" aria-hidden>
      <path d="M2 3.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
export function LiveIcon() {
  return (
    <svg {...ico}>
      <path d="M3 4l4 4-4 4M8.5 4l4 4-4 4" />
    </svg>
  );
}
