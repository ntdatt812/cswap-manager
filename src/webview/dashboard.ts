import type {
  AccountDetail,
  ActiveOverview,
  AutoSwitchOverview,
  CapacityOverview,
  DashboardModel,
  DashboardRow,
  DetailSection,
  Fact,
  Insight,
  Meter,
  Sparkline,
  TimelineItem,
  TokenTotalsRow,
  TokenView,
  WebviewToHost,
} from '../shared/dashboardProtocol';
import { COUNTDOWN_TICK_MS, countdownText } from '../shared/countdown';
import { filterRows, isTableSortKey, sortRows, type SortDirection, type TableSortKey } from '../shared/dashboardTable';

interface VsCodeApi {
  postMessage(message: WebviewToHost): void;
  getState(): unknown;
  setState(state: unknown): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

interface UiState {
  selectedSlot?: number;
  query: string;
  sortKey: TableSortKey;
  sortDirection: SortDirection;
  /** Keys of folded sections the user opened (kept across the 30-second re-renders). */
  open: string[];
}

const vscode = acquireVsCodeApi();
const COLUMNS: ReadonlyArray<{ key: TableSortKey; label: (model: DashboardModel) => string; className: string }> = [
  { key: 'slot', label: (m) => m.strings.columnSlot, className: 'col-slot' },
  { key: 'name', label: (m) => m.strings.columnName, className: 'col-name' },
  { key: 'plan', label: (m) => m.strings.columnPlan, className: 'col-plan' },
  { key: 'usage', label: (m) => m.strings.columnUsage, className: 'col-usage' },
  { key: 'reset', label: (m) => m.strings.columnReset, className: 'col-reset' },
];

let model: DashboardModel | undefined;
let ui: UiState = restoreUiState(vscode.getState());

function restoreUiState(raw: unknown): UiState {
  const fallback: UiState = { query: '', sortKey: 'slot', sortDirection: 'asc', open: [] };
  if (typeof raw !== 'object' || raw === null) {
    return fallback;
  }
  const value = raw as Record<string, unknown>;
  const open = Array.isArray(value['open']) ? value['open'].filter((key): key is string => typeof key === 'string').slice(0, 20) : [];
  return {
    ...(typeof value['selectedSlot'] === 'number' ? { selectedSlot: value['selectedSlot'] } : {}),
    query: typeof value['query'] === 'string' ? value['query'] : '',
    // Only columns still shown (an old saved "status" sort falls back to slot).
    sortKey: isTableSortKey(value['sortKey']) && COLUMNS.some((column) => column.key === value['sortKey']) ? value['sortKey'] : 'slot',
    sortDirection: value['sortDirection'] === 'desc' ? 'desc' : 'asc',
    open,
  };
}

function saveUiState(): void {
  vscode.setState(ui);
}

type Child = Node | string | undefined | false;

/** DOM helper: text goes through text nodes only, never through HTML parsing. */
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: { className?: string; text?: string; attrs?: Record<string, string> } = {},
  children: Child[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props.className) {
    node.className = props.className;
  }
  for (const [name, value] of Object.entries(props.attrs ?? {})) {
    node.setAttribute(name, value);
  }
  if (props.text !== undefined) {
    node.textContent = props.text;
  }
  for (const child of children) {
    if (child !== undefined && child !== false) {
      node.append(child);
    }
  }
  return node;
}

function button(
  text: string,
  onClick: () => void,
  options: { className?: string; inert?: boolean; focusKey?: string; title?: string } = {},
): HTMLButtonElement {
  const node = el('button', { className: options.className ?? 'button', text, attrs: { type: 'button' } });
  // Does nothing for now but keeps keyboard focus, which a disabled button would drop.
  if (options.inert) {
    node.setAttribute('aria-disabled', 'true');
  }
  if (options.focusKey) {
    node.dataset['focusKey'] = options.focusKey;
  }
  if (options.title) {
    node.title = options.title;
  }
  node.addEventListener('click', () => {
    if (node.getAttribute('aria-disabled') !== 'true') {
      onClick();
    }
  });
  return node;
}

