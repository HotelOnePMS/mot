import { TriangleAlert } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * Public demo: the staff logins are shared, so guests of a demo hotel shouldn't enter real details.
 * Only on demo hotels: a real hotel's guests never see it, even while the demo runs on the same site.
 */
export function PublicDemoNote({ className, demoHotel }: { className?: string; demoHotel: boolean | undefined }) {
  if (process.env.NEXT_PUBLIC_DEMO_MODE !== 'true' || !demoHotel) return null;
  return (
    <p
      role="note"
      className={cn(
        'flex items-start gap-2.5 rounded-xl border border-warning/30 bg-warning-soft px-3.5 py-2.5 text-sm leading-relaxed text-warning-soft-foreground',
        className
      )}
    >
      <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
      <span>
        <span className="font-medium">This is a public demo.</span> Anyone with a staff demo login can see guest details, so please use a made-up name and
        email.
      </span>
    </p>
  );
}
