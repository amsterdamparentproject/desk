import { describe, it, expect } from 'vitest'
import { rollIssueDate, periodEnd, DEFAULT_ISSUE_DATE } from '../lib/issue-date'

describe('rollIssueDate', () => {
  it('keeps a date that is today or later', () => {
    expect(rollIssueDate('2026-11-16', '2026-11-14')).toBe('2026-11-16')
    expect(rollIssueDate('2026-11-16', '2026-11-16')).toBe('2026-11-16')
  })
  it('advances by 14 days once the date has passed', () => {
    expect(rollIssueDate('2026-11-16', '2026-11-17')).toBe('2026-11-30')
    expect(rollIssueDate('2026-11-16', '2026-12-15')).toBe('2026-12-28')
  })
  it('falls back to the anchor when nothing valid is stored', () => {
    expect(rollIssueDate(null, '2026-11-14')).toBe(DEFAULT_ISSUE_DATE)
    expect(rollIssueDate('garbage', '2026-11-14')).toBe(DEFAULT_ISSUE_DATE)
  })
})

describe('custom period end', () => {
  const stored = '2026-12-14/2027-01-04'

  it('applies only to the issue it was set for', () => {
    expect(periodEnd('2026-12-14', stored)).toBe('2027-01-04')
    expect(periodEnd('2027-01-04', stored)).toBe('2027-01-18')
    expect(periodEnd('2026-12-14', null)).toBe('2026-12-28')
  })
  it('ignores an end date that is not after the issue date', () => {
    expect(periodEnd('2026-12-14', '2026-12-14/2026-12-14')).toBe('2026-12-28')
    expect(periodEnd('2026-12-14', '2026-12-14/')).toBe('2026-12-28')
  })
  it('rolls a passed issue to its custom end date', () => {
    expect(rollIssueDate('2026-12-14', '2026-12-15', stored)).toBe('2027-01-04')
    expect(rollIssueDate('2026-12-14', '2027-01-05', stored)).toBe('2027-01-18')
    expect(rollIssueDate('2026-12-14', '2026-12-14', stored)).toBe('2026-12-14')
  })
})