function clampPct(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function bar(
  label: string,
  pct: number | undefined,
  level: string,
  valueText: string,
  options: { readonly className?: string; readonly pace?: { readonly pct: number; readonly text: string } } = {},
): HTMLElement {
  const { className = 'bar', pace } = options;
  const fill = el('span', { className: 'bar-fill' });
  const clamped = clampPct(pct ?? 0);
  fill.style.width = `${clamped}%`;
  const attrs: Record<string, string> = {
    role: 'meter',
    'aria-label': label,
    'aria-valuemin': '0',
    'aria-valuemax': '100',
    'aria-valuetext': pace === undefined ? valueText : `${valueText}; ${pace.text}`,
  };
  if (pct !== undefined) {
    attrs['aria-valuenow'] = String(clamped);
  }
  const node = el('div', { className: `${className} level-${level}`, attrs }, [fill]);
  if (pace !== undefined) {
    // A thin tick where an even pace would be by now; hovering the bar explains it.
    const tick = el('span', { className: 'bar-pace', attrs: { 'aria-hidden': 'true' } });
    tick.style.left = `${clampPct(pace.pct)}%`;
    node.append(tick);
    node.title = pace.text;
  }
  return node;
}

/** A folded section that remembers being opened across re-renders. */
function foldable(key: string, summaryText: string, content: Child[], className = 'fold'): HTMLDetailsElement {
  const summary = el('summary', { text: summaryText });
  // Keeps keyboard focus on the same fold header across the 30-second re-render.
  summary.dataset['focusKey'] = `fold:${key}`;
  const details = el('details', { className }, [summary, ...content]);
  details.open = ui.open.includes(key);
  details.addEventListener('toggle', () => {
    const others = ui.open.filter((candidate) => candidate !== key);
    ui = { ...ui, open: details.open ? [...others, key] : others };
    saveUiState();
  });
  return details;
}

// ---- Static skeleton (built once so the search box keeps focus across updates) ----

const app = document.getElementById('app') ?? document.body;
const title = el('h1', { className: 'title' });
const freshness = el('span', { className: 'pill', attrs: { role: 'status', 'aria-live': 'polite' } });
const actions = el('div', { className: 'actions' });
const message = el('p', { className: 'message', attrs: { role: 'status', 'aria-live': 'polite' } });
const insights = el('section', { className: 'insights' });
const overview = el('section', { className: 'overview' });
const accountsHeading = el('h2', { attrs: { id: 'accounts-heading' } });
const accountCount = el('span', { className: 'count' });
const commonPlan = el('span', { className: 'muted' });
const searchLabel = el('label', { className: 'visually-hidden', attrs: { for: 'search' } });
const search = el('input', { className: 'search', attrs: { id: 'search', type: 'search', autocomplete: 'off', spellcheck: 'false' } });
const matchCount = el('span', { className: 'match-count', attrs: { 'aria-live': 'polite' } });
const table = el('table', { className: 'accounts', attrs: { 'aria-labelledby': 'accounts-heading' } });
const timelineHeading = el('h2', { attrs: { id: 'timeline-heading' } });
const timeline = el('div', { className: 'timeline' });
const tokensPanel = el('section', { className: 'panel tokens-panel', attrs: { 'aria-labelledby': 'tokens-heading', hidden: '' } });
const tokensHeading = el('h2', { attrs: { id: 'tokens-heading', tabindex: '-1', 'data-focus-fallback': 'tokens' } });
const tokensStatus = el('p', { className: 'token-status', attrs: { role: 'status' } });
const detailHeading = el('h2', { className: 'visually-hidden', attrs: { id: 'detail-heading' } });
const detail = el('div', { className: 'detail-body' });

search.value = ui.query;
search.addEventListener('input', () => {
  ui = { ...ui, query: search.value };
  saveUiState();
  renderTable();
});

app.replaceChildren(
  el('header', { className: 'topbar' }, [el('div', { className: 'title-block' }, [title, freshness]), actions]),
  message,
  insights,
  overview,
  el('div', { className: 'layout' }, [
    el('div', { className: 'main-column' }, [
      el('section', { className: 'panel accounts-panel', attrs: { 'aria-labelledby': 'accounts-heading' } }, [
        el('div', { className: 'panel-head' }, [el('div', { className: 'heading-row' }, [accountsHeading, accountCount, commonPlan]), el('div', { className: 'search-row' }, [searchLabel, search, matchCount])]),
        el('div', { className: 'table-scroll' }, [table]),
      ]),
      el('section', { className: 'panel timeline-panel', attrs: { 'aria-labelledby': 'timeline-heading' } }, [timelineHeading, timeline]),
      tokensPanel,
    ]),
    el('section', { className: 'panel detail-panel', attrs: { 'aria-labelledby': 'detail-heading' } }, [detailHeading, detail]),
  ]),
);

/** Re-renders while keeping keyboard focus on the equivalent control (matched by data-focus-key). */
function preservingFocus(update: () => void): void {
  const focusKey = document.activeElement instanceof HTMLElement ? document.activeElement.dataset['focusKey'] : undefined;
  update();
  if (focusKey !== undefined) {
    // A control that is gone hands focus to its panel's heading (`tokens:show` → `data-focus-fallback="tokens"`).
    const group = focusKey.split(':')[0] ?? '';
    (
      app.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(focusKey)}"]`) ?? app.querySelector<HTMLElement>(`[data-focus-fallback="${CSS.escape(group)}"]`)
    )?.focus();
  }
}

function post(messageToHost: WebviewToHost): void {
  vscode.postMessage(messageToHost);
}

