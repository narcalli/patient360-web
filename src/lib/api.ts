// Thin client for the Patient 360 API. Same origin in dev (Next rewrite) and prod (CloudFront /api/*),
// so the httpOnly session cookie travels automatically and no token is ever handled in JavaScript.

import { SIGN_IN_PATH } from "./session";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly body: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    });
  } catch {
    throw new ApiError(0, "NETWORK");
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  // Signed out mid-visit (session expired, account or lab deactivated): straight to the sign-in page. Sign-in
  // calls and the session check itself handle their own 401s.
  if (res.status === 401 && !path.startsWith("/auth/") && path !== "/session" && typeof window !== "undefined") {
    window.location.replace(SIGN_IN_PATH);
  }
  if (!res.ok) throw new ApiError(res.status, (data?.error as string) ?? "UNKNOWN", data ?? {});
  return data as T;
}

/**
 * Sends a file straight to S3 with a presigned POST from the API (the API never handles the bytes). XHR rather than
 * fetch, for upload progress. Resolves true when S3 stored it; false when S3 refused it, the connection dropped or
 * the signal aborted it.
 */
export function postToS3(target: { url: string; fields: Record<string, string> }, file: File, onProgress: (fraction: number) => void, signal: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(target.fields)) form.append(k, v);
    // S3 reads the policy fields first: the file must be the last part.
    form.append("file", file);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", target.url);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => resolve(xhr.status >= 200 && xhr.status < 300);
    xhr.onerror = xhr.onabort = xhr.ontimeout = () => resolve(false);
    signal.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(form);
  });
}

/** Downloads a file the API generates (a template): fetched with the session, saved under the name given. */
export async function downloadFile(path: string, filename: string) {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { credentials: "same-origin", cache: "no-store" });
  } catch {
    throw new ApiError(0, "NETWORK");
  }
  if (!res.ok) throw new ApiError(res.status, ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? "UNKNOWN");
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export const api = {
  get: <T>(path: string) => request<T>("GET", path),
  post: <T>(path: string, body?: unknown) => request<T>("POST", path, body ?? {}),
  put: <T>(path: string, body?: unknown) => request<T>("PUT", path, body ?? {}),
  patch: <T>(path: string, body?: unknown) => request<T>("PATCH", path, body ?? {}),
  delete: <T>(path: string) => request<T>("DELETE", path),
};

// ─── Response shapes (mirror patient360-api) ─────────────────────────────────

export interface Hospital {
  name: string;
  shortName: string;
  portalTitle: string | null;
  logoUrl: string | null;
  logoLightUrl: string | null;
  primaryColor: string | null;
  primaryColorDark: string | null;
  secondaryColor: string | null;
  accentColor: string | null;
  loginHeadline: string | null;
  loginTagline: string | null;
  loginPoints: string[];
  termsUrl: string | null;
  privacyUrl: string | null;
  supportPhone: string | null;
  supportEmail: string | null;
  /** The WhatsApp bot's number, from the API's WHATSAPP_BOT_PHONE. */
  botPhone: string | null;
}

/** The shape of a patient's uuid, checked before asking the API for it. */
export const isUuid = (text: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text);

export interface LinkedPatient {
  /** The patient's uuid; patients have no other ID outside the API. */
  id: string;
  patientCode: string;
  fullName: string;
  relation: string;
  birthYear: number | null;
  /** False: opening this patient shows the consent notice first. */
  hasConsent: boolean;
}

export interface ConsentNotice {
  notice: { version: string; body: string };
  accepted: boolean;
}

export type ConsentStatus = "GIVEN" | "NOT_GIVEN" | "WITHDRAWN";

export interface Consents {
  noticeVersion: string | null;
  patients: { patientId: string; status: ConsentStatus; decidedAt: string | null }[];
}

export interface Me {
  mobile: string;
  patients: LinkedPatient[];
  activePatientId: string | null;
  consentRequired: boolean;
  theme: "system" | "light" | "dark";
}

export interface Profile {
  patientCode: string;
  fullName: string;
  dob: string | null;
  gender: string | null;
  bloodGroup: string | null;
  abhaNumber: string | null;
  mobile: string;
  email: string | null;
  address: string | null;
  emergencyContact: { name: string; phone: string | null } | null;
}

