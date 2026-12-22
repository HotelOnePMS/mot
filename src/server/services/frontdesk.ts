/**
 * The front desk's "today" view: arrivals, departures, in-house, room
 * readiness and the alerts that need someone's attention.
 */
import { prisma } from '@/lib/prisma';
import type { FrontDeskAlert, FrontDeskSummary, ISODate, OccupancyDay } from '@/lib/dto';
import { assertPropertyAccess, requirePermission, type Actor } from '../authz';
import { addDaysISO, atNoonUTC, eachNight, formatDay, toISODate } from '../dates';
import { notFound } from '../errors';
import { arrivalsOn, departuresOn, inHouse } from './bookings';
import { todayAt } from './hotels';
import { OCCUPYING_STATUSES } from './inventory';

export async function frontDeskSummary(actor: Actor, propertyId: string, requestedDay?: ISODate): Promise<FrontDeskSummary> {
  requirePermission(actor, 'frontdesk.view');
  assertPropertyAccess(actor, propertyId);
  const day = requestedDay ?? (await todayAt(propertyId));

  const property = await prisma.property.findUnique({ where: { id: propertyId }, select: { id: true, name: true } });
  if (!property) throw notFound('Property');

  const [arrivals, departures, staying, rooms, roomTypes, tonight, overbooked] = await Promise.all([
    arrivalsOn(propertyId, day),
    departuresOn(propertyId, day),
    inHouse(propertyId),
    prisma.room.findMany({
      where: { propertyId },
      select: {
        id: true,
        roomTypeId: true,
        status: true,
        isOutOfOrder: true,
        housekeeping: { where: { status: { in: ['PENDING', 'IN_PROGRESS'] } }, select: { assignedTo: true } },
      },
    }),
    prisma.roomType.findMany({ where: { propertyId, isActive: true }, select: { id: true, name: true, totalRooms: true } }),
    occupancyForNight(propertyId, day),
    overbookedNights(propertyId, day),
  ]);

  const arrivalsDue = arrivals.filter((b) => b.status !== 'CHECKED_IN');
  const departuresDue = departures.filter((b) => b.status === 'CHECKED_IN');
  const outOfOrder = rooms.filter((r) => r.isOutOfOrder).length;
  const dirtyRooms = rooms.filter((r) => !r.isOutOfOrder && r.status === 'DIRTY');
  const clean = rooms.filter((r) => !r.isOutOfOrder && r.status === 'CLEAN').length;
  const inspected = rooms.filter((r) => !r.isOutOfOrder && r.status === 'INSPECTED').length;
  const unassignedArrivals = arrivalsDue.filter((b) => !b.room).length;

  const alerts: FrontDeskAlert[] = [];
  const barred = [...arrivalsDue, ...staying].filter((b) => b.doNotRent);
  if (barred.length) {
    alerts.push({
      id: 'dnr',
      tone: 'danger',
      title: `${barred.length} guest${barred.length > 1 ? 's' : ''} on your Do Not Rent list ${barred.length > 1 ? 'have' : 'has'} a booking`,
      detail: barred.map((b) => `${b.guest.name} (${b.code}): ${b.doNotRent!.reason}`).join(' · '),
      command: `show reservation ${barred[0].code}`,
    });
  }
  // More rooms sold than the hotel has, usually an OTA booking that arrived after the last room went (OTAs have
  // already confirmed the guest, so HotelOne records it). Staff need to move someone before they arrive.
  for (const o of overbooked) {
    alerts.push({
      id: `overbooked-${o.roomTypeId}`,
      tone: 'danger',
      title: `${o.name} is overbooked on ${o.nights.length} night${o.nights.length > 1 ? 's' : ''}`,
      detail: `${o.nights
        .slice(0, 5)
        .map((n) => `${formatDay(n.date)}: ${n.sold} sold, ${o.total} rooms`)
        .join(' · ')}${o.nights.length > 5 ? ' · and more' : ''}. Upgrade, move or relocate a guest before they arrive.`,
      command: `show ${o.name} bookings on ${o.nights[0].date}`,
    });
  }
  const overdue = departuresDue.filter((b) => b.checkOut < day);
  if (overdue.length) {
    alerts.push({
      id: 'overdue',
      tone: 'danger',
      title: `${overdue.length} overdue check-out${overdue.length > 1 ? 's' : ''}`,
      detail: overdue.map((b) => `${b.guest.name} (due ${formatDay(b.checkOut)})`).join(', '),
      command: `check out ${overdue[0].guest.name}`,
    });
  }
  const late = arrivalsDue.filter((b) => b.checkIn < day);
  if (late.length) {
    alerts.push({
      id: 'late',
      tone: 'warning',
      title: `${late.length} late arrival${late.length > 1 ? 's' : ''} from a previous day`,
      detail: 'Decide whether to keep holding the room or mark a no-show.',
      command: `show reservation ${late[0].code}`,
    });
  }
  const pending = arrivalsDue.filter((b) => b.status === 'PENDING');
  if (pending.length) {
    alerts.push({
      id: 'pending',
      tone: 'info',
      title: `${pending.length} arrival${pending.length > 1 ? 's are' : ' is'} still unconfirmed`,
      command: `confirm ${pending[0].guest.name}`,
    });
  }
  if (unassignedArrivals) {
    alerts.push({
      id: 'unassigned',
      tone: 'info',
      title: `${unassignedArrivals} arrival${unassignedArrivals > 1 ? 's need' : ' needs'} a room`,
      detail: 'Pre-assigning rooms makes check-in a single tap.',
      command: 'assign rooms for today’s arrivals',
    });
  }
  // Room readiness per type: arrivals needing a room vs clean rooms free.
  for (const rt of roomTypes) {
    const needing = arrivalsDue.filter((b) => b.roomType.id === rt.id && !b.room).reduce((s, b) => s + b.rooms, 0);
    if (!needing) continue;
    const ready = rooms.filter((r) => r.roomTypeId === rt.id && !r.isOutOfOrder && (r.status === 'CLEAN' || r.status === 'INSPECTED')).length;
    if (ready < needing) {
      alerts.push({
        id: `ready-${rt.id}`,
        tone: 'warning',
        title: `${rt.name}: ${needing} arriving, ${ready} ready`,
        detail: 'Prioritise these rooms with housekeeping.',
        command: `which ${rt.name} rooms are dirty`,
      });
    }
  }
  const unassignedDirty = dirtyRooms.filter((r) => !r.housekeeping.some((h) => h.assignedTo)).length;
  if (unassignedDirty) {
    alerts.push({
      id: 'dirty',
      tone: 'info',
      title: `${unassignedDirty} dirty room${unassignedDirty > 1 ? 's' : ''} not assigned to housekeeping`,
      command: 'auto-assign housekeeping',
    });
  }

  const totalRooms = roomTypes.reduce((s, r) => s + r.totalRooms, 0);
  return {
    date: day,
    property,
    arrivals,
    departures,
    inHouse: staying,
    stats: {
      arrivalsDue: arrivalsDue.length,
      arrivalsDone: arrivals.length - arrivalsDue.length,
      departuresDue: departuresDue.length,
      departuresDone: departures.length - departuresDue.length,
      inHouse: staying.length,
      totalRooms,
      occupiedTonight: tonight.roomsSold,
      occupancyPct: tonight.occupancyPct,
      availableTonight: Math.max(0, totalRooms - tonight.roomsSold - outOfOrder),
      outOfOrder,
      dirty: dirtyRooms.length,
      clean,
      inspected,
      unassignedArrivals,
    },
    alerts,
  };
}

