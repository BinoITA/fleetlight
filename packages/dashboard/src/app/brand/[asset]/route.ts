import { brandAssetResponse, readBrandAsset } from '@/lib/brand';

export const dynamic = 'force-dynamic';

// /brand/logo and /brand/favicon: the files named in brand.json. Open to
// everyone (the login page shows them), so it serves only those two names and
// reads only the configured paths; the request never picks a file.
export async function GET(_req: Request, { params }: { params: { asset: string } }) {
  return brandAssetResponse(readBrandAsset(params.asset));
}
