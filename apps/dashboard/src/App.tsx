import { useState, useEffect, useRef } from 'react';

interface ParentInfo {
  parentId: string;
  studentId: string;
  channel: 'SMS' | 'APP';
  appClosed?: boolean;
}

interface ParentTimelineEvent {
  timestamp: number;
  channel: 'APP' | 'SMS';
  podId: string;
  delayMs: number;
  status: 'DELIVERED' | 'REJECTED_DUPLICATE';
  alertId?: string;
  isDuplicate: boolean;
}

interface SimulationReport {
  runId: string;
  system: 'legacy' | 'pilot';
  seed: number | string;
  totalParents: number;
  parentsWithZero: number;
  parentsWithOne: number;
  parentsWithTwoOrMore: number;
  totalAppRawMessages: number;
  totalAppDisplayedMessages: number;
  totalSmsDelivered: number;
  totalSmsRejected: number;
  totalMessagesDelivered: number;
  p95DelayMs: number;
  maxDelayMs: number;
  messagesPerPod: Record<string, number>;
}

interface ComparisonData {
  latestLegacy: SimulationReport | null;
  latestPilot: SimulationReport | null;
}

interface ParentTimelineResponse {
  parent: ParentInfo;
  system: string;
  runId: string | null;
  counts: { appRaw: number; appDisplayed: number; sms: number; total: number };
  timeline: ParentTimelineEvent[];
}

