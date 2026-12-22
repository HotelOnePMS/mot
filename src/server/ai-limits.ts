/**
 * Spending guards for the AI features staff use: the console agent and the
 * business advisor. Each turn calls a paid model, and anyone can reach them
 * by signing up a free hotel (or with a shared demo login), so a script could
 * otherwise run up an unbounded bill.
 *
 * Limits are counted per person and per hotel over a rolling day, plus a
 * short burst limit per person, using the shared database rate limiter
 * (src/server/concierge/rateLimit.ts). Shared demo logins get a small budget.
 * Platform admins are not limited. Every number can be changed with an
 * environment variable, and 0 turns that limit off.
 */
import { isDemoEmail } from '@/config/product';
import type { Actor } from './authz';
import { consumeRateLimit } from './concierge/rateLimit';

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;

export type AiFeature = 'agent' | 'advisor';

interface FeatureLimits {
  perUserDay: number;
  perHotelDay: number;
  perUserHour: number;
  demoPerUserDay: number;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/** Defaults sized for a busy front desk: a desk agent sends a few hundred commands on a long day at most. */
export function aiLimits(feature: AiFeature): FeatureLimits {
  if (feature === 'agent') {
    return {
      perUserDay: envInt('AI_AGENT_DAILY_PER_USER', 400),
      perHotelDay: envInt('AI_AGENT_DAILY_PER_HOTEL', 2000),
      perUserHour: envInt('AI_AGENT_HOURLY_PER_USER', 120),
      demoPerUserDay: envInt('AI_AGENT_DAILY_DEMO', 40),
    };
  }
  return {
    perUserDay: envInt('AI_ADVISOR_DAILY_PER_USER', 100),
    // The advisor reads a whole portfolio, not one hotel, so it is limited per person only.
    perHotelDay: 0,
    perUserHour: envInt('AI_ADVISOR_HOURLY_PER_USER', 40),
    demoPerUserDay: envInt('AI_ADVISOR_DAILY_DEMO', 10),
  };
}

const LABEL: Record<AiFeature, string> = { agent: 'the assistant', advisor: 'the AI advisor' };

/**
 * Counts one AI turn for this person (and hotel, when the turn is about one).
 * Throws DomainError(429, 'RATE_LIMITED') with a plain message once a limit is reached.
 */
export async function consumeAiTurn(actor: Pick<Actor, 'userId' | 'role' | 'email'>, feature: AiFeature, propertyId?: string | null): Promise<void> {
  if (actor.role === 'ADMIN') return;
  const l = aiLimits(feature);
  const label = LABEL[feature];
  const demo = process.env.NEXT_PUBLIC_DEMO_MODE === 'true' && isDemoEmail(actor.email);

  if (demo && l.demoPerUserDay) {
    await consumeRateLimit(
      `ai:${feature}:demo:${actor.userId}`,
      l.demoPerUserDay,
      DAY_MS,
      `The shared demo login has used today’s ${label} allowance. Set up your own free hotel to keep going.`
    );
  }
  if (l.perUserHour) {
    await consumeRateLimit(`ai:${feature}:user-hour:${actor.userId}`, l.perUserHour, HOUR_MS, `That’s a lot of requests to ${label} in an hour. Please wait a few minutes and try again.`);
  }
  if (l.perUserDay) {
    await consumeRateLimit(`ai:${feature}:user-day:${actor.userId}`, l.perUserDay, DAY_MS, `You’ve reached today’s limit for ${label}. It resets over the next 24 hours.`);
  }
  if (propertyId && l.perHotelDay) {
    await consumeRateLimit(`ai:${feature}:hotel-day:${propertyId}`, l.perHotelDay, DAY_MS, `This hotel has reached today’s limit for ${label}. It resets over the next 24 hours.`);
  }
}
