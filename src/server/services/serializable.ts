/**
 * Check-then-write on inventory, safely: the availability check and the write
 * run in one serializable transaction, so two requests in the same second
 * can't both take the last room. Postgres aborts one of them (P2034), and we
 * retry it after a short random pause; the retry then sees the other's booking.
 *
 * createReservation has its own copy of this loop (it also retries booking
 * code collisions). Every other path that checks availability and then
 * changes a booking's nights or status goes through here.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { DomainError } from '../errors';

const ATTEMPTS = 6;

export function isSerializationFailure(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2034';
}

export async function serializable<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, Math.random() * 40 * attempt));
    try {
      return await prisma.$transaction(work, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (e) {
      if (!isSerializationFailure(e)) throw e;
    }
  }
  throw new DomainError(503, 'BUSY', 'The hotel is busy right now. Please try again.');
}
