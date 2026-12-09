// The Stockroom widget library (step 19). Every widget is built from these
// pieces, so they share one look, follow the host's theme through the CSS
// variables in shared/styles.css, and take plain data as props. Only the
// widgets themselves call tools; library components never do.
export { Card, ErrorCard, Footer, Loading, Notice } from "./card";
export { BarList, ColumnChart, Segmented, type Bar } from "./chart";
export { formatValue, money, type ValueFormat } from "./format";
export { Field, LineRow } from "./form";
export { Delta, GoalBar, KpiCard, KpiGrid, Sparkline, type Kpi } from "./kpi";
export { ProgressTrack, StatusPill, Tiles } from "./report";
export { DataTable, type Column } from "./table";