// ---- Header, suggestions, overview ----

let countdownTimer: number | undefined;

/** Changes the text only when it differs, so a live region is not announced again on every render. */
function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) {
    node.textContent = text;
  }
}

function tickCountdown(): void {
  if (model?.nextRefreshAt !== undefined) {
    setText(freshness, countdownText(model.nextRefreshAt - Date.now()));
  }
}

/** The one-second timer runs only while a countdown is shown. */
function updateCountdownTimer(counting: boolean): void {
  if (counting) {
    countdownTimer ??= window.setInterval(tickCountdown, COUNTDOWN_TICK_MS);
  } else if (countdownTimer !== undefined) {
    window.clearInterval(countdownTimer);
    countdownTimer = undefined;
  }
}

/**
 * While automatic refresh runs and the data is fine, the header shows only the countdown to the next
 * refresh (`0:42`, ticking every second); its tooltip keeps the data's age. Otherwise the age, or the
 * stale / failed warning, as before. A ticking countdown is not announced to screen readers. The host
 * sends `nextRefreshAt` only while a countdown should show (never with stale data or while busy).
 */
function renderFreshness(current: DashboardModel): void {
  const due = current.nextRefreshAt;
  const counting = due !== undefined;
  setText(freshness, counting ? countdownText(due - Date.now()) : current.busy ? current.strings.busy : current.freshnessText);
  freshness.title = counting ? current.freshnessText : '';
  freshness.setAttribute('aria-live', counting ? 'off' : 'polite');
  freshness.className = `pill tone-${current.busy ? 'neutral' : current.freshnessTone}${current.busy ? ' busy' : ''}${counting ? ' countdown' : ''}`;
  updateCountdownTimer(counting);
}

function renderHeader(current: DashboardModel): void {
  const s = current.strings;
  title.textContent = s.title;
  renderFreshness(current);
  actions.replaceChildren(
    button(s.refresh, () => post({ type: 'refresh' }), { inert: current.busy, focusKey: 'action:refresh', className: 'button' }),
    button(s.settings, () => post({ type: 'openSettings' }), { focusKey: 'action:settings', className: 'button secondary' }),
    button(s.diagnostics, () => post({ type: 'showDiagnostics' }), { focusKey: 'action:diagnostics', className: 'button ghost' }),
  );
  message.textContent = current.message ?? '';
  message.className = `message tone-${current.messageTone ?? 'neutral'}`;
  message.hidden = current.message === undefined;
  accountsHeading.textContent = s.accountsHeading;
  accountCount.textContent = current.rows.length > 0 ? String(current.rows.length) : '';
  commonPlan.textContent = current.commonPlan === undefined ? '' : `· ${current.commonPlan}`;
  searchLabel.textContent = s.searchLabel;
  search.placeholder = s.searchPlaceholder;
  detailHeading.textContent = s.detailHeading;
  timelineHeading.textContent = s.timelineHeading;
  insights.setAttribute('aria-label', s.suggestions);
  overview.setAttribute('aria-label', s.summary);
}

function renderInsights(current: DashboardModel): void {
  const canSwitch = current.canSwitch && !current.busy;
  insights.hidden = current.insights.length === 0;
  insights.replaceChildren(
    ...current.insights.map((insight: Insight) =>
      el('div', { className: `insight tone-${insight.tone}` }, [
        el('div', { className: 'insight-text' }, [el('strong', { text: insight.title }), el('span', { text: insight.text })]),
        insight.switchSlot !== undefined &&
          insight.actionLabel !== undefined &&
          button(insight.actionLabel, () => post({ type: 'switchToAccount', slot: insight.switchSlot ?? 0 }), {
            inert: !canSwitch,
            focusKey: `insight:${insight.id}`,
            className: 'button',
          }),
        insight.id === 'relogin' &&
          insight.actionLabel !== undefined &&
          button(insight.actionLabel, () => post({ type: 'signInAgain' }), { focusKey: `insight:${insight.id}`, className: 'button' }),
      ]),
    ),
  );
}

function meterBlock(meter: Meter, compact = false): HTMLElement {
  return el('div', { className: `meter level-${meter.level}${compact ? ' compact' : ''}` }, [
    el('div', { className: 'meter-head' }, [
      el('span', { className: 'meter-title' }, [
        el('span', { className: 'meter-label', text: meter.label }),
        meter.caption !== undefined && el('span', { className: 'meter-caption', text: meter.caption }),
      ]),
      el('span', { className: 'meter-value', text: meter.pctText }),
    ]),
    bar(meter.label, meter.pct, meter.level, meter.caption ? `${meter.pctText}, ${meter.caption}` : meter.pctText, meter.pace === undefined ? {} : { pace: meter.pace }),
  ]);
}

