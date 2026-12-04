"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertIcon, ChevronRight, UsersIcon } from "@/components/icons";
import { ErrorBanner, useAreaBase } from "@/components/staff-ui";
import { FILES_FAILED, fileProblemText, RECORDS_PARAM } from "@/components/records-explorer";
import { api, type AnalyticsOverview } from "@/lib/api";

// The first thing Analytics shows: all patients as a box, a circle for each id other systems know them by (Akhil ID, Eka Care
// ID) with their overlap, and the records still waiting for someone to say whose they are. Each part opens the report that
// looks further into it, when this person may open that report.

/** Where each id circle leads: the report about the people that id comes with. */
const ID_REPORT: Record<string, { report: string; filters?: Record<string, string> }> = {
  akhil_id: { report: "acquisition_by_source" },
  eka_care_id: { report: "medical_records" },
};
const RECORDS_REPORT = "medical_records";
/** The Medical records report's own patient match labels, so the list under it opens on the right tab. */
const MATCH_FILTER = { AMBIGUOUS: "Several possible patients", UNLINKED: "Waiting for its patient", NO_MOBILE: "No mobile number", PENDING: "Finding its patient" } as const;
const UNRESOLVED_TEXT = {
  AMBIGUOUS: { hint: "The mobile belongs to more than one patient. Choose whose each record is." },
  UNLINKED: { hint: "No patient has this mobile yet." },
  NO_MOBILE: { hint: "The sender has no mobile for this person, so nothing could be matched." },
  PENDING: { hint: "Just arrived: its patient is being looked up. Tried up to 3 times." },
} as const;

const SERIES = ["var(--color-chart-blue)", "var(--color-chart-orange)"];
const n = (v: number) => v.toLocaleString("en-IN");
const pct = (part: number, whole: number) => (whole ? `${((part / whole) * 100).toFixed(part / whole < 0.01 ? 1 : 0)}%` : "0%");

function reportHref(base: string, report: string, filters: Record<string, string> = {}) {
  const p = new URLSearchParams({ code: report });
  for (const [k, v] of Object.entries(filters)) p.append(`f.${k}`, v);
  return `${base}/analytics/report?${p.toString()}`;
}

/** The area two circles of radius r1, r2 share when their centres are d apart. */
function lens(r1: number, r2: number, d: number) {
  if (d >= r1 + r2) return 0;
  if (d <= Math.abs(r1 - r2)) return Math.PI * Math.min(r1, r2) ** 2;
  const a = r1 * r1 * Math.acos((d * d + r1 * r1 - r2 * r2) / (2 * d * r1));
  const b = r2 * r2 * Math.acos((d * d + r2 * r2 - r1 * r1) / (2 * d * r2));
  return a + b - 0.5 * Math.sqrt((-d + r1 + r2) * (d + r1 - r2) * (d - r1 + r2) * (d + r1 + r2));
}