export interface DocumentType {
  id: number;
  code: string;
  label: string;
  /** One of DOC_ICONS in components/icons.tsx; anything else draws the file icon. */
  icon: string;
}

export interface PatientDocument {
  id: number;
  type: DocumentType;
  title: string;
  documentDate: string | null;
  uploadedAt: string;
  source: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  notes: string | null;
  canView: boolean;
  /** Not yet opened or downloaded from this login. */
  isNew: boolean;
}

// ─── Staff views (admins, hospital staff and lab partners) ───────────────────

export type DocumentStatus = "UPLOADING" | "AVAILABLE" | "FAILED";
export type ActiveStatus = "ACTIVE" | "DEACTIVATED";

export interface StaffSearchRow {
  id: string;
  patientCode: string;
  fullName: string;
  dob: string | null;
  gender: string | null;
  mobile: string;
  isTest: boolean;
  documentCount: number;
}

/** One of a patient's care episodes, as their record shows it. */
export interface RecordEpisode {
  id: string;
  type: string | null;
  version: string | null;
  episodeNo: number | null;
  status: "ACTIVE" | "COMPLETED" | "DROPPED" | "EXPIRED";
  startedOn: string | null;
  closedOn: string | null;
  linkedBy: "MOBILE" | "STAFF";
  milestones: { done: number; total: number; overdue: number };
}

/** An episode on this patient's mobile that waits for staff to choose whose it is. */
export interface WaitingEpisode {
  id: string;
  type: string | null;
  version: string | null;
  episodeNo: number | null;
  name: string | null;
  startedOn: string | null;
  nameFits: boolean;
  othersOnMobile: number;
}

/** A patient an episode may belong to: registered with the episode's mobile. */
export interface EpisodeCandidate {
  id: string;
  patientCode: string;
  fullName: string;
  dob: string | null;
  gender: string | null;
  createdAt: string;
  /** The name the care system gave reads as this patient's: a hint only. */
  nameFits: boolean;
}

/** A care-system episode whose mobile several patients share, waiting for staff to choose the patient. */
export interface EpisodeToMatch {
  id: string;
  type: string | null;
  version: string | null;
  name: string | null;
  mobile: string;
  episodeNo: number | null;
  status: string;
  startedOn: string | null;
  receivedAt: string;
  candidates: EpisodeCandidate[];
}

export interface SearchResult<T> {
  results: T[];
  /** The text was too short to search on. */
  tooShort: boolean;
  /** Nothing found, and the text has the shape of a patient ID with a wrong check character. */
  mistypedCode: boolean;
}

export interface StaffDocument {
  id: number;
  type: { id: number; label: string; icon: string };
  title: string;
  documentDate: string | null;
  uploadedAt: string;
  source: string;
  uploadedBy: string;
  mimeType: string;
  sizeBytes: number;
  status: DocumentStatus;
  canView: boolean;
}

export interface PatientLogin {
  accountId: number;
  mobile: string;
  email: string | null;
  hasPassword: boolean;
  /** A temporary password not yet replaced by the person's own. */
  passwordMustChange: boolean;
  relation: string;
  linkedAt: string;
  lastLoginAt: string | null;
  consent: ConsentStatus;
  consentAt: string | null;
}

export interface StaffPatient {
  patient: Profile & { id: string; isTest: boolean; createdAt: string };
  logins: PatientLogin[];
  documents: StaffDocument[];
}

/** Shown once, to pass on: the person sets their own password at the first sign-in. */
export interface TemporaryPassword {
  password: string;
  email: string;
  expiresAt: string;
}

/** POST /patients and PUT /patients/:id: 409 when the details look like a record that already exists. */
export interface DuplicateMatch {
  id: string;
  patientCode: string;
  fullName: string;
  dob: string | null;
  mobile: string;
}

export interface PatientCreated {
  id: string;
  patientCode: string;
  login: { accountId: number; mobile: string; joinedExisting: boolean; temporaryPassword: TemporaryPassword | null; keptOwnPassword: boolean };
}

export interface LinkCreated {
  accountId: number;
  joinedExisting: boolean;
  temporaryPassword: TemporaryPassword | null;
  keptOwnPassword: boolean;
}

export type StaffRoleCode = "admin" | "staff" | "lab_partner";

