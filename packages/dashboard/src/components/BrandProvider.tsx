'use client';

import { createContext, useContext } from 'react';
import type { Brand } from '@/lib/brand';

const BrandContext = createContext<Brand | null>(null);

// Receives the brand from the server layout, already reduced to what a browser
// may see (publicBrand): logo and favicon are URLs, not file paths.
export function BrandProvider({ brand, children }: { brand: Brand; children: React.ReactNode }) {
  return <BrandContext.Provider value={brand}>{children}</BrandContext.Provider>;
}

export function useBrand(): Brand {
  const b = useContext(BrandContext);
  if (!b) throw new Error('useBrand must be used within BrandProvider');
  return b;
}
