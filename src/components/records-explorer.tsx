"use client";

import { useCallback, useEffect, useId, useState } from "react";
import Link from "next/link";
import { useDocumentActions, type ViewableDocument } from "@/components/documents";
import { ChevronLeft, ChevronRight, DocTypeIcon, DownloadIcon, EyeIcon, FileIcon, PhoneIcon, PlusIcon, SearchIcon } from "@/components/icons";
import { EmptyState, ErrorBanner, FormDialog, RowsSkeleton, useAreaBase, useToast } from "@/components/staff-ui";
import { api, ApiError, type RecordCandidate, type RecordList, type RecordMatch, type RecordRow, type StaffSearchRow } from "@/lib/api";
import { ageFromDob, formatDate, formatMobile, genderLabel, initials } from "@/lib/format";
import { can } from "@/lib/session";
import { useSessionContext } from "@/lib/use-session";

// The records behind the Medical records report: every prescription, report and scan the portal holds, with the same
// period and filters as the report above it. Staff find a record by mobile number, patient name or ID, open its file, and
// choose the patient for one that waits (several patients share its mobile, or it came with none) or is on the wrong patient.
// The API checks patients.view for the list and records.link for every choice.

/** The report's labels for a record's patient match (rpt_medical_records), to its state. */
export const MATCH_BY_LABEL: Record<string, RecordMatch> = {
  "Linked to a patient": "LINKED",
  "Several possible patients": "AMBIGUOUS",
  "Waiting for its patient": "UNLINKED",
  "No mobile number": "NO_MOBILE",
  "Finding its patient": "PENDING",
};

/** The address parameter, and its value, that opens the list on the records whose file could not be fetched. */
export const RECORDS_PARAM = "records";
export const FILES_FAILED = "files-not-fetched";

/** "FILES": the records whose file could not be fetched, whatever their patient match. */
type Tab = RecordMatch | "ALL" | "FILES";

const TABS: { key: Tab; label: string; onlyWhenSome?: boolean }[] = [
  { key: "ALL", label: "All" },
  { key: "AMBIGUOUS", label: "Several possible patients" },
  { key: "UNLINKED", label: "Waiting" },
  { key: "NO_MOBILE", label: "No mobile" },
  { key: "PENDING", label: "Finding its patient", onlyWhenSome: true },
  { key: "LINKED", label: "Linked" },
  { key: "FILES", label: "Files not fetched", onlyWhenSome: true },
];

/** Why a record's file is not here, in words, from the code of its last try. */
export function fileProblemText(code: string): string {
  if (code === "FILE_TOO_LARGE") return "File too big to fetch";
  if (code === "FILE_TIMEOUT" || code === "TIMEOUT") return "The sender took too long to send the file";
  if (code === "FILE_NETWORK" || code === "NETWORK") return "Couldn't reach the sender";
  if (code === "FILE_NOT_A_DOCUMENT") return "Not a PDF or picture";
  if (code === "FILE_EMPTY") return "The file was empty";
  if (code === "NO_FILE") return "The sender gave no file";
  if (code === "NO_PATIENT") return "The sender named no patient";
  if (code === "STORAGE_FAILED") return "Couldn't save the file";
  if (/^FILE_HTTP_(429|5\d\d)$/.test(code)) return "The sender's file store was down";
  if (/^FILE_HTTP_\d+$/.test(code)) return "The sender refused the file";
  if (/^HTTP_(429|5\d\d)$/.test(code)) return "The sender's service was down";
  if (/^HTTP_\d+$/.test(code)) return "The sender refused the request";
  return "Couldn't fetch the file";
}

const MATCH_BADGE: Record<RecordMatch, { text: string; tone: string }> = {
  LINKED: { text: "Linked", tone: "bg-ok-soft text-ok" },
  AMBIGUOUS: { text: "Several possible patients", tone: "bg-warn-soft text-warn" },
  UNLINKED: { text: "Waiting for its patient", tone: "bg-warn-soft text-warn" },
  NO_MOBILE: { text: "No mobile number", tone: "bg-bad-soft text-bad" },
  PENDING: { text: "Finding its patient", tone: "bg-subtle text-ink-soft" },
};
const LINKED_BY: Record<NonNullable<RecordRow["linkedBy"]>, string> = { MOBILE: "by mobile", SENDER_ID: "by Eka ID", STAFF: "chosen by staff" };

