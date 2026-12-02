"use client";

// fleetlight: y-axis labels sit inside the chart margin, which callers size by
// hand. A label wider than its margin was clipped ("800ms" in a 44 px margin
// read "300ms"). The y-axis now measures its labels and reports the widest per
// side through YAxisLabelWidthContext; AreaChart and LineChart widen that side
// of the margin to fit. The margin a caller passes stays the minimum.

import { createContext, useCallback, useState } from "react";
import type { Margin } from "./chart-context";
import type { YAxisOrientation } from "./y-axis-scales";

/** Space between a y-axis label and the plot: the label's padding in y-axis.tsx. */
export const Y_AXIS_LABEL_GAP_PX = 8;

/** Widest label per side, in CSS px. Unset or 0 means nothing measured. */
export type AxisLabelWidths = Partial<Record<YAxisOrientation, number>>;

export type ReportAxisLabelWidth = (side: YAxisOrientation, width: number) => void;

export const YAxisLabelWidthContext = createContext<ReportAxisLabelWidth | null>(null);

const needed = (width: number | undefined): number =>
  width && width > 0 ? Math.ceil(width) + Y_AXIS_LABEL_GAP_PX : 0;

export function fitMarginToAxisLabels(margin: Margin, widths: AxisLabelWidths): Margin {
  return {
    ...margin,
    left: Math.max(margin.left, needed(widths.left)),
    right: Math.max(margin.right, needed(widths.right)),
  };
}

/** The margin widened to the reported label widths, and the reporter to provide. */
export function useAxisLabelFit(margin: Margin): [Margin, ReportAxisLabelWidth] {
  const [widths, setWidths] = useState<AxisLabelWidths>({});
  const report = useCallback<ReportAxisLabelWidth>((side, width) => {
    setWidths(prev => (prev[side] === width ? prev : { ...prev, [side]: width }));
  }, []);
  return [fitMarginToAxisLabels(margin, widths), report];
}
