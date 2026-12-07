import type { CalendarEvent } from '../connectors/calendar.connector';
import type { HubSpotContact } from '../connectors/hubspot.connector';
import type { Payment, UnifiedInput } from '../types/domain';

const timestamp = (value: unknown, fallback: Date = new Date(0)): Date => {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return fallback;
};

export const normalizeHubSpot = (raw: HubSpotContact): UnifiedInput => ({
  source: 'hubspot',
  stream: 'contacts',
  sourceId: raw.id,
  recordType: 'contact',
  name: [raw.properties.firstname, raw.properties.lastname].filter(Boolean).join(' ') || null,
  email: raw.properties.email ?? null,
  title: null,
  amount: null,
  status: raw.archived ? 'archived' : 'active',
  sourceUpdatedAt: timestamp(raw.updatedAt ?? raw.properties.lastmodifieddate),
  rawData: raw,
  isDeleted: Boolean(raw.archived),
});

export const normalizeCalendar = (raw: CalendarEvent): UnifiedInput => ({
  source: 'calendar',
  stream: 'events',
  sourceId: raw.id ?? `event_${raw.etag ?? 'unknown'}`,
  recordType: 'event',
  name: null,
  email: raw.attendees?.find((attendee) => attendee.email)?.email ?? null,
  title: raw.summary ?? '(untitled event)',
  amount: null,
  status: raw.status ?? null,
  sourceUpdatedAt: timestamp(raw.updated),
  rawData: raw,
  // Google keeps cancelled events visible when showDeleted=true; represent them as tombstones.
  isDeleted: raw.status === 'cancelled',
});

export const normalizePayment = (raw: Payment): UnifiedInput => ({
  source: 'payments',
  stream: 'payments',
  sourceId: raw.id,
  recordType: 'payment',
  name: raw.customerName,
  email: raw.email,
  title: null,
  amount: raw.amount,
  status: raw.status,
  sourceUpdatedAt: timestamp(raw.updatedAt),
  rawData: raw,
  isDeleted: false,
});
