"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

export type FirmOption = { id: string; name: string; count: number };

const STORAGE_KEY = "dlm-planning-firms";

/** Link către Planificare cu filtrele de stare și de firme (ca în pagină). */
function buildHref(stare: string, firms: string[]): string {
  const parts: string[] = [];
  if (stare) parts.push(`stare=${stare}`);
  if (firms.length) parts.push(`firme=${firms.map(encodeURIComponent).join(",")}`);
  return parts.length ? `/planning?${parts.join("&")}` : "/planning";
}

/**
 * Filtrul pe firme din bara Planificării: un buton „Firme” care deschide o
 * listă cu căsuțe. Poți alege una sau mai multe firme și vezi doar
 * vehiculele lor. Alegerea se ține în adresa paginii (rămâne la
 * reîmprospătarea automată) și în browser (se reia când revii în Planificare).
 */
export function PlanningFirmFilter({
  options,
  selected,
  stare,
  hasParam,
}: {
  options: FirmOption[];
  selected: string[];
  /** filtrul de stare curent din adresă, ex. „disponibil,alocat” (sau gol) */
  stare: string;
  /** true dacă adresa conține deja parametrul „firme” */
  hasParam: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [alignRight, setAlignRight] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const selectedKey = selected.join(",");

  // Ține minte alegerea; la intrarea în pagină fără parametru, o reia.
  useEffect(() => {
    try {
      if (hasParam) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(selected));
        return;
      }
      const raw = localStorage.getItem(STORAGE_KEY);
      const saved = raw ? (JSON.parse(raw) as unknown) : [];
      if (!Array.isArray(saved)) return;
      const valid = saved.filter(
        (id): id is string => typeof id === "string" && options.some((o) => o.id === id)
      );
      if (valid.length > 0) router.replace(buildHref(stare, valid));
    } catch {
      /* fără memorie în browser: filtrul merge doar din adresă */
    }
    // rulează la intrarea în pagină și când se schimbă alegerea din adresă
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasParam, selectedKey]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  function apply(next: string[]) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      /* ignorăm */
    }
    router.replace(buildHref(stare, next));
  }

  function toggle(id: string) {
    const set = new Set(selected);
    if (set.has(id)) set.delete(id);
    else set.add(id);
    // păstrăm ordinea din listă
    apply(options.filter((o) => set.has(o.id)).map((o) => o.id));
  }

  function toggleOpen() {
    if (!open && boxRef.current) {
      const rect = boxRef.current.getBoundingClientRect();
      setAlignRight(rect.left + 300 > window.innerWidth);
    }
    setOpen((o) => !o);
  }

  const total = options.reduce((s, o) => s + o.count, 0);
  const active = selected.length > 0;
  const label =
    selected.length === 0
      ? "Firme"
      : selected.length === 1
        ? options.find((o) => o.id === selected[0])?.name ?? "1 firmă"
        : `Firme: ${selected.length} selectate`;

  return (
    <div ref={boxRef} className="relative">
      <button
        type="button"
        onClick={toggleOpen}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={`inline-flex max-w-[240px] items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm font-medium transition ${
          active
            ? "border-brand bg-white text-brand font-semibold"
            : "border-slate-200 bg-white text-slate-600 hover:border-brand"
        }`}
      >
        <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 21h18" />
          <path d="M5 21V7l8-4v18" />
          <path d="M19 21V11l-6-4" />
          <path d="M9 9v.01M9 13v.01M9 17v.01" />
        </svg>
        <span className="truncate">{label}</span>
        <span aria-hidden="true" className="text-[10px]">▾</span>
      </button>

      {open && (
        <div
          role="listbox"
          aria-multiselectable="true"
          className={`absolute top-full z-30 mt-2 w-72 max-w-[85vw] rounded-2xl border border-slate-200 bg-white p-2 shadow-xl ${
            alignRight ? "right-0" : "left-0"
          }`}
        >
          <button
            type="button"
            onClick={() => apply([])}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-slate-100"
          >
            <Box on={!active} />
            <b className="flex-1 text-slate-900">Toate firmele</b>
            <span className="text-xs text-slate-500">{total}</span>
          </button>
          {options.map((o) => {
            const on = selected.includes(o.id);
            return (
              <button
                key={o.id}
                type="button"
                role="option"
                aria-selected={on}
                onClick={() => toggle(o.id)}
                className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-slate-100"
              >
                <Box on={on} />
                <span className="flex-1 truncate text-slate-800">{o.name}</span>
                <span className="text-xs text-slate-500">{o.count}</span>
              </button>
            );
          })}
          <div className="mt-1 flex items-center justify-between border-t border-slate-200 px-2.5 pb-1 pt-2 text-xs">
            <span className="text-slate-500">
              {active ? `${selected.length} din ${options.length} firme` : `${options.length} firme`}
            </span>
            {active && (
              <button type="button" onClick={() => apply([])} className="font-semibold text-brand hover:text-brand-dark">
                Resetează
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function Box({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`grid h-[18px] w-[18px] shrink-0 place-items-center rounded-[5px] border-2 text-[11px] leading-none text-white ${
        on ? "border-brand bg-brand" : "border-slate-400 bg-white"
      }`}
    >
      {on ? "✓" : ""}
    </span>
  );
}