function activeCard(current: DashboardModel, active: ActiveOverview | undefined): HTMLElement {
  const s = current.strings;
  const canSwitch = current.canSwitch && !current.busy;
  if (active === undefined) {
    return el('div', { className: 'card active-card' }, [el('div', { className: 'card-label', text: s.activeHeading }), el('p', { className: 'muted', text: s.noActive })]);
  }
  // Two columns to save height: the account and its switch buttons on the left, its usage meters
  // stacked on the right (one column, so the first meter sits beside the name).
  return el('div', { className: `card active-card level-${active.level}` }, [
    el('div', { className: 'card-label', text: s.activeHeading }),
    el('div', { className: 'active-body' }, [
      el('div', { className: 'active-side' }, [
        el('div', { className: 'active-name' }, [
          el('span', { className: 'slot-badge filled', text: String(active.slot) }),
          el('div', { className: 'name-stack' }, [
            el('span', { className: 'strong', text: active.name }),
            active.secondary !== undefined && el('span', { className: 'muted ellipsis', text: active.secondary, attrs: { title: active.secondary } }),
          ]),
          active.plan !== undefined && el('span', { className: 'chip', text: active.plan }),
        ]),
        active.flag !== undefined && el('span', { className: `flag tone-${active.flag.tone}`, text: active.flag.text }),
        el('div', { className: 'card-actions' }, [
          button(s.switchBest, () => post({ type: 'switchStrategy', strategy: 'best' }), { inert: !canSwitch, focusKey: 'action:best', className: 'button secondary small' }),
          button(s.switchNext, () => post({ type: 'switchStrategy', strategy: 'next-available' }), { inert: !canSwitch, focusKey: 'action:next', className: 'button ghost small' }),
        ]),
      ]),
      el('div', { className: 'active-meters' }, active.meters.map((meter) => meterBlock(meter, true))),
    ]),
  ]);
}

function capacityItem(current: DashboardModel, capacity: CapacityOverview | undefined): HTMLElement | undefined {
  if (capacity === undefined) {
    return undefined;
  }
  // The bar shows what is left, so its colour follows how little remains.
  const item = el('div', { className: 'strip-item' }, [
    el('span', { className: 'muted', text: current.strings.capacityHeading }),
    el('strong', { className: 'tabular', text: capacity.value }),
    bar(current.strings.capacityHeading, capacity.pct, capacity.level, `${Math.round(capacity.pct)}%`, { className: 'bar inline' }),
  ]);
  item.title = [capacity.caption, capacity.detail].filter((part) => part !== undefined).join(' · ');
  return item;
}

function autoSwitchItem(current: DashboardModel, auto: AutoSwitchOverview | undefined): HTMLElement | undefined {
  if (auto === undefined) {
    return undefined;
  }
  const item = el('div', { className: 'strip-item' }, [
    el('span', { className: 'muted', text: current.strings.autoSwitchHeading }),
    el('strong', { text: auto.value }),
    button(current.strings.configureAutoSwitch, () => post({ type: 'openAutoSwitch' }), { focusKey: 'action:auto', className: 'link-action' }),
  ]);
  if (auto.detail !== undefined) {
    item.title = auto.detail;
  }
  return item;
}

function renderOverview(current: DashboardModel): void {
  overview.hidden = current.state !== 'ready';
  const items = [capacityItem(current, current.capacity), autoSwitchItem(current, current.autoSwitch)].filter((item): item is HTMLElement => item !== undefined);
  overview.replaceChildren(activeCard(current, current.activeOverview), ...(items.length > 0 ? [el('div', { className: 'strip' }, items)] : []));
}

// ---- Accounts table ----

function sortHeader(current: DashboardModel, key: TableSortKey, label: string, className: string): HTMLTableCellElement {
  const activeSort = ui.sortKey === key;
  const indicator = activeSort ? (ui.sortDirection === 'asc' ? ' ↑' : ' ↓') : '';
  const th = el('th', { className, attrs: { scope: 'col', 'aria-sort': activeSort ? (ui.sortDirection === 'asc' ? 'ascending' : 'descending') : 'none' } });
  th.append(
    button(
      `${label}${indicator}`,
      () => {
        const direction: SortDirection = activeSort ? (ui.sortDirection === 'asc' ? 'desc' : 'asc') : key === 'usage' ? 'desc' : 'asc';
        ui = { ...ui, sortKey: key, sortDirection: direction };
        saveUiState();
        preservingFocus(renderTable);
      },
      { className: 'sort-button', focusKey: `sort:${key}` },
    ),
  );
  th.querySelector('button')?.setAttribute('aria-label', current.strings.sortBy.replace('{0}', label));
  return th;
}

function selectRow(slot: number): void {
  ui = { ...ui, selectedSlot: slot };
  saveUiState();
  preservingFocus(() => {
    renderTable();
    renderDetail();
  });
  markTimelineSelection(slot);
}