export function App() {
  const [activeSystem, setActiveSystem] = useState<'legacy' | 'pilot'>('legacy');
  const [isRunning, setIsRunning] = useState(false);
  const [currentRunId, setCurrentRunId] = useState<string | null>(null);
  const [report, setReport] = useState<SimulationReport | null>(null);
  const [comparison, setComparison] = useState<ComparisonData>({ latestLegacy: null, latestPilot: null });
  const [events, setEvents] = useState<Array<{ id: string; timestamp: number; type: string; message: string }>>([]);

  // Controls
  const [seed, setSeed] = useState<number>(42);
  const [pingIntervalMs, setPingIntervalMs] = useState<number>(500);

  // Parent Timeline Search
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedParentId, setSelectedParentId] = useState<string>('parent_0_0_0');
  const [parentTimeline, setParentTimeline] = useState<ParentTimelineResponse | null>(null);

  const eventSourceRef = useRef<EventSource | null>(null);

  // Initial load & Polling fallback / SSE
  useEffect(() => {
    fetchStatus();
    fetchComparison();
    fetchParentTimeline(selectedParentId);

    // Setup SSE
    const es = new EventSource('/api/events');
    eventSourceRef.current = es;

    es.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.type === 'CONNECTED') {
          setActiveSystem(data.activeSystem);
          setIsRunning(data.isRunning);
        } else if (data.type === 'EVENT') {
          setEvents((prev) => [...prev.slice(-40), data.event]);
        } else if (data.type === 'RUN_COMPLETED') {
          setIsRunning(false);
          setReport(data.report);
          fetchComparison();
          fetchParentTimeline(selectedParentId);
        } else if (data.type === 'RUN_FAILED') {
          setIsRunning(false);
        }
      } catch {}
    };

    return () => {
      es.close();
    };
  }, []);

  const fetchStatus = async () => {
    try {
      const res = await fetch('/api/status');
      const data = await res.json();
      setActiveSystem(data.activeSystem);
      setIsRunning(data.isRunning);
      setCurrentRunId(data.currentRunId);
    } catch {}
  };

  const fetchComparison = async () => {
    try {
      const res = await fetch('/api/reports/comparison');
      const data = await res.json();
      setComparison(data);
      if (data.latestPilot && activeSystem === 'pilot') {
        setReport(data.latestPilot);
      } else if (data.latestLegacy && activeSystem === 'legacy') {
        setReport(data.latestLegacy);
      }
    } catch {}
  };

  const fetchParentTimeline = async (pId: string) => {
    if (!pId) return;
    try {
      const res = await fetch(`/api/parents/${pId}/timeline`);
      if (res.ok) {
        const data = await res.json();
        setParentTimeline(data);
      }
    } catch {}
  };

  const handleToggleSystem = async (target: 'legacy' | 'pilot') => {
    if (isRunning) return;
    try {
      const res = await fetch('/api/system/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ system: target }),
      });
      if (res.ok) {
        setActiveSystem(target);
        if (target === 'pilot' && comparison.latestPilot) {
          setReport(comparison.latestPilot);
        } else if (target === 'legacy' && comparison.latestLegacy) {
          setReport(comparison.latestLegacy);
        }
        fetchParentTimeline(selectedParentId);
      }
    } catch {}
  };

  const handleStartRun = async () => {
    if (isRunning) return;
    try {
      setIsRunning(true);
      const res = await fetch('/api/run/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          system: activeSystem,
          seed,
          pingIntervalMs,
        }),
      });
      const data = await res.json();
      if (data.success) {
        setCurrentRunId(data.runId);
      } else {
        setIsRunning(false);
      }
    } catch {
      setIsRunning(false);
    }
  };

  const handleKillReplica = async () => {
    try {
      await fetch('/api/pod/kill', { method: 'POST' });
    } catch {}
  };

  const handleReset = async () => {
    try {
      await fetch('/api/run/reset', { method: 'POST' });
      setIsRunning(false);
      setCurrentRunId(null);
      setReport(null);
      fetchComparison();
    } catch {}
  };

  return (
    <div className="dashboard-container">
      {/* Header */}
      <header className="header">
        <div className="header-title">
          <h1>
            <span>🚌</span> School Bus &quot;Near&quot; Alerts Demo
          </h1>
          <p className="header-subtitle">
            Forward Deployed Engineer Simulation: Legacy Flawed Platform vs Pilot Fixed Platform
          </p>
        </div>

        {/* Mode Toggle */}
        <div className="toggle-wrapper">
          <button
            className={`toggle-btn ${activeSystem === 'legacy' ? 'active-legacy' : ''}`}
            disabled={isRunning}
            onClick={() => handleToggleSystem('legacy')}
          >
            Legacy (Broken)
          </button>
          <button
            className={`toggle-btn ${activeSystem === 'pilot' ? 'active-pilot' : ''}`}
            disabled={isRunning}
            onClick={() => handleToggleSystem('pilot')}
          >
            Pilot (Fixed)
          </button>
        </div>
      </header>

      {/* System Explanation Banner */}
      <div className={`system-banner ${activeSystem}`}>
        <div>
          <strong>Active System: {activeSystem.toUpperCase()}</strong> —{' '}
          {activeSystem === 'legacy'
            ? 'In-memory state without Redis. Raw ping relayed across 4 pods without idempotency -> 40 SMS per parent, 0 for off-pod App parents.'
            : 'Atomic Redis Lua geofence (hysteresis 500m/1000m, route cursor) + Redis Stream dispatch + Idempotent SMS & App ACK fallback.'}
        </div>
        <div>
          {isRunning ? (
            <span className="badge badge-warning">● SIMULATION IN PROGRESS</span>
          ) : (
            <span className="badge badge-success">IDLE / READY</span>
          )}
        </div>
      </div>

      {/* Controls Bar */}
      <div className="controls-bar">
        <div className="params-group">
          <div className="param-item">
            <label>Random Seed</label>
            <input
              type="number"
              className="param-input"
              value={seed}
              disabled={isRunning}
              onChange={(e) => setSeed(parseInt(e.target.value, 10) || 0)}
              style={{ width: '90px' }}
            />
          </div>
          <div className="param-item">
            <label>Ping Interval</label>
            <select
              className="param-select"
              value={pingIntervalMs}
              disabled={isRunning}
              onChange={(e) => setPingIntervalMs(parseInt(e.target.value, 10))}
            >
              <option value={500}>500 ms (Fast Demo)</option>
              <option value={3000}>3000 ms (Realistic)</option>
              <option value={100}>100 ms (Benchmark)</option>
            </select>
          </div>
          <div className="param-item">
            <label>Current Run</label>
            <span style={{ fontSize: '0.85rem', fontFamily: 'monospace', color: '#38bdf8', padding: '0.4rem 0' }}>
              {currentRunId || (report ? report.runId : 'None')}
            </span>
          </div>
        </div>

        <div className="actions-group">
          <button className="btn btn-primary" onClick={handleStartRun} disabled={isRunning}>
            ▶ Start Run
          </button>
          <button
            className="btn btn-danger"
            onClick={handleKillReplica}
            title="Force-deletes one replica of active system to verify client reconnection and zero duplicates/misses"
          >
            ⚡ Kill One Replica
          </button>
          <button className="btn btn-secondary" onClick={handleReset}>
            ↺ Reset
          </button>
        </div>
      </div>

      {/* KPI Metrics Cards */}
      <div className="metrics-grid">
        <div className="metric-card">
          <div className="metric-header">Exactly 1 Message (Target: 2,000)</div>
          <div className="metric-value" style={{ color: '#22c55e' }}>
            {report ? report.parentsWithOne : '—'}
          </div>
          <div className="metric-sub success">
            {report ? `${((report.parentsWithOne / report.totalParents) * 100).toFixed(1)}% parents satisfied` : 'Ready for run'}
          </div>
        </div>

        <div className="metric-card">
          <div className="metric-header">Duplicates (2+ Messages)</div>
          <div
            className="metric-value"
            style={{ color: report && report.parentsWithTwoOrMore > 0 ? '#ef4444' : '#f8fafc' }}
          >
            {report ? report.parentsWithTwoOrMore : '—'}
          </div>
          <div className={`metric-sub ${report && report.parentsWithTwoOrMore > 0 ? 'danger' : 'success'}`}>
            {activeSystem === 'legacy' ? 'Flaw: Jitter causes up to 40 per parent' : 'Pilot: Exactly 0 duplicates'}
          </div>
        </div>

        <div className="metric-card">
          <div className="metric-header">Missed Alerts (0 Messages)</div>
          <div className="metric-value" style={{ color: report && report.parentsWithZero > 0 ? '#ef4444' : '#f8fafc' }}>
            {report ? report.parentsWithZero : '—'}
          </div>
          <div className={`metric-sub ${report && report.parentsWithZero > 0 ? 'danger' : 'success'}`}>
            {activeSystem === 'legacy' ? 'Flaw: Off-pod app parents get 0' : 'Pilot: Zero misses (App + SMS fallback)'}
          </div>
        </div>

        <div className="metric-card">
          <div className="metric-header">Latency (p95 / Max)</div>
          <div className="metric-value" style={{ fontSize: '1.6rem' }}>
            {report ? `${report.p95DelayMs} ms / ${report.maxDelayMs} ms` : '—'}
          </div>
          <div className="metric-sub success">Requirement: All under 10,000 ms</div>
        </div>
      </div>

      {/* Pod Message Distribution */}
      <div className="pod-section">
        <div className="pod-title">
          <span>Replica Message Delivery Distribution</span>
          <span style={{ fontSize: '0.8rem', color: '#94a3b8' }}>
            Total Messages: {report ? report.totalMessagesDelivered : 0} (App Displayed:{' '}
            {report ? report.totalAppDisplayedMessages : 0}, SMS: {report ? report.totalSmsDelivered : 0})
          </span>
        </div>
        <div className="pod-grid">
          {report && Object.keys(report.messagesPerPod).length > 0 ? (
            Object.entries(report.messagesPerPod).map(([pod, count]) => (
              <div className="pod-card" key={pod}>
                <div className="pod-card-name">{pod}</div>
                <div className="pod-card-count">{count}</div>
              </div>
            ))
          ) : (
            <div style={{ color: '#64748b', fontSize: '0.875rem' }}>No pod delivery data yet. Start a run above.</div>
          )}
        </div>
      </div>

      {/* Split View: Comparison & Parent Inspector */}
      <div className="split-view">
        {/* Side-by-Side Comparison */}
        <div className="panel">
          <div className="panel-header">
            <span>Side-by-Side Platform Comparison (Seed: {seed})</span>
          </div>
          <table className="comparison-table">
            <thead>
              <tr>
                <th>Metric</th>
                <th>Legacy (Broken)</th>
                <th>Pilot (Fixed)</th>
                <th>Pass Target</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Parents with 1 Message</td>
                <td>
                  {comparison.latestLegacy ? (
                    <span className="badge badge-danger">{comparison.latestLegacy.parentsWithOne}</span>
                  ) : (
                    '—'
                  )}
                </td>
                <td>
                  {comparison.latestPilot ? (
                    <span className="badge badge-success">{comparison.latestPilot.parentsWithOne}</span>
                  ) : (
                    '—'
                  )}
                </td>
                <td>2,000 (100%)</td>
              </tr>
              <tr>
                <td>Duplicates (2+ Messages)</td>
                <td>
                  {comparison.latestLegacy ? (
                    <span className="badge badge-danger">{comparison.latestLegacy.parentsWithTwoOrMore}</span>
                  ) : (
                    '—'
                  )}
                </td>
                <td>
                  {comparison.latestPilot ? (
                    <span className="badge badge-success">{comparison.latestPilot.parentsWithTwoOrMore}</span>
                  ) : (
                    '—'
                  )}
                </td>
                <td>0</td>
              </tr>
              <tr>
                <td>Missed (0 Messages)</td>
                <td>
                  {comparison.latestLegacy ? (
                    <span className="badge badge-danger">{comparison.latestLegacy.parentsWithZero}</span>
                  ) : (
                    '—'
                  )}
                </td>
                <td>
                  {comparison.latestPilot ? (
                    <span className="badge badge-success">{comparison.latestPilot.parentsWithZero}</span>
                  ) : (
                    '—'
                  )}
                </td>
                <td>0</td>
              </tr>
              <tr>
                <td>Max Delivery Delay</td>
                <td>{comparison.latestLegacy ? `${comparison.latestLegacy.maxDelayMs} ms` : '—'}</td>
                <td>{comparison.latestPilot ? `${comparison.latestPilot.maxDelayMs} ms` : '—'}</td>
                <td>&lt; 10,000 ms</td>
              </tr>
              <tr>
                <td>Total Messages Dispatched</td>
                <td>{comparison.latestLegacy ? comparison.latestLegacy.totalMessagesDelivered : '—'}</td>
                <td>{comparison.latestPilot ? comparison.latestPilot.totalMessagesDelivered : '—'}</td>
                <td>2,000</td>
              </tr>
            </tbody>
          </table>
        </div>

        {/* Parent Timeline Search & Inspector */}
        <div className="panel">
          <div className="panel-header">
            <span>Parent Timeline Inspector</span>
            <span style={{ fontSize: '0.8rem', color: '#94a3b8' }}>Search any parent ID</span>
          </div>

          <div className="search-box">
            <input
              type="text"
              className="search-input"
              placeholder="e.g. parent_0_0_0"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  setSelectedParentId(searchQuery);
                  fetchParentTimeline(searchQuery);
                }
              }}
            />
            <button
              className="btn btn-secondary"
              onClick={() => {
                setSelectedParentId(searchQuery);
                fetchParentTimeline(searchQuery);
              }}
            >
              Search
            </button>
          </div>

          {/* Quick Select Pills */}
          <div className="quick-pills">
            <button
              className="pill-btn"
              onClick={() => {
                setSelectedParentId('parent_0_0_0');
                fetchParentTimeline('parent_0_0_0');
              }}
            >
              SMS Parent (parent_0_0_0)
            </button>
            <button
              className="pill-btn"
              onClick={() => {
                setSelectedParentId('parent_0_1_0');
                fetchParentTimeline('parent_0_1_0');
              }}
            >
              App Parent (parent_0_1_0)
            </button>
            <button
              className="pill-btn"
              onClick={() => {
                setSelectedParentId('parent_0_0_5');
                fetchParentTimeline('parent_0_0_5');
              }}
            >
              Closed App Parent (parent_0_0_5)
            </button>
          </div>

          {/* Timeline Output */}
          {parentTimeline ? (
            <div>
              <div style={{ fontSize: '0.85rem', marginBottom: '0.75rem', color: '#94a3b8' }}>
                Parent: <strong style={{ color: '#f8fafc' }}>{parentTimeline.parent.parentId}</strong> | Channel:{' '}
                <span className="badge badge-warning">{parentTimeline.parent.channel}</span> | Total Messages Received:{' '}
                <strong style={{ color: parentTimeline.counts.total === 1 ? '#22c55e' : '#ef4444' }}>
                  {parentTimeline.counts.total}
                </strong>
                {parentTimeline.parent.appClosed && (
                  <span className="badge badge-danger" style={{ marginLeft: '0.5rem' }}>
                    APP CLOSED
                  </span>
                )}
              </div>

              <div className="timeline-list">
                {parentTimeline.timeline.length > 0 ? (
                  parentTimeline.timeline.map((evt, idx) => (
                    <div className={`timeline-item ${evt.isDuplicate ? 'duplicate' : ''}`} key={idx}>
                      <div>
                        <strong>[{evt.channel}]</strong> Pod: {evt.podId}
                        {evt.isDuplicate && (
                          <span className="badge badge-danger" style={{ marginLeft: '0.5rem' }}>
                            DUPLICATE
                          </span>
                        )}
                      </div>
                      <div style={{ color: '#94a3b8', fontSize: '0.75rem' }}>
                        {new Date(evt.timestamp).toLocaleTimeString()} ({evt.delayMs} ms)
                      </div>
                    </div>
                  ))
                ) : (
                  <div style={{ color: '#64748b', fontSize: '0.85rem' }}>
                    0 alerts delivered to this parent in the latest run.
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div style={{ color: '#64748b', fontSize: '0.85rem' }}>Select or search a parent to inspect their message timeline.</div>
          )}
        </div>
      </div>

      {/* Real-time Activity Log */}
      <div className="panel" style={{ marginTop: '1rem' }}>
        <div className="panel-header">
          <span>Live Simulation Events</span>
          <span style={{ fontSize: '0.75rem', color: '#94a3b8' }}>Real-time cluster activity</span>
        </div>
        <div className="event-log-container">
          {events.length > 0 ? (
            events.map((evt) => (
              <div className={`event-entry ${evt.type.toLowerCase()}`} key={evt.id}>
                [{new Date(evt.timestamp).toLocaleTimeString()}] [{evt.type}] {evt.message}
              </div>
            ))
          ) : (
            <div style={{ color: '#64748b' }}>Waiting for simulation events...</div>
          )}
        </div>
      </div>
    </div>
  );
}