/** How far apart to draw the centres so the shared part is `share` of the smaller circle (a bisection; the area falls as d grows). */
function distanceFor(r1: number, r2: number, share: number) {
  if (share <= 0) return r1 + r2 + 10;
  const target = share * Math.PI * Math.min(r1, r2) ** 2;
  let lo = Math.abs(r1 - r2);
  let hi = r1 + r2;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (lens(r1, r2, mid) > target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

const W = 340;
const H = 210;
const PAD = 14;
/** The smallest circle drawn, so a small group can still be seen and clicked. Below it the circle is not to scale. */
const MIN_R = 13;
/** A circle at least this big carries its label inside; a smaller one has it beside it. */
const LABEL_INSIDE_R = 40;

interface Circle {
  code: string;
  label: string;
  patients: number;
  cx: number;
  cy: number;
  r: number;
  scaled: boolean;
  colour: string;
  href: string | null;
}

function layout(o: AnalyticsOverview, hrefOf: (code: string) => string | null): Circle[] {
  const boxArea = (W - 2 * PAD) * (H - 2 * PAD);
  // Areas to scale against the box (all patients), within what fits the box's height.
  const maxR = (H - 2 * PAD) / 2 - 6;
  const radius = (count: number) => (o.patients ? Math.sqrt(((count / o.patients) * boxArea) / Math.PI) : 0);
  const sized = o.ids.map((id, i) => {
    const true_r = radius(id.patients);
    const r = Math.min(maxR, Math.max(MIN_R, true_r));
    return { ...id, r, scaled: Math.abs(r - true_r) < 0.5, colour: SERIES[i] ?? SERIES[0]!, href: hrefOf(id.code) };
  });
  const cy = H / 2;
  if (sized.length === 1) return [{ ...sized[0]!, cx: W / 2, cy }];
  if (sized.length !== 2) return [];
  const [a, b] = sized as [(typeof sized)[number], (typeof sized)[number]];
  const smaller = Math.min(a.patients, b.patients);
  const d = distanceFor(a.r, b.r, smaller ? Math.min(1, o.both / smaller) : 0);
  // Centre the pair across the box, with room on the right for the second circle's label when it sits beside it.
  const labelRoom = b.r < LABEL_INSIDE_R ? 6 + Math.max(b.label.length, String(b.patients).length + 2) * 7 : 0;
  const left = W / 2 - (a.r + d + b.r + labelRoom) / 2 + a.r;
  return [
    { ...a, cx: left, cy },
    { ...b, cx: left + d, cy },
  ];
}

export function AnalyticsOverviewPanel({ reports }: { reports: ReadonlySet<string> }) {
  const base = useAreaBase();
  const router = useRouter();
  const [data, setData] = useState<AnalyticsOverview | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [hover, setHover] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setError(false);
    api
      .get<AnalyticsOverview>("/analytics/overview")
      .then((o) => live && setData(o))
      .catch(() => live && setError(true));
    return () => {
      live = false;
    };
  }, [attempt]);

  if (error) return <ErrorBanner text="We couldn't load the patient counts." onRetry={() => setAttempt((x) => x + 1)} />;
  if (!data) return <div className="card h-[17rem] animate-pulse p-5" aria-busy="true" aria-label="Loading the patient counts" />;

  const idHref = (code: string) => {
    const to = ID_REPORT[code];
    return to && reports.has(to.report) ? reportHref(base, to.report, to.filters) : null;
  };
  const circles = layout(data, idHref);
  const heldByAny = data.ids.reduce((s, id) => s + id.patients, 0) - data.both;
  const neither = Math.max(0, data.patients - heldByAny);
  const notToScale = circles.some((c) => !c.scaled);
  const open = data.unresolved.filter((u) => u.records > 0);
  const canSeeRecords = reports.has(RECORDS_REPORT);

  const rows: { key: string; label: string; count: number; swatch: "box" | "circle" | "both" | null; colour?: string; href: string | null }[] = [
    { key: "all", label: "All patients", count: data.patients, swatch: "box", href: null },
    ...circles.map((c) => ({ key: c.code, label: `Have ${c.label}`, count: c.patients, swatch: "circle" as const, colour: c.colour, href: c.href })),
    ...(circles.length === 2 ? [{ key: "both", label: `Have both`, count: data.both, swatch: "both" as const, href: null }] : []),
    ...(circles.length ? [{ key: "neither", label: circles.length === 2 ? "Have neither" : `Without ${circles[0]!.label}`, count: neither, swatch: null, href: null }] : []),
  ];

  return (
    <section aria-labelledby="overview-title" className="card p-4 sm:p-5">
      <h2 id="overview-title" className="flex items-center gap-2 font-bold">
        <UsersIcon size={18} className="text-muted" /> Patients at a glance
      </h2>
      <p className="mt-1 text-sm text-muted">How many patients other systems know by their own id, and the records still to place.</p>

      <div className="mt-4 grid items-center gap-5 md:grid-cols-[minmax(0,22rem)_1fr]">
        <figure className="m-0">
          <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-labelledby="overview-chart-desc">
            <desc id="overview-chart-desc">
              {`All patients ${n(data.patients)}. ${circles.map((c) => `${c.label} ${n(c.patients)}`).join(", ")}${circles.length === 2 ? `, both ${n(data.both)}` : ""}.`}
            </desc>
            <rect x={PAD / 2} y={PAD / 2} width={W - PAD} height={H - PAD} rx={10} fill="var(--color-subtle)" stroke="var(--color-line-strong)" strokeWidth={1} />
            <text x={PAD} y={PAD + 12} fontSize={11} fill="var(--color-muted)">
              All patients · {n(data.patients)}
            </text>
            {circles.map((c) => (
              <g
                key={c.code}
                onMouseEnter={() => setHover(c.code)}
                onMouseLeave={() => setHover(null)}
                onClick={c.href ? () => router.push(c.href!) : undefined}
                style={{ cursor: c.href ? "pointer" : "default" }}
              >
                <title>{`${c.label}: ${n(c.patients)} patients (${pct(c.patients, data.patients)} of all)${c.href ? ". Click to explore." : ""}`}</title>
                {/* A larger invisible target than the mark, so a small circle is still easy to hit. */}
                <circle cx={c.cx} cy={c.cy} r={Math.max(c.r, 18)} fill="transparent" />
                <circle
                  cx={c.cx}
                  cy={c.cy}
                  r={c.r}
                  fill={c.colour}
                  fillOpacity={hover === c.code ? 0.5 : 0.32}
                  stroke="var(--color-surface)"
                  strokeWidth={2}
                />
                <circle cx={c.cx} cy={c.cy} r={c.r} fill="none" stroke={c.colour} strokeWidth={hover === c.code ? 2.5 : 1.5} />
              </g>
            ))}
            {/* Direct labels in text ink: the big circle's inside it, a small one's beside it. */}
            {circles.map((c, i) => {
              const inside = c.r >= LABEL_INSIDE_R;
              const x = inside ? c.cx - (circles.length === 2 && i === 0 ? c.r * 0.25 : 0) : c.cx + c.r + 6;
              const y = inside ? c.cy - 4 : c.cy - c.r - 6;
              return (
                <g key={`l-${c.code}`} pointerEvents="none">
                  <text x={x} y={y} fontSize={12} fontWeight={700} fill="var(--color-ink)" textAnchor={inside ? "middle" : "start"}>
                    {c.label}
                  </text>
                  <text x={x} y={y + 15} fontSize={12} fill="var(--color-ink-soft)" textAnchor={inside ? "middle" : "start"} className="tabular">
                    {n(c.patients)}
                  </text>
                </g>
              );
            })}
          </svg>
          {notToScale && <figcaption className="mt-1 text-xs text-muted">Circles are to scale with all patients, except small ones, drawn larger so they can be seen.</figcaption>}
        </figure>

        <div>
          <ul className="divide-y divide-line">
            {rows.map((r) => {
              const body = (
                <>
                  <span className="flex min-w-0 flex-1 items-center gap-2.5">
                    {r.swatch === "box" && <span aria-hidden className="h-3 w-4 shrink-0 rounded-[3px] border border-line-strong bg-subtle" />}
                    {r.swatch === "circle" && <span aria-hidden className="size-3 shrink-0 rounded-full" style={{ background: r.colour }} />}
                    {r.swatch === "both" && (
                      <span aria-hidden className="relative h-3 w-4 shrink-0">
                        <span className="absolute left-0 top-0 size-3 rounded-full opacity-70" style={{ background: SERIES[0] }} />
                        <span className="absolute right-0 top-0 size-3 rounded-full opacity-70" style={{ background: SERIES[1] }} />
                      </span>
                    )}
                    {r.swatch === null && <span aria-hidden className="h-3 w-4 shrink-0" />}
                    <span className="truncate">{r.label}</span>
                  </span>
                  <span className="tabular font-bold">{n(r.count)}</span>
                  <span className="tabular w-12 text-right text-sm text-muted">{r.key === "all" ? "" : pct(r.count, data.patients)}</span>
                  {r.href ? <ChevronRight size={16} className="shrink-0 text-muted group-hover:text-brand" /> : <span className="w-4 shrink-0" />}
                </>
              );
              return (
                <li key={r.key}>
                  {r.href ? (
                    <Link
                      href={r.href}
                      className={`group -mx-2 flex items-center gap-3 rounded-md px-2 py-2 hover:bg-brand-soft ${hover === r.key ? "bg-brand-soft" : ""}`}
                      onMouseEnter={() => setHover(r.key)}
                      onMouseLeave={() => setHover(null)}
                    >
                      {body}
                    </Link>
                  ) : (
                    <div className="flex items-center gap-3 py-2">{body}</div>
                  )}
                </li>
              );
            })}
          </ul>

          <h3 className="mt-5 text-sm font-bold">Records to resolve</h3>
          {open.length === 0 ? (
            <p className="mt-1 text-sm text-muted">Every record is on its patient.</p>
          ) : (
            <ul className="mt-2 grid gap-2">
              {open.map((u) => {
                const text = UNRESOLVED_TEXT[u.status];
                const body = (
                  <>
                    <AlertIcon size={18} className="mt-0.5 shrink-0 text-warn" />
                    <span className="min-w-0 flex-1">
                      <span className="block font-bold">
                        {MATCH_FILTER[u.status]} · <span className="tabular">{n(u.records)}</span> {u.records === 1 ? "record" : "records"}
                      </span>
                      <span className="block text-sm text-muted">
                        {u.people !== u.records && <>{n(u.people)} people. </>}
                        {text.hint}
                      </span>
                    </span>
                    {canSeeRecords && <ChevronRight size={18} className="mt-0.5 shrink-0 text-muted group-hover:text-brand" />}
                  </>
                );
                return (
                  <li key={u.status}>
                    {canSeeRecords ? (
                      <Link
                        href={reportHref(base, RECORDS_REPORT, { patient_match: MATCH_FILTER[u.status] })}
                        className="group flex items-start gap-3 rounded-lg border border-line bg-warn-soft px-3 py-2.5 transition-colors hover:border-brand-line"
                      >
                        {body}
                      </Link>
                    ) : (
                      <div className="flex items-start gap-3 rounded-lg border border-line bg-warn-soft px-3 py-2.5">{body}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {data.filesFailed.records > 0 && (
            <FilesNotFetched
              failed={data.filesFailed}
              href={canSeeRecords ? `${reportHref(base, RECORDS_REPORT)}&${RECORDS_PARAM}=${FILES_FAILED}` : null}
            />
          )}
        </div>
      </div>
    </section>
  );
}

/** Records whose file could not be fetched after their tries: staff see why, by reason, and open the list of them. */
function FilesNotFetched({ failed, href }: { failed: AnalyticsOverview["filesFailed"]; href: string | null }) {
  const body = (
    <>
      <AlertIcon size={18} className="mt-0.5 shrink-0 text-bad" />
      <span className="min-w-0 flex-1">
        <span className="block font-bold">
          Files not fetched · <span className="tabular">{n(failed.records)}</span> {failed.records === 1 ? "record" : "records"}
        </span>
        <span className="block text-sm text-muted">
          {failed.reasons.map((r) => `${fileProblemText(r.reason)}: ${n(r.records)}`).join(" · ")}. Each was tried up to 3 times; its patient is kept.
        </span>
      </span>
      {href && <ChevronRight size={18} className="mt-0.5 shrink-0 text-muted group-hover:text-brand" />}
    </>
  );
  const box = "flex items-start gap-3 rounded-lg border border-line bg-bad-soft px-3 py-2.5";
  return (
    <div className="mt-2">
      {href ? (
        <Link href={href} className={`group ${box} transition-colors hover:border-brand-line`}>
          {body}
        </Link>
      ) : (
        <div className={box}>{body}</div>
      )}
    </div>
  );
}
