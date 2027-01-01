import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, ChevronRight, FileUp, History, Loader2, Upload, Users, XCircle } from 'lucide-react';
import { leadsApi, sessionApi, type ImportBatch, type ImportPreview, type ImportResult, type ImportDetails, type Lead, type ChatMessage } from '../services/api';
import { PageHeader } from '../components/PageHeader';
import './Leads.css';

export function Leads() {
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [history, setHistory] = useState<ImportBatch[]>([]);
  const [leads, setLeads] = useState<Lead[]>([]);
  const [sentMessages, setSentMessages] = useState<Array<ChatMessage & { sessionName: string }>>([]);
  const [details, setDetails] = useState<ImportDetails | null>(null);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState('');

  const loadData = () => {
    void Promise.all([leadsApi.history(), leadsApi.list(), sessionApi.list()])
      .then(async ([nextHistory, nextLeads, sessions]) => {
        const messageGroups = await Promise.all(sessions.map(async session => {
          try {
            const response = await sessionApi.getMessages(session.id, 200);
            return response.messages
              .filter(message => message.direction === 'outgoing')
              .map(message => ({ ...message, sessionName: session.name }));
          } catch {
            // One disconnected session must not hide history from the other sessions.
            return [];
          }
        }));
        setHistory(nextHistory); setLeads(nextLeads); setSentMessages(messageGroups.flat().sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0)));
      })
      .catch(error => setError(error instanceof Error ? error.message : 'Unable to load lead data'));
  };
  useEffect(() => { loadData(); }, []);

  const selectFile = async (selected: File | undefined) => {
    if (!selected) return;
    setFile(selected); setResult(null); setDetails(null); setError(''); setBusy(true);
    try { setPreview(await leadsApi.preview(selected)); } catch (value) { setError(value instanceof Error ? value.message : 'Invalid CSV'); setPreview(null); } finally { setBusy(false); }
  };

  const importFile = async () => {
    if (!file) return;
    setBusy(true); setError('');
    try { setResult(await leadsApi.import(file)); setFile(null); setPreview(null); loadData(); } catch (value) { setError(value instanceof Error ? value.message : 'Import failed'); } finally { setBusy(false); }
  };

  return <div className="leads-page">
    <PageHeader title="Lead Database" subtitle="Import businesses and preserve every import decision." />
    <section className="lead-import-grid">
      <div className="import-panel">
        <div className={`drop-zone ${dragging ? 'dragging' : ''}`} onDragOver={event => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={event => { event.preventDefault(); setDragging(false); void selectFile(event.dataTransfer.files[0]); }}>
          <FileUp size={34} />
          <strong>Drop a CSV here</strong><span>or</span>
          <button className="primary-button" type="button" onClick={() => inputRef.current?.click()}><Upload size={16} /> Browse file</button>
          <input ref={inputRef} type="file" accept=".csv,text/csv" hidden onChange={event => void selectFile(event.target.files?.[0])} />
          <small>Required headers are validated before import. Optional blanks are preserved as NULL.</small>
        </div>
        {busy && <div className="import-progress"><Loader2 className="spin" size={18} /> Processing CSV...</div>}
        {error && <div className="import-alert error"><XCircle size={18} />{error}</div>}
        {preview && <div className="preview-block"><div className="preview-heading"><div><h2>Preview</h2><span>{file?.name} · {preview.totalRows.toLocaleString()} rows</span></div><span className={preview.validHeaders ? 'valid' : 'invalid'}>{preview.validHeaders ? 'Headers valid' : 'Headers invalid'}</span></div><div className="table-wrap"><table><thead><tr>{preview.headers.map(header => <th key={header}>{header}</th>)}</tr></thead><tbody>{preview.rows.map((row, index) => <tr key={index}>{preview.headers.map(header => <td key={header}>{row[header] || 'NULL'}</td>)}</tr>)}</tbody></table></div><button className="primary-button import-button" disabled={!preview.validHeaders || busy} onClick={() => void importFile()}><Upload size={16} /> Confirm import</button></div>}
        {result && <div className="import-alert success"><CheckCircle2 size={20} /><div><strong>Import completed</strong><span>{result.newLeads} new · {result.updatedLeads} updated · {result.duplicateRows} duplicates skipped · {result.invalidRows} invalid</span><small>Batch #{result.batchId.slice(0, 8)}</small></div></div>}
      </div>
      <div className="history-panel"><div className="section-heading"><History size={19} /><h2>Import history</h2></div>{history.length === 0 ? <p className="empty-state">No imports yet.</p> : <div className="history-list">{history.map(batch => <button className={`history-row ${details?.batch.id === batch.id ? 'selected' : ''}`} key={batch.id} onClick={() => void leadsApi.details(batch.id).then(setDetails)}><span><strong>{batch.originalFilename}</strong><small>{new Date(batch.importedAt).toLocaleString()}</small></span><span className="history-stats">{batch.totalRows} rows · {batch.newLeads} new</span><ChevronRight size={17} /></button>)}</div>}</div>
    </section>
    <section className="records-panel leads-table-panel"><div className="section-heading"><Users size={19} /><h2>Imported leads</h2><span className="history-stats">{leads.length} total</span></div>{leads.length === 0 ? <p className="empty-state">No leads imported yet. Use a CSV with the required lead headers above.</p> : <div className="table-wrap"><table><thead><tr><th>Name</th><th>Category</th><th>Phone</th><th>Email</th><th>Website</th><th>Status</th><th>Last imported</th></tr></thead><tbody>{leads.map(lead => <tr key={lead.id}><td>{lead.name || 'NULL'}</td><td>{lead.category || 'NULL'}</td><td>{lead.phone || 'NULL'}</td><td>{lead.email || 'NULL'}</td><td>{lead.website || 'NULL'}</td><td>{lead.status || 'NULL'}</td><td>{lead.lastImportedAt ? new Date(lead.lastImportedAt).toLocaleString() : 'NULL'}</td></tr>)}</tbody></table></div>}</section>
    <section className="records-panel leads-table-panel"><div className="section-heading"><CheckCircle2 size={19} /><h2>Sent messages</h2><span className="history-stats">{sentMessages.length} total</span></div>{sentMessages.length === 0 ? <p className="empty-state">No sent messages are persisted yet. Messages sent through the API will appear here.</p> : <div className="table-wrap"><table><thead><tr><th>Session</th><th>Recipient</th><th>Message</th><th>Status</th><th>Sent at</th></tr></thead><tbody>{sentMessages.map(message => <tr key={message.id}><td>{message.sessionName}</td><td>{message.to || message.chatId}</td><td>{message.body || 'Media message'}</td><td>{message.status}</td><td>{message.timestamp ? new Date(message.timestamp * 1000).toLocaleString() : new Date(message.createdAt).toLocaleString()}</td></tr>)}</tbody></table></div>}</section>
    {details && <section className="records-panel"><div className="section-heading"><History size={19} /><h2>Batch records</h2><button className="icon-button" onClick={() => setDetails(null)} aria-label="Close details">×</button></div><p>{details.batch.originalFilename} · {details.records.length} records</p><div className="table-wrap"><table><thead><tr><th>Row</th><th>Action</th><th>Match type</th><th>Lead ID</th></tr></thead><tbody>{details.records.map(record => <tr key={record.id}><td>{record.rowNumber}</td><td><span className={`action ${record.action}`}>{record.action}</span></td><td>{record.matchType || '—'}</td><td>{record.leadId?.slice(0, 8) || '—'}</td></tr>)}</tbody></table></div></section>}
  </div>;
}
