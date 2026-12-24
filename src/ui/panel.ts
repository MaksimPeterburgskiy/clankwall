import { HOUR, MIN, RATES } from '../config.ts';
import type { CommandResult, Engine } from '../engine/worker.ts';
import { fmtDuration, fmtTime } from '../util/time.ts';
import { icon } from './icons.ts';
import { styles } from './styles.ts';
import type { View } from './view.ts';

interface PanelEnv {
  doc: Document;
  confirm: (msg: string) => boolean;
  download: (filename: string, text: string) => void;
  now: () => number;
}

const number = (n: number) => n.toLocaleString('en-US');

function age(ms: number) {
  if (ms < MIN) return 'just now';
  return ms < HOUR ? `${Math.floor(ms / MIN)}m ago` : `${Math.floor(ms / HOUR)}h ago`;
}

function panelStatus(v: View, stopped: boolean) {
  if (stopped) return 'Stopped';
  if (v.blocked) return 'Inactive';
  if (!v.summary) return 'Loading';
  if (v.role === 'confirming') return 'Waiting';
  if (!v.summary.settings.enabled) return 'Paused';
  return v.summary.wait || v.summary.stale ? 'Waiting' : 'Running';
}

// Keep controls and editor nodes stable across worker ticks. External strings are always text.
export function mountPanel(engine: Engine, env: PanelEnv) {
  const { doc } = env;
  function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', ...children: (Node | string)[]) {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    node.append(...children);
    return node;
  }
  const div = (cls: string, ...children: (Node | string)[]) => el('div', cls, ...children);
  const svg = (name: Parameters<typeof icon>[1]) => icon(doc, name);
  const host = div('');
  host.id = 'clankwall-root';
  const shadow = host.attachShadow({ mode: 'closed' });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(styles);
  shadow.adoptedStyleSheets = [sheet];

  const feedback = div('');
  feedback.id = 'feedback';
  feedback.setAttribute('role', 'status');
  let timer = 0;
  function message(text = '') {
    clearTimeout(timer);
    feedback.hidden = !text;
    feedback.textContent = text;
    if (text) timer = window.setTimeout(() => message(), 6000);
  }
  async function run(command: () => Promise<CommandResult>, success = '') {
    message();
    try {
      const result = await command();
      message(result.ok ? success : result.message);
      return result.ok;
    } catch (error) {
      message(error instanceof Error ? error.message : String(error));
      return false;
    }
  }
  const state = el('span', 'state');
  state.setAttribute('role', 'status');
  const compact = el('span', 'state');
  const launcher = el('button', 'fab', svg('shield-check'), 'Clankwall', compact);
  const closeBtn = el('button', 'plain', svg('x'));
  closeBtn.setAttribute('aria-label', 'Close panel');
  const top = div('top', svg('shield-check'), el('span', 'name', 'Clankwall'), state, closeBtn);

  const blocked = el('strong');
  const queued = el('strong');
  const pause = el('button');
  pause.id = 'pause';
  const stats = div('stats', div('stat', blocked, 'Blocked'), div('stat', queued, 'Queued'), pause);
  const done = el('span');
  const bar = div('bar');
  const progress = div('', div('line', 'Catching up', done), bar);
  progress.id = 'progress';
  const pending = div('small');
  const retryText = el('span');
  const retry = el('button', '', 'Retry');
  const failures = div('info line', retryText, retry);
  const startLabel = el('span');
  const start = el('button', 'primary', svg('bolt'), startLabel);
  const actions = div('choice', start);
  const overview = div('block', stats, progress, pending, failures, actions);
  const title = div('');
  title.id = 'confirmTitle';
  const copy = div('');
  copy.id = 'confirmCopy';
  const cancel = el('button', '', 'Cancel');
  const yes = el('button', 'primary');
  const confirmation = div('block', title, copy, div('choice', cancel, yes));
  confirmation.hidden = true;

  const reason = div('');
  const clear = el('button', '', 'Clear stop');
  const issue = div('', reason, clear);
  issue.id = 'issue';
  const sync = el('span', 'small');
  const refresh = el('button', '', svg('refresh'), 'Refresh');
  refresh.id = 'refresh';
  const toggle = el('input');
  toggle.type = 'checkbox';
  toggle.setAttribute('role', 'switch');
  toggle.setAttribute('aria-label', 'Auto-unblock after 72 hours off both lists');
  const zone = div(
    'zone',
    div('line', div('', 'Clankwall + Levels', sync), refresh),
    el('label', 'line toggle', 'Auto-unblock after 72 hours', toggle),
  );

  function section(name: string, ...nodes: HTMLElement[]) {
    const details = el('details', '', el('summary', '', name, svg('chevron-right')), div('extra', ...nodes));
    details.name = 'clankwall-tools';
    return details;
  }

  function editor(key: 'allow' | 'keep', label: string) {
    const field = el('textarea');
    field.rows = 2;
    field.placeholder = 'Numeric X account IDs';
    const save = el('button', '', 'Save');
    let shown: string[] = [];
    let dirty = false;
    field.oninput = () => {
      dirty = true;
      save.disabled = false;
    };
    save.onclick = async () => {
      const text = field.value;
      const command = key === 'allow' ? engine.setAllow : engine.setKeep;
      if ((await run(() => command(text, shown), 'Saved.')) && field.value === text) {
        dirty = false;
        render(engine.view);
      }
    };
    return {
      node: div('', el('label', '', label, field), save),
      reset() {
        dirty = false;
      },
      update(ids: string[], writable: boolean) {
        if (!dirty && shadow.activeElement !== field) {
          shown = [...ids];
          field.value = ids.join('\n');
        }
        field.readOnly = !writable;
        save.disabled = !dirty || !writable;
      },
    };
  }
  const allow = editor('allow', 'Always allow');
  const keep = editor('keep', 'Keep blocked');
  const exceptions = section('Exceptions', allow.node, keep.node);
  const events = div('events');
  const activity = section('Activity', events);
  const backup = el('button', '', 'Export');
  const raw = el('button', '', 'Save raw data');
  const restore = el('button', '', 'Import…');
  const file = el('input');
  file.type = 'file';
  file.hidden = true;
  file.accept = '.json,application/json';
  const reset = el('button', 'danger', 'Reset history…');
  const recovery = section('Backup & recovery', div('row', backup, raw, restore, file, reset));
  const panel = div(
    'window',
    top,
    issue,
    overview,
    confirmation,
    zone,
    div('more', exceptions, activity, recovery),
    feedback,
  );
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Clankwall');
  panel.id = 'clankwall-panel';
  panel.hidden = true;
  launcher.setAttribute('aria-controls', panel.id);
  launcher.setAttribute('aria-expanded', 'false');
  shadow.append(div('anchor', panel, launcher));

  function open() {
    panel.hidden = false;
    launcher.setAttribute('aria-expanded', 'true');
    render(engine.view);
    closeBtn.focus();
  }
  function close() {
    panel.hidden = confirmation.hidden = true;
    launcher.setAttribute('aria-expanded', 'false');
    message();
    launcher.focus();
  }
  launcher.onclick = () => (panel.hidden ? open() : close());
  closeBtn.onclick = close;
  panel.onkeydown = (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      if (confirmation.hidden) close();
      else cancel.click();
    }
  };

  start.onclick = () => {
    const { owner, summary } = engine.view;
    if (!summary) return;
    const initial = summary.setup;
    title.textContent = initial ? 'Start blocking?' : 'Catch up now?';
    copy.textContent = initial
      ? `X account ${owner} will block listed accounts, including people you follow. Blocking can break follows. X may restrict or suspend your account for automation.`
      : `Process ${number(summary.queued)} queued accounts starting ${RATES.catchupSpacingMs / 1000} seconds apart, without the daily cap? Normal pacing resumes afterwards.`;
    yes.textContent = initial ? 'Start blocking' : 'Catch up';
    yes.onclick = () => {
      confirmation.hidden = true;
      render(engine.view);
      void run(() => (initial ? engine.startCatchup() : engine.processAsCatchup())).then(() => closeBtn.focus());
    };
    confirmation.hidden = false;
    overview.hidden = true;
    cancel.focus();
  };
  cancel.onclick = () => {
    confirmation.hidden = true;
    render(engine.view);
    start.focus();
  };
  pause.onclick = () => void run(() => (engine.view.summary?.settings.enabled ? engine.pause() : engine.resume()));
  retry.onclick = () => void run(() => engine.retryFailed(), 'Queued for retry.');
  clear.onclick = () => {
    if (
      env.confirm(
        'Have you resolved the issue on X? Clearing the stop lets enabled work resume. Cooldowns still apply.',
      )
    )
      void run(() => engine.clearStop());
  };
  refresh.onclick = () => void run(() => engine.refreshNow(), 'Refresh requested.');
  toggle.onchange = () => void run(() => engine.setAutoRemoval(toggle.checked)).then(() => render(engine.view));
  function download(damaged: boolean) {
    void run(async () => {
      const result = await (damaged ? engine.rawState() : engine.exportData());
      if (result.ok && result.data)
        env.download(`clankwall-${damaged ? 'raw-' : ''}${engine.view.owner}-${env.now()}.json`, result.data);
      return result;
    });
  }
  backup.onclick = () => download(false);
  raw.onclick = () => download(true);
  restore.onclick = () => file.click();
  file.onchange = () => {
    const selected = file.files?.[0];
    file.value = '';
    if (
      selected &&
      env.confirm('Replace local history with your own backup for this X account? Automation will be paused.')
    ) {
      void replace(async () => engine.importData(await selected.text()));
    }
  };
  reset.onclick = () => {
    if (
      env.confirm(
        'Delete local history and exceptions? Blocks stay on X and Clankwall will lose track of which ones it made. Export a backup first.',
      )
    )
      void replace(() => engine.resetState());
  };
  async function replace(command: () => Promise<CommandResult>) {
    if (await run(command, 'History updated. Automation is paused.')) {
      allow.reset();
      keep.reset();
      confirmation.hidden = true;
      render(engine.view);
    }
  }
  function render(v: View) {
    const s = v.summary;
    const damaged = v.problems.length > 0;
    const unavailable = v.halted || v.blocked;
    const writable = v.role === 'leader' && !unavailable;
    const stopped = v.halted || s?.stop || damaged || v.role === 'conflict' || v.role === 'unavailable';
    const status = panelStatus(v, !!stopped);
    launcher.hidden = v.blocked?.code === 'route';
    if (launcher.hidden) {
      panel.hidden = confirmation.hidden = true;
      launcher.setAttribute('aria-expanded', 'false');
    }
    for (const node of [state, compact]) {
      node.textContent = status;
      node.className = 'state' + (stopped ? ' warn' : status !== 'Running' ? ' still' : '');
    }
    if (panel.hidden) return;
    const error =
      unavailable?.message ||
      (damaged ? 'History could not be read. Save the raw data, then import a backup or reset.' : '') ||
      s?.stop?.message ||
      v.roleMessage ||
      (s?.error
        ? s.stale
          ? 'Waiting for both lists. Retrying automatically.'
          : 'Refresh failed. Retrying automatically.'
        : '') ||
      (status === 'Waiting' && s?.wait ? `Resuming in ${fmtDuration(s.wait)}.` : '');
    issue.hidden = !error;
    reason.textContent = error;
    clear.hidden = !s?.stop || !writable;
    recovery.hidden = !v.owner || !!unavailable || (!damaged && !s);
    raw.hidden = !damaged;
    backup.hidden = !s;
    restore.disabled = reset.disabled = !writable;
    const visible = !!s && !unavailable;
    if (!visible || !writable || stopped || (!s?.setup && !s?.offerCatchup)) confirmation.hidden = true;
    overview.hidden = !visible || !confirmation.hidden;
    zone.hidden = exceptions.hidden = activity.hidden = !visible;
    if (!visible || !s) return;
    blocked.textContent = number(s.blocked);
    queued.textContent = number(s.queued);
    pause.hidden = s.setup;
    pause.disabled = !s.settings.enabled && (!writable || !!s.stop);
    const label = s.settings.enabled ? 'Pause' : 'Resume';
    if (pause.textContent !== label)
      pause.replaceChildren(svg(s.settings.enabled ? 'player-pause' : 'player-play'), label);
    actions.hidden = !writable || !!stopped || !(s.setup || s.offerCatchup);
    start.disabled = s.stale;
    startLabel.textContent = s.setup ? 'Start blocking' : 'Catch up';
    progress.hidden = !s.job;
    if (s.job) {
      done.textContent = `${number(s.job.done)} of ${number(s.job.total)}`;
      bar.style.setProperty('--pct', `${(100 * s.job.done) / s.job.total}%`);
    }
    pending.hidden = !s.removals;
    pending.textContent = `${number(s.removals)} pending unblock${s.removals === 1 ? '' : 's'}`;
    failures.hidden = !s.failed.length;
    const failed = s.failed[0];
    if (failed) {
      const operation = failed.block ? 'block' : 'unblock';
      retryText.textContent =
        s.failed.length === 1 ? `Couldn’t ${operation} ${failed.label}` : `${number(s.failed.length)} failed requests`;
    }
    retry.disabled = !writable || !!stopped;
    sync.textContent =
      s.updated && s.accounts
        ? `${number(s.accounts)} accounts · Updated ${age(v.now - s.updated)}`
        : 'Waiting for both lists';
    refresh.disabled = !writable || v.manualRefresh;
    toggle.checked = s.settings.autoRemoval;
    toggle.disabled = !writable;
    allow.update(s.settings.allow, writable);
    keep.update(s.settings.keep, writable);
    if (activity.open) {
      const rows = s.log.map((e) => div('', e.text, el('span', 'small', fmtTime(e.at))));
      if (s.uncertain.length)
        rows.unshift(div('', `Ownership uncertain. These blocks stay in place. ${s.uncertain.join(', ')}`));
      events.replaceChildren(...rows);
    }
  }
  activity.ontoggle = () => {
    if (activity.open) render(engine.view);
  };
  message();
  engine.onView(render);
  render(engine.view);
  (doc.body ?? doc.documentElement).append(host);
  return { open };
}
