import { cva, type VariantProps } from 'class-variance-authority';
import { forwardRef, type ButtonHTMLAttributes } from 'react';
import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';

const variants = cva(
  'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg text-sm font-medium transition-all active:scale-[0.99] disabled:pointer-events-none disabled:opacity-50 cursor-pointer',
  {
    variants: {
      variant: {
        default: 'bg-gradient-to-br from-[#7B392D] to-[#A5513F] text-primary-foreground shadow-[4px_4px_12px_rgba(123,57,45,0.28),-2px_-2px_8px_rgba(255,250,244,0.35),inset_1px_1px_0_rgba(255,244,234,0.28)] hover:brightness-105',
        outline: 'glass-neo-sm hover:bg-accent',
        ghost: 'hover:bg-accent',
        destructive: 'bg-destructive text-white shadow-[3px_3px_10px_rgba(200,51,43,0.25)] hover:opacity-90',
        secondary: 'neo-inset hover:opacity-90',
      },
      size: { default: 'h-9 px-4', sm: 'h-8 px-3 text-xs', icon: 'h-9 w-9' },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
);
interface Props extends ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof variants> { loading?: boolean }
export const Button = forwardRef<HTMLButtonElement, Props>(({ className, variant, size, loading, children, disabled, type = 'button', ...p }, ref) => (
  <button ref={ref} type={type} disabled={disabled || loading} className={cn(variants({ variant, size }), className)} {...p}>
    {loading && <Loader2 className="size-4 animate-spin" aria-hidden />}{children}
  </button>
));
Button.displayName = 'Button';
