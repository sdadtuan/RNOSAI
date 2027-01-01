'use client';

import { ToastProvider } from '@/lib/toast';
import { DeployChunkRecovery } from '@/components/pwa/DeployChunkRecovery';
import { PwaShell } from '@/components/pwa/PwaShell';
import { GlobalNlQueryPalette } from '@/components/ai/GlobalNlQueryPalette';
import { AuthCookieSync } from '@/components/auth/AuthCookieSync';
import { BrandProvider } from '@/components/brand/BrandProvider';
import { FeatureFlagsLoader } from '@/components/feature-flags/FeatureFlagsLoader';

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <ToastProvider>
      <BrandProvider>
        <AuthCookieSync />
        <FeatureFlagsLoader>
          <DeployChunkRecovery />
          <PwaShell />
          <GlobalNlQueryPalette />
          {children}
        </FeatureFlagsLoader>
      </BrandProvider>
    </ToastProvider>
  );
}
