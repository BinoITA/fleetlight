import { describe, it, expect } from 'vitest';
import { fitMarginToAxisLabels, Y_AXIS_LABEL_GAP_PX } from '@/components/charts/y-axis-label-fit';

// Local patch in components/charts/y-axis-label-fit.ts: the y-axis labels sit
// inside the chart margin, and a label wider than the margin was clipped
// ("800ms" in a 44 px margin showed as "300ms"). The axis now reports its
// widest label and the chart widens that side of the margin to fit it.
describe('fitMarginToAxisLabels', () => {
  const margin = { top: 12, right: 12, bottom: 28, left: 44 };

  it('widens the left margin to fit the widest label plus the gap', () => {
    // "800ms" measures 40 px: it needs 48 px, the page asked for 44.
    expect(fitMarginToAxisLabels(margin, { left: 40 })).toEqual({ ...margin, left: 40 + Y_AXIS_LABEL_GAP_PX });
  });

  it('keeps the requested margin as a minimum when the labels fit', () => {
    // "100%" measures 32 px: 40 px is enough, the page's 44 stays.
    expect(fitMarginToAxisLabels(margin, { left: 32 })).toEqual(margin);
  });

  it('leaves the margin alone before anything is measured', () => {
    expect(fitMarginToAxisLabels(margin, {})).toEqual(margin);
    expect(fitMarginToAxisLabels(margin, { left: 0 })).toEqual(margin);
  });

  it('rounds a fractional label width up', () => {
    expect(fitMarginToAxisLabels(margin, { left: 50.2 }).left).toBe(51 + Y_AXIS_LABEL_GAP_PX);
  });

  it('fits each side on its own and never touches top or bottom', () => {
    const fitted = fitMarginToAxisLabels(margin, { right: 30 });
    expect(fitted).toEqual({ ...margin, right: 30 + Y_AXIS_LABEL_GAP_PX });
  });
});
