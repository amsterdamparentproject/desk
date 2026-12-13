// The newsletter goes out every other Monday. The issue date is stored in
// activities.desk_settings (key below) so every device sees the same value,
// and it rolls forward automatically once the stored date has passed. It can
// still be edited by hand for the rare off-schedule issue.
//
// An issue covers the issue date through two weeks later. An irregular issue can
// override that end date; the override is stored as `issueDate/endDate` so it
// only ever applies to the issue it was set for.
export const ISSUE_DATE_KEY = 'newsletter_issue_date'
export const PERIOD_END_KEY = 'newsletter_period_end'
export const ISSUE_INTERVAL_DAYS = 14
// Anchor used when nothing has been stored yet: a known publish Monday.
export const DEFAULT_ISSUE_DATE = '2026-11-16'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export const isIsoDate = (s: unknown): s is string =>
  typeof s === 'string' && DATE_RE.test(s) && !Number.isNaN(Date.parse(s))

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().split('T')[0]
}

// Today's date in Amsterdam, so "Monday" flips at local midnight.
export function amsterdamToday(now = new Date()): string {
  return now.toLocaleDateString('en-CA', { timeZone: 'Europe/Amsterdam' })
}

// The custom end date stored for this issue, or null if there isn't a usable
// one (none set, set for another issue, or not after the issue date).
export function customPeriodEnd(
  stored: string | null,
  issueDate: string
): string | null {
  const [forIssue, end] = (stored ?? '').split('/')
  return forIssue === issueDate && isIsoDate(end) && end > issueDate
    ? end
    : null
}

// Last day of an issue's period, which is also the next issue's date.
export function periodEnd(issueDate: string, stored: string | null): string {
  return (
    customPeriodEnd(stored, issueDate) ??
    addDays(issueDate, ISSUE_INTERVAL_DAYS)
  )
}

// Keeps the stored date on the biweekly cadence: if it's already in the past,
// advance it by whole intervals until it is today or later. A passed issue with
// a custom end date advances to that date first.
export function rollIssueDate(
  stored: string | null,
  today: string,
  storedPeriod: string | null = null
): string {
  let date = isIsoDate(stored) ? stored : DEFAULT_ISSUE_DATE
  if (date < today) date = customPeriodEnd(storedPeriod, date) ?? date
  while (date < today) date = addDays(date, ISSUE_INTERVAL_DAYS)
  return date
}
