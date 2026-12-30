import { render, type ComponentChildren } from 'preact';
import { useState, useEffect, useRef } from 'preact/hooks';
import {
  Activity,
  ArrowRight,
  Bot,
  Boxes,
  CircleDollarSign,
  Database,
  FlaskConical,
  GitBranch,
  LayoutDashboard,
  LogOut,
  Menu,
  Network,
  Play,
  RefreshCw,
  ShieldCheck,
  Wrench,
  X,
  Zap,
  CheckCircle2,
  ArrowUpRight,
  KeyRound,
  History,
  Layers,
  BookOpen,
  Search,
} from 'lucide-preact';
import type { snapshot } from '../http/control.ts';
import type { Plan } from '../runtime/workflows.ts';
import type { Grant } from '../core/types.ts';

type State = Awaited<ReturnType<typeof snapshot>> & { twinTools: string[] };
type Change =
  | { action: 'admission'; key: string; paused: boolean }
  | { action: 'budget'; micros: number | null }
  | { action: 'route'; model: string | null };
const pages = {
  Overview: LayoutDashboard,
  Runs: Activity,
  Costs: CircleDollarSign,
  Evaluations: FlaskConical,
  Workflows: GitBranch,
  Registry: Bot,
  Models: Boxes,
  Ontology: Network,
  Memory: Database,
  Access: ShieldCheck,
  History,
};
type Page = keyof typeof pages;
const groups: [string, Page[]][] = [
  ['Monitor', ['Overview', 'Runs', 'Costs', 'Evaluations']],
  ['Build', ['Workflows', 'Registry', 'Models']],
  ['Govern', ['Ontology', 'Memory', 'Access', 'History']],
];
const title = (s: string) => s.replace(/[-_]/g, ' ').replace(/\b\w/g, (l) => l.toUpperCase());
const time = (v: string) =>
  new Date(v).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
const dollars = (v: number) =>
  '$' + (v / 1e6).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