async function occupancyForNight(propertyId: string, day: ISODate): Promise<OccupancyDay> {
  const [series] = await occupancySeries(propertyId, day, addDaysISO(day, 1));
  return series;
}

/** Rooms sold, occupancy %, revenue and ADR per night in [from, to). */
export async function occupancySeries(propertyId: string, from: ISODate, to: ISODate): Promise<OccupancyDay[]> {
  const [roomTypes, bookings] = await Promise.all([
    prisma.roomType.aggregate({ where: { propertyId, isActive: true }, _sum: { totalRooms: true } }),
    prisma.booking.findMany({
      where: {
        propertyId,
        status: { in: [...OCCUPYING_STATUSES] },
        checkIn: { lt: atNoonUTC(to) },
        checkOut: { gt: atNoonUTC(from) },
      },
      select: { checkIn: true, checkOut: true, rooms: true, totalPrice: true, subtotalPrice: true },
    }),
  ]);
  const totalRooms = roomTypes._sum.totalRooms ?? 0;
  return eachNight(from, to).map((date) => {
    let roomsSold = 0;
    let revenue = 0;
    for (const b of bookings) {
      const bIn = toISODate(b.checkIn);
      const bOut = toISODate(b.checkOut);
      if (date >= bIn && date < bOut) {
        const nights = Math.max(1, eachNight(bIn, bOut).length);
        roomsSold += b.rooms;
        // Room revenue: taxes and fees are collected for others, so they stay out of revenue and ADR.
        revenue += Number(b.subtotalPrice ?? b.totalPrice) / nights;
      }
    }
    return {
      date,
      roomsSold,
      totalRooms,
      occupancyPct: totalRooms ? Math.min(100, Math.round((roomsSold / totalRooms) * 100)) : 0,
      revenue: Math.round(revenue * 100) / 100,
      adr: roomsSold ? Math.round((revenue / roomsSold) * 100) / 100 : 0,
    };
  });
}

export async function occupancyForActor(actor: Actor, propertyId: string, from: ISODate, to: ISODate) {
  requirePermission(actor, 'frontdesk.view');
  assertPropertyAccess(actor, propertyId);
  return occupancySeries(propertyId, from, to);
}

/** How far ahead the front desk is warned about overbooked nights. */
export const OVERBOOKING_LOOKAHEAD_NIGHTS = 30;

/** Room types with more rooms sold than they have on any night from `day` over the lookahead. */
export async function overbookedNights(
  propertyId: string,
  day: ISODate
): Promise<{ roomTypeId: string; name: string; total: number; nights: { date: ISODate; sold: number }[] }[]> {
  const end = addDaysISO(day, OVERBOOKING_LOOKAHEAD_NIGHTS);
  const [types, bookings] = await Promise.all([
    prisma.roomType.findMany({ where: { propertyId, isActive: true }, select: { id: true, name: true, totalRooms: true } }),
    prisma.booking.findMany({
      where: {
        propertyId,
        status: { in: [...OCCUPYING_STATUSES] },
        checkIn: { lt: atNoonUTC(end) },
        checkOut: { gt: atNoonUTC(day) },
      },
      select: { roomTypeId: true, checkIn: true, checkOut: true, rooms: true },
    }),
  ]);
  const nights = eachNight(day, end);
  const out = [];
  for (const t of types) {
    const sold: Record<string, number> = {};
    for (const b of bookings) {
      if (b.roomTypeId !== t.id) continue;
      const bIn = toISODate(b.checkIn);
      const bOut = toISODate(b.checkOut);
      for (const n of nights) if (n >= bIn && n < bOut) sold[n] = (sold[n] ?? 0) + (b.rooms || 1);
    }
    const over = nights.filter((n) => (sold[n] ?? 0) > t.totalRooms).map((n) => ({ date: n, sold: sold[n] }));
    if (over.length) out.push({ roomTypeId: t.id, name: t.name, total: t.totalRooms, nights: over });
  }
  return out;
}
