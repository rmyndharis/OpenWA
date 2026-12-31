import { retryDashboardQuery } from '../utils/gatewayRetry';
import { useState, useEffect } from 'react';
import { Outbox } from './Outbox';
import { useQuery } from '@tanstack/react-query';
import { operationsApi } from '../services/api';
import { Activity, RefreshCw, Network } from 'lucide-react';
import './Operations.css';

function PeerActions({ id, refresh }: { id: string; refresh: () => void }) {
  const [busy, setBusy] = useState(false),
    [qr, setQr] = useState(''),
    [notice, setNotice] = useState('');
  useEffect(() => {
    if (!qr) return;
    const timer = setTimeout(() => setQr(''), 30000);
    return () => clearTimeout(timer);
  }, [qr]);
  async function perform(action: 'start' | 'stop' | 'qr') {
    if (busy || !window.confirm('Confirm ' + action + ' for the configured session on ' + id + '?')) return;
    setBusy(true);
    setQr('');
    setNotice('');
    try {
      const data = await operationsApi.control(id, action);
      if (data.qrCode) setQr(data.qrCode);
      else {
        setNotice('Command confirmed by ' + id);
        refresh();
      }
    } catch {
      setNotice('Action unconfirmed. Check the worker before retrying.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="ops-job">
      <button disabled={busy} onClick={() => void perform('start')}>
        Start
      </button>
      <button disabled={busy} onClick={() => void perform('stop')}>
        Stop
      </button>
      <button disabled={busy} onClick={() => void perform('qr')}>
        Show pairing QR
      </button>
      {qr && (
        <>
          <img src={qr} width={210} alt={'Pair ' + id} />
          <button onClick={() => setQr('')}>Hide</button>
        </>
      )}
      <small role="status">{notice}</small>
    </div>
  );
}
export function Operations() {
  const local = useQuery({
    queryKey: ['operations', 'local'],
    queryFn: ({ signal }) => operationsApi.local(signal),
    retry: retryDashboardQuery,
    refetchInterval: 60000,
    refetchIntervalInBackground: false,
    gcTime: 0,
  });
  const fleet = useQuery({
    queryKey: ['operations', 'peers'],
    queryFn: ({ signal }) => operationsApi.peers(signal),
    enabled: false,
    retry: false,
    gcTime: 0,
  });
  const s = local.isError ? undefined : local.data;
  const m = s?.messages;
  const healthy = s?.pressure === 'normal';
  return (
    <section className="ops-panel">
      <header>
        <Activity size={18} />
        <strong>Gateway health</strong>
        <small>
          {local.isError
            ? 'Gateway unavailable · refresh to check again'
            : s
              ? new Date(s.at).toLocaleTimeString()
              : 'Checking…'}
        </small>
        <button type="button" disabled={local.isFetching} onClick={() => void local.refetch()}>
          <RefreshCw size={14} /> Refresh
        </button>
        <button type="button" disabled={fleet.isFetching} onClick={() => void fleet.refetch()}>
          <Network size={14} /> {fleet.isFetching ? 'Checking…' : 'Check instances'}
        </button>
      </header>
      {s && (
        <div className="ops-readings">
          <div>
            <small>{s.container === null ? 'Process RSS' : 'Container memory'}</small>
            <b className={healthy ? '' : 'ops-warning'}>
              {s.container ?? s.rss} {s.limit ? '/ ' + s.limit : ''} MiB
            </b>
            <small>
              {s.pressure} · Heap {s.heap} MiB · RSS {s.rss} MiB
            </small>
          </div>
          <div>
            <small>CPU · one core</small>
            <b>{s.cpuPercent === null ? '—' : s.cpuPercent + '%'}</b>
            <small>
              Uptime {Math.floor(s.uptime / 3600)}h {Math.floor(s.uptime / 60) % 60}m
            </small>
          </div>
          <div>
            <small>WhatsApp · local engine</small>
            <b>
              {s.engineReady ?? '—'} ready · {s.stopped ?? '—'} stopped
            </b>
            <small>
              {s.ready != null && s.engineReady != null && s.ready !== s.engineReady && (
                <span className="ops-warning" role="status">
                  Saved and live counts differ. Check Sessions.{' '}
                </span>
              )}
              {s.attention ?? '—'} need review · {s.reconnects} retries / {s.loops} loop alerts since boot
            </small>
          </div>
          <div>
            <small>Outgoing · last 24 hours</small>
            <b>{m ? (m.delivered ?? 0) + (m.read ?? 0) : '—'} delivered or read</b>
            <small>
              {m
                ? [(m.sent ?? 0) + ' sent only', (m.pending ?? 0) + ' pending', (m.failed ?? 0) + ' failed'].join(' · ')
                : 'History unavailable'}
            </small>
          </div>
        </div>
      )}
      {fleet.isError ? (
        <p role="alert">Instance check failed. Check registry settings.</p>
      ) : fleet.data?.length === 0 ? (
        <p>No remote instances configured.</p>
      ) : (
        fleet.data?.map(p => (
          <div key={p.id}>
            <p>
              <strong>{p.id}</strong> ·{' '}
              {p.at === null
                ? 'Unavailable'
                : p.rss + ' MiB RSS · ' + (p.engineReady ?? '—') + ' live · ' + new Date(p.at).toLocaleString()}
            </p>
            {p.controllable && <PeerActions id={p.id} refresh={() => void fleet.refetch()} />}
          </div>
        ))
      )}
      {s?.outbox && <Outbox />}
    </section>
  );
}
