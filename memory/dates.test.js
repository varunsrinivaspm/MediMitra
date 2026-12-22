import test from 'node:test'
import assert from 'node:assert/strict'
import dates from './dates.cjs'

test('patient dates cross midnight at the India Standard Time boundary', () => {
  assert.equal(dates.patientDate('2026-12-21T18:29:59Z'), '2026-12-21')
  assert.equal(dates.patientDate('2026-12-21T18:30:00Z'), '2026-12-22')
  assert.equal(dates.patientDate('2026-12-31T18:30:00Z'), '2027-01-01')
})

test('relative dates resolve on the Indian calendar across UTC midnight and validate explicit dates', () => {
  const timestamp = Date.parse('2026-12-31T18:30:00Z')
  assert.equal(dates.relativePatientDate('today',timestamp), '2027-01-01')
  assert.equal(dates.relativePatientDate('yesterday',timestamp), '2026-12-31')
  assert.equal(dates.relativePatientDate('2026-02-30',timestamp), null)
  assert.equal(dates.relativePatientDate('2024-02-29',timestamp), '2024-02-29')
})