export interface RecordScope {
  /** The report's period; null for every date. */
  from: string | null;
  to: string | null;
  types: string[];
  cameFrom: string[];
  /** The report's patient match filter, as states: the tab starts on it when it names one. */
  match: RecordMatch[];
  /** Open on the records whose file could not be fetched. */
  filesFailed?: boolean;
}

const startTab = (s: RecordScope): Tab => (s.filesFailed ? "FILES" : s.match.length === 1 ? s.match[0]! : "ALL");

const asViewable = (r: RecordRow): ViewableDocument & RecordRow => ({ ...r, documentDate: r.recordDate, uploadedAt: r.receivedAt, source: r.cameFrom });

export function RecordsExplorer({ scope }: { scope: RecordScope }) {
  const session = useSessionContext();
  const base = useAreaBase();
  const canLink = can(session, "records.link");
  const scopeKey = JSON.stringify(scope);
  const [tab, setTab] = useState<Tab>(startTab(scope));
  const [q, setQ] = useState("");
  const [typed, setTyped] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<RecordList | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [choosing, setChoosing] = useState<RecordRow | null>(null);
  const docs = useDocumentActions<ViewableDocument & RecordRow>("/documents");
  const toast = useToast();
  const searchId = useId();

  // A change of the report's filters starts the list again from its first page, on the tab the filter names.
  useEffect(() => {
    const s = JSON.parse(scopeKey) as RecordScope;
    setTab(startTab(s));
    setPage(1);
  }, [scopeKey]);

  useEffect(() => {
    const s = JSON.parse(scopeKey) as RecordScope;
    const p = new URLSearchParams();
    if (s.from) p.set("from", s.from);
    if (s.to) p.set("to", s.to);
    for (const t of s.types) p.append("type", t);
    for (const c of s.cameFrom) p.append("cameFrom", c);
    // The tab narrows within the report's patient match filter; "All" and "Files not fetched" keep that filter.
    for (const m of tab === "ALL" || tab === "FILES" ? s.match : [tab]) p.append("match", m);
    if (tab === "FILES") p.set("file", "FAILED");
    if (q) p.set("q", q);
    p.set("page", String(page));
    let live = true;
    setError(false);
    api
      .get<RecordList>(`/records?${p.toString()}`)
      .then((r) => live && setData(r))
      .catch(() => live && setError(true));
    return () => {
      live = false;
    };
  }, [scopeKey, tab, q, page, attempt]);

  const counts = data?.counts;
  const countOf = (k: Tab) => (!counts ? null : k === "ALL" ? Object.values(counts).reduce((a, b) => a + b, 0) : k === "FILES" ? (data?.filesFailed ?? 0) : (counts[k] ?? 0));
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <section className="card overflow-hidden" aria-labelledby={`${searchId}-title`}>
      <div className="border-b border-line p-4 sm:p-5">
        <h2 id={`${searchId}-title`} className="text-lg font-bold">The records</h2>
        <p className="mt-0.5 text-sm text-muted">
          The records counted above, with the same period and filters. Open one to see it{canLink ? ", or choose its patient when it has none or is on the wrong one" : ""}.
        </p>

        <form
          role="search"
          className="mt-4 flex flex-col gap-2 sm:flex-row"
          onSubmit={(e) => {
            e.preventDefault();
            setPage(1);
            setQ(typed.trim());
          }}
        >
          <label htmlFor={searchId} className="sr-only">Find a record</label>
          <div className="relative min-w-0 flex-1">
            <SearchIcon size={18} className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-muted" />
            <input
              id={searchId}
              type="search"
              className="field pl-10"
              value={typed}
              placeholder="Mobile number, patient name or ID, or the record's title"
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => {
                setTyped(e.target.value);
                // Clearing the box shows every record again.
                if (!e.target.value.trim() && q) {
                  setPage(1);
                  setQ("");
                }
              }}
            />
          </div>
          <button className="btn sm:w-32">Search</button>
        </form>

        <div role="tablist" aria-label="Patient match" className="mt-4 flex flex-wrap gap-2">
          {TABS.filter(
            (t) =>
              (t.key === "ALL" || t.key === "FILES" || scope.match.length === 0 || scope.match.includes(t.key)) &&
              (!t.onlyWhenSome || tab === t.key || (countOf(t.key) ?? 0) > 0),
          ).map((t) => {
            const n = countOf(t.key);
            const on = tab === t.key;
            return (
              <button
                key={t.key}
                role="tab"
                aria-selected={on}
                className={`inline-flex min-h-10 items-center gap-2 rounded-full px-4 text-sm font-semibold transition-colors ${on ? "bg-brand text-on-brand" : "bg-subtle text-ink-soft hover:text-ink"}`}
                onClick={() => {
                  setTab(t.key);
                  setPage(1);
                }}
              >
                {t.label}
                {n !== null && <span className={`tabular ${on ? "opacity-90" : "text-muted"}`}>{n.toLocaleString("en-IN")}</span>}
              </button>
            );
          })}
        </div>
      </div>

      <div aria-busy={!data && !error}>
        {error ? (
          <div className="p-4 sm:p-5">
            <ErrorBanner text="We couldn't load the records. Check your connection." onRetry={() => setAttempt((n) => n + 1)} />
          </div>
        ) : !data ? (
          <div className="p-4 sm:p-5">
            <RowsSkeleton rows={4} />
          </div>
        ) : data.tooShort ? (
          <p className="p-5 text-sm text-muted">Type a little more: at least 4 digits of a mobile number, or 2 letters of a name.</p>
        ) : data.items.length === 0 ? (
          <div className="p-4 sm:p-5">
            <EmptyState icon={<FileIcon size={22} />} title="No records here">
              {q ? "Nothing matches that search for this period and these filters." : "No records for this period and these filters."}
            </EmptyState>
          </div>
        ) : (
          <>
            <ul className="divide-y divide-line">
              {data.items.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-4 sm:px-5">
                  <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--radius-control)] bg-brand-soft text-brand" aria-hidden="true">
                    <DocTypeIcon name={r.type.icon} size={20} />
                  </span>
                  <div className="min-w-0 flex-1 basis-64">
                    <p className="font-semibold [overflow-wrap:anywhere]">{r.title}</p>
                    <p className="text-sm text-muted">
                      {r.type.label} · {formatDate(r.recordDate)} · {r.cameFrom}
                    </p>
                    {r.senderName && (
                      <p className="text-sm text-ink-soft">
                        For <span className="font-semibold">{r.senderName}</span> <span className="text-muted">(as {r.cameFrom} has the name)</span>
                      </p>
                    )}
                  </div>
                  <div className="min-w-0 basis-56 text-sm">
                    <p className="flex flex-wrap items-center gap-2">
                      <span className={`badge ${MATCH_BADGE[r.match].tone}`}>{MATCH_BADGE[r.match].text}</span>
                      {r.linkedBy && <span className="text-xs text-muted">{LINKED_BY[r.linkedBy]}</span>}
                    </p>
                    {r.patient ? (
                      <Link href={`${base}/patients/view?uuid=${r.patient.id}`} className="mt-1 block font-semibold hover:text-brand hover:underline">
                        {r.patient.fullName} <span className="font-normal text-muted tabular">· {r.patient.patientCode}</span>
                      </Link>
                    ) : null}
                    {r.mobile && (
                      <p className="mt-0.5 flex items-center gap-1.5 text-muted tabular">
                        <PhoneIcon size={13} /> {formatMobile(r.mobile)}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    {r.status !== "AVAILABLE" ? (
                      r.fileProblem ? (
                        <span className="max-w-56 text-sm text-bad" title={`Last error: ${r.fileProblem.reason}`}>
                          {fileProblemText(r.fileProblem.reason)}
                          <span className="block text-xs text-muted">
                            Gave up after {r.fileProblem.tries} {r.fileProblem.tries === 1 ? "try" : "tries"}
                          </span>
                        </span>
                      ) : (
                        <span className="text-sm text-muted">Fetching the file…</span>
                      )
                    ) : r.canView ? (
                      <button className="btn-secondary h-10 px-3 text-sm" disabled={docs.busyId === r.id} onClick={() => docs.view(asViewable(r))}>
                        <EyeIcon size={16} /> View
                      </button>
                    ) : (
                      <button className="btn-secondary h-10 px-3 text-sm" disabled={docs.busyId === r.id} onClick={() => docs.download(asViewable(r))}>
                        <DownloadIcon size={16} /> Download
                      </button>
                    )}
                    {canLink && (
                      <button className={r.match === "LINKED" ? "btn-ghost h-10 px-3 text-sm" : "btn h-10 px-3 text-sm"} onClick={() => setChoosing(r)}>
                        {r.match === "LINKED" ? "Change patient" : "Choose patient"}
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-4 py-3 text-sm sm:px-5">
              <span className="text-muted tabular" role="status">
                {(data.page - 1) * data.pageSize + 1}–{(data.page - 1) * data.pageSize + data.items.length} of {data.total.toLocaleString("en-IN")}
              </span>
              <span className="flex gap-2">
                <button className="btn-secondary h-10 px-3" disabled={page <= 1} onClick={() => setPage((n) => n - 1)}>
                  <ChevronLeft size={16} /> Previous
                </button>
                <button className="btn-secondary h-10 px-3" disabled={page >= pages} onClick={() => setPage((n) => n + 1)}>
                  Next <ChevronRight size={16} />
                </button>
              </span>
            </div>
          </>
        )}
      </div>

      {choosing && (
        <ChoosePatientDialog
          record={choosing}
          onClose={() => setChoosing(null)}
          onDone={(text) => {
            setChoosing(null);
            toast.show(text);
            setAttempt((n) => n + 1);
          }}
        />
      )}
      {docs.ui}
      {toast.ui}
    </section>
  );
}

/**
 * Choosing the patient for one record: the patients on its mobile first, with which of them already holds this person's Eka
 * ID or someone else's (a family member on the same number), and a search for anyone else. A newborn who isn't registered yet
 * is registered first, then chosen here.
 */
function ChoosePatientDialog({ record, onClose, onDone }: { record: RecordRow; onClose: () => void; onDone: (text: string) => void }) {
  const base = useAreaBase();
  const [candidates, setCandidates] = useState<RecordCandidate[] | null>(null);
  const [sameSender, setSameSender] = useState(0);
  const [senderName, setSenderName] = useState<string | null>(record.senderName);
  const [loadFailed, setLoadFailed] = useState(false);
  const [typed, setTyped] = useState("");
  const [found, setFound] = useState<StaffSearchRow[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [picked, setPicked] = useState<{ id: string; fullName: string; patientCode: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchId = useId();

  useEffect(() => {
    let live = true;
    api
      .get<{ candidates: RecordCandidate[]; sameSender: number; senderName: string | null }>(`/records/${record.id}/candidates`)
      .then((r) => {
        if (!live) return;
        setCandidates(r.candidates);
        setSameSender(r.sameSender);
        setSenderName(r.senderName);
        // The one patient already holding this person's Eka ID is the likely choice.
        const likely = r.candidates.filter((c) => c.holdsThisId && !c.current);
        if (likely.length === 1) setPicked(likely[0]!);
      })
      .catch(() => live && setLoadFailed(true));
    return () => {
      live = false;
    };
  }, [record.id]);

  const search = useCallback(async () => {
    const text = typed.trim();
    if (!text) return;
    setSearching(true);
    try {
      const r = await api.get<{ results: StaffSearchRow[]; tooShort: boolean }>(`/patients?q=${encodeURIComponent(text)}`);
      setFound(r.results.filter((p) => !p.isTest));
    } catch {
      setFound([]);
    } finally {
      setSearching(false);
    }
  }, [typed]);

  async function submit() {
    if (!picked) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ linked: true; alsoLinked: number; senderIdSaved: boolean }>(`/records/${record.id}/patient`, { patientId: picked.id });
      const more = r.alsoLinked ? ` with ${r.alsoLinked} more ${r.alsoLinked === 1 ? "record" : "records"} of the same person` : "";
      onDone(`${record.title} is now on ${picked.fullName}'s record${more}.`);
    } catch (e) {
      const code = e instanceof ApiError ? e.code : null;
      setError(code === "SAME_PATIENT" ? "The record is already on that patient." : code === "NOT_A_PATIENT" ? "That patient can't be chosen: their record was merged into another." : "Couldn't save the choice. Please try again.");
      setBusy(false);
    }
  }

  const option = (p: { id: string; fullName: string; patientCode: string; dob: string | null; gender: string | null; mobile: string }, hint?: React.ReactNode, current = false) => (
    <li key={p.id}>
      <label className={`flex cursor-pointer items-center gap-3 px-4 py-3 ${picked?.id === p.id ? "bg-brand-soft" : "hover:bg-subtle"} ${current ? "cursor-not-allowed opacity-60" : ""}`}>
        <input type="radio" name="record-patient" className="h-5 w-5 shrink-0" disabled={current} checked={picked?.id === p.id} onChange={() => setPicked(p)} />
        <span className="avatar h-9 w-9 text-xs" aria-hidden="true">{initials(p.fullName)}</span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2 font-semibold">
            {p.fullName}
            {current && <span className="badge bg-subtle text-ink-soft">On it now</span>}
            {hint}
          </span>
          <span className="block text-sm text-muted tabular">
            {p.patientCode} · {p.dob ? `${formatDate(p.dob)} (${ageFromDob(p.dob)})` : "date of birth not recorded"}
            {genderLabel(p.gender) ? ` · ${genderLabel(p.gender)}` : ""} · {formatMobile(p.mobile)}
          </span>
        </span>
      </label>
    </li>
  );

  return (
    <FormDialog
      title={record.match === "LINKED" ? "Move this record to another patient" : "Choose the patient for this record"}
      description={
        <>
          {record.title} · {record.type.label} · {formatDate(record.recordDate)} · {record.cameFrom}
          {record.mobile ? ` · came with ${formatMobile(record.mobile)}` : " · came with no mobile number"}
          {senderName && (
            <span className="mt-1 block text-ink">
              {record.cameFrom} has it for <strong>{senderName}</strong>.
            </span>
          )}
        </>
      }
      submitLabel={picked ? `Put it on ${picked.fullName}'s record` : "Choose a patient"}
      busy={busy}
      canSubmit={Boolean(picked)}
      error={error}
      onSubmit={() => void submit()}
      onClose={onClose}
    >
      {loadFailed ? (
        <p className="text-sm text-bad">We couldn&apos;t load the patients on this mobile number. You can still search below.</p>
      ) : !candidates ? (
        <RowsSkeleton rows={2} />
      ) : (
        <div>
          <h3 className="text-sm font-semibold text-muted">Patients with this mobile number</h3>
          {candidates.length === 0 ? (
            <p className="mt-1 text-sm text-muted">Nobody. Search for the patient below, or register them first.</p>
          ) : (
            <ul className="mt-2 divide-y divide-line overflow-hidden rounded-[var(--radius-control)] border border-line">
              {candidates.map((c) =>
                option(
                  c,
                  <>
                    {c.nameFits && <span className="badge bg-ok-soft text-ok">Name matches</span>}
                    {c.holdsThisId ? (
                      <span className="badge bg-ok-soft text-ok">Has this person&apos;s Eka ID</span>
                    ) : c.holdsOtherId ? (
                      <span className="badge bg-warn-soft text-warn" title="Most likely a family member on the same number">Has another person&apos;s Eka ID</span>
                    ) : null}
                  </>,
                  c.current,
                ),
              )}
            </ul>
          )}
        </div>
      )}

      <div>
        <label htmlFor={searchId} className="block text-sm font-semibold text-muted">Someone else</label>
        <div className="mt-2 flex gap-2">
          <input
            id={searchId}
            type="search"
            className="field min-w-0 flex-1"
            value={typed}
            placeholder="Name, patient ID or mobile number"
            autoComplete="off"
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void search();
              }
            }}
          />
          <button type="button" className="btn-secondary px-4" disabled={searching || !typed.trim()} onClick={() => void search()}>
            {searching ? "Searching…" : "Search"}
          </button>
        </div>
        {found &&
          (found.length === 0 ? (
            <p className="mt-2 text-sm text-muted">No patient found.</p>
          ) : (
            <ul className="mt-2 max-h-64 divide-y divide-line overflow-y-auto rounded-[var(--radius-control)] border border-line">
              {found.filter((p) => !candidates?.some((c) => c.id === p.id)).map((p) => option(p, undefined, record.patient?.id === p.id))}
            </ul>
          ))}
        <Link href={`${base}/patients/new`} target="_blank" className="mt-2 inline-flex items-center gap-1 text-sm font-semibold text-brand hover:underline">
          <PlusIcon size={14} /> Register a new patient (opens in a new tab)
        </Link>
      </div>

      {picked && (
        <p className="rounded-[var(--radius-control)] bg-subtle px-4 py-3 text-sm text-ink-soft">
          {sameSender > 0 && record.match !== "LINKED"
            ? `${sameSender} more ${sameSender === 1 ? "record" : "records"} of the same Eka patient ${sameSender === 1 ? "is" : "are"} waiting and will go with it. `
            : ""}
          {record.cameFrom === "Eka Care" ? "If this patient has no Eka ID yet, this person's is saved on them, so their next records find them by themselves. " : ""}
          Your choice is kept in the audit log.
        </p>
      )}
    </FormDialog>
  );
}
