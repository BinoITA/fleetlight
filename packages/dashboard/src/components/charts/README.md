# bklit charts (vendored)

Chart sources copied from the [bklit ui](https://github.com/bklit/bklit-ui) shadcn registry (`ui.bklit.com/r/*.json`), upstream `main` at commit `b4d5664`. Only the files the dashboard imports are kept: area-chart, line-chart, bar-chart, sparkline, gauge, grid, x/y axes, tooltip and their helpers, plus `../shimmering-text.tsx` and `lib/utils.ts`.

They are our code now: edit them in place. When pulling a newer upstream version, re-apply these local patches:

- `chart-formatters.ts`: `shortDateTimeFmt`, `weekdayDateTimeFmt` and `pickTimeFormats(span, count)`. Dense data (under 3 h per point) gets clock time when it spans under 36 h, and date + time otherwise. Daily data gets dates. Upstream always prints days. Tested in `lib/__tests__/chartSeries.test.ts`.
- `time-series-chart-shell.tsx`: the date labels use `pickTimeFormats(…).label`.
- `tooltip/chart-tooltip.tsx`: the title uses `pickTimeFormats(…).title` (upstream: weekday + date only). A series with no value at the hovered point gets no dot (upstream parked it at the top of the plot).
- `area.tsx`: `defined` on `AreaClosed` / `LinePath`, so a row without a number is a gap (upstream drew it at y = 0, the top of the plot).
- `y-domain-utils.ts` (`resolveTimeSeriesYDomain`), `time-series-chart-shell.tsx`, `line-chart.tsx`, `area-chart.tsx`: a `yDomain` prop (`[min, max]`, default axis only) that replaces the data-driven domain (it still goes through `nice()`, a no-op for round bounds like `[0, 100]`). Upstream always auto-scales to max + 10 % and rounds, so 100 % showed a 120 % top line. Tested in `lib/__tests__/chartSeries.test.ts`.
- `y-axis-label-fit.ts` (new), `y-axis.tsx`, `area-chart.tsx`, `line-chart.tsx`: the y-axis measures its labels and reports the widest per side, and the chart widens that side of the margin to fit it, with the caller's margin as the minimum. Upstream clips a label wider than the margin, so "800ms" in a 44 px margin read "300ms". Tested in `lib/__tests__/yAxisLabelFit.test.ts`.
- `line.tsx`, `sparkline.tsx`: 5 `as React.RefObject<…>` casts. Upstream targets React 19 refs, and the dashboard is on React 18.

Every patch is marked `// fleetlight:` (except the casts).

Theme: the `--chart-*` tokens and the shadcn tokens they read are bridged to `--fl-*` at the end of `app/globals.css`, and the Tailwind-4 colour classes they use are in `tailwind.config.ts`. Usage notes: import charts from `@/components/charts/*`, and theme them through the `--fl-*` tokens rather than hardcoded colours.