export interface StaffUserRow {
  id: number;
  fullName: string;
  role: { code: StaffRoleCode; label: string };
  lab: { id: number; name: string } | null;
  mobile: string | null;
  email: string | null;
  status: ActiveStatus;
  lastLoginAt: string | null;
  hasPassword: boolean;
  passwordMustChange: boolean;
  passwordExpiresAt: string | null;
  /** Types that sign in with the authenticator app only. */
  authenticator: "ON" | "NOT_SET_UP" | null;
  isMe: boolean;
}

export interface UserOptions {
  roles: {
    code: StaffRoleCode;
    label: string;
    description: string | null;
    needsLab: boolean;
    needsAuthenticator: boolean;
    permissions: { code: string; label: string }[];
  }[];
  labs: { id: number; name: string }[];
}

export interface LabPartnerUser {
  id: number;
  fullName: string;
  mobile: string | null;
  email: string | null;
  status: ActiveStatus;
  lastLoginAt: string | null;
}

export interface LabPartner {
  id: number;
  name: string;
  status: ActiveStatus;
  createdAt: string;
  uploadCount: number;
  users: LabPartnerUser[];
}

export type CredentialKind = "SIGNING_SECRET" | "API_KEY" | "BEARER_TOKEN" | "BASIC_AUTH" | "CLIENT_CREDENTIALS";

export interface ConnectionCredential {
  id: number;
  kind: CredentialKind;
  label: string | null;
  status: ActiveStatus;
  createdAt: string;
  validUntil: string | null;
  /** The API it is sent to; null for one the whole connection uses. */
  endpointId: number | null;
}

export type EndpointPurpose = "FETCH_RECORD" | "FETCH_CHANGES" | "SEND" | "OTHER";
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** One API of the other system that the portal calls. */
export interface ConnectionEndpoint {
  id: number;
  code: string;
  label: string;
  purpose: EndpointPurpose;
  method: HttpMethod;
  url: string;
  status: ActiveStatus;
  /** What the API is called with (the value is never returned); null when it is called without one. */
  auth: { id: number; kind: Exclude<CredentialKind, "SIGNING_SECRET">; label: string | null; createdAt: string } | null;
}

export interface Connection {
  id: number;
  code: string;
  label: string;
  providerName: string | null;
  direction: "INBOUND_WEBHOOK" | "OUTBOUND_API" | "BOTH" | null;
  authType: "NONE" | "API_KEY" | "BEARER" | "BASIC" | "HMAC_SIGNATURE" | null;
  status: ActiveStatus;
  intervalMinutes: number | null;
  lastSyncedAt: string | null;
  lastEventAt: string | null;
  /** Path the sender posts to, after our domain; null when the connection takes no webhooks. */
  webhookPath: string | null;
  /** Our public domain, as set in Settings. */
  publicBaseUrl: string | null;
  /** Domain + path: the address to give the sender. Null until the domain is set. */
  webhookUrl: string | null;
  needsSigningSecret: boolean;
  credentials: ConnectionCredential[];
  endpoints: ConnectionEndpoint[];
  events24h: { received: number; queued: number; processed: number; skipped: number; failed: number };
}

export interface ConnectionEvent {
  id: string;
  sourceEventId: string;
  eventType: string | null;
  resourceId: string | null;
  status: "RECEIVED" | "QUEUED" | "PROCESSED" | "SKIPPED" | "FAILED";
  attempts: number;
  errorCode: string | null;
  receivedAt: string;
  processedAt: string | null;
}

export interface AuditItem {
  id: number;
  at: string;
  actorType: string;
  actor: string | null;
  action: string;
  patient: { id: string; patientCode: string; fullName: string } | null;
  documentId: number | null;
  details: Record<string, unknown> | null;
  ip: string | null;
}

export interface AuditPage {
  items: AuditItem[];
  nextBefore: number | null;
  actions: string[];
  actorTypes: string[];
}

export interface PartnerSearchRow {
  id: string;
  patientCode: string;
  fullName: string;
  /** Masked: +91XXXXXX1234. */
  mobile: string;
  dob: string | null;
  /** Lets this person upload for this patient for a while; only search results carry one. */
  uploadPass: string;
}