/** Moves the timeline's selected mark without rebuilding it. */
function markTimelineSelection(slot: number): void {
  for (const row of timeline.querySelectorAll<HTMLButtonElement>('button.timeline-row')) {
    const selected = row.dataset['focusKey'] === `timeline:${slot}`;
    row.classList.toggle('selected', selected);
    row.setAttribute('aria-pressed', String(selected));
  }
}

function usageCell(row: DashboardRow): HTMLTableCellElement {
  return el(
    'td',
    { className: 'col-usage' },
    row.usage.map((cell) =>
      cell.absent !== undefined
        ? el('div', { className: 'usage-line absent', attrs: { title: cell.absent } }, [
            el('span', { className: 'usage-label', text: cell.label }),
            // Where the bar would be: the reason in words, for screen readers (a label on the plain row is not read out).
            el('span', {}, [el('span', { className: 'visually-hidden', text: cell.absent })]),
            el('span', { className: 'usage-pct', text: cell.pctText, attrs: { 'aria-hidden': 'true' } }),
          ])
        : el('div', { className: 'usage-line' }, [
            el('span', { className: 'usage-label', text: cell.label }),
            bar(cell.label, cell.pct, cell.level, cell.pctText),
            el('span', { className: `usage-pct level-${cell.level}`, text: cell.pctText }),
          ]),
    ),
  );
}

function renderTable(): void {
  if (model === undefined) {
    return;
  }
  const current = model;
  const rows = sortRows(filterRows(current.rows, ui.query), ui.sortKey, ui.sortDirection);
  matchCount.textContent = ui.query.trim() ? current.strings.matchCount.replace('{0}', String(rows.length)).replace('{1}', String(current.rows.length)) : '';

  // With one plan for every account the plan column says nothing: it is left out, the heading says it.
  const showPlan = current.commonPlan === undefined;
  const columns = showPlan ? COLUMNS : COLUMNS.filter((column) => column.key !== 'plan');
  const head = el('thead', {}, [el('tr', {}, columns.map((column) => sortHeader(current, column.key, column.label(current), column.className)))]);
  const body = el('tbody');
  if (rows.length === 0) {
    body.append(el('tr', {}, [el('td', { className: 'empty', text: current.rows.length === 0 ? '' : current.strings.noMatches, attrs: { colspan: String(columns.length) } })]));
  }
  for (const row of rows) {
    const selected = row.slot === ui.selectedSlot;
    const nameButton = button(row.name, () => selectRow(row.slot), { className: 'link-button', focusKey: `row:${row.slot}` });
    if (selected) {
      nameButton.setAttribute('aria-current', 'true');
    }
    const tr = el('tr', { className: `${selected ? 'selected' : ''} ${row.active ? 'active' : ''}`.trim() }, [
      el('td', { className: 'col-slot' }, [
        el('span', { className: `slot-badge${row.active ? ' filled' : ''}`, text: String(row.slot), attrs: row.active ? { title: current.strings.activeBadge } : {} }),
      ]),
      el('td', { className: 'col-name' }, [
        el('div', { className: 'name-line' }, [nameButton, row.active && el('span', { className: 'chip active', text: current.strings.activeBadge }), row.flag !== undefined && el('span', { className: `flag tone-${row.flag.tone}`, text: row.flag.text })]),
        row.secondary !== undefined && el('div', { className: 'muted ellipsis', text: row.secondary, attrs: { title: row.secondary } }),
      ]),
      showPlan && el('td', { className: 'col-plan' }, [row.plan === undefined ? el('span', { className: 'muted', text: '—' }) : el('span', { className: 'chip', text: row.plan })]),
      usageCell(row),
      el('td', { className: 'col-reset muted', text: row.resetText ?? '—' }),
    ]);
    tr.addEventListener('click', (event) => {
      if (!(event.target instanceof HTMLButtonElement)) {
        selectRow(row.slot);
      }
    });
    body.append(tr);
  }
  const colgroup = el('colgroup', {}, columns.map((column) => el('col', { className: column.className })));
  table.replaceChildren(colgroup, head, body);
}

// ---- Reset timeline ----

