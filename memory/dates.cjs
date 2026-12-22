'use strict';

const PATIENT_TIME_ZONE = 'Asia/Kolkata';
const dateFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: PATIENT_TIME_ZONE,
  year: 'numeric', month: '2-digit', day: '2-digit',
});

function patientDate(timestamp = Date.now()) {
  const parts = Object.fromEntries(dateFormat.formatToParts(new Date(timestamp))
    .map(({type, value}) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function relativePatientDate(value, timestamp = Date.now()) {
  const today = patientDate(timestamp);
  if (value === 'today' || value === 'now' || value === 'this_call') return today;
  if (value === 'yesterday') {
    const yesterday = new Date(today + 'T00:00:00Z');
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);
    return yesterday.toISOString().slice(0, 10);
  }
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const parsed = new Date(value + 'T00:00:00Z');
    if (!Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value) return value;
  }
  return null;
}

module.exports = { patientDate, relativePatientDate, PATIENT_TIME_ZONE };
