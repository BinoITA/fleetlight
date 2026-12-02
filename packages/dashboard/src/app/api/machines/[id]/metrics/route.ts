import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';

const RANGE_MAP: Record<string, string> = {
  '1h': '-1 hours',
  '6h': '-6 hours',
  '24h': '-24 hours',
  '7d': '-7 days',
};

export async function GET(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const db = getDb();
    const { id } = params;
    const range = req.nextUrl.searchParams.get('range') || '1h';
    const sqlRange = RANGE_MAP[range] || RANGE_MAP['1h'];

    // Sample data points to avoid returning too many rows
    // For 1h: ~720 rows at 5s intervals, sample every 6th → ~120 points
    // For 7d: ~120960 rows, sample every 1008th → ~120 points
    const sampleRates: Record<string, number> = {
      '1h': 6,
      '6h': 36,
      '24h': 144,
      '7d': 1008,
    };
    const sampleRate = sampleRates[range] || 6;

    const metrics = db.prepare(`
      SELECT * FROM (
        SELECT *, ROW_NUMBER() OVER (ORDER BY timestamp) as rn
        FROM metrics
        WHERE machine_id = ? AND timestamp > datetime('now', ?)
      ) WHERE rn % ? = 0
      ORDER BY timestamp
    `).all(id, sqlRange, sampleRate);

    return NextResponse.json(metrics);
  } catch (err) {
    return NextResponse.json({ error: 'Failed to fetch metrics' }, { status: 500 });
  }
}