function renderTimeline(current: DashboardModel): void {
  const s = current.strings;
  if (current.timeline.length === 0) {
    timeline.replaceChildren(el('p', { className: 'muted', text: current.state === 'ready' ? s.timelineEmpty : '' }));
    return;
  }
  // The axis is the list's first row so it shares the columns (track, badge, name, quota left) with the accounts.
  const axis = el('li', { attrs: { 'aria-hidden': 'true' } }, [
    el('div', { className: 'timeline-row axis' }, [
      el('span'),
      el('div', { className: 'axis-labels' }, [el('span', { text: s.timelineStart }), el('span', { text: s.timelineEnd })]),
    ]),
  ]);
  // Each row is a button: clicking a dot (or anywhere on its row) opens that account's details.
  const items = current.timeline.map((item: TimelineItem) => {
    const dot = el('span', { className: `timeline-dot level-${item.level}${item.active ? ' active' : ''}` });
    dot.style.left = `${item.position}%`;
    const selected = item.slot === ui.selectedSlot;
    const row = el(
      'button',
      {
        className: `timeline-row${item.active ? ' active' : ''}${selected ? ' selected' : ''}`,
        attrs: { type: 'button', 'aria-pressed': String(selected), 'aria-label': `${item.slot} ${item.name}, ${item.whenText}, ${item.remainingText}` },
      },
      [
        el('span', { className: 'timeline-when', text: item.whenText }),
        el('div', { className: 'timeline-track', attrs: { 'aria-hidden': 'true' } }, [dot]),
        el('span', { className: 'timeline-label' }, [
          el('span', { className: `slot-badge small${item.active ? ' filled' : ''}`, text: String(item.slot) }),
          el('span', { className: 'ellipsis', text: item.name }),
          el('span', { className: `muted level-text level-${item.level}`, text: item.remainingText }),
        ]),
      ],
    );
    row.dataset['focusKey'] = `timeline:${item.slot}`;
    row.addEventListener('click', () => {
      selectRow(item.slot);
      // In the one-column layout the details are below; bring them into view.
      detail.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
    return el('li', {}, [row]);
  });
  timeline.replaceChildren(el('ul', { className: 'timeline-list' }, [axis, ...items]));
}

// ---- Token counts (cswap tokens) ----

/** A table whose first column is text and the others numbers, right-aligned in straight columns. */
function numberTable(
  className: string,
  label: string,
  columns: readonly string[],
  rows: ReadonlyArray<{ readonly cells: readonly string[]; readonly className?: string; readonly lead?: Node }>,
  textColumns = 1,
): HTMLTableElement {
  const head = el('thead', {}, [
    el(
      'tr',
      {},
      columns.map((label, index) => el('th', { className: index < textColumns ? 'text' : 'num', text: label, attrs: { scope: 'col' } })),
    ),
  ]);
  const body = el(
    'tbody',
    {},
    rows.map((row) =>
      el(
        'tr',
        row.className === undefined ? {} : { className: row.className },
        row.cells.map((cell, index) =>
          // A text cell may be cut short with an ellipsis; its title gives the whole text.
          el('td', index < textColumns ? { className: 'text', attrs: { title: cell } } : { className: 'num' }, index === 0 && row.lead !== undefined ? [row.lead, cell] : [cell]),
        ),
      ),
    ),
  );
  return el('table', { className: `tokens ${className}`, attrs: { 'aria-label': label } }, [head, body]);
}

/** The slot badge before a name: `?` for requests no account could be told for, an empty one before the total so the names line up. */
function slotLead(row: TokenTotalsRow, activeText: string): HTMLElement {
  if (row.total === true) {
    return el('span', { className: 'slot-badge small spacer', attrs: { 'aria-hidden': 'true' } });
  }
  const badge = el('span', { className: `slot-badge small${row.active ? ' filled' : ''}`, text: row.slot === undefined ? '?' : String(row.slot), attrs: row.active ? { title: activeText } : {} });
  // The filled badge marks the active account; screen readers get it in words.
  return row.active ? el('span', {}, [badge, el('span', { className: 'visually-hidden', text: `${activeText}, ` })]) : badge;
}

function renderTokens(tokens: TokenView | undefined, activeText: string): void {
  if (tokens === undefined) {
    tokensPanel.hidden = true;
    return;
  }
  tokensPanel.hidden = false;
  const s = tokens.strings;
  const loading = tokens.state === 'loading';
  const periods = el(
    'div',
    { className: 'segmented', attrs: { role: 'group', 'aria-label': s.periodLabel } },
    tokens.periods.map((period) => {
      const chosen = period.hours === tokens.hours && tokens.state !== 'idle';
      const node = button(period.label, () => post({ type: 'loadTokens', hours: period.hours }), {
        className: `button small ${chosen ? 'secondary' : 'ghost'}`,
        inert: loading,
        focusKey: `tokens:period:${period.hours}`,
      });
      node.setAttribute('aria-pressed', String(chosen));
      return node;
    }),
  );
  setText(tokensHeading, s.heading);
  const head = el('div', { className: 'panel-head' }, [
    el('div', { className: 'heading-row' }, [tokensHeading, tokens.readText !== undefined && el('span', { className: 'muted', text: tokens.readText })]),
    el('div', { className: 'token-controls' }, [
      periods,
      tokens.state !== 'idle' &&
        tokens.state !== 'unsupported' &&
        button(s.reload, () => post({ type: 'loadTokens', hours: tokens.hours }), { className: 'button small secondary', inert: loading, focusKey: 'tokens:reload' }),
    ]),
  ]);
  // The status line stays the same element between renders; only its words change.
  const statusText = loading ? s.loading : (tokens.message ?? '');
  setText(tokensStatus, statusText);
  tokensStatus.className = `token-status${tokens.message !== undefined && !loading ? ` message tone-${tokens.state === 'unsupported' ? 'warning' : 'error'}` : ' muted'}`;
  const content: Child[] = [tokensStatus];
  if (tokens.state === 'idle') {
    content.push(el('p', { className: 'muted', text: s.intro }), button(s.show, () => post({ type: 'loadTokens', hours: tokens.hours }), { className: 'button small', focusKey: 'tokens:show' }));
  }
  if (tokens.state === 'unsupported') {
    content.push(button(s.updateCswap, () => post({ type: 'updateCswap' }), { className: 'button small', focusKey: 'tokens:update' }));
  }
  if ((tokens.state === 'ready' || loading) && tokens.readText !== undefined) {
    if (tokens.totals.length === 0) {
      content.push(el('p', { className: 'muted', text: s.empty }));
    } else {
      const totals = numberTable(
        'token-totals',
        s.heading,
        [s.columnAccount, s.columnSent, s.columnReceived, s.columnPrompts, s.columnCalls, s.columnCacheHit],
        tokens.totals.map((row) => ({
          cells: [row.name, row.sent, row.received, row.prompts, row.calls, row.cacheHit],
          ...(row.total ? { className: 'total' } : row.active ? { className: 'active' } : {}),
          lead: slotLead(row, activeText),
        })),
      );
      content.push(el('div', { className: 'table-scroll', attrs: { 'aria-busy': String(loading) } }, [totals]));
      if (tokens.prompts.length > 0) {
        const prompts = numberTable(
          'token-prompts',
          s.promptsHeading,
          [s.columnTime, s.columnAccount, s.columnProject, s.columnModel, s.columnCalls, s.columnSent, s.columnReceived, s.columnPeak],
          tokens.prompts.map((row) => ({ cells: [row.when, row.accounts, row.project, row.models, row.calls, row.sent, row.received, row.peak] })),
          4,
        );
        content.push(foldable('tokens:prompts', `${s.promptsHeading} (${tokens.prompts.length})`, [el('div', { className: 'table-scroll', attrs: { 'aria-busy': String(loading) } }, [prompts])]));
      }
      content.push(...tokens.notes.map((note) => el('p', { className: 'muted token-note', text: note })));
    }
  }
  tokensPanel.replaceChildren(head, ...content.filter((child): child is Node | string => child !== undefined && child !== false));
}

// ---- Detail panel ----

function renderFacts(facts: readonly Fact[]): HTMLElement | undefined {
  if (facts.length === 0) {
    return undefined;
  }
  return el('dl', { className: 'facts' }, facts.flatMap((fact) => [el('dt', { text: fact.label }), el('dd', { text: fact.value })]));
}

function manageList(current: DashboardModel, slot: number, rows: NonNullable<DetailSection['manage']>): HTMLElement {
  return el(
    'div',
    { className: 'manage-list' },
    rows.map((row) =>
      el('div', { className: 'manage-row' }, [
        el('span', { className: 'muted', text: row.label }),
        el('span', { className: 'ellipsis', text: row.value, attrs: { title: row.value } }),
        el(
          'span',
          { className: 'manage-actions' },
          row.actions.map((action) =>
            button(action.label, () => post({ type: 'manageAccount', action: action.id, slot }), {
              className: 'link-action',
              inert: current.busy,
              focusKey: `action:${action.id}:${slot}`,
              title: `${row.label}: ${action.label}`,
            }),
          ),
        ),
      ]),
    ),
  );
}

const SVG_NS = 'http://www.w3.org/2000/svg';
/** Sparkline drawing box: 100 wide (stretched to the panel), as tall as the CSS height in pixels. */
const SPARK_HEIGHT = 36;

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string>): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) {
    node.setAttribute(name, value);
  }
  return node;
}

