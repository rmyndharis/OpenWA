import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { workflowsApi } from '../services/api';
import { CalendarClock } from 'lucide-react';
const ist = (s: string) => new Date(s).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
export function Outbox() {
  const [open, setOpen] = useState(false);
  const [route, setRoute] = useState(''),
    [reference, setRef] = useState(''),
    [text, setText] = useState(''),
    [due, setDue] = useState('');
  const [result, setResult] = useState<Awaited<ReturnType<typeof workflowsApi.preview>>>();
  const [feedback, setFeedback] = useState(''),
    [busy, setBusy] = useState(false);
  const list = useQuery({
    queryKey: ['workflows'],
    queryFn: workflowsApi.list,
    enabled: open,
    gcTime: 0,
    retry: false,
  });
  async function run(task: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setFeedback('');
    try {
      await task();
    } catch (e) {
      setFeedback(e instanceof Error ? e.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  }
  const [office, setOffice] = useState(false);
  const draft = () => ({ route, reference, text, due: new Date(due + ':00+05:30').toISOString() });
  return (
    <details className="ops-outbox" onToggle={e => setOpen(e.currentTarget.open)}>
      <summary>
        <CalendarClock size={16} /> Scheduled messages
      </summary>
      {list.isError && <p role="alert">Unable to read scheduled jobs.</p>}
      {list.data && (
        <>
          <p>
            {list.data.live ? 'Live dispatch enabled' : 'Dispatch paused. Approved jobs will be eligible when enabled.'}{' '}
            · All times IST · Expires 24 hours after the scheduled time.
          </p>
          <fieldset
            disabled={busy}
            onChange={() => {
              setResult(undefined);
              setFeedback('');
            }}
          >
            <label className="ops-body">
              Import local PPC preview
              <input
                type="file"
                accept=".json"
                onChange={e => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  e.target.value = '';
                  void run(async () => {
                    if (file.size > 65536) throw Error('Preview exceeds 64 KiB');
                    const record = JSON.parse(await file.text());
                    if (
                      record.workspace !== 'office' ||
                      record.eligible !== true ||
                      !Array.isArray(record.reviewRows) ||
                      record.reviewRows.length ||
                      typeof record.text !== 'string' ||
                      record.text.length > 3000 ||
                      !/^ppc-(sewing|cutting|checking|packing)-[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(record.reference)
                    )
                      throw Error('Select an eligible PPC preview');
                    setOffice(true);
                    setRoute('');
                    setText(record.text);
                    setRef(record.reference);
                    setResult(undefined);
                  });
                }}
              />
            </label>
            {office && (
              <button
                type="button"
                onClick={() => {
                  setText('');
                  setRoute('');
                  setRef('');
                  setOffice(false);
                  setResult(undefined);
                }}
              >
                Clear office import
              </button>
            )}
            <label>
              Approved route
              <select value={route} onChange={e => setRoute(e.target.value)}>
                <option value="">Choose recipient</option>
                {list.data.routes
                  .filter(r => !office || r.workspace === 'office')
                  .map(r => (
                    <option key={r.name} value={r.name}>
                      {r.workspace} / {r.name} · v{r.version}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Report reference
              <input
                placeholder="sewing-2026-12-31"
                maxLength={80}
                value={reference}
                onChange={e => setRef(e.target.value)}
              />
            </label>
            <label>
              Schedule (IST)
              <input type="datetime-local" value={due} onChange={e => setDue(e.target.value)} />
            </label>
            <label className="ops-body">
              Message or Excel summary
              <textarea rows={3} maxLength={3000} value={text} onChange={e => setText(e.target.value)} />
            </label>
            <button
              disabled={!route || !text.trim() || !reference || !due}
              onClick={() => void run(async () => setResult(await workflowsApi.preview(draft())))}
            >
              Preview message
            </button>
          </fieldset>
          {result && (
            <div>
              <p>
                {result.workspace} · {route} · {result.recipient} · v{result.version} · {ist(draft().due)}
              </p>
              <pre>{result.body}</pre>
              <button
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const job = await workflowsApi.approve(draft(), result.confirm);
                    setResult(undefined);
                    setFeedback('Scheduled job ' + job.id);
                    setText('');
                    setRef('');
                    await list.refetch();
                  })
                }
              >
                Approve and schedule
              </button>
            </div>
          )}
          <p role="status">{feedback}</p>
          <button onClick={() => void list.refetch()}>Refresh outbox</button>
          {list.data.jobs.map(j => (
            <div className="ops-job" key={j.id}>
              <strong>
                {j.route} · {j.receipt || j.state}
              </strong>
              <small>
                {ist(j.due)} · {j.attempts} checks · {j.id.slice(0, 8)} {j.reason}
              </small>
              {['scheduled', 'held'].includes(j.state) && (
                <button
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await workflowsApi.change(j.id, 'cancel');
                      await list.refetch();
                    })
                  }
                >
                  Cancel
                </button>
              )}
              {j.state === 'held' && j.attempts < 8 && (
                <button
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await workflowsApi.change(j.id, 'retry');
                      await list.refetch();
                    })
                  }
                >
                  Retry preflight
                </button>
              )}
            </div>
          ))}
        </>
      )}
    </details>
  );
}