const msg = (error: unknown) => (error instanceof Error ? error.message : 'Request failed');
async function fetchJson(path: string, token: string, method = 'GET', body?: unknown, extra = {}) {
  const res = await fetch(path, {
    method,
    cache: 'no-store',
    redirect: 'error',
    credentials: 'omit',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok)
    throw new Error(
      res.status === 404
        ? 'Access unavailable. Check credentials and configuration.'
        : data?.error?.message || data?.error || 'Request failed (' + res.status + ')',
    );
  return data;
}
function Brand() {
  return (
    <div class="brand">
      <span>
        <Layers size={23} />
      </span>
      Loka <em>Infra</em>
    </div>
  );
}
function Panel({
  name,
  action,
  children,
}: {
  name: string;
  action?: ComponentChildren;
  children: ComponentChildren;
}) {
  return (
    <section>
      <header>
        <h3>{name}</h3>
        {action}
      </header>
      {children}
    </section>
  );
}
function Tag({ children, warn = false }: { children: ComponentChildren; warn?: boolean }) {
  return <span class={'tag' + (warn ? ' warn' : '')}>{children}</span>;
}
function Table({
  headings,
  rows,
  empty = 'No records yet',
}: {
  headings: string[];
  rows: ComponentChildren[][];
  empty?: string;
}) {
  return rows.length ? (
    <div class="scroll">
      <table>
        <thead>
          <tr>
            {headings.map((h) => (
              <th>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr>
              {r.map((cell) => (
                <td>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  ) : (
    <p class="empty">{empty}</p>
  );
}
function Graph({ plan }: { plan: Plan }) {
  const width = Math.max(440, 185 * plan.layers.length);
  const height = Math.max(196, 80 * Math.max(...plan.layers.map((layer) => layer.length)) + 30);
  const nodes = plan.layers.flatMap((layer, i) =>
    layer.map((n, j) => ({
      ...n,
      x: ((i + 0.5) * width) / plan.layers.length,
      y: height / 2 + (j - (layer.length - 1) / 2) * 80,
    })),
  );
  return (
    <div class="graph">
      <svg
        viewBox={'0 0 ' + width + ' ' + height}
        style={{ minWidth: plan.layers.length > 2 ? width : 0, maxHeight: Math.max(280, height) }}
        role="img"
        aria-label={plan.id + ' dependency graph'}
      >
        {nodes.flatMap((n) =>
          n.dependsOn.map((id) => {
            const parent = nodes.find((p) => p.id === id)!;
            const center = (parent.x + n.x) / 2;
            return (
              <path
                d={`M${parent.x + 74},${parent.y} C${center},${parent.y} ${center},${n.y} ${n.x - 74},${n.y}`}
                stroke="#8caaa3"
                fill="none"
                stroke-width="1.7"
              />
            );
          }),
        )}
        {nodes.map((n) => (
          <g transform={`translate(${n.x - 74}, ${n.y - 28})`} class={n.id === plan.output ? 'final' : ''}>
            <title>{n.id + ' · ' + n.agent + ' · ' + n.tools.join(', ')}</title>
            <rect width="148" height="56" rx="10" />
            <circle cx="15" cy="19" r="4" />
            <text x="26" y="23">
              {title(n.id).slice(0, 16)}
            </text>
            <text x="26" y="41" class="sub">
              {n.agent.slice(0, 17)}
            </text>
            {n.dependsOn.length > 0 && <circle cx="0" cy="28" r="3" />}
            {n.id !== plan.output && <circle cx="148" cy="28" r="3" />}
          </g>
        ))}
      </svg>
    </div>
  );
}

function Owner({ twin, admin, token }: { twin: boolean; admin: boolean; token: string }) {
  const [result, set] = useState<{
    grants: Grant[];
    memories: { id: string; content: string; level: string }[];
    candidates: { id: string; content: string; status: string }[];
  }>();
  const [external, setExternal] = useState<{
    grants: { grant_id: string; client_name: string; scopes: string[] }[];
    reports: { record_id: string; text: string }[];
  }>();
  const form = useRef<HTMLFormElement>(null);
  const [error, fail] = useState('');
  const [busy, wait] = useState(false);
  const current = useRef(0);
  function clear() {
    current.current++;
    set(undefined);
    setExternal(undefined);
    fail('');
  }
  async function load(op?: { kind: 'grant' | 'candidate'; id: string; choice?: string }) {
    if (op && !confirm('Confirm ' + (op.choice || 'revocation') + '?')) return;
    const fields = new FormData(form.current!);
    const owner = String(fields.get('owner')).trim();
    const ws = String(fields.get('workspace'));
    const project = String(fields.get('project'));
    const root = '/v1/workspaces/' + ws;
    const uuid = /^[0-9a-f-]{36}$/i;
    if (!owner || (!twin && (!uuid.test(ws) || !uuid.test(project))))
      return fail('Enter a token and valid workspace and project IDs.');
    clear();
    wait(true);
    const seq = current.current;
    try {
      if (twin) {
        const call = (suffix: string, method = 'GET') =>
          fetchJson('/control/api/twin/' + suffix, token, method, undefined, {
            'X-Twin-Owner': 'Bearer ' + owner,
          });
        if (op) await call('grants/' + encodeURIComponent(op.id), 'DELETE');
        const [g, r] = await Promise.all([call('grants'), call('reports')]);
        if (current.current === seq) setExternal({ grants: g.grants, reports: r.reports });
      } else {
        if (op?.kind === 'candidate')
          await fetchJson(root + '/memory-candidates/' + op.id + '/decide', owner, 'POST', { choice: op.choice });
        if (op?.kind === 'grant') await fetchJson(root + '/grants/' + op.id, owner, 'DELETE');
        const [g, m, c] = await Promise.all(
          ['grants', 'memories?projectId=' + project, 'memory-candidates?projectId=' + project].map((path) =>
            fetchJson(root + '/' + path, owner),
          ),
        );
        if (current.current === seq)
          set({
            grants: g.items.filter((v: Grant) => v.projectId === project),
            memories: m.items,
            candidates: c.items,
          });
      }
    } catch (e) {
      if (current.current === seq) fail(msg(e));
    } finally {
      wait(false);
    }
  }
  const revoke = (id: string) => (
    <button disabled={busy} onClick={() => load({ kind: 'grant', id })}>
      Revoke
    </button>
  );
  return (
    <Panel name={twin ? 'Twin authorizations' : 'Workspace memory'}>
      <form
        ref={form}
        onInput={clear}
        class="body form"
        onSubmit={(e) => {
          e.preventDefault();
          void load();
        }}
      >
        <p>
          Use a separate {twin ? 'personal Twin session' : 'workspace owner JWT'}. Credentials stay in this tab
          until cleared or closed.
        </p>
        <input
          name="owner"
          type="password"
          autoComplete="off"
          placeholder={twin ? 'Twin owner token' : 'Workspace JWT'}
          required
        />
        {!twin && (
          <>
            <input name="workspace" placeholder="Workspace UUID" required />
            <input name="project" placeholder="Project UUID" required />
          </>
        )}
        <div>
          <button class="primary" disabled={busy}>
            Load records
          </button>{' '}
          <button type="reset" onClick={clear}>
            Clear
          </button>
        </div>
        {error && <p role="alert">{error}</p>}
      </form>
      {external && (
        <>
          <Table
            headings={['Application', 'Scopes', '']}
            rows={external.grants.map((g) => [g.client_name, g.scopes.join(', '), admin && revoke(g.grant_id)])}
          />
          <Table headings={['Recent World reports']} rows={external.reports.map((r) => [r.text])} />
        </>
      )}
      {result && (
        <>
          <Table
            headings={['From', 'To', 'Scope', '']}
            rows={result.grants.map((g) => [
              g.fromApp,
              g.toApp,
              g.purposes.join(', '),
              g.revokedAt ? 'Revoked' : admin && revoke(g.id),
            ])}
          />
          <Table
            headings={['Level', 'Visible memories · first page']}
            rows={result.memories.map((m) => [m.level, m.content])}
          />
          <Table
            headings={['Candidate', 'Decision']}
            rows={result.candidates.map((c) => [
              c.content,
              c.status === 'pending' && admin
                ? ['accept', 'reject'].map((choice) => (
                    <button disabled={busy} onClick={() => load({ kind: 'candidate', id: c.id, choice })}>
                      {title(choice)}
                    </button>
                  ))
                : c.status,
            ])}
          />
        </>
      )}
    </Panel>
  );
}

function Console({ token, initial, logout }: { token: string; initial: State; logout: () => void }) {
  const [s, set] = useState(initial);
  const [page, go] = useState<Page>('Overview');
  const [menu, open] = useState(false);
  const [busy, wait] = useState(false);
  const [error, fail] = useState('');
  const [query, search] = useState('');
  const [days, range] = useState(7);
  const [selected, choose] = useState(0);
  const [preview, show] = useState<Plan[]>([]);
  const [selectedRun, inspect] = useState('');
  const d = s.deployment,
    settings = s.settings;
  const plan = s.workflows[selected]!;
  const now = Date.parse(s.now);
  const dates = Array.from({ length: days }, (_, i) =>
    new Date(now - (days - 1 - i) * 86400000).toISOString().slice(0, 10),
  );
  const costs = s.costs.rows.filter((row) => dates.includes(row.day));
  const today = s.costs.rows.filter((row) => row.day === dates.at(-1));
  const sum = (key: string, rows = today) => rows.reduce((acc, r) => acc + Number(r[key]), 0);
  const used = sum('spent_micros') + sum('held_micros');
  const limit = s.costs.dailyLimitMicros;
  const activeModel = settings.model && d.models.includes(settings.model) ? settings.model : d.models[0];
  function nav(p: Page) {
    go(p);
    open(false);
    fail('');
    search('');
    inspect('');
    window.scrollTo(0, 0);
  }
  async function run(action?: string, body?: unknown) {
    wait(true);
    fail('');
    try {
      if (action) {
        const data = await fetchJson('/control/api/' + action, token, 'POST', body);
        if (action === 'validate') {
          show(data.plans);
          return;
        }
      }
      set(await fetchJson('/control/api/state', token));
    } catch (e) {
      fail(msg(e));
    } finally {
      wait(false);
    }
  }
  function save(change: Change) {
    if (confirm('Apply this policy across the deployment?'))
      void run('policy', { revision: settings.revision, change });
  }
  function toggle(key: string) {
    const paused = settings.paused.includes(key);
    return (
      <div class="line">
        <Tag warn={paused}>{paused ? 'Paused' : 'Enabled'}</Tag>
        {s.admin && (
          <button disabled={busy} onClick={() => save({ action: 'admission', key, paused: !paused })}>
            {paused ? 'Resume' : 'Pause'}
          </button>
        )}
      </div>
    );
  }
  const link = (p: Page) => (
    <button class="text" onClick={() => nav(p)}>
      View all <ArrowRight size={14} />
    </button>
  );
  const period = (
    <select aria-label="Range" value={days} onChange={(e) => range(Number(e.currentTarget.value))}>
      {[7, 14, 30].map((n) => (
        <option value={n}>Last {n} days</option>
      ))}
    </select>
  );
  const stats = s.stats;
  const cards = (entries: [typeof Activity, string, ComponentChildren, string][]) => (
    <div class="cards">
      {entries.map(([Icon, label, value, note]) => (
        <section class="metric">
          <div class="line">
            <span class="icon">
              <Icon size={17} />
            </span>
            {label}
          </div>
          <strong>{value}</strong>
          <small>{note}</small>
        </section>
      ))}
    </div>
  );
  const runs = s.runs.filter((r) =>
    [r.id, r.app, r.workflow_id, r.status].join(' ').toLowerCase().includes(query.toLowerCase()),
  );
  const detail = s.runs.find((r) => r.id === selectedRun);
  const runPanel = (
    <Panel
      name="Recent runs"
      action={
        page === 'Overview' ? (
          link('Runs')
        ) : (
          <label class="line">
            <Search size={16} />
            <input
              placeholder="Filter last 50 runs"
              value={query}
              onInput={(e) => search(e.currentTarget.value)}
            />
          </label>
        )
      }
    >
      <Table
        headings={['Run ID', 'Workflow', 'Product', 'Status', 'Started · UTC']}
        empty="No matching workflow runs"
        rows={runs.slice(0, page === 'Overview' ? 5 : 50).map((r) => [
          <button
            class="text"
            onClick={() => {
              nav('Runs');
              inspect(r.id);
            }}
          >
            {r.id.slice(0, 8)} <ArrowUpRight size={14} />
          </button>,
          title(r.workflow_id) + ' · v' + r.workflow_version,
          r.app,
          <Tag warn={r.status !== 'succeeded'}>{title(r.status)}</Tag>,
          time(r.created_at),
        ])}
      />
    </Panel>
  );
  const graph = (
    <Panel
      name="Workflow map"
      action={
        <select aria-label="Workflow" value={selected} onChange={(e) => choose(Number(e.currentTarget.value))}>
          {s.workflows.map((p, i) => (
            <option value={i}>{title(p.id)}</option>
          ))}
        </select>
      }
    >
      <Graph plan={plan} />
      <footer>
        <small>
          v{plan.version} · {plan.steps.length} steps · {plan.layers.length} layers
        </small>
        {page === 'Overview' ? (
          <button class="text" onClick={() => nav('Workflows')}>
            Inspect DAG <ArrowRight size={14} />
          </button>
        ) : (
          toggle('workflow:' + plan.id)
        )}
      </footer>
    </Panel>
  );
  const blocked = settings.paused.filter(
    (k) =>
      k === 'workflow:' + plan.id ||
      plan.steps.some((n) => k === 'agent:' + n.agent || n.tools.some((t) => k === 'tool:' + t)),
  );
  const health = (
    <Panel name="Deployment">
      <div class="body">
        {(
          [
            ['Task runner', d.runner],
            ['Model gateway', d.provider],
            ['Memory index', d.index],
            ['Twin bridge', d.twin ? 'Configured' : 'Off'],
            ['Memory review', d.review && d.twin ? 'Enabled' : 'Off'],
            ['Trace export', d.traces ? 'Configured' : 'Off'],
          ] as const
        ).map(([k, v]) => (
          <div class="kv">
            <span>{k}</span>
            <b>{v}</b>
          </div>
        ))}
      </div>
    </Panel>
  );
  function chart(cost: boolean) {
    const data = dates.map((day) => ({
      day,
      value: cost
        ? sum(
            'spent_micros',
            costs.filter((c) => c.day === day),
          ) / 1e6
        : (s.volume.find((r) => r.day === day)?.started ?? 0),
    }));
    const max = Math.max(...data.map((row) => row.value), 0.000001);
    return (
      <Panel name={cost ? 'Reported spend · USD' : 'Workflow submissions'} action={period}>
        <div class="chart">
          {data.map((row, i) => (
            <div title={row.day + ' · ' + row.value} class="bar">
              {days === 7 && <small>{row.value}</small>}
              <i style={{ height: (row.value / max) * 110 + 'px' }} />
              <small>{i % Math.ceil(days / 7) === 0 ? row.day.slice(5) : ' '}</small>
            </div>
          ))}
        </div>
      </Panel>
    );
  }
  const evaluation = s.evaluation?.detail;
  return (
    <div class={'layout' + (menu ? ' open' : '')}>
      {menu && <button class="backdrop" aria-label="Close menu" onClick={() => open(false)} />}
      <aside>
        <Brand />
        <small class="plane">CONTROL PLANE</small>
        <nav>
          {groups.map(([group, items]) => (
            <div>
              <small>{group}</small>
              {items.map((p) => {
                const Icon = pages[p];
                return (
                  <button class={p === page ? 'active' : ''} onClick={() => nav(p)}>
                    <Icon size={17} />
                    {p}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
        <button class="exit" onClick={logout}>
          <LogOut size={17} />
          Sign out
        </button>
      </aside>
      <main>
        <div class="top">
          <div class="line">
            <button class="mobile" aria-label="Navigation" onClick={() => open(!menu)}>
              {menu ? <X /> : <Menu />}
            </button>
            <span class="crumb">Control plane　/　</span>
            <b>{page}</b>
          </div>
          <div class="line">
            <Tag>{s.admin ? 'Administrator' : 'Viewer'}</Tag>
            <button disabled={busy} onClick={() => run()}>
              <RefreshCw size={15} />
              {busy ? 'Loading' : 'Refresh'}
            </button>
          </div>
        </div>
        <article>
          <div class="intro">
            <h1>{page === 'Overview' ? 'System overview' : page}</h1>
            <small>Snapshot · {time(s.now)} UTC</small>
          </div>
          {error && <p role="alert">{error}</p>}
          {page === 'Overview' && (
            <>
              {cards([
                [Play, 'Active runs', stats.runsActive, stats.jobsPending + ' jobs pending'],
                [CheckCircle2, 'Completed', stats.runsSucceeded24h, stats.runsFailed24h + ' failed · last 24h'],
                [Database, 'Live memories', s.counts.memories, s.counts.candidates + ' awaiting review'],
                [
                  CircleDollarSign,
                  'Spend today',
                  dollars(sum('spent_micros')),
                  sum('unpriced') + ' unpriced calls · UTC',
                ],
              ])}
              <div class="split">
                {graph}
                {health}
              </div>
              {runPanel}
            </>
          )}
          {page === 'Runs' && (
            <>
              {cards([
                [Play, 'Pending', stats.jobsPending, 'Queued jobs'],
                [Activity, 'Leased', stats.jobsRunning, 'Worker jobs'],
                [History, 'Oldest wait', stats.oldestJobWaitSeconds + 's', 'Ready queue'],
                [ShieldCheck, 'Dead jobs', stats.jobsDead, 'Outbox'],
              ])}
              {chart(false)}
              {detail && (
                <Panel name="Run trace" action={<button onClick={() => inspect('')}>Close</button>}>
                  <div class="body">
                    <code>{detail.id}</code>
                    <p>Use this ID as loka.trace_id in the trace collector.</p>
                  </div>
                  <Table
                    headings={['Step', 'Finished · UTC']}
                    rows={detail.steps.map((v: { step: string; finished: string }) => [v.step, time(v.finished)])}
                  />
                </Panel>
              )}
              {runPanel}
            </>
          )}
          {page === 'Workflows' && (
            <>
              {graph}
              {!!blocked.length && <p role="alert">New submissions blocked by {blocked.join(', ')}</p>}
              <Panel name="Step configuration">
                <Table
                  headings={['Step', 'Agent', 'Inputs', 'Tools']}
                  rows={plan.layers
                    .flat()
                    .map((n) => [n.id, n.agent, n.dependsOn.join(', ') || 'Start', n.tools.join(', ') || 'None'])}
                />
              </Panel>
              {s.admin && (
                <Panel name="Validate a workflow bundle">
                  <form
                    class="body form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      show([]);
                      try {
                        void run('validate', JSON.parse(String(new FormData(e.currentTarget).get('bundle'))));
                      } catch {
                        fail('Enter valid JSON.');
                      }
                    }}
                  >
                    <p>
                      Compile a proposed WORKFLOW_FILE with the built-in definitions. This preview does not deploy
                      changes.
                    </p>
                    <textarea
                      name="bundle"
                      rows={6}
                      required
                      onInput={() => show([])}
                      defaultValue={JSON.stringify(
                        {
                          workflows: [
                            { id: 'sample', version: 1, output: 'end', steps: [{ id: 'end', agent: 'editor' }] },
                          ],
                        },
                        null,
                        2,
                      )}
                    />
                    <button disabled={busy}>Validate bundle</button>
                    {!!preview.length && <Tag>Valid · {preview.length} workflows including defaults</Tag>}
                    {preview
                      .filter((p) => !s.workflows.some((old) => old.digest === p.digest))
                      .map((p) => (
                        <div>
                          <h3>{p.id}</h3>
                          <Graph plan={p} />
                        </div>
                      ))}
                  </form>
                </Panel>
              )}
            </>
          )}
          {page === 'Registry' && (
            <>
              <p>Admission controls apply to new document runs. Existing work continues.</p>
              <Panel name="Agents">
                <Table
                  headings={['Agent', 'Role', 'Allowed tools', 'Admission']}
                  rows={s.agents.map((a) => [
                    <b>{a.id}</b>,
                    a.role,
                    a.tools.join(', ') || 'None',
                    toggle('agent:' + a.id),
                  ])}
                />
              </Panel>
              <Panel name="Document tools">
                <Table
                  headings={['Tool', 'Registered agents', 'Admission']}
                  rows={s.tools.map((t) => [
                    <span class="line">
                      <Wrench size={16} />
                      {t}
                    </span>,
                    s.agents
                      .filter((a) => a.tools.includes(t))
                      .map((a) => a.id)
                      .join(', '),
                    toggle('tool:' + t),
                  ])}
                />
              </Panel>
              <Panel name="Isolated Twin tools">
                <div class="body">
                  <p>
                    {d.twin
                      ? 'Owner grants, delegated context and simulation reports use separate credentials. Document agents have no access.'
                      : 'Twin bridge disabled.'}
                  </p>
                  {d.twin && (
                    <>
                      <div class="pills">
                        {s.twinTools.map((t) => (
                          <code>{t}</code>
                        ))}
                      </div>
                      <button onClick={() => nav('Access')}>Manage owner access</button>
                    </>
                  )}
                </div>
              </Panel>
            </>
          )}
          {page === 'Models' && (
            <div class="split">
              <Panel name="Chat routing">
                <div class="body form">
                  <p>
                    Active alias · <b>{activeModel || 'Local stub'}</b>
                  </p>
                  <p>Embedding model · {d.embedding || 'Not configured'}</p>
                  {d.models.length > 0 && (
                    <select
                      aria-label="Chat alias"
                      disabled={busy || !s.admin}
                      value={settings.model || ''}
                      onChange={(e) => {
                        const model = e.currentTarget.value;
                        e.currentTarget.value = settings.model || '';
                        save({ action: 'route', model: model || null });
                      }}
                    >
                      <option value="">Deployment default · {d.models[0]}</option>
                      {d.models.slice(1).map((m) => (
                        <option value={m}>{m}</option>
                      ))}
                    </select>
                  )}
                  <p>
                    Configure provider credentials, embedding dimensions and approved aliases on every API and
                    worker. Restart to load deployment changes.
                  </p>
                  <button onClick={() => nav('Costs')}>
                    View budget <ArrowRight size={16} />
                  </button>
                </div>
              </Panel>
              {health}
            </div>
          )}
          {page === 'Costs' && (
            <>
              {cards([
                [CircleDollarSign, 'Spent', dollars(sum('spent_micros')), 'Today · UTC'],
                [Activity, 'Reserved', dollars(sum('held_micros')), sum('unpriced') + ' unpriced calls'],
                [Zap, 'Tokens', sum('tokens').toLocaleString(), sum('missing_tokens') + ' missing counts'],
                [ShieldCheck, 'Blocked', sum('blocked'), 'Today · UTC'],
              ])}
              <div class="split">
                {chart(true)}
                <Panel name="Daily budget">
                  <div class="body form">
                    <h2>{limit === null ? 'Accounting only' : dollars(limit)}</h2>
                    {limit !== null && (
                      <>
                        <progress max={limit || 1} value={used} />
                        <small>
                          {dollars(used)} used or held · {dollars(d.reserve!)} per call reserved
                        </small>
                      </>
                    )}
                    {s.admin && d.budget !== null ? (
                      <form
                        class="form"
                        key={settings.revision}
                        onSubmit={(e) => {
                          e.preventDefault();
                          save({
                            action: 'budget',
                            micros: Math.round(Number(new FormData(e.currentTarget).get('usd')) * 1e6),
                          });
                        }}
                      >
                        <label>
                          Daily USD limit · max {dollars(d.budget)}
                          <input
                            name="usd"
                            type="number"
                            step="0.000001"
                            min={0}
                            max={d.budget / 1e6}
                            defaultValue={limit! / 1e6}
                            required
                          />
                        </label>
                        <div class="line">
                          <button class="primary" disabled={busy}>
                            Apply
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => save({ action: 'budget', micros: null })}
                          >
                            Reset
                          </button>
                        </div>
                      </form>
                    ) : (
                      <p>
                        {limit === null
                          ? 'Set a LiteLLM budget and reservation at deployment to enable limits.'
                          : 'An administrator can lower the deployment limit.'}
                      </p>
                    )}
                  </div>
                </Panel>
              </div>
              <Panel name="Usage by route">
                <Table
                  headings={['UTC date', 'App', 'Model', 'Route', 'Calls', 'Failed', 'Tokens', 'Unpriced', 'USD']}
                  rows={costs.map((c) => [
                    c.day,
                    c.app,
                    c.model,
                    c.operation,
                    c.started,
                    c.failed,
                    c.tokens,
                    c.unpriced,
                    dollars(Number(c.spent_micros)),
                  ])}
                />
              </Panel>
            </>
          )}
          {page === 'Evaluations' && (
            <>
              <Panel
                name="Retrieval benchmark"
                action={
                  s.admin && (
                    <button class="primary" disabled={busy} onClick={() => run('evaluate')}>
                      <Play size={15} />
                      Run offline
                    </button>
                  )
                }
              >
                <div class="body">
                  <p>
                    Run synthetic queries through BM25. The regression gate checks every query against its
                    baseline. The quality target requires 95% recall and 90% MRR.
                  </p>
                  {evaluation && (
                    <div class="line">
                      <Tag warn={!evaluation.passed}>{evaluation.passed ? 'Baseline passed' : 'Regression'}</Tag>
                      <Tag warn={!evaluation.retrievalTargetMet}>
                        {evaluation.retrievalTargetMet ? 'Target met' : 'Below target'}
                      </Tag>
                    </div>
                  )}
                </div>
              </Panel>
              {evaluation &&
                cards([
                  [BookOpen, 'Queries', evaluation.retrievalCases, 'Dataset v' + evaluation.version],
                  [Database, 'Recall @ 2', (evaluation.recallAt2 * 100).toFixed(2) + '%', 'Target ≥ 95%'],
                  [Activity, 'MRR @ 2', (evaluation.mrrAt2 * 100).toFixed(2) + '%', 'Target ≥ 90%'],
                  [FlaskConical, 'Regressions', evaluation.regressions.length, 'Compared with baseline'],
                ])}
              <Panel name="Evaluation history">
                <Table
                  headings={['UTC', 'Version', 'Recall', 'MRR', 'Agent exact match', 'Gate']}
                  rows={s.history
                    .filter((r) => r.action === 'evaluation')
                    .map((r) => [
                      time(r.created_at),
                      r.detail.version,
                      r.detail.recallAt2.toFixed(4),
                      r.detail.mrrAt2.toFixed(4),
                      r.detail.reviewExact === null ? 'Offline' : (r.detail.reviewExact * 100).toFixed(1) + '%',
                      r.detail.passed ? 'Pass' : 'Fail',
                    ])}
                />
              </Panel>
              <p>Run paid agent evaluations with npm run eval:live on the same database to include their scores.</p>
            </>
          )}
          {page === 'Ontology' && (
            <>
              <Panel name={'Entity schema · v' + s.ontology.version}>
                <Table
                  headings={['Entity', 'Records', 'Fields · * required']}
                  rows={Object.entries(s.ontology.entities).map(([name, fields]) => [
                    <b>{title(name)}</b>,
                    s.counts.entities?.[name] || 0,
                    fields.map((f) => f.name + (f.required ? '*' : '') + ' (' + f.type + ')').join(', '),
                  ])}
                />
              </Panel>
              <Panel name={'Relations · ' + s.counts.relations + ' records'}>
                <Table
                  headings={['Type', 'Source', 'Target', 'Cardinality']}
                  rows={Object.entries(s.ontology.relations).map(([name, r]) => [
                    name,
                    r.sources.join(', '),
                    r.targets.join(', '),
                    r.cardinality,
                  ])}
                />
              </Panel>
            </>
          )}
          {page === 'Memory' && (
            <>
              <p>
                {s.counts.memories} live records · {s.counts.candidates} pending candidates · {d.index} index
              </p>
              <Owner key="workspace" twin={false} admin={s.admin} token={token} />
            </>
          )}
          {page === 'Access' && (
            <>
              <Panel name="Product access">
                <Table
                  headings={['Workspace app', 'Checks · 24h', 'Denied · 24h', 'New document runs']}
                  rows={s.apps.map((a) => {
                    const counts = s.access.find((x) => x.app === a);
                    return [a, counts?.checks ?? 0, counts?.denied ?? 0, toggle('app:' + a)];
                  })}
                />
                <footer>
                  <small>
                    {s.counts.grants} active workspace grants. LokaWorld uses delegated Twin OAuth separately.
                  </small>
                  <button class="text" onClick={() => nav('Memory')}>
                    Workspace grants <ArrowRight size={14} />
                  </button>
                </footer>
              </Panel>
              {d.twin ? (
                <Owner key="twin" twin admin={s.admin} token={token} />
              ) : (
                <p>Twin bridge is disabled in this deployment.</p>
              )}
            </>
          )}
          {page === 'History' && (
            <Panel name={'Policy revision ' + settings.revision}>
              <Table
                headings={['UTC', 'Action', 'Details']}
                rows={s.history.map((h) => [
                  time(h.created_at),
                  title(h.action),
                  <code>{JSON.stringify(h.detail)}</code>,
                ])}
              />
            </Panel>
          )}
        </article>
      </main>
    </div>
  );
}

function App() {
  const [session, login] = useState<{ token: string; initial: State }>();
  const [error, fail] = useState('');
  const [loading, wait] = useState(false);
  useEffect(() => {
    if (!session) return;
    const timer = setTimeout(() => login(undefined), 30 * 60 * 1000);
    return () => clearTimeout(timer);
  }, [session]);
  if (session) return <Console {...session} logout={() => login(undefined)} />;
  return (
    <div class="login">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          const token = String(new FormData(e.currentTarget).get('token')).trim();
          wait(true);
          fail('');
          try {
            login({ token, initial: await fetchJson('/control/api/state', token) });
          } catch (error) {
            fail(msg(error));
          } finally {
            wait(false);
          }
        }}
      >
        <Brand />
        <h1>Control plane</h1>
        <p>Sign in to your Loka deployment with an operations or administrator token.</p>
        <label>
          Access token
          <input type="password" name="token" autoComplete="off" required placeholder="Enter your token" />
        </label>
        {error && <p role="alert">{error}</p>}
        <button class="primary" disabled={loading}>
          <KeyRound size={16} />
          {loading ? 'Connecting…' : 'Sign in'}
        </button>
        <small>Session expires after 30 minutes.</small>
      </form>
    </div>
  );
}
render(<App />, document.getElementById('root')!);
