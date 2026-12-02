import { brandAssetResponse, readBrandAsset } from '@/lib/brand';

export const dynamic = 'force-dynamic';

// The configured favicon if there is one, else the neutral default in public/brand/.
export async function GET() {
  const asset = readBrandAsset('favicon');
  if (asset) return brandAssetResponse(asset);
  return new Response(null, { status: 307, headers: { Location: '/brand/default-favicon.svg', 'Cache-Control': 'no-cache' } });
}