export interface PartnerUploads {
  items: {
    id: number;
    title: string;
    type: { label: string; icon: string };
    patient: { patientCode: string; fullName: string };
    documentDate: string | null;
    uploadedAt: string;
    uploadedBy: string;
    sizeBytes: number;
    status: DocumentStatus;
  }[];
  counts: Record<DocumentStatus, number>;
}

/** GET /api/partner/upload-options: what a lab may upload, from hospital_config. */
export interface UploadOptions {
  documentTypes: { id: number; label: string; icon: string }[];
  maxBytes: number;
  types: { mimeType: string; extensions: string[] }[];
}

/** POST /api/partner/uploads: the new document's id and where to send the file. */
export interface UploadTarget {
  id: number;
  upload: { url: string; fields: Record<string, string> };
  expiresInSeconds: number;
}

/** POST /api/partner/uploads/:id/complete: whether the file reached the patient's record, and why not. */
export interface UploadResult {
  status: DocumentStatus;
  reason?: "NOT_RECEIVED" | "SIZE_MISMATCH" | "TYPE_MISMATCH" | "NOT_THIS_FORMAT";
}

// ─── Imports (mirror patient360-api routes/imports.ts) ───────────────────────

export type ImportStatus = "UPLOADING" | "NEEDS_FIX" | "READY" | "IMPORTING" | "COMPLETED" | "COMPLETED_WITH_ISSUES" | "FAILED";

export interface ImportTypeRow {
  id: number;
  code: string;
  label: string;
  description: string;
  columns: ImportColumnHelp[];
  rules: { id: number; name: string; columns: ImportColumnHelp[] }[];
}

export interface ImportColumnHelp {
  header: string;
  required: boolean;
  hint: string;
  example: string;
}

/** An import rule (GET /admin/imports/rules/:id). */
export interface ImportRuleColumn {
  sheetColumn: string;
  fieldCode: string;
  fieldLabel: string;
  required: boolean;
  aliases: string[];
}

export interface ImportRuleSummary {
  id: number;
  name: string;
  type: { code: string; label: string };
  columnCount: number;
  updatedAt: string;
}

export interface ImportRuleList {
  rules: ImportRuleSummary[];
  types: { code: string; label: string }[];
}

export interface ImportRuleView {
  id: number;
  name: string;
  type: { code: string; label: string };
  standardColumns: { header: string; required: boolean; hint: string; identifies: boolean }[];
  columns: ImportRuleColumn[];
  availableFields: { code: string; label: string; group: string; helpText: string | null }[];
}

/** The data catalog (GET /admin/catalog/...). */
export type CatalogStatus = "ACTIVE" | "DEACTIVATED";

export interface CatalogGroup {
  code: string;
  label: string;
  description: string | null;
  sortOrder: number;
  status: CatalogStatus;
  fieldCount: number;
}

export interface CatalogDataType {
  code: string;
  label: string;
  inputControl: string;
  patternHint: string | null;
}

export interface CatalogField {
  code: string;
  label: string;
  group: { code: string; label: string };
  dataType: { code: string; label: string; inputControl: string };
  isRequired: boolean;
  isMultiValued: boolean;
  isSensitive: boolean;
  isPatientVisible: boolean;
  isComputed: boolean;
  isCore: boolean;
  helpText: string | null;
  maxLength: number | null;
  decimalPlaces: number | null;
  minValue: string | null;
  maxValue: string | null;
  sortOrder: number;
  status: CatalogStatus;
  importColumn: string | null;
}

export interface CatalogOption {
  id: number;
  value: string;
  label: string;
  sortOrder: number;
  status: CatalogStatus;
}

export interface CatalogFieldDetail extends CatalogField {
  options: CatalogOption[];
  patientsWithValue: number;
}

export interface ImportView {
  id: number;
  type: { code: string; label: string };
  rule: { id: number; name: string } | null;
  label: string;
  status: ImportStatus;
  statusNote: string | null;
  /** What the worker is doing apart from a run; nothing else can be done to the import until it ends. */
  working: "CHECK" | "ROLLBACK" | null;
  /** What it could not do: a sheet that doesn't fit, a rollback that is blocked. */
  workProblem: string | null;
  sheet: { name: string; sizeBytes: number | null; uploadedAt: string | null; revision: number } | null;
  /** The sheet file is gone; the import's results are kept. */
  sheetDeleted: boolean;
  uploadPending: boolean;
  counts: {
    total: number; ready: number; errors: number; existing: number;
    /** Of the ready rows, patients already registered whom the run updates. */
    updating: number; created: number;
    /** Patients already registered whose details the run changed. */
    updated: number; skipped: number; failed: number;
  };
  createdBy: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** What the import allows right now; decided by the API. */
  can: { run: boolean; replace: boolean; changeRule: boolean; deleteSheet: boolean; delete: boolean; download: boolean };
}

