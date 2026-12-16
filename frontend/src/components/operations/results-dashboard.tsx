'use client';
import { postUploadForm } from '@/lib/cloud/upload-client';

import {
  PointerEvent as ReactPointerEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import * as Popover from '@radix-ui/react-popover';
import { ResultFilter, WorkbookName } from './result-filter';
import { unpackOptions } from '@/lib/results/options';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import dynamic from 'next/dynamic';
import type { PlotParams } from 'react-plotly.js';
import {
  Download,
  Axis3D,
  ChevronDown,
  Eye,
  EyeOff,
  FileSpreadsheet,
  FilterX,
  GripHorizontal,
  Rows3,
  Maximize2,
  Minimize2,
  Settings2,
  SlidersHorizontal,
  RefreshCw,
  Upload,
} from 'lucide-react';
import {
  CartesianGrid,
  ErrorBar,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import {
  EmptyState,
  PageHeader,
  SectionPanel,
  StatusPill,
  Toolbar,
} from '@/components/dashboard/primitives';
import { InlineHelp } from '@/components/dashboard/inline-help';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { selectClassName } from '@/lib/operations/client';
import { cn } from '@/lib/utils';

const Plot = dynamic<PlotParams>(
  () => import('react-plotly.js').then((module) => module.default),
  { ssr: false }
);

type Client = {
  id: string;
  name: string;
};

type SourceDocument = {
  id: string;
  file_name: string;
  relative_path: string;
  file_size_bytes: number;
};

type ResultFile = {
  id: string;
  client_id: string;
  source_document_id: string;
  analysis_series: string;
  result_date: string | null;
  row_count: number;
  identifier_1_count: number;
  species_count: number;
  status: 'parsed' | 'warning' | 'error';
  import_error: string | null;
  client: Client | null;
  source_document: SourceDocument | null;
};

type Measurement = {
  id: string;
  result_file_id: string;
  client_id: string;
  identifier_1: string;
  identifier_2: string;
  identifier_2_order: number | null;
  species: string | null;
  d13c_value: number | null;
  d13c_uncertainty: number | null;
  d18o_value: number | null;
  d18o_uncertainty: number | null;
  corrected_d13c: number | null;
  corrected_d18o: number | null;
  method: string | null;
  observation: string | null;
  source_sheet: string;
  source_row: number;
  client: Client | null;
};

type ResultsResponse = {
  resultFiles: ResultFile[];
  measurements: Measurement[];
  nextId: string | null;
  revision: string;
  summary: { files: number; clients: number; species: number };
  measurementCount: number;
  truncated: boolean;
  warnings: string[];
};

type ResultOptionRow = {
  result_file_id: string;
  client_id: string;
  identifier_1: string;
  identifier_2: string;
  species: string | null;
  client: Client | null;
};

type ResultOptionsResponse = {
  rows: ResultOptionRow[];
  count: number;
  truncated: boolean;
};

type PlotAxis = 'primary' | 'secondary';
type PlotLayoutMode = 'overlay' | 'stacked';
type ChartLibrary = 'plotly' | 'recharts';
type IdentifierAxisKind = 'numeric' | 'coded' | 'categorical';

type SeriesSetting = {
  visible: boolean;
  axis: PlotAxis;
};

type SearchFilters = {
  identifier1: string[];
  identifier2: string[];
  species: string[];
  clientId: string[];
  resultFileId: string[];
};

const emptyFilters: SearchFilters = {
  identifier1: [],
  identifier2: [],
  species: [],
  clientId: [],
  resultFileId: [],
};

// A different cycle from the five line patterns keeps adjacent series distinct.
const speciesColours = [
  '#6051D5',
  '#B7791F',
  '#8273DE',
  '#008B78',
  '#5677A6',
  '#159EB0',
];
const rechartsLineStyles = ['', '6 3', '2 2', '8 3 2 3', '1 3'];

const plotlyLineStyles = [
  'solid',
  'dash',
  'dot',
  'dashdot',
  'longdash',
] as const;

function formatNumber(value: number | null, digits = 3) {
  if (value === null) return '—';
  return Number(value).toLocaleString('en-GB', {
    maximumFractionDigits: digits,
  });
}

function formatFileSize(value: number) {
  if (!value) return '0 KB';
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(value / 1024))} KB`;
}

async function readJson(response: Response) {
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error ?? 'The result operation failed.');
  }
  return payload;
}

type Cursor = { after: string; revision: string };
async function fetchResults(
  filters: SearchFilters,
  cursor: Cursor | null,
  signal: AbortSignal
): Promise<ResultsResponse> {
  const params = new URLSearchParams();
  if (cursor) {
    params.set('after', cursor.after);
    params.set('revision', cursor.revision);
  }
  Object.entries(filters).forEach(([key, value]) => {
    value.forEach((item) => params.append(key, item));
  });
  const response = await fetch(
    `/api/results/data${params.size ? `?${params.toString()}` : ''}`,
    { cache: 'no-store', signal }
  );
  return readJson(response);
}

async function fetchResultOptions(): Promise<ResultOptionsResponse> {
  const data = await readJson(
    await fetch('/api/results/options?compact=1', { cache: 'no-store' })
  );
  return data.packed
    ? {
        rows: unpackOptions(data.packed),
        count: data.count,
        truncated: data.truncated,
      }
    : data;
}

async function uploadResultFile(file: File) {
  const formData = new FormData();
  formData.set('file', file);
  return readJson(await postUploadForm('/api/results/upload', formData));
}

async function syncResultsFolder() {
  return readJson(
    await fetch('/api/results/sync', { method: 'POST', cache: 'no-store' })
  );
}

type ChartPoint = {
  x: number;
  y: number;
  uncertainty: number | null;
  identifier1: string;
  identifier2: string;
  species: string;
  identifierAxisKind: IdentifierAxisKind;
  isPrecision?: boolean;
};

const identifierAxisLabels: Record<IdentifierAxisKind, string> = {
  numeric: 'Numeric / depth sequence',
  coded: 'Coded sample sequence',
  categorical: 'Categorical sequence',
};

const identifierAxisOrder: IdentifierAxisKind[] = [
  'numeric',
  'coded',
  'categorical',
];

const numericIdentifier2Pattern =
  /^[<>]?\s*(-?\d+(?:[.,]\d+)?)(?:\s*[-–—]\s*(-?\d+(?:[.,]\d+)?))?\s*(?:mm|cm|m|ka|kyr|yr|years?)?\s*(bis|ter|[a-z])?$/i;

function numericIdentifier2Position(value: string) {
  const match = numericIdentifier2Pattern.exec(value.trim());
  if (!match) return null;
  const start = Number(match[1].replace(',', '.'));
  const end = match[2] ? Number(match[2].replace(',', '.')) : start;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return (start + end) / 2;
}

function numericIdentifier2Variant(value: string) {
  return numericIdentifier2Pattern.exec(value.trim())?.[3]?.toLowerCase() ?? '';
}

function classifyIdentifier2(value: string): IdentifierAxisKind {
  const normalized = value.trim();
  if (numericIdentifier2Position(normalized) !== null) return 'numeric';
  if (/[A-Za-zÀ-ÖØ-öø-ÿ]/.test(normalized) && /\d/.test(normalized)) {
    return 'coded';
  }
  return 'categorical';
}

function countOptions(
  rows: ResultOptionRow[],
  valueForRow: (row: ResultOptionRow) => string | null,
  labelForValue?: (value: string) => string
) {
  const counts = new Map<string, number>();
  rows.forEach((row) => {
    const value = valueForRow(row)?.trim();
    if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
  });
  return Array.from(counts, ([value, count]) => ({
    value,
    label: labelForValue?.(value) ?? value,
    count,
  })).sort((first, second) =>
    first.label.localeCompare(second.label, undefined, { numeric: true })
  );
}

function rowMatchesFilters(
  row: ResultOptionRow,
  filters: SearchFilters,
  excluded?: keyof SearchFilters
) {
  if (
    excluded !== 'clientId' &&
    filters.clientId.length &&
    !filters.clientId.includes(row.client_id)
  ) {
    return false;
  }
  if (
    excluded !== 'resultFileId' &&
    filters.resultFileId.length &&
    !filters.resultFileId.includes(row.result_file_id)
  ) {
    return false;
  }
  if (
    excluded !== 'species' &&
    filters.species.length &&
    (!row.species || !filters.species.includes(row.species))
  ) {
    return false;
  }
  if (
    excluded !== 'identifier1' &&
    filters.identifier1.length &&
    !filters.identifier1.includes(row.identifier_1)
  ) {
    return false;
  }
  if (
    excluded !== 'identifier2' &&
    filters.identifier2.length &&
    !filters.identifier2.includes(row.identifier_2)
  ) {
    return false;
  }
  return true;
}

function SeriesConfigurationTable({
  groups,
  settings,
  onChange,
}: {
  groups: Array<[string, ChartPoint[]]>;
  settings: Record<string, SeriesSetting>;
  onChange: (series: string, setting: SeriesSetting) => void;
}) {
  if (!groups.length) {
    return (
      <EmptyState
        title="No plot series available"
        description="Select a filter to build the series list."
      />
    );
  }

  return (
    <Table containerClassName="max-h-80" className="min-w-[760px]">
      <TableHeader className="sticky top-0 z-20">
        <TableRow>
          <TableHead>Series</TableHead>
          <TableHead>X-axis</TableHead>
          <TableHead className="text-right">Points</TableHead>
          <TableHead>Chart</TableHead>
          <TableHead>Y-axis</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {groups.map(([series, points], index) => {
          const identifierAxisKind =
            points[0]?.identifierAxisKind ?? 'categorical';
          const setting = settings[series] ?? {
            visible: true,
            axis: 'primary' as const,
          };
          return (
            <TableRow
              key={series}
              data-state={setting.visible ? 'selected' : undefined}
            >
              <TableCell>
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className="h-2.5 w-2.5 shrink-0 rounded-sm"
                    style={{
                      backgroundColor:
                        speciesColours[index % speciesColours.length],
                    }}
                    aria-hidden="true"
                  />
                  <span
                    className="max-w-80 truncate font-medium"
                    title={series}
                  >
                    {series}
                  </span>
                </div>
              </TableCell>
              <TableCell>
                <StatusPill tone="neutral">
                  {identifierAxisLabels[identifierAxisKind]}
                </StatusPill>
              </TableCell>
              <TableCell className="text-right font-mono tabular-nums text-muted-foreground">
                {points.length.toLocaleString()}
              </TableCell>
              <TableCell>
                <Button
                  type="button"
                  size="sm"
                  variant={setting.visible ? 'secondary' : 'ghost'}
                  className="h-7 min-w-20 justify-start px-2 text-[11px]"
                  onClick={() =>
                    onChange(series, {
                      ...setting,
                      visible: !setting.visible,
                    })
                  }
                  aria-pressed={setting.visible}
                >
                  {setting.visible ? (
                    <Eye className="mr-1.5 h-3.5 w-3.5" />
                  ) : (
                    <EyeOff className="mr-1.5 h-3.5 w-3.5" />
                  )}
                  {setting.visible ? 'Included' : 'Excluded'}
                </Button>
              </TableCell>
              <TableCell>
                <div className="inline-flex rounded-md border bg-background p-0.5">
                  {(['primary', 'secondary'] as PlotAxis[]).map((axis) => {
                    return (
                      <button
                        key={axis}
                        type="button"
                        className={`h-6 rounded px-2 text-[11px] font-medium ${
                          setting.axis === axis
                            ? 'bg-primary text-primary-foreground'
                            : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                        }`}
                        onClick={() => onChange(series, { ...setting, axis })}
                        aria-pressed={setting.axis === axis}
                      >
                        {axis === 'primary' ? 'Shared' : 'Secondary'}
                      </button>
                    );
                  })}
                </div>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

type ChartRowSeries = {
  series: string;
  points: ChartPoint[];
  seriesIndex: number;
  setting: SeriesSetting;
};

type ChartRow = {
  key: string;
  identifierAxisKind: IdentifierAxisKind;
  series: ChartRowSeries[];
};

function buildChartRows(
  groups: Array<[string, ChartPoint[]]>,
  settings: Record<string, SeriesSetting>,
  layoutMode: PlotLayoutMode
) {
  const rows = new Map<string, ChartRow>();
  groups.forEach(([series, points], seriesIndex) => {
    const identifierAxisKind = points[0]?.identifierAxisKind ?? 'categorical';
    const setting = settings[series] ?? {
      visible: true,
      axis: 'primary' as const,
    };
    if (!setting.visible || !points.length) return;
    const key =
      layoutMode === 'overlay'
        ? `axis:${identifierAxisKind}`
        : `series:${series}`;
    const row = rows.get(key) ?? {
      key,
      identifierAxisKind,
      series: [],
    };
    row.series.push({ series, points, seriesIndex, setting });
    rows.set(key, row);
  });
  return Array.from(rows.values()).sort(
    (first, second) =>
      identifierAxisOrder.indexOf(first.identifierAxisKind) -
        identifierAxisOrder.indexOf(second.identifierAxisKind) ||
      first.series[0].seriesIndex - second.series[0].seriesIndex
  );
}

// Numeric sample positions can cluster tightly even when few labels are shown.
// Reserve space for the endpoints and choose intermediate ticks by pixel distance.
function sampledAxisEntries(labels: Map<number, string>, pixels: number) {
  const entries = Array.from(labels.entries()).sort(([a], [b]) => a - b);
  if (entries.length <= 1) return entries;
  const [min, max] = sharedXAxisDomain(labels);
  const position = (x: number) => ((x - min) / (max - min)) * pixels;
  const halfWidth = (label: string) => Math.max(24, label.length * 3.5 + 6);
  const last = entries[entries.length - 1];
  const rightEdge = position(last[0]) - halfWidth(last[1]);
  const ticks = [entries[0]];
  let previousEnd = position(entries[0][0]) + halfWidth(entries[0][1]);
  for (const entry of entries.slice(1, -1)) {
    const center = position(entry[0]);
    const radius = halfWidth(entry[1]);
    if (center - radius < previousEnd || center + radius > rightEdge) continue;
    ticks.push(entry);
    previousEnd = center + radius;
  }
  if (rightEdge >= previousEnd) ticks.push(last);
  return ticks;
}

function sharedXAxisDomain(labels: Map<number, string>): [number, number] {
  const values = Array.from(labels.keys());
  if (!values.length) return [0, 1];
  const minimum = Math.min(...values);
  const maximum = Math.max(...values);
  const padding = Math.max((maximum - minimum) * 0.015, 0.5);
  return [minimum - padding, maximum + padding];
}

function bottomRowIndices(rows: ChartRow[]) {
  const indices = new Map<IdentifierAxisKind, number>();
  rows.forEach((row, index) => indices.set(row.identifierAxisKind, index));
  return indices;
}

function RechartsResultTooltip({
  active,
  payload,
  metric,
}: {
  active?: boolean;
  payload?: Array<{ payload: ChartPoint }>;
  metric: 'carbon' | 'oxygen';
}) {
  const point = payload?.[0]?.payload;
  if (!active || !point) return null;
  return (
    <div className="max-w-72 rounded-md border bg-background px-3 py-2 text-xs shadow-lg">
      <p className="font-semibold">{point.species}</p>
      <p className="mt-1 text-muted-foreground">{point.identifier1}</p>
      <p className="text-muted-foreground">Identifier 2: {point.identifier2}</p>
      <p className="mt-2 font-mono font-semibold tabular-nums">
        {metric === 'carbon' ? 'δ13C' : 'δ18O'} {formatNumber(point.y)} ‰
      </p>
    </div>
  );
}

function ChartLegend({
  open,
  onToggle,
  groups,
  settings,
  onChange,
  chartLibrary,
  showLine,
  showSymbols,
  precisionPoint,
}: {
  open: boolean;
  onToggle: () => void;
  groups: Array<[string, ChartPoint[]]>;
  settings: Record<string, SeriesSetting>;
  onChange: (series: string, setting: SeriesSetting) => void;
  chartLibrary: ChartLibrary;
  showLine: boolean;
  showSymbols: boolean;
  precisionPoint: ChartPoint | null;
}) {
  const mixedAxes =
    new Set(groups.map(([, points]) => points[0].identifierAxisKind)).size > 1;

  return (
    <div className="flex items-start gap-1 px-2 pt-1 text-xs">
      <div className="flex shrink-0 items-center">
        <Button
          size="sm"
          variant="ghost"
          aria-label="Chart legend"
          aria-expanded={open}
          onClick={onToggle}
          className="gap-1 px-1"
        >
          <ChevronDown className={cn('h-3.5 w-3.5', !open && '-rotate-90')} />
          Legend
        </Button>
        <InlineHelp label="About the chart legend">
          Colours and line patterns identify each series. Select a series to
          show or hide it. Open Series to see full labels, point counts and axis
          settings.
        </InlineHelp>
      </div>
      {open && (
        <ul className="flex max-h-[84px] min-w-0 flex-1 flex-wrap gap-x-2 overflow-y-auto overscroll-contain">
          {groups.map(([series, points], index) => {
            const { identifier1, identifier2, species, identifierAxisKind } =
              points[0];
            const variant =
              identifierAxisKind === 'numeric' &&
              numericIdentifier2Variant(identifier2);
            const label = [
              species !== 'Unspecified species' && species,
              identifier1,
              variant,
              mixedAxes && identifierAxisKind,
            ]
              .filter(Boolean)
              .join(' · ');
            const setting = settings[series] ?? {
              visible: true,
              axis: 'primary' as const,
            };
            const colour = speciesColours[index % speciesColours.length];
            const dash =
              chartLibrary === 'plotly'
                ? ['', '6 6', '2 3', '6 3 2 3', '12 6'][
                    index % plotlyLineStyles.length
                  ]
                : rechartsLineStyles[index % rechartsLineStyles.length];
            return (
              <li key={series} className="min-w-0 max-w-full">
                <button
                  type="button"
                  className={cn(
                    'flex h-7 max-w-full items-center gap-1.5 rounded px-1 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                    !setting.visible && 'text-muted-foreground line-through'
                  )}
                  aria-pressed={setting.visible}
                  aria-label={`${setting.visible ? 'Hide' : 'Show'} ${series}`}
                  title={series}
                  onClick={() =>
                    onChange(series, { ...setting, visible: !setting.visible })
                  }
                >
                  <svg
                    width="30"
                    height="16"
                    viewBox="0 0 30 16"
                    className={cn('shrink-0', !setting.visible && 'opacity-40')}
                    aria-hidden="true"
                  >
                    {showLine && (
                      <line
                        x1="0"
                        x2="30"
                        y1="8"
                        y2="8"
                        stroke={colour}
                        strokeWidth="1.5"
                        strokeDasharray={dash}
                      />
                    )}
                    {showSymbols && (
                      <circle cx="15" cy="8" r="3.5" fill={colour} />
                    )}
                  </svg>
                  <span className="max-w-64 truncate">{label}</span>
                </button>
              </li>
            );
          })}
          {precisionPoint && (
            <li
              title={precisionPoint.species}
              aria-label={precisionPoint.species}
              className="flex h-7 items-center gap-1 text-muted-foreground"
            >
              <svg
                width="18"
                height="16"
                viewBox="0 0 18 16"
                aria-hidden="true"
              >
                <path
                  d="M9 2v12M4 2h10M4 14h10"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                />
                <circle cx="9" cy="8" r="2" fill="currentColor" />
              </svg>
              ±{formatNumber(precisionPoint.uncertainty)} ‰
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

type SequenceChartProps = {
  groups: Array<[string, ChartPoint[]]>;
  settings: Record<string, SeriesSetting>;
  layoutMode: PlotLayoutMode;
  precisionPoint: ChartPoint | null;
  metric: 'carbon' | 'oxygen';
  showLine: boolean;
  showSymbols: boolean;
  showPrecision: boolean;
  symbolSize: number;
  xAxisLabels: Map<IdentifierAxisKind, Map<number, string>>;
  height: number;
  width: number;
};

function PlotlySequenceChart({
  groups,
  settings,
  layoutMode,
  precisionPoint,
  metric,
  showLine,
  showSymbols,
  showPrecision,
  symbolSize,
  xAxisLabels,
  height,
  width,
  dark,
}: SequenceChartProps & { dark: boolean }) {
  const rows = buildChartRows(groups, settings, layoutMode);
  const bottomRows = bottomRowIndices(rows);
  const metricLabel = metric === 'carbon' ? 'δ13C' : 'δ18O';
  const xAxisReference = (axisNumber: number) =>
    axisNumber === 1 ? 'x' : `x${axisNumber}`;
  const yAxisReference = (axisNumber: number) =>
    axisNumber === 1 ? 'y' : `y${axisNumber}`;
  const traces: PlotParams['data'] = [];

  rows.forEach((row, rowIndex) => {
    const xAxis = xAxisReference(rowIndex + 1);
    const primaryAxisNumber = rowIndex * 2 + 1;
    row.series.forEach(({ series, points, seriesIndex, setting }) => {
      const yAxis = yAxisReference(
        setting.axis === 'secondary' ? primaryAxisNumber + 1 : primaryAxisNumber
      );
      const colour = speciesColours[seriesIndex % speciesColours.length];
      traces.push({
        type: 'scatter',
        mode:
          showLine && showSymbols
            ? 'lines+markers'
            : showLine
              ? 'lines'
              : 'markers',
        name: series,
        xaxis: xAxis,
        yaxis: yAxis,
        x: points.map((point) => point.x),
        y: points.map((point) => point.y),
        customdata: points.map((point) => [
          point.identifier1,
          point.identifier2,
          point.uncertainty,
          setting.axis,
        ]),
        line: {
          color: colour,
          width: 1.5,
          dash: plotlyLineStyles[seriesIndex % plotlyLineStyles.length],
        },
        marker: {
          color: colour,
          size: symbolSize * 2,
          line: { color: '#ffffff', width: 1 },
        },
        hovertemplate:
          '<b>%{fullData.name}</b><br>' +
          '%{customdata[0]}<br>' +
          'Identifier 2: %{customdata[1]}<br>' +
          `${metricLabel}: %{y:.3f} ‰<br>` +
          'Precision: %{customdata[2]:.3f} ‰<br>' +
          'Axis: %{customdata[3]}<extra></extra>',
      });
    });
  });

  const firstRow = rows[0];
  if (showPrecision && precisionPoint && firstRow) {
    const firstX = Math.min(
      ...firstRow.series.flatMap(({ points }) => points.map((point) => point.x))
    );
    traces.push({
      type: 'scatter',
      mode: 'markers',
      name: precisionPoint.species,
      xaxis: 'x',
      yaxis: 'y',
      x: [firstX],
      y: [precisionPoint.y],
      marker: { color: dark ? '#cbd5e1' : '#334155', size: 5 },
      error_y: {
        type: 'data',
        array: [precisionPoint.uncertainty ?? 0],
        visible: true,
        color: dark ? '#cbd5e1' : '#334155',
        thickness: 1.5,
        width: 5,
      },
      hovertemplate: `${precisionPoint.species}<extra></extra>`,
    });
  }

  rows.forEach((row, rowIndex) => {
    const hasPrimaryData = row.series.some(
      ({ setting }) => setting.axis === 'primary'
    );
    const precisionAnchorsRow =
      rowIndex === 0 && showPrecision && Boolean(precisionPoint);
    if (!hasPrimaryData && !precisionAnchorsRow) {
      const primaryAxisNumber = rowIndex * 2 + 1;
      traces.push({
        type: 'scatter',
        mode: 'markers',
        name: `Primary axis anchor ${row.key}`,
        xaxis: xAxisReference(rowIndex + 1),
        yaxis: yAxisReference(primaryAxisNumber),
        x: [null],
        y: [null],
        marker: { opacity: 0 },
        hoverinfo: 'skip',
        showlegend: false,
      });
    }
  });

  const rowCount = rows.length;
  const hasSecondary = rows.some((row) =>
    row.series.some(({ setting }) => setting.axis === 'secondary')
  );
  const margin = { t: 24, r: hasSecondary ? 64 : 22, b: 50, l: 56 };
  const plotHeight = Math.max(height, rowCount * 180 + margin.t + margin.b);
  const layout: NonNullable<PlotParams['layout']> = {
    width,
    height: plotHeight,
    margin,
    paper_bgcolor: 'rgba(0,0,0,0)',
    plot_bgcolor: 'rgba(0,0,0,0)',
    font: { color: dark ? '#b6c3d5' : '#475569', size: 11 },
    hovermode: 'closest',
    modebar: { color: dark ? '#b6c3d5' : '#475569' },
    showlegend: false,
  };

  // Reserve a fixed gap for axis labels even in large stacks.
  const gap = 56 / (plotHeight - margin.t - margin.b);
  rows.forEach((row, rowIndex) => {
    const domainHeight = (1 - gap * (rowCount - 1)) / rowCount;
    const upper = 1 - rowIndex * (domainHeight + gap);
    const lower = Math.max(0, upper - domainHeight);
    const xAxisNumber = rowIndex + 1;
    const primaryAxisNumber = rowIndex * 2 + 1;
    const secondaryAxisNumber = primaryAxisNumber + 1;
    const xAxis = xAxisReference(xAxisNumber);
    const primaryAxis = yAxisReference(primaryAxisNumber);
    const xAxisKey = xAxisNumber === 1 ? 'xaxis' : `xaxis${xAxisNumber}`;
    const primaryAxisKey =
      primaryAxisNumber === 1 ? 'yaxis' : `yaxis${primaryAxisNumber}`;
    const secondaryAxisKey = `yaxis${secondaryAxisNumber}`;
    const tickEntries = sampledAxisEntries(
      xAxisLabels.get(row.identifierAxisKind) ?? new Map(),
      width - margin.l - margin.r
    );
    const axisLabels =
      xAxisLabels.get(row.identifierAxisKind) ?? new Map<number, string>();
    const showSharedXAxis =
      layoutMode !== 'stacked' ||
      bottomRows.get(row.identifierAxisKind) === rowIndex;
    const sharedAxisIndex = bottomRows.get(row.identifierAxisKind) ?? rowIndex;
    const rowHasSecondaryAxis = row.series.some(
      ({ setting }) => setting.axis === 'secondary'
    );
    const axes: Record<string, unknown> = {
      [xAxisKey]: {
        title: {
          standoff: 8,
          text: showSharedXAxis
            ? `Identifier 2 · ${identifierAxisLabels[row.identifierAxisKind]}`
            : '',
        },
        domain: [0, 1],
        range: sharedXAxisDomain(axisLabels),
        matches:
          layoutMode === 'stacked' && rowIndex !== sharedAxisIndex
            ? xAxisReference(sharedAxisIndex + 1)
            : undefined,
        anchor: primaryAxis,
        tickmode: 'array',
        tickvals: tickEntries.map(([value]) => value),
        ticktext: tickEntries.map(([, label]) => label),
        tickangle: 0,
        showticklabels: showSharedXAxis,
        ticks: showSharedXAxis ? 'outside' : '',
        tickfont: { size: 11 },
        automargin: true,
        showline: showSharedXAxis,
        linecolor: '#94a3b8',
        linewidth: 1,
        gridcolor: dark ? '#29394f' : '#cbd5e1',
        zeroline: false,
      },
      [primaryAxisKey]: {
        title: {
          standoff: 6,
          text: `${metricLabel} (‰ VPDB)`,
        },
        automargin: true,
        domain: [lower, upper],
        gridcolor: dark ? '#29394f' : '#cbd5e1',
        zerolinecolor: '#94a3b8',
        showline: true,
        showticklabels: true,
        ticks: 'outside',
        anchor: xAxis,
      },
    };
    if (rowHasSecondaryAxis) {
      axes[secondaryAxisKey] = {
        title: {
          standoff: 6,
          text:
            layoutMode === 'stacked'
              ? metricLabel + ' (‰ VPDB)'
              : `Secondary · ${metricLabel} (‰ VPDB)`,
        },
        domain: [lower, upper],
        overlaying: primaryAxis,
        side: 'right',
        showgrid: false,
        zeroline: false,
        anchor: xAxis,
      };
    }
    Object.assign(layout, axes);
  });

  return (
    <Plot
      data={traces}
      layout={layout}
      config={{ displaylogo: false }}
      style={{ width: '100%', height: `${plotHeight}px` }}
    />
  );
}

function RechartsSequenceChart({
  groups,
  settings,
  layoutMode,
  precisionPoint,
  metric,
  showLine,
  showSymbols,
  showPrecision,
  symbolSize,
  xAxisLabels,
  height,
  width,
}: SequenceChartProps) {
  const rows = buildChartRows(groups, settings, layoutMode);
  const bottomRows = bottomRowIndices(rows);
  const metricLabel = metric === 'carbon' ? 'δ13C' : 'δ18O';
  const rowHeight =
    rows.length === 1
      ? height
      : Math.max(
          260,
          Math.floor((height - (rows.length - 1) * 16) / rows.length)
        );

  return (
    <div className="space-y-3 [&_.recharts-cartesian-axis-tick-value]:fill-muted-foreground [&_.recharts-label]:fill-muted-foreground">
      {rows.map((row, rowIndex) => {
        const labels = xAxisLabels.get(row.identifierAxisKind) ?? new Map();
        const showSharedXAxis =
          layoutMode !== 'stacked' ||
          bottomRows.get(row.identifierAxisKind) === rowIndex;
        const hasSecondary = row.series.some(
          ({ setting }) => setting.axis === 'secondary'
        );
        const domainHasSecondary = rows.some(
          (candidateRow) =>
            candidateRow.identifierAxisKind === row.identifierAxisKind &&
            candidateRow.series.some(
              ({ setting }) => setting.axis === 'secondary'
            )
        );
        const ticks = sampledAxisEntries(
          labels,
          width - (domainHasSecondary ? 150 : 92)
        ).map(([value]) => value);
        const rowLabel =
          layoutMode === 'stacked'
            ? (row.series[0]?.series ??
              identifierAxisLabels[row.identifierAxisKind])
            : identifierAxisLabels[row.identifierAxisKind];
        const firstX = Math.min(
          ...row.series.flatMap(({ points }) => points.map((point) => point.x))
        );
        const primarySeries = row.series.filter(
          ({ setting }) => setting.axis === 'primary'
        );
        const rowYValues = (
          primarySeries.length ? primarySeries : row.series
        ).flatMap(({ points }) => points.map((point) => point.y));
        const rowYMin = Math.min(...rowYValues);
        const rowYMax = Math.max(...rowYValues);
        const rowYPadding = Math.max((rowYMax - rowYMin) * 0.08, 0.1);
        const primaryDomain: [number, number] = [
          rowYMin - rowYPadding,
          rowYMax + rowYPadding,
        ];
        return (
          <section key={row.key} className="min-w-0">
            {layoutMode === 'stacked' && rows.length > 1 && (
              <h4
                className="truncate px-2 text-xs font-semibold"
                title={rowLabel}
              >
                {rowLabel}
              </h4>
            )}
            <div className="w-full" style={{ height: rowHeight }}>
              <ResponsiveContainer width="100%" height="100%">
                <ScatterChart
                  syncId={
                    layoutMode === 'stacked'
                      ? `results-${row.identifierAxisKind}`
                      : undefined
                  }
                  margin={{
                    top: 14,
                    right: domainHasSecondary ? 6 : 24,
                    bottom: 4,
                    left: 6,
                  }}
                >
                  <CartesianGrid
                    stroke="hsl(var(--border))"
                    strokeDasharray="3 3"
                  />
                  <XAxis
                    type="number"
                    dataKey="x"
                    domain={sharedXAxisDomain(labels)}
                    allowDataOverflow
                    ticks={showSharedXAxis ? ticks : []}
                    tick={showSharedXAxis ? { fontSize: 10 } : false}
                    tickLine={showSharedXAxis}
                    axisLine={showSharedXAxis}
                    height={showSharedXAxis ? 50 : 12}
                    tickFormatter={(value) => labels.get(Number(value)) ?? ''}
                    label={
                      showSharedXAxis
                        ? {
                            value: `Identifier 2 · ${identifierAxisLabels[row.identifierAxisKind]}`,
                            position: 'insideBottom',
                            offset: 4,
                            fontSize: 11,
                          }
                        : undefined
                    }
                  />
                  <YAxis
                    yAxisId="primary"
                    type="number"
                    dataKey="y"
                    domain={primaryDomain}
                    tick={{ fontSize: 10 }}
                    tickCount={5}
                    tickFormatter={(value) => formatNumber(Number(value), 2)}
                    width={62}
                    label={{
                      value: `${metricLabel} (‰ VPDB)`,
                      angle: -90,
                      position: 'insideLeft',
                      fontSize: 11,
                    }}
                  />
                  <YAxis
                    yAxisId="secondary"
                    type="number"
                    dataKey="y"
                    orientation="right"
                    tick={hasSecondary ? { fontSize: 10 } : false}
                    tickLine={hasSecondary}
                    axisLine={hasSecondary}
                    tickCount={5}
                    tickFormatter={(value) => formatNumber(Number(value), 2)}
                    width={domainHasSecondary ? 72 : 0}
                    label={
                      hasSecondary
                        ? {
                            value: `Secondary · ${metricLabel} (‰ VPDB)`,
                            angle: 90,
                            position: 'insideRight',
                            fontSize: 11,
                          }
                        : undefined
                    }
                  />
                  <Tooltip
                    content={<RechartsResultTooltip metric={metric} />}
                  />
                  {row.series.map(
                    ({ series, points, seriesIndex, setting }) => (
                      <Scatter
                        key={series}
                        isAnimationActive={false}
                        name={series}
                        data={points}
                        yAxisId={setting.axis}
                        fill={
                          speciesColours[seriesIndex % speciesColours.length]
                        }
                        line={
                          showLine
                            ? {
                                stroke:
                                  speciesColours[
                                    seriesIndex % speciesColours.length
                                  ],
                                strokeWidth: 1.5,
                                strokeDasharray:
                                  rechartsLineStyles[
                                    seriesIndex % rechartsLineStyles.length
                                  ],
                              }
                            : false
                        }
                        shape={(shapeProps: unknown) => {
                          const point = shapeProps as {
                            cx?: number;
                            cy?: number;
                            fill?: string;
                          };
                          return showSymbols &&
                            point.cx !== undefined &&
                            point.cy !== undefined ? (
                            <circle
                              cx={point.cx}
                              cy={point.cy}
                              r={symbolSize}
                              fill={point.fill}
                              stroke="white"
                              strokeWidth={1}
                            />
                          ) : (
                            <g />
                          );
                        }}
                      />
                    )
                  )}
                  {rowIndex === 0 && showPrecision && precisionPoint ? (
                    <Scatter
                      name={precisionPoint.species}
                      data={[{ ...precisionPoint, x: firstX }]}
                      yAxisId="primary"
                      fill="hsl(var(--muted-foreground))"
                      legendType="line"
                    >
                      <ErrorBar
                        dataKey="uncertainty"
                        direction="y"
                        width={10}
                        stroke="hsl(var(--muted-foreground))"
                        strokeWidth={1.5}
                      />
                    </Scatter>
                  ) : null}
                </ScatterChart>
              </ResponsiveContainer>
            </div>
          </section>
        );
      })}
    </div>
  );
}

function ResizableTableViewport({ children }: { children: React.ReactNode }) {
  const [height, setHeight] = useState(360);
  const dragStart = useRef<{ y: number; height: number } | null>(null);

  function startResize(event: ReactPointerEvent<HTMLDivElement>) {
    dragStart.current = { y: event.clientY, height };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (!dragStart.current) return;
    setHeight(
      Math.min(
        1_000,
        Math.max(
          260,
          dragStart.current.height + event.clientY - dragStart.current.y
        )
      )
    );
  }

  function stopResize(event: ReactPointerEvent<HTMLDivElement>) {
    dragStart.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  return (
    <>
      <div
        className="[&_.workspace-table]:max-h-[var(--table-limit)]"
        style={{ '--table-limit': `${height}px` } as React.CSSProperties}
      >
        {children}
      </div>
      <div
        role="separator"
        aria-label="Resize measurement table"
        aria-orientation="horizontal"
        tabIndex={0}
        onPointerDown={startResize}
        onPointerMove={moveResize}
        onPointerUp={stopResize}
        onPointerCancel={stopResize}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            setHeight((value) => Math.min(1_000, value + 40));
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            setHeight((value) => Math.max(260, value - 40));
          }
        }}
        className="grid h-5 cursor-row-resize place-items-center border-t bg-muted/30 text-muted-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <GripHorizontal className="h-4 w-4" aria-hidden="true" />
      </div>
    </>
  );
}

function ResizableChartViewport({
  expanded,
  manualHeight,
  setHeight,
  children,
}: {
  expanded: boolean;
  manualHeight: number | undefined;
  setHeight: (height: number | undefined) => void;
  children: (height: number, width: number, dark: boolean) => React.ReactNode;
}) {
  const minimumHeight = 260;
  const maximumHeight = 1_200;
  const [{ width, height }, setSize] = useState({ width: 0, height: 0 });
  const [dark, setDark] = useState(false);
  const viewportRef = useRef<HTMLDivElement>(null);
  const dragStart = useRef<{ y: number; height: number } | null>(null);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const measure = () => {
      const width = viewport.clientWidth;
      const height = viewport.clientHeight;
      setSize((prev) =>
        prev.width === width && prev.height === height
          ? prev
          : { width, height }
      );
    };
    const updateTheme = () =>
      setDark(document.documentElement.classList.contains('dark'));
    measure();
    updateTheme();
    const resizeObserver = new ResizeObserver(measure);
    resizeObserver.observe(viewport);
    const themeObserver = new MutationObserver(updateTheme);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });
    return () => {
      resizeObserver.disconnect();
      themeObserver.disconnect();
    };
  }, []);

  function clampHeight(value: number) {
    return Math.min(maximumHeight, Math.max(minimumHeight, value));
  }

  function startResize(event: ReactPointerEvent<HTMLDivElement>) {
    event.preventDefault();
    dragStart.current = { y: event.clientY, height };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (!dragStart.current) return;
    setHeight(
      clampHeight(
        dragStart.current.height + event.clientY - dragStart.current.y
      )
    );
  }

  function stopResize(event: ReactPointerEvent<HTMLDivElement>) {
    dragStart.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  return (
    <>
      <div
        ref={viewportRef}
        className={cn(
          'min-w-0 overflow-auto',
          expanded ? 'min-h-56 flex-1' : 'h-[clamp(320px,60dvh,800px)]'
        )}
        style={{ height: expanded ? undefined : manualHeight }}
      >
        {width > 0 && height > 0 && children(height, width, dark)}
      </div>
      {!expanded && (
        <div
          role="separator"
          aria-label="Resize results chart"
          aria-orientation="horizontal"
          aria-valuemin={minimumHeight}
          aria-valuemax={maximumHeight}
          aria-valuenow={height}
          tabIndex={0}
          title="Drag to resize the chart. Double-click to reset."
          onDoubleClick={() => setHeight(undefined)}
          onPointerDown={startResize}
          onPointerMove={moveResize}
          onPointerUp={stopResize}
          onPointerCancel={stopResize}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setHeight(clampHeight(height + 40));
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setHeight(clampHeight(height - 40));
            } else if (event.key === 'Home') {
              event.preventDefault();
              setHeight(minimumHeight);
            } else if (event.key === 'End') {
              event.preventDefault();
              setHeight(maximumHeight);
            }
          }}
          className="grid h-5 touch-none cursor-row-resize place-items-center text-muted-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <GripHorizontal className="h-4 w-4" aria-hidden="true" />
        </div>
      )}
    </>
  );
}

export function ResultsDashboard() {
  const queryClient = useQueryClient();
  const sourceDocumentLinkHandled = useRef(false);
  const [linkedSourceDocumentId, setLinkedSourceDocumentId] = useState('');
  const [filters, setFilters] = useState<SearchFilters>(emptyFilters);
  const [showImport, setShowImport] = useState(false);
  const [showFilters, setShowFilters] = useState(true);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [fileInputKey, setFileInputKey] = useState(0);
  const [status, setStatus] = useState('');
  const [metric, setMetric] = useState<'carbon' | 'oxygen'>('carbon');
  const [chartLibrary, setChartLibrary] = useState<ChartLibrary>('plotly');
  const [plotLayoutMode, setPlotLayoutMode] =
    useState<PlotLayoutMode>('overlay');
  const [seriesSettings, setSeriesSettings] = useState<
    Record<string, SeriesSetting>
  >({});
  const [corrected, setCorrected] = useState(true);
  const [showLine, setShowLine] = useState(true);
  const [showSymbols, setShowSymbols] = useState(true);
  const [showPrecision, setShowPrecision] = useState(true);
  const [symbolSize, setSymbolSize] = useState(3);
  const [expanded, setExpanded] = useState(false);
  const [legendOpen, setLegendOpen] = useState(true);
  const [chartHeight, setChartHeight] = useState<number>();
  const maximizeButton = useRef<HTMLButtonElement>(null);

  const [tablePage, setTablePage] = useState(0);
  useEffect(() => {
    setTablePage(0);
  }, [filters]);
  const resultsQuery = useInfiniteQuery({
    queryKey: ['result-register', filters],
    initialPageParam: null as Cursor | null,
    queryFn: ({ pageParam, signal }) =>
      fetchResults(filters, pageParam, signal),
    getNextPageParam: (last) =>
      last.nextId ? { after: last.nextId, revision: last.revision } : undefined,
    retry: false,
  });
  const optionsQuery = useQuery({
    queryKey: ['result-register-options'],
    queryFn: fetchResultOptions,
    retry: false,
    staleTime: 60_000,
  });

  const uploadMutation = useMutation({
    mutationFn: uploadResultFile,
    onSuccess: async (payload) => {
      setStatus(payload.message);
      setUploadFile(null);
      setFileInputKey((value) => value + 1);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['result-register'] }),
        queryClient.invalidateQueries({
          queryKey: ['result-register-options'],
        }),
        queryClient.invalidateQueries({ queryKey: ['client-manager'] }),
        queryClient.invalidateQueries({
          queryKey: ['operations-summary'],
        }),
      ]);
    },
    onError: (error: Error) => setStatus(error.message),
  });

  const syncMutation = useMutation({
    mutationFn: syncResultsFolder,
    onSuccess: async (payload) => {
      const issueCount =
        (payload.errors?.length ?? 0) + (payload.warnings?.length ?? 0);
      setStatus(
        `${payload.totalFiles} files checked, ${payload.importedFiles} imported, ${payload.skippedFiles} unchanged${issueCount ? `, ${issueCount} notices` : ''}.`
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['result-register'] }),
        queryClient.invalidateQueries({
          queryKey: ['result-register-options'],
        }),
        queryClient.invalidateQueries({ queryKey: ['client-manager'] }),
        queryClient.invalidateQueries({ queryKey: ['operations-summary'] }),
      ]);
    },
    onError: (error: Error) => setStatus(error.message),
  });

  const data = resultsQuery.data?.pages[0];
  // Every first page contains the full workbook catalogue. Keep the labels
  // available while a new filter combination is loading.
  const [catalogue, setCatalogue] = useState<ResultFile[]>([]);
  useEffect(() => {
    if (data) setCatalogue(data.resultFiles);
  }, [data]);
  const resultFiles = data?.resultFiles ?? catalogue;
  const measurements = useMemo(
    () => resultsQuery.data?.pages.flatMap((page) => page.measurements) ?? [],
    [resultsQuery.data]
  );
  const pageSize = 250;
  const pageIndex = Math.min(
    tablePage,
    Math.max(0, Math.ceil(measurements.length / pageSize) - 1)
  );
  const firstRow = pageIndex * pageSize;
  const lastRow = Math.min(firstRow + pageSize, measurements.length);
  async function showNextPage() {
    if (lastRow === measurements.length) {
      const next = await resultsQuery.fetchNextPage();
      if (next.isError) return;
    }
    setTablePage(pageIndex + 1);
  }
  const optionRows = useMemo(
    () => optionsQuery.data?.rows ?? [],
    [optionsQuery.data?.rows]
  );

  const fileById = useMemo(
    () => new Map(resultFiles.map((file) => [file.id, file])),
    [resultFiles]
  );

  useEffect(() => {
    setLinkedSourceDocumentId(
      new URLSearchParams(window.location.search)
        .get('sourceDocumentId')
        ?.trim() ?? ''
    );
  }, []);

  useEffect(() => {
    if (
      sourceDocumentLinkHandled.current ||
      !linkedSourceDocumentId ||
      resultsQuery.isLoading
    ) {
      return;
    }

    sourceDocumentLinkHandled.current = true;
    const linkedFile = resultFiles.find(
      (file) => file.source_document_id === linkedSourceDocumentId
    );

    if (!linkedFile) {
      setStatus(
        'This result document has not been imported for visualization yet. Process the Results folder or upload it here.'
      );
      return;
    }

    setFilters({
      ...emptyFilters,
      clientId: [linkedFile.client_id],
      resultFileId: [linkedFile.id],
    });
    setStatus(
      `Visualizing ${linkedFile.source_document?.file_name ?? linkedFile.analysis_series}.`
    );
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, [linkedSourceDocumentId, resultFiles, resultsQuery.isLoading]);
  const clientById = useMemo(() => {
    const clients = new Map<string, string>();
    resultFiles.forEach((file) => {
      if (file.client) clients.set(file.client.id, file.client.name);
    });
    optionRows.forEach((row) => {
      if (row.client) clients.set(row.client.id, row.client.name);
    });
    return clients;
  }, [optionRows, resultFiles]);

  const clientOptions = useMemo(
    () =>
      countOptions(
        optionRows.filter((row) => rowMatchesFilters(row, filters, 'clientId')),
        (row) => row.client_id,
        (value) => clientById.get(value) ?? value
      ),
    [clientById, filters, optionRows]
  );
  const fileOptions = useMemo(
    () =>
      countOptions(
        optionRows.filter((row) =>
          rowMatchesFilters(row, filters, 'resultFileId')
        ),
        (row) => row.result_file_id,
        (value) =>
          fileById.get(value)?.source_document?.file_name ??
          fileById.get(value)?.analysis_series ??
          value
      ),
    [fileById, filters, optionRows]
  );
  const speciesOptions = useMemo(
    () =>
      countOptions(
        optionRows.filter((row) => rowMatchesFilters(row, filters, 'species')),
        (row) => row.species
      ),
    [filters, optionRows]
  );
  const identifier1Options = useMemo(
    () =>
      countOptions(
        optionRows.filter((row) =>
          rowMatchesFilters(row, filters, 'identifier1')
        ),
        (row) => row.identifier_1
      ),
    [filters, optionRows]
  );
  const identifier2Options = useMemo(
    () =>
      countOptions(
        optionRows.filter((row) =>
          rowMatchesFilters(row, filters, 'identifier2')
        ),
        (row) => row.identifier_2
      ),
    [filters, optionRows]
  );

  const matchingFileIds = useMemo(
    () =>
      new Set(
        optionRows
          .filter((row) => rowMatchesFilters(row, filters))
          .map((row) => row.result_file_id)
      ),
    [filters, optionRows]
  );
  const filteredResultFiles = useMemo(() => {
    const scientificFilterActive =
      filters.species.length > 0 ||
      filters.identifier1.length > 0 ||
      filters.identifier2.length > 0;
    return resultFiles.filter(
      (file) =>
        (!filters.clientId.length ||
          filters.clientId.includes(file.client_id)) &&
        (!filters.resultFileId.length ||
          filters.resultFileId.includes(file.id)) &&
        (!scientificFilterActive ||
          optionRows.length === 0 ||
          matchingFileIds.has(file.id))
    );
  }, [filters, matchingFileIds, optionRows.length, resultFiles]);

  const hasChartSelection = useMemo(
    () => Object.values(filters).some((value) => value.length > 0),
    [filters]
  );

  const chartGroups = useMemo(() => {
    const sorted = [...measurements].sort((first, second) => {
      const orderDifference =
        (first.identifier_2_order ?? Number.POSITIVE_INFINITY) -
        (second.identifier_2_order ?? Number.POSITIVE_INFINITY);
      if (orderDifference !== 0) return orderDifference;
      return first.identifier_2.localeCompare(second.identifier_2, undefined, {
        numeric: true,
      });
    });
    const sequenceIndexByKind = new Map<
      IdentifierAxisKind,
      Map<string, number>
    >();
    identifierAxisOrder.forEach((kind) => {
      const values = Array.from(
        new Set(
          sorted
            .filter(
              (measurement) =>
                classifyIdentifier2(measurement.identifier_2) === kind
            )
            .map((measurement) => measurement.identifier_2)
        )
      );
      sequenceIndexByKind.set(
        kind,
        new Map(values.map((identifier, index) => [identifier, index + 1]))
      );
    });
    const groups = new Map<string, ChartPoint[]>();
    sorted.forEach((measurement) => {
      const rawValue =
        metric === 'carbon' ? measurement.d13c_value : measurement.d18o_value;
      const correctedValue =
        metric === 'carbon'
          ? measurement.corrected_d13c
          : measurement.corrected_d18o;
      const uncertainty =
        metric === 'carbon'
          ? measurement.d13c_uncertainty
          : measurement.d18o_uncertainty;
      const value = corrected ? (correctedValue ?? rawValue) : rawValue;
      if (value === null) return;
      const species = measurement.species || 'Unspecified species';
      const identifier1 =
        measurement.identifier_1.trim() || 'Unspecified Identifier 1';
      const identifierAxisKind = classifyIdentifier2(measurement.identifier_2);
      const numericPosition =
        identifierAxisKind === 'numeric'
          ? numericIdentifier2Position(measurement.identifier_2)
          : null;
      const sequenceVariant =
        identifierAxisKind === 'numeric'
          ? numericIdentifier2Variant(measurement.identifier_2)
          : '';
      const series = `${species} · ${identifier1} · ${identifierAxisLabels[identifierAxisKind]}${
        sequenceVariant ? ` · ${sequenceVariant}` : ''
      }`;
      const points = groups.get(series) ?? [];
      points.push({
        x:
          numericPosition ??
          sequenceIndexByKind
            .get(identifierAxisKind)
            ?.get(measurement.identifier_2) ??
          points.length + 1,
        y: Number(value),
        uncertainty:
          uncertainty === null ? null : Math.abs(Number(uncertainty)),
        identifier1,
        identifier2: measurement.identifier_2,
        species,
        identifierAxisKind,
      });
      groups.set(series, points);
    });
    return Array.from(groups.entries());
  }, [corrected, measurements, metric]);

  const chartPoints = useMemo(
    () => chartGroups.flatMap(([, points]) => points),
    [chartGroups]
  );

  useEffect(() => {
    setSeriesSettings((current) => {
      const next: Record<string, SeriesSetting> = {};
      chartGroups.forEach(([series]) => {
        next[series] = current[series] ?? {
          visible: true,
          axis: 'primary',
        };
      });
      return next;
    });
  }, [chartGroups]);

  const precisionPoint = useMemo(() => {
    if (!chartPoints.length) return null;
    const standardPattern =
      /\b(?:standard|std|nbs|iaea|carrara|calibration|reference)\b/i;
    const standardMeasurements = measurements.filter((measurement) =>
      [
        measurement.identifier_1,
        measurement.identifier_2,
        measurement.species,
        measurement.method,
        measurement.observation,
      ].some((value) => standardPattern.test(value ?? ''))
    );
    const candidates = (
      standardMeasurements.length ? standardMeasurements : measurements
    )
      .map((measurement) =>
        metric === 'carbon'
          ? measurement.d13c_uncertainty
          : measurement.d18o_uncertainty
      )
      .filter(
        (value): value is number =>
          value !== null && Number.isFinite(value) && value >= 0
      )
      .sort((first, second) => first - second);
    if (!candidates.length) return null;
    const middle = Math.floor(candidates.length / 2);
    const precision =
      candidates.length % 2
        ? candidates[middle]
        : (candidates[middle - 1] + candidates[middle]) / 2;
    const identifierAxisKind = chartPoints[0].identifierAxisKind;
    const xValues = chartPoints
      .filter((point) => point.identifierAxisKind === identifierAxisKind)
      .map((point) => point.x);
    const yValues = chartPoints.map((point) => point.y);
    const yMin = Math.min(...yValues);
    const yMax = Math.max(...yValues);
    return {
      x: Math.min(...xValues),
      y: yMin + Math.max((yMax - yMin) * 0.12, precision * 1.5),
      uncertainty: precision,
      identifier1: 'Standard precision',
      identifier2: 'Reference',
      species: `Standard precision +/- ${formatNumber(precision)} per mil`,
      identifierAxisKind,
      isPrecision: true,
    } satisfies ChartPoint;
  }, [chartPoints, measurements, metric]);

  const xAxisLabels = useMemo(() => {
    const labels = new Map<IdentifierAxisKind, Map<number, string>>();
    identifierAxisOrder.forEach((kind) => labels.set(kind, new Map()));
    chartGroups.forEach(([, points]) => {
      points.forEach((point) => {
        const axisLabels = labels.get(point.identifierAxisKind);
        const currentLabel = axisLabels?.get(point.x);
        const currentLength =
          currentLabel?.replace(/\s+/g, '').length ?? Infinity;
        const candidateLength = point.identifier2.replace(/\s+/g, '').length;
        if (!currentLabel || candidateLength < currentLength) {
          axisLabels?.set(point.x, point.identifier2);
        }
      });
    });
    return labels;
  }, [chartGroups]);

  function clearSearch() {
    setFilters({
      identifier1: [],
      identifier2: [],
      species: [],
      clientId: [],
      resultFileId: [],
    });
  }

  function updateSeriesSetting(series: string, setting: SeriesSetting) {
    setSeriesSettings((current) => ({ ...current, [series]: setting }));
  }

  function exploreFile(file: ResultFile) {
    const nextFilters = {
      ...emptyFilters,
      resultFileId: [file.id],
      clientId: [file.client_id],
    };
    setFilters(nextFilters);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  const correctedToggle = (
    <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
      <input
        type="checkbox"
        checked={corrected}
        onChange={(event) => setCorrected(event.target.checked)}
        className="h-3.5 w-3.5 accent-primary"
        aria-label="Use corrected values"
      />
      <span className="hidden sm:inline">Use corrected values</span>
      <span className="sm:hidden">Corrected</span>
    </label>
  );

  const visibleSeries = chartGroups.filter(
    ([series]) => seriesSettings[series]?.visible ?? true
  ).length;
  const plotProps = {
    groups: chartGroups,
    settings: seriesSettings,
    layoutMode: plotLayoutMode,
    precisionPoint,
    metric,
    showLine,
    showSymbols,
    showPrecision,
    symbolSize,
    xAxisLabels,
  };

  const plot = (
    <>
      <div className="flex flex-wrap items-center gap-x-1 gap-y-1 border-b px-1.5 py-1.5 sm:gap-x-2 sm:px-panel">
        <div className="flex items-center gap-0.5">
          <h2 className="sr-only text-sm font-semibold sm:not-sr-only">
            Plot builder
          </h2>
          <InlineHelp label="About Plot builder">
            Series with the same Identifier 2 axis combine automatically. Choose
            Stacked to split them into aligned charts.
          </InlineHelp>
        </div>
        <div
          className="inline-flex rounded-md border bg-background p-0.5"
          aria-label="Plot layout"
        >
          <Button
            type="button"
            size="sm"
            variant={plotLayoutMode === 'overlay' ? 'secondary' : 'ghost'}
            className="h-7 px-2 text-[11px]"
            onClick={() => setPlotLayoutMode('overlay')}
            aria-pressed={plotLayoutMode === 'overlay'}
          >
            <Axis3D className="mr-1.5 hidden h-3.5 w-3.5 sm:block" />
            Combined
          </Button>
          <Button
            type="button"
            size="sm"
            variant={plotLayoutMode === 'stacked' ? 'secondary' : 'ghost'}
            className="h-7 px-2 text-[11px]"
            onClick={() => setPlotLayoutMode('stacked')}
            aria-pressed={plotLayoutMode === 'stacked'}
          >
            <Rows3 className="mr-1.5 hidden h-3.5 w-3.5 sm:block" />
            Stacked
          </Button>
        </div>
        <div className="flex rounded-md border bg-muted/30 p-0.5">
          <Button
            size="sm"
            variant={metric === 'carbon' ? 'secondary' : 'ghost'}
            className="h-7 px-2 text-[11px]"
            onClick={() => setMetric('carbon')}
            aria-pressed={metric === 'carbon'}
          >
            δ13C
          </Button>
          <Button
            size="sm"
            variant={metric === 'oxygen' ? 'secondary' : 'ghost'}
            className="h-7 px-2 text-[11px]"
            onClick={() => setMetric('oxygen')}
            aria-pressed={metric === 'oxygen'}
          >
            δ18O
          </Button>
        </div>

        {correctedToggle}
        <div className="ml-auto flex items-center gap-1">
          <Popover.Root>
            <Popover.Trigger asChild>
              <Button size="sm" variant="ghost" className="gap-1.5">
                <SlidersHorizontal className="hidden h-3.5 w-3.5 sm:block" />
                Display
              </Button>
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content
                aria-label="Chart display"
                align="end"
                sideOffset={4}
                collisionPadding={8}
                className="z-[80] max-h-[var(--radix-popover-content-available-height)] w-56 overflow-auto rounded-md border bg-popover p-2 text-popover-foreground shadow-md"
              >
                <label className="flex h-8 items-center gap-2 text-xs">
                  Chart library
                  <select
                    value={chartLibrary}
                    onChange={(event) =>
                      setChartLibrary(event.target.value as ChartLibrary)
                    }
                    className={cn(
                      selectClassName,
                      'ml-auto h-7 w-auto min-w-24 py-0 text-[11px]'
                    )}
                  >
                    <option value="plotly">Plotly</option>
                    <option value="recharts">Recharts</option>
                  </select>
                </label>
                <label className="flex h-8 items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={showLine}
                    onChange={(event) => {
                      setShowLine(event.target.checked);
                      if (!event.target.checked && !showSymbols) {
                        setShowSymbols(true);
                      }
                    }}
                    className="h-3.5 w-3.5 accent-blue-600"
                  />
                  Line
                </label>
                <label className="flex h-8 items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={showSymbols}
                    onChange={(event) => {
                      setShowSymbols(event.target.checked);
                      if (!event.target.checked && !showLine) {
                        setShowLine(true);
                      }
                    }}
                    className="h-3.5 w-3.5 accent-blue-600"
                  />
                  Symbols
                </label>
                <label className="flex h-8 items-center gap-2 text-xs">
                  Symbol size
                  <select
                    disabled={!showSymbols}
                    value={symbolSize}
                    onChange={(event) =>
                      setSymbolSize(Number(event.target.value))
                    }
                    className={cn(
                      selectClassName,
                      'ml-auto h-7 w-16 py-0 text-[11px]'
                    )}
                  >
                    {[3, 4, 5, 6, 8, 10].map((size) => (
                      <option key={size} value={size}>
                        {size}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex h-8 items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={showPrecision}
                    onChange={(event) => setShowPrecision(event.target.checked)}
                    className="h-3.5 w-3.5 accent-blue-600"
                  />
                  Standard precision
                </label>
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
          <Popover.Root>
            <Popover.Trigger asChild>
              <Button
                size="sm"
                variant="ghost"
                disabled={!chartGroups.length}
                className="gap-1.5"
              >
                <Settings2 className="hidden h-3.5 w-3.5 sm:block" />
                Series
                <span className="font-normal tabular-nums text-muted-foreground">
                  {visibleSeries}/{chartGroups.length}
                </span>
              </Button>
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content
                aria-label="Plot series"
                align="end"
                sideOffset={4}
                collisionPadding={8}
                className="z-[80] max-h-[var(--radix-popover-content-available-height)] w-[min(52rem,calc(100vw-16px))] overflow-auto rounded-md border bg-popover text-popover-foreground shadow-md"
              >
                <SeriesConfigurationTable
                  groups={chartGroups}
                  settings={seriesSettings}
                  onChange={updateSeriesSetting}
                />
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
          <Button
            ref={expanded ? undefined : maximizeButton}
            size="icon"
            variant="ghost"
            aria-haspopup={expanded ? undefined : 'dialog'}
            aria-label={expanded ? 'Restore chart' : 'Maximize chart'}
            title={expanded ? 'Restore chart' : 'Maximize chart'}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? (
              <Minimize2 className="h-4 w-4" />
            ) : (
              <Maximize2 className="h-4 w-4" />
            )}
          </Button>
        </div>
      </div>
      {chartGroups.length > 0 && (
        <ChartLegend
          open={legendOpen}
          onToggle={() => setLegendOpen(!legendOpen)}
          groups={chartGroups}
          settings={seriesSettings}
          onChange={updateSeriesSetting}
          chartLibrary={chartLibrary}
          showLine={showLine}
          showSymbols={showSymbols}
          precisionPoint={showPrecision ? precisionPoint : null}
        />
      )}
      {visibleSeries ? (
        <ResizableChartViewport
          expanded={expanded}
          manualHeight={chartHeight}
          setHeight={setChartHeight}
        >
          {(height, width, dark) =>
            chartLibrary === 'plotly' ? (
              <PlotlySequenceChart
                {...plotProps}
                height={height}
                width={width}
                dark={dark}
              />
            ) : (
              <RechartsSequenceChart
                {...plotProps}
                height={height}
                width={width}
              />
            )
          }
        </ResizableChartViewport>
      ) : (
        <EmptyState
          title={
            resultsQuery.isPending
              ? 'Loading measurements'
              : chartGroups.length
                ? 'All series hidden'
                : 'No plottable measurements'
          }
          description={
            chartGroups.length
              ? 'Show a series using the legend or Series menu.'
              : 'Check the active filters and isotope.'
          }
        />
      )}
    </>
  );

  return (
    <div className="space-y-workspace">
      <PageHeader
        title="Results"
        actions={
          <>
            <Button
              variant="outline"
              onClick={() => syncMutation.mutate()}
              disabled={syncMutation.isPending}
            >
              <RefreshCw
                className={`mr-1.5 h-4 w-4 ${syncMutation.isPending ? 'animate-spin' : ''}`}
              />
              {process.env.NEXT_PUBLIC_HOSTED === '1'
                ? 'Process saved workbooks'
                : 'Process Results folder'}
            </Button>
            <Button
              aria-expanded={showImport}
              onClick={() => setShowImport((open) => !open)}
            >
              <Upload className="mr-1.5 h-3.5 w-3.5" />
              Import workbook
            </Button>
          </>
        }
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          <Button
            size="sm"
            variant="ghost"
            className="gap-1 px-1.5"
            aria-expanded={showFilters}
            aria-label={showFilters ? 'Collapse filters' : 'Expand filters'}
            onClick={() => setShowFilters(!showFilters)}
          >
            Filters
            {hasChartSelection && (
              <span className="text-primary">
                {Object.values(filters).flat().length}
              </span>
            )}
            <ChevronDown
              className={cn('h-3.5 w-3.5', showFilters && 'rotate-180')}
            />
          </Button>
          <InlineHelp label="About Filters">
            Search and select multiple values to filter measurements and plot a
            chart. Counts show available options. Changing a filter resets
            subsequent filters.
          </InlineHelp>
          <span
            className="ml-1 text-xs tabular-nums text-muted-foreground"
            title={`${data?.summary.files ?? 0} files · ${data?.summary.clients ?? 0} clients · ${data?.summary.species ?? 0} species`}
          >
            {resultsQuery.isPending
              ? 'Loading…'
              : `${measurements.length.toLocaleString()} / ${(data?.measurementCount ?? 0).toLocaleString()} loaded`}
          </span>
          {resultsQuery.hasNextPage && (
            <Button
              size="sm"
              variant="outline"
              title="Add the next measurements to the chart and table"
              disabled={resultsQuery.isFetching}
              onClick={() => void resultsQuery.fetchNextPage()}
            >
              {resultsQuery.isFetchingNextPage ? 'Loading…' : 'Load more'}
            </Button>
          )}
        </div>
      </PageHeader>

      <Toolbar className={showImport ? undefined : 'hidden'}>
        <div className="grid items-center gap-1.5 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
          <Input
            key={fileInputKey}
            type="file"
            accept=".xlsx,.xls"
            onChange={(event) => setUploadFile(event.target.files?.[0] ?? null)}
            className="bg-background"
            aria-label="Choose a result workbook"
          />
          <Button
            onClick={() => uploadFile && uploadMutation.mutate(uploadFile)}
            disabled={!uploadFile || uploadMutation.isPending}
          >
            <Upload className="mr-1.5 h-4 w-4" />
            {uploadMutation.isPending
              ? 'Parsing workbook…'
              : 'Upload and import'}
          </Button>
          <InlineHelp label="About workbook imports">
            The file name identifies the client. Imports can create a new client
            and keep the original workbook as a result document.
          </InlineHelp>
        </div>
      </Toolbar>
      {status && (
        <div role="status" className="text-xs">
          {status}
        </div>
      )}

      {data?.warnings?.map((warning) => (
        <p
          key={warning}
          className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100"
        >
          {warning}
        </p>
      ))}

      {resultsQuery.isError || optionsQuery.isError ? (
        <EmptyState
          error
          title="The result register could not be loaded"
          action={
            <Button
              variant="outline"
              onClick={() =>
                void Promise.all([
                  resultsQuery.refetch(),
                  optionsQuery.refetch(),
                ])
              }
            >
              Refresh results
            </Button>
          }
          description={
            (resultsQuery.error as Error | null)?.message ??
            (optionsQuery.error as Error | null)?.message ??
            'The result search data is unavailable.'
          }
        />
      ) : (
        <div className="grid grid-cols-1 gap-workspace">
          {showFilters && (
            <div className="grid grid-cols-2 items-center gap-1.5 sm:grid-cols-3 lg:grid-cols-[1.3fr_1.6fr_1fr_1.15fr_1.15fr_auto]">
              <ResultFilter
                label="Client"
                options={clientOptions}
                value={filters.clientId}
                onChange={(value) =>
                  setFilters({
                    ...emptyFilters,
                    clientId: value,
                  })
                }
                loading={optionsQuery.isLoading}
              />
              <ResultFilter
                label="Result file"
                workbook
                options={fileOptions}
                value={filters.resultFileId}
                onChange={(value) =>
                  setFilters((current) => ({
                    ...current,
                    resultFileId: value,
                    species: [],
                    identifier1: [],
                    identifier2: [],
                  }))
                }
                loading={optionsQuery.isLoading}
              />
              <ResultFilter
                label="Species"
                options={speciesOptions}
                value={filters.species}
                onChange={(value) =>
                  setFilters((current) => ({
                    ...current,
                    species: value,
                    identifier1: [],
                    identifier2: [],
                  }))
                }
                loading={optionsQuery.isLoading}
              />
              <ResultFilter
                label="Identifier 1"
                options={identifier1Options}
                value={filters.identifier1}
                onChange={(value) =>
                  setFilters((current) => ({
                    ...current,
                    identifier1: value,
                    identifier2: [],
                  }))
                }
                loading={optionsQuery.isLoading}
              />
              <ResultFilter
                label="Identifier 2"
                options={identifier2Options}
                value={filters.identifier2}
                onChange={(value) =>
                  setFilters((current) => ({
                    ...current,
                    identifier2: value,
                  }))
                }
                loading={optionsQuery.isLoading}
              />

              <Button
                type="button"
                variant="ghost"
                disabled={!hasChartSelection}
                onClick={clearSearch}
                className="gap-1.5"
              >
                <FilterX className="h-3.5 w-3.5" />
                Clear filters
              </Button>
            </div>
          )}

          {hasChartSelection && (
            <Dialog.Root open={expanded} onOpenChange={setExpanded}>
              <section className="min-w-0 overflow-hidden rounded-lg border bg-card">
                {!expanded && plot}
              </section>
              <Dialog.Portal>
                <Dialog.Overlay className="fixed inset-0 z-[69] bg-card" />
                <Dialog.Content
                  aria-describedby={undefined}
                  onCloseAutoFocus={(event) => {
                    event.preventDefault();
                    maximizeButton.current?.focus({ preventScroll: true });
                  }}
                  className="fixed inset-0 z-[70] flex min-w-0 flex-col overflow-auto bg-card"
                >
                  <Dialog.Title className="sr-only">
                    Maximized results chart
                  </Dialog.Title>
                  {expanded && plot}
                </Dialog.Content>
              </Dialog.Portal>
            </Dialog.Root>
          )}

          <SectionPanel
            id="workbooks"
            title={`Result files (${filteredResultFiles.length})`}
            description={`${filteredResultFiles.length} of ${resultFiles.length} parsed workbooks match the active search.`}
            bodyClassName="p-0"
          >
            {filteredResultFiles.length ? (
              <Table
                containerClassName="max-h-[min(36dvh,22rem)] max-w-full"
                className="min-w-[820px]"
              >
                <TableHeader>
                  <TableRow>
                    <TableHead>File</TableHead>
                    <TableHead className="text-right">Size</TableHead>
                    <TableHead>Client</TableHead>
                    <TableHead>Analysis series</TableHead>
                    <TableHead>Date</TableHead>
                    <TableHead className="text-right">Records</TableHead>
                    <TableHead className="text-right">IDs</TableHead>
                    <TableHead className="text-right">Species</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="sticky right-0 z-20 border-l bg-slate-50 shadow-[-8px_0_12px_-12px_rgba(15,23,42,0.5)] dark:bg-slate-900">
                      Actions
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredResultFiles.map((file) => (
                    <TableRow key={file.id} className="group">
                      <TableCell>
                        <div className="flex items-center gap-1.5">
                          <FileSpreadsheet className="h-4 w-4 shrink-0 text-success" />
                          <span className="max-w-[clamp(9rem,23vw,34rem)] font-medium">
                            <WorkbookName
                              name={
                                file.source_document?.file_name ??
                                file.analysis_series
                              }
                            />
                          </span>
                        </div>
                      </TableCell>
                      <TableCell className="text-right">
                        {formatFileSize(
                          file.source_document?.file_size_bytes ?? 0
                        )}
                      </TableCell>
                      <TableCell>
                        {file.client?.name ?? 'Unknown client'}
                      </TableCell>
                      <TableCell>{file.analysis_series}</TableCell>
                      <TableCell className="font-mono tabular-nums">
                        {file.result_date ?? '—'}
                      </TableCell>
                      <TableCell className="text-right font-mono tabular-nums">
                        {file.row_count.toLocaleString()}
                      </TableCell>
                      <TableCell className="text-right">
                        {file.identifier_1_count}
                      </TableCell>
                      <TableCell className="text-right">
                        {file.species_count}
                      </TableCell>
                      <TableCell>
                        <StatusPill
                          tone={
                            file.status === 'parsed'
                              ? 'success'
                              : file.status === 'warning'
                                ? 'warning'
                                : 'danger'
                          }
                        >
                          {file.status}
                        </StatusPill>
                      </TableCell>
                      <TableCell className="sticky right-0 z-10 border-l bg-card shadow-[-8px_0_12px_-12px_rgba(15,23,42,0.5)] group-hover:bg-muted">
                        <div className="flex gap-1.5">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => exploreFile(file)}
                          >
                            Explore
                          </Button>
                          {file.source_document ? (
                            <Button size="sm" variant="ghost" asChild>
                              <a
                                href={`/api/client-manager/documents/${file.source_document.id}`}
                                target="_blank"
                                rel="noreferrer"
                              >
                                <Download className="mr-1 h-3.5 w-3.5" />
                                File
                              </a>
                            </Button>
                          ) : null}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            ) : (
              <EmptyState
                title={
                  resultFiles.length
                    ? 'No result files match'
                    : 'No result files yet'
                }
                description={
                  resultFiles.length
                    ? 'Clear or change the dependent search filters.'
                    : 'Process the Results folder or upload an Excel workbook.'
                }
              />
            )}
          </SectionPanel>

          <SectionPanel
            id="measurements"
            title="Measurement results"
            actions={
              measurements.length ? (
                <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
                  {!hasChartSelection && correctedToggle}
                  <span>
                    {firstRow + 1}–{lastRow} of {data?.measurementCount}
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!pageIndex || resultsQuery.isFetching}
                    onClick={() => setTablePage(pageIndex - 1)}
                  >
                    Previous
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={
                      resultsQuery.isFetching ||
                      lastRow >= (data?.measurementCount ?? 0)
                    }
                    onClick={() => void showNextPage()}
                  >
                    Next
                  </Button>
                </div>
              ) : undefined
            }
            bodyClassName="p-0"
          >
            {measurements.length ? (
              <ResizableTableViewport>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Identifier 1</TableHead>
                      <TableHead>Identifier 2</TableHead>
                      <TableHead>Species</TableHead>
                      <TableHead className="text-right">δ13C</TableHead>
                      <TableHead className="text-right">δ18O</TableHead>
                      <TableHead>Source</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {measurements
                      .slice(firstRow, lastRow)
                      .map((measurement) => {
                        const file = fileById.get(measurement.result_file_id);
                        return (
                          <TableRow key={measurement.id}>
                            <TableCell className="font-medium">
                              {measurement.identifier_1}
                            </TableCell>
                            <TableCell className="font-mono tabular-nums">
                              {measurement.identifier_2}
                            </TableCell>
                            <TableCell>{measurement.species ?? '—'}</TableCell>
                            <TableCell className="text-right font-mono tabular-nums">
                              {formatNumber(
                                corrected
                                  ? (measurement.corrected_d13c ??
                                      measurement.d13c_value)
                                  : measurement.d13c_value
                              )}
                            </TableCell>
                            <TableCell className="text-right font-mono tabular-nums">
                              {formatNumber(
                                corrected
                                  ? (measurement.corrected_d18o ??
                                      measurement.d18o_value)
                                  : measurement.d18o_value
                              )}
                            </TableCell>
                            <TableCell>
                              {file?.source_document ? (
                                <a
                                  href={`/api/client-manager/documents/${file.source_document.id}`}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex max-w-[min(38vw,38rem)] min-w-48 items-center gap-1 text-xs font-medium text-primary hover:underline"
                                  title={file.source_document.file_name}
                                >
                                  <WorkbookName
                                    name={file.source_document.file_name}
                                  />
                                  <Download className="h-3 w-3 shrink-0" />
                                </a>
                              ) : (
                                <span className="text-xs text-muted-foreground">
                                  Sheet {measurement.source_sheet}, row{' '}
                                  {measurement.source_row}
                                </span>
                              )}
                            </TableCell>
                          </TableRow>
                        );
                      })}
                  </TableBody>
                </Table>
              </ResizableTableViewport>
            ) : (
              <EmptyState
                title={
                  resultsQuery.isPending
                    ? 'Loading measurements'
                    : 'No measurements match'
                }
                description={
                  resultsQuery.isPending
                    ? 'Retrieving results for the selected filters.'
                    : 'Search by Identifier 1, Identifier 2, species, client, or result file.'
                }
              />
            )}
          </SectionPanel>
        </div>
      )}
    </div>
  );
}
