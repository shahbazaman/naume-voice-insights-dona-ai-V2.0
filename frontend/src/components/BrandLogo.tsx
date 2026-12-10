import { brand } from '@/config/brand';
import { cn } from '@/lib/utils';

export function BrandMark({
  variant = 'primary',
  size = 36,
  showWaves,
  className,
}: {
  variant?: 'primary' | 'reversed';
  size?: number;
  showWaves?: boolean;
  className?: string;
}) {
  const waves = showWaves ?? size >= 30;
  const bg = variant === 'reversed' ? '#EBDECD' : '#7B392D';
  const stroke = variant === 'reversed' ? '#7B392D' : '#FAF4EC';
  const waveColor = variant === 'reversed' ? '#A5513F' : '#EBDECD';

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      className={cn('shrink-0 drop-shadow-[0_4px_10px_rgba(123,57,45,0.22)]', className)}
    >
      <rect width="64" height="64" rx="16" fill={bg} />
      <path
        d="M17.5 45V21.5L33.5 41V29.5L46 17.5M37.5 17.5H46V26"
        stroke={stroke}
        strokeWidth="6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {waves && (
        <>
          <path d="M40.5 34.5A6.5 6.5 0 0 1 40.5 44" stroke={waveColor} strokeWidth="3.6" strokeLinecap="round" />
          <path d="M45.5 30.5A12 12 0 0 1 45.5 48" stroke={waveColor} strokeWidth="3.6" strokeLinecap="round" />
        </>
      )}
    </svg>
  );
}

export function BrandLogo({
  variant = 'primary',
  collapsed = false,
  size = 36,
  subtitle,
  className,
}: {
  variant?: 'primary' | 'reversed';
  collapsed?: boolean;
  size?: number;
  subtitle?: string;
  className?: string;
}) {
  const sub = subtitle ?? (variant === 'reversed' ? brand.company : brand.tagline);
  const parts = brand.name.trim().split(/\s+/);
  const first = parts[0] ?? 'NCall';
  const rest = parts.slice(1).join(' ');

  return (
    <div className={cn('flex items-center gap-2.5 select-none', className)}>
      <BrandMark variant={variant} size={size} showWaves={!collapsed && size >= 30} />
      {!collapsed && (
        <div className="min-w-0 leading-none">
          <div className="font-display flex items-baseline gap-1 text-[1.3rem] font-bold tracking-tight">
            <span className={variant === 'reversed' ? 'text-white' : 'text-[#7B392D] dark:text-[#FAF4EC]'}>{first}</span>
            {rest && (
              <span className={variant === 'reversed' ? 'text-[#EBDECD]' : 'text-[#A5513F] dark:text-[#EBDECD]'}>{rest}</span>
            )}
          </div>
          {sub && (
            <p
              className={cn(
                'mt-0.5 truncate text-[9px] font-semibold tracking-[0.16em] uppercase',
                variant === 'reversed' ? 'text-[#EBDECD]/90' : 'text-[#7B392D]/80 dark:text-[#EBDECD]/75',
              )}
            >
              {sub}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