/** One run of an import (GET /admin/imports/:id/logs). */
export interface ImportLogView {
  id: number;
  runNumber: number;
  status: "RUNNING" | "COMPLETED" | "COMPLETED_WITH_ISSUES" | "FAILED";
  note: string | null;
  startedBy: string;
  startedAt: string;
  finishedAt: string | null;
  counts: { total: number; created: number; updated: number; skipped: number; failed: number };
  rollback: {
    /** AVAILABLE until `until` (24 hours after the run finished), then EXPIRED; DONE once rolled back. */
    state: "AVAILABLE" | "NOTHING" | "RUNNING" | "EXPIRED" | "DONE";
    until: string | null;
    rolledBackAt: string | null;
    rolledBackBy: string | null;
    removed: { patients: number; accounts: number; links: number } | null;
  };
}

export interface ImportIssue {
  id: number;
  phase: "CHECK" | "RUN";
  severity: "ERROR" | "SKIPPED" | "WARNING";
  rowNumber: number;
  field: string | null;
  code: string;
  message: string;
}

export interface ImportIssuePage {
  total: number;
  pageSize: number;
  items: ImportIssue[];
}

/** Whether a medical record has found its patient. */
export type RecordMatch = "LINKED" | "AMBIGUOUS" | "UNLINKED" | "NO_MOBILE" | "PENDING";

/** One medical record in the list under the Medical records report. */
export interface RecordRow {
  id: number;
  title: string;
  type: { label: string; icon: string };
  /** The record's own date, or the day it arrived when it has none. */
  recordDate: string;
  receivedAt: string;
  cameFrom: string;
  match: RecordMatch;
  /** How it found its patient; null while it waits. */
  linkedBy: "MOBILE" | "SENDER_ID" | "STAFF" | null;
  /** The mobile it came with, or its patient's. */
  mobile: string | null;
  /** The person's name as the sender has it (Eka prescriptions carry it), or null. */
  senderName: string | null;
  patient: { id: string; patientCode: string; fullName: string } | null;
  status: "UPLOADING" | "AVAILABLE" | "FAILED";
  mimeType: string;
  canView: boolean;
  /** Why the file is not here, when it could not be fetched after its tries: the error code and how many tries were made. */
  fileProblem: { reason: string; tries: number } | null;
}

export interface RecordList {
  items: RecordRow[];
  total: number;
  page: number;
  pageSize: number;
  counts: Record<RecordMatch, number>;
  /** Records, with the same filters and search, whose file could not be fetched. */
  filesFailed: number;
  tooShort: boolean;
}

/** A patient a record could be for: someone on the mobile it came with. */
export interface RecordCandidate {
  id: string;
  patientCode: string;
  fullName: string;
  dob: string | null;
  gender: string | null;
  mobile: string;
  /** Already holds the sender's id for this record's person. */
  holdsThisId: boolean;
  /** Holds the sender's id for someone else: most likely a family member on the same number. */
  holdsOtherId: boolean;
  /** The patient the record is on now. */
  current: boolean;
  /** The sender's name for the person reads as this patient's name: a hint, not a choice. */
  nameFits: boolean;
}

/** GET /api/analytics/overview: the counts Analytics opens on. */
export interface AnalyticsOverview {
  patients: number;
  /** The ids other systems know patients by (Akhil ID, then Eka Care ID), each with how many patients hold it. */
  ids: { code: string; label: string; patients: number }[];
  /** Patients holding both ids. */
  both: number;
  /** Records not yet on one patient, by why. */
  unresolved: { status: "AMBIGUOUS" | "UNLINKED" | "NO_MOBILE" | "PENDING"; records: number; people: number }[];
  /** Records whose file could not be fetched after their tries, by the reason of the last try. */
  filesFailed: { records: number; reasons: { reason: string; records: number }[] };
}
