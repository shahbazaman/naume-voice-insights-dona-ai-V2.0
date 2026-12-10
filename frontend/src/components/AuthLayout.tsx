import type { ReactNode } from 'react';
import { BrandLogo } from './BrandLogo';
import { Card, CardBody } from './ui/primitives';

export function AuthLayout({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
  return (
    <div
      className="grid min-h-dvh place-items-center p-4"
      style={{
        background:
          'radial-gradient(circle at 18% 18%, rgba(165, 81, 63, 0.55) 0%, transparent 45%), radial-gradient(circle at 82% 82%, rgba(235, 222, 205, 0.14) 0%, transparent 48%), linear-gradient(145deg, #7B392D 0%, #5B271E 52%, #3D1913 100%)',
      }}
    >
      <div className="w-full max-w-sm space-y-6">
        <div className="flex flex-col items-center text-center">
          <BrandLogo variant="reversed" size={46} />
        </div>
        <Card className="border-[#EBDECD]/35 bg-[#F8EFE4]/90 shadow-[0_24px_48px_rgba(20,6,3,0.45),inset_1px_1px_0_rgba(255,255,255,0.85)] dark:bg-[#2E140F]/88">
          <CardBody className="space-y-4 pt-6">
            <div>
              <h1 className="text-lg font-semibold">{title}</h1>
              {subtitle && <p className="text-xs text-muted-foreground">{subtitle}</p>}
            </div>
            {children}
          </CardBody>
        </Card>
      </div>
    </div>
  );
}