/** Usage 0–100% → y in the drawing box, with room for the stroke at the top and the baseline below. */
function sparkY(pct: number): string {
  return (SPARK_HEIGHT - 3 - (pct / 100) * (SPARK_HEIGHT - 6)).toFixed(2);
}

/**
 * The recorded readings as one line over the last 7 days (x: time, y: 0–100%) above a thin baseline.
 * The line starts and ends at real readings; nothing is drawn past the last one.
 */
function sparklineBlock(spark: Sparkline): HTMLElement {
  const box = svg('svg', {
    class: 'spark',
    viewBox: `0 0 100 ${SPARK_HEIGHT}`,
    preserveAspectRatio: 'none',
    role: 'img',
    'aria-label': spark.description,
  });
  const title = svg('title', {});
  title.textContent = spark.description;
  const baseline = String(SPARK_HEIGHT - 0.5);
  box.append(title, svg('line', { class: 'spark-base', x1: '0', y1: baseline, x2: '100', y2: baseline }));
  const [only] = spark.points;
  if (spark.points.length === 1 && only !== undefined) {
    const y = sparkY(only.y);
    box.append(svg('line', { class: 'spark-dot', x1: String(only.x), y1: y, x2: String(only.x), y2: y }));
  } else if (spark.points.length > 1) {
    box.append(svg('polyline', { class: 'spark-line', points: spark.points.map((point) => `${point.x},${sparkY(point.y)}`).join(' ') }));
  }
  return el('div', { className: 'spark-block' }, [
    el('div', { className: 'meter-head' }, [
      el('span', { className: 'meter-title' }, [el('span', { className: 'meter-label', text: spark.label }), el('span', { className: 'meter-caption', text: spark.caption })]),
    ]),
    box,
  ]);
}

