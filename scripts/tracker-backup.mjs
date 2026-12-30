import { APPLIED_STATUSES } from "./copilot-helpers.mjs";
import { webUrl } from "./web-safety.mjs";

export const MAX_BACKUP_BYTES = 10 * 1024 * 1024;

const statuses = new Set(["Ready to Apply", "Archived", ...APPLIED_STATUSES]);
const text = value => typeof value === "string";
const label = value => text(value) && value.trim().length > 0;
const date = value => value === null || value === "" || (text(value) && Number.isFinite(Date.parse(value)));
const list = value => Array.isArray(value) && value.every(text);
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);

// Only portable job data. Local PDF references, approval grants and calendar
// sync handles belong to this installation and must never be restored from a file.
const fields = {
  id: value => text(value) && /^[a-zA-Z0-9_-]{1,128}$/.test(value),
  company: label, title: label, location: text, locationRestrictions: list,
  status: value => statuses.has(value),
  portal: text, salary: text, description: text,
  applyUrl: value => value === "" || Boolean(webUrl(value)),
  contactEmail: value => value === "" || (text(value) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)),
  matchScore: value => Number.isFinite(value) && value >= 0 && value <= 100,
  matchedKeywords: list, missingKeywords: list,
  createdAt: date, postedAt: date, appliedAt: date, appliedVia: text, interviewAt: date,
  browserApplyAttempt: date, outcomeReason: text, outcomeEmailFrom: text,
  outcomeEmailDate: date, outcomeEmailSubject: text, outcomeEmailSnippet: text,
  actionNeeded: value => typeof value === "boolean",
  actionType: text, actionSummary: text, actionDeadline: text, actionDoneAt: date,
  actionEmailDate: date, actionEmailSubject: text,
};

function validateJob(job, index) {
  if (!record(job) || !["id", "company", "title", "status"].every(key => Object.hasOwn(job, key))
      || !Object.entries(job).every(([key, value]) => Object.hasOwn(fields, key) && fields[key](value))) {
    throw new TypeError("Invalid tracker job at row " + (index + 1) + ".");
  }
}

export function createBackup(jobs) {
  return { version: 1, jobs: jobs.map((job, index) => {
    const portable = Object.fromEntries(Object.entries(job).filter(([key]) => Object.hasOwn(fields, key)));
    validateJob(portable, index);
    return portable;
  }) };
}

export function planImport(backup, existing) {
  if (!record(backup) || backup.version !== 1 || !Array.isArray(backup.jobs) || Object.keys(backup).length !== 2) {
    throw new TypeError("Choose a version 1 tracker backup.");
  }
  const ids = new Set(existing.map(job => job.id));
  const urls = new Set(existing.map(job => webUrl(job.applyUrl)?.href).filter(Boolean));
  const added = [];
  for (const [index, job] of backup.jobs.entries()) {
    validateJob(job, index);
    const url = webUrl(job.applyUrl)?.href;
    if (ids.has(job.id) || (url && urls.has(url))) continue;
    ids.add(job.id);
    if (url) urls.add(url);
    added.push(job);
  }
  return { added, duplicates: backup.jobs.length - added.length };
}
