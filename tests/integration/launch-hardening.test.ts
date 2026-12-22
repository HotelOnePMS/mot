import { describe, expect, it } from 'vitest';
import { prisma } from '@/lib/prisma';
import { addDaysISO, atNoonUTC } from '@/server/dates';
import { consumeAiTurn } from '@/server/ai-limits';
import { frontDeskSummary } from '@/server/services/frontdesk';
import { createDeskReservation } from '@/server/services/reservations';
import { transitionBooking } from '@/server/services/bookings';
import { changeOwnStayDates } from '@/server/services/guest';
import { actorFor, makeHotel, makeUser } from './fixtures';

describe('double-booking side paths', () => {
  it('lets only one of two same-second reinstatements take the last room', async () => {
    const h = await makeHotel({ rooms: 1 });
    const manager = await makeUser({ role: 'MANAGER', propertyIds: [h.property.id] });
    const ctx = { actor: await actorFor(manager.id), source: 'classic' as const };
    const stay = { propertyId: h.property.id, roomTypeId: h.roomType.id, checkIn: addDaysISO(h.today, 3), checkOut: addDaysISO(h.today, 5), guests: 1, rooms: 1 };
    const a = await createDeskReservation(ctx, { ...stay, guest: { firstName: 'Ana', lastName: 'One' } });
    await transitionBooking(ctx, a.id, 'CANCELLED');
    const b = await createDeskReservation(ctx, { ...stay, guest: { firstName: 'Ben', lastName: 'Two' } });
    await transitionBooking(ctx, b.id, 'CANCELLED');

    const results = await Promise.allSettled([transitionBooking(ctx, a.id, 'CONFIRMED'), transitionBooking(ctx, b.id, 'CONFIRMED')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const active = await prisma.booking.count({ where: { id: { in: [a.id, b.id] }, status: 'CONFIRMED' } });
    expect(active).toBe(1);
  });

  it('lets only one of two same-second date changes take the last room', async () => {
    const h = await makeHotel({ rooms: 1 });
    const manager = await makeUser({ role: 'MANAGER', propertyIds: [h.property.id] });
    const ctx = { actor: await actorFor(manager.id), source: 'classic' as const };
    const a = await createDeskReservation(ctx, { propertyId: h.property.id, roomTypeId: h.roomType.id, checkIn: addDaysISO(h.today, 10), checkOut: addDaysISO(h.today, 11), guests: 1, rooms: 1, guest: { firstName: 'Cy', lastName: 'Three' } });
    const b = await createDeskReservation(ctx, { propertyId: h.property.id, roomTypeId: h.roomType.id, checkIn: addDaysISO(h.today, 12), checkOut: addDaysISO(h.today, 13), guests: 1, rooms: 1, guest: { firstName: 'Di', lastName: 'Four' } });
    // Both move onto night +11, which only one can have.
    const results = await Promise.allSettled([
      changeOwnStayDates(ctx.actor, a.id, { newCheckOut: addDaysISO(h.today, 12) }),
      changeOwnStayDates(ctx.actor, b.id, { newCheckIn: addDaysISO(h.today, 11) }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });
});

describe('overbooking alert', () => {
  it('warns the front desk about nights with more rooms sold than the hotel has', async () => {
    const h = await makeHotel({ rooms: 1 });
    const desk = await makeUser({ role: 'FRONT_DESK', propertyIds: [h.property.id] });
    const actor = await actorFor(desk.id);
    const night = addDaysISO(h.today, 4);
    // Two bookings on one room, as an OTA booking arriving after the last room went would leave it.
    for (const name of ['Ota', 'Direct']) {
      const guest = await makeUser({ role: 'CUSTOMER' });
      await prisma.booking.create({
        data: { userId: guest.id, propertyId: h.property.id, roomTypeId: h.roomType.id, checkIn: atNoonUTC(night), checkOut: atNoonUTC(addDaysISO(night, 1)), guests: 1, rooms: 1, totalPrice: 100, status: 'CONFIRMED', code: `${name.toUpperCase()}${Date.now() % 100000}`.slice(0, 10) },
      });
    }
    const summary = await frontDeskSummary(actor, h.property.id);
    const alert = summary.alerts.find((a) => a.id === `overbooked-${h.roomType.id}`);
    expect(alert?.tone).toBe('danger');
    expect(alert?.title).toMatch(/overbooked on 1 night/);
  });
});

describe('AI turn limits', () => {
  it('stops a person at their hourly limit', async () => {
    const h = await makeHotel();
    const desk = await makeUser({ role: 'FRONT_DESK', propertyIds: [h.property.id] });
    const actor = await actorFor(desk.id);
    process.env.AI_AGENT_HOURLY_PER_USER = '2';
    try {
      await consumeAiTurn(actor, 'agent', h.property.id);
      await consumeAiTurn(actor, 'agent', h.property.id);
      await expect(consumeAiTurn(actor, 'agent', h.property.id)).rejects.toMatchObject({ status: 429 });
    } finally {
      delete process.env.AI_AGENT_HOURLY_PER_USER;
    }
  });
});