function sectionContent(current: DashboardModel, slot: number, section: DetailSection): Child[] {
  return [
    section.note !== undefined && el('p', { className: `note tone-${section.noteTone ?? 'neutral'}`, text: section.note }),
    section.meters.length > 0 &&
      el(
        'div',
        { className: 'meters' },
        section.meters.map((meter) => el('div', {}, [meterBlock(meter), renderFacts(meter.facts)])),
      ),
    section.sparklines !== undefined && section.sparklines.length > 0 && el('div', { className: 'meters' }, section.sparklines.map(sparklineBlock)),
    renderFacts(section.facts),
    section.manage !== undefined && section.manage.length > 0 && manageList(current, slot, section.manage),
  ];
}

function renderSection(current: DashboardModel, slot: number, section: DetailSection): HTMLElement {
  const content = sectionContent(current, slot, section);
  if (section.collapsible === true) {
    return foldable(`section:${section.key}`, section.title, content);
  }
  return el('section', { className: 'detail-section' }, [el('h4', { text: section.title }), ...content]);
}

function renderAccountDetail(current: DashboardModel, account: AccountDetail, active: boolean): HTMLElement[] {
  const s = current.strings;
  return [
    el('div', { className: 'detail-header' }, [
      el('div', { className: 'active-name' }, [
        el('span', { className: `slot-badge${active ? ' filled' : ''}`, text: String(account.slot) }),
        el('div', { className: 'name-stack' }, [
          el('h3', { text: account.title }),
          account.subtitle !== undefined && el('span', { className: 'muted', text: account.subtitle }),
        ]),
      ]),
      el('div', { className: 'badges' }, account.badges.map((badge) => el('span', { className: `chip tone-${badge.tone}`, text: badge.text }))),
      account.canSwitch &&
        button(s.switchToAccount, () => post({ type: 'switchToAccount', slot: account.slot }), {
          inert: current.busy,
          focusKey: `switch:${account.slot}`,
          className: 'button wide',
        }),
    ]),
    ...account.sections.map((section) => renderSection(current, account.slot, section)),
  ];
}

function renderDetail(): void {
  if (model === undefined) {
    return;
  }
  const row = model.rows.find((candidate) => candidate.slot === ui.selectedSlot);
  detail.replaceChildren(...(row === undefined ? [el('p', { className: 'muted placeholder', text: model.strings.noSelection })] : renderAccountDetail(model, row.detail, row.active)));
}

function render(): void {
  const current = model;
  if (current === undefined) {
    return;
  }
  if (ui.selectedSlot === undefined || !current.rows.some((row) => row.slot === ui.selectedSlot)) {
    const active = current.rows.find((row) => row.active);
    ui = { ...ui, ...(active === undefined ? { selectedSlot: undefined } : { selectedSlot: active.slot }) };
  }
  preservingFocus(() => {
    renderHeader(current);
    renderInsights(current);
    renderOverview(current);
    renderTable();
    renderTimeline(current);
    renderTokens(current.tokens, current.strings.activeBadge);
    renderDetail();
  });
  app.setAttribute('aria-busy', String(current.busy));
}

window.addEventListener('message', (event: MessageEvent<unknown>) => {
  const data = event.data;
  if (typeof data !== 'object' || data === null) {
    return;
  }
  const incoming = data as { type?: unknown; model?: unknown; slot?: unknown };
  if (incoming.type === 'state' && typeof incoming.model === 'object' && incoming.model !== null && Array.isArray((incoming.model as DashboardModel).rows)) {
    model = incoming.model as DashboardModel;
    render();
  } else if (incoming.type === 'select' && typeof incoming.slot === 'number') {
    selectRow(incoming.slot);
    detail.scrollIntoView({ block: 'nearest' });
  }
});

post({ type: 'ready' });
