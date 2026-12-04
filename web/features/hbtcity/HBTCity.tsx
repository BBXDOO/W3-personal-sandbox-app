import { useEffect, useRef, useState } from 'react';
import { SplitLayout60_40 } from '../../ui/layout/SplitLayout60_40';
import CityFlow, { type CityGraph } from './CityFlow';
import { terminalBridge, terminalRequest } from '../terminal/terminalClient';

type Entry = { path: string; kind: 'folder' | 'file'; readable: boolean };
type Tree = { root: string; revision: string; entries: Entry[]; total: number; nextOffset: number | null };
const DEFAULT_ROOT = '~/W3_HB_team_BXCGICOG';

export default function HBTCity({ projectId }: { projectId: string }) {
  const rootKey = JSON.stringify(['hbtcity-root-v1', projectId]);
  const [root, setRoot] = useState(() => {
    try { return localStorage.getItem(rootKey) || DEFAULT_ROOT; } catch { return DEFAULT_ROOT; }
  });
  const [tree, setTree] = useState<Tree>();
  const [folder, setFolder] = useState('');
  const [query, setQuery] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [picked, setPicked] = useState<Entry>();
  const [content, setContent] = useState('');
  const [loadedText, setLoadedText] = useState(false);
  const [draftText, setDraftText] = useState<string | null>(null);
  const [fileError, setFileError] = useState('');
  const [label, setLabel] = useState('');
  const [note, setNote] = useState('');
  const [saved, setSaved] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [graph, setGraph] = useState<CityGraph>();
  const [graphOpen, setGraphOpen] = useState(false);
  const [graphBusy, setGraphBusy] = useState(false);
  const [graphError, setGraphError] = useState('');
  const graphRequest = useRef(0);
  const request = useRef(0);
  const preview = useRef(0);
  const bridge = terminalBridge();
  const keyFor = (rootPath: string, path: string) => JSON.stringify(['hbtcity-note-v1', projectId, rootPath, path]);

  useEffect(() => {
    const listener = (event: Event) => setStatus((event as CustomEvent).detail?.message || '');
    window.addEventListener('w3-terminal-setup', listener);
    return () => {
      request.current++;
      graphRequest.current++;
      preview.current++;
      window.removeEventListener('w3-terminal-setup', listener);
    };
  }, []);

  async function load(path: string, term: string, refresh = false, offset = 0) {
    const serial = ++request.current;
    setBusy(true);
    setStatus('');
    try {
      if (refresh || !tree) {
        const health = await terminalRequest<{ capabilities?: string[] }>('GET', '/health');
        if (!health.capabilities?.includes('hbtcity-v1')) {
          throw new Error('บริการ Terminal รุ่นเดิม: หยุดบริการในแท็บ Termux เดิม แล้วใช้ปุ่มเตรียม Terminal เพื่อเริ่มรุ่นใหม่');
        }
      }
      const data = await terminalRequest<Tree>('POST', '/city/tree', {
        root: refresh || !tree ? root.trim() || DEFAULT_ROOT : tree.root,
        revision: refresh ? '' : tree?.revision || '', path, query: term, offset,
      });
      if (serial !== request.current) return;
      setTree(offset && tree ? { ...data, entries: [...tree.entries, ...data.entries] } : data);
      setFolder(path);
      setActiveQuery(term);
      if (!offset) {
        ++graphRequest.current;
        setGraphOpen(false);
        setGraphBusy(false);
        setGraph(undefined);
        ++preview.current;
        setPicked(undefined);
        setContent('');
      }
      try { localStorage.setItem(rootKey, data.root); } catch { /* path can be reentered */ }
    } catch (error) {
      if (serial === request.current) setStatus(error instanceof Error ? error.message : 'เปิดแผนที่ไม่สำเร็จ');
    } finally {
      if (serial === request.current) setBusy(false);
    }
  }

  async function pick(entry: Entry) {
    const serial = ++preview.current;
    setPicked(entry);
    setContent('');
    setFileError('');
    setLoadedText(false);
    setDraftText(null);
    setSaved('');
    setLabel('');
    setNote('');
    if (!tree) return;
    try {
      const draft = JSON.parse(localStorage.getItem(keyFor(tree.root, entry.path)) || '{}');
      setLabel(typeof draft.label === 'string' ? draft.label : '');
      setNote(typeof draft.note === 'string' ? draft.note : '');
      setDraftText(typeof draft.text === 'string' ? draft.text : null);
    } catch { /* local notes are optional */ }
    if (entry.kind !== 'file') return;
    if (!entry.readable) {
      setFileError('พรีวิวได้เฉพาะไฟล์ข้อความปกติที่ Git ติดตาม ขนาดไม่เกิน 32 KiB');
      return;
    }
    try {
      const data = await terminalRequest<{ content: string }>('POST', '/city/file', {
        root: tree.root, path: entry.path, revision: tree.revision,
      });
      if (serial === preview.current) { setContent(data.content); setLoadedText(true); }
    } catch (error) {
      if (serial === preview.current) setFileError(error instanceof Error ? error.message : 'อ่านไฟล์ไม่สำเร็จ');
    }
  }

  async function openFlow(path: string) {
    if (!tree) return;
    const serial = ++graphRequest.current;
    setGraphBusy(true);
    setGraphOpen(true);
    setGraphError('');
    try {
      const health = await terminalRequest<{capabilities?: string[]}>('GET', '/health');
      if (!health.capabilities?.includes('hbtcity-flow-v1')) {
        throw new Error('ต้องเริ่มบริการ Terminal รุ่นใหม่เพื่ออ่านโฟลว: หยุดบริการเดิมใน Termux แล้วกดเตรียม Terminal');
      }
      const data = await terminalRequest<CityGraph>('POST', '/city/flow', {
        root: tree.root, revision: tree.revision, path,
      });
      if (serial === graphRequest.current) setGraph(data);
    } catch (e) {
      if (serial === graphRequest.current) setGraphError(e instanceof Error ? e.message : 'อ่านโฟลวไม่สำเร็จ');
    } finally {
      if (serial === graphRequest.current) setGraphBusy(false);
    }
  }

  function closeFlow() {
    ++graphRequest.current;
    setGraphOpen(false);
    setGraphBusy(false);
    setGraph(undefined);
  }

  function saveNote() {
    if (!tree || !picked) return;
    try {
      const key = keyFor(tree.root, picked.path);
      if (!label.trim() && !note.trim() && draftText === null) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify({ label, note, text: draftText }));
      setSaved('บันทึกใน Sandbox แล้ว ไม่ได้แก้ Git');
    } catch { setSaved('บันทึกไม่สำเร็จ โปรดตรวจพื้นที่เก็บข้อมูล'); }
  }

  const inputStyle = 'w-full rounded-lg border border-current/30 bg-transparent px-2 py-1.5';
  const buttonStyle = 'rounded-lg border border-current/30 px-2 py-1.5 disabled:opacity-50';
  const crumbs = folder ? folder.split('/') : [];
  return <SplitLayout60_40 previewKey="w3.personal.hbtcity.preview" defaultPreview={15} showTools={false}
    topLeft={<div className="space-y-3 p-3">
      <h3 className="font-bold">ตั้งค่า HBTCity</h3>
      <label className="block">โฟลเดอร์ Git ใน Termux
        <input className={inputStyle} value={root} onChange={e => setRoot(e.target.value)} maxLength={4096} />
      </label>
      <button type="button" className={buttonStyle} disabled={busy || !bridge} onClick={() => { setQuery(''); void load('', '', true); }}>อ่าน commit ล่าสุดในเครื่อง</button>
      <button type="button" className={buttonStyle} disabled={!bridge} onClick={() => bridge?.prepareTerminal()}>เตรียม Terminal</button>
      <p>ไม่มีการ pull, push หรือส่งข้อมูลออกจากเครื่อง</p>
      <p>ตึกคือโฟลเดอร์ ห้องคือไฟล์ ส่วนเขตในเอกสารเมืองไม่ใช่การจัดหมวดอัตโนมัติ</p>
    </div>}
    topRight={<div className="space-y-3 p-3">
      <h2 className="text-xl font-bold">HBTCity</h2>
      {!bridge && <p>เปิดในแอป Android เพื่ออ่าน Git ใน Termux</p>}
      {!tree && bridge && <button type="button" className={buttonStyle} disabled={busy} onClick={() => void load('', '', true)}>เปิดแผนที่จาก Git ในเครื่อง</button>}
      {!tree && <p className="text-sm">ถ้ารีโป้อยู่คนละโฟลเดอร์ ให้เปิด «รายการ / เพิ่ม» เพื่อเปลี่ยนพาธ</p>}
      {status && <p role="status">{status}</p>}
      {busy && <p role="status">กำลังอ่าน Git ในเครื่อง…</p>}
      {tree && graphOpen && <div className="space-y-2">
        <button type="button" className={buttonStyle} onClick={closeFlow}>← กลับแผนที่ตึก</button>
        {graphBusy && <p role="status">กำลังอ่านเส้นจาก Git ในเครื่อง…</p>}
        {graphError && <p role="status">{graphError}</p>}
        {graphError && <button type="button" className={buttonStyle} disabled={!bridge} onClick={() => bridge?.prepareTerminal()}>เตรียม Terminal</button>}
        {graph && <CityFlow data={graph} onSelect={path=>void openFlow(path)}
          onOpen={path=>void pick({path, kind:'file', readable:true})} />}
      </div>}
      {tree && !graphOpen && <>
        <p className="break-all text-sm">Commit {tree.revision.slice(0, 12)} · {tree.total.toLocaleString()} {activeQuery ? 'รายการที่พบ' : 'รายการในโฟลเดอร์'}</p>
        <div className="flex flex-wrap gap-1" aria-label="พาธ Git">
          <button type="button" className={buttonStyle} disabled={busy} onClick={() => { setQuery(''); void load('', ''); }}>Root</button>
          {crumbs.map((part, i) => <button type="button" className={buttonStyle} disabled={busy} key={i}
            onClick={() => { setQuery(''); void load(crumbs.slice(0, i + 1).join('/'), ''); }}>{part}</button>)}
        </div>
        <form className="flex gap-2" onSubmit={e => { e.preventDefault(); void load(folder, query.trim()); }}>
          <input className={inputStyle} value={query} onChange={e => setQuery(e.target.value)} maxLength={256}
            aria-label="ค้นพาธทั้งหมดใน Git" placeholder="ค้นพาธทั้งหมดใน Git" />
          <button className={buttonStyle} disabled={busy}>ค้นหา</button>
        </form>
        {!tree.entries.length && <p>ไม่พบรายการ</p>}
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-5">
          {tree.entries.map(entry => <div key={entry.path}
            className={`min-w-0 rounded-xl border border-current/25 p-1.5 ${entry.kind === 'folder' ? 'bg-teal-500/10' : 'bg-slate-500/10'}`}>
            <button type="button" className="w-full break-all p-1 text-left" disabled={busy}
              onClick={() => {
                if (entry.kind === 'folder') { setQuery(''); void load(entry.path, ''); }
                else void pick(entry);
              }}>
              <span aria-hidden="true">{entry.kind === 'folder' ? '🏢' : '📄'}</span> {activeQuery ? entry.path : entry.path.split('/').at(-1)}
              <span className="block text-xs opacity-70">{entry.kind === 'folder' ? 'ตึก / โฟลเดอร์' : 'ห้อง / ไฟล์'}</span>
            </button>
            {entry.kind === 'folder' && <button type="button" className={buttonStyle + ' text-xs'} disabled={busy}
              onClick={() => void pick(entry)}>รายละเอียด</button>}
            {entry.kind === 'file' && <button type="button" className={buttonStyle + ' text-xs'} disabled={busy}
              aria-label={'โฟลวของ ' + entry.path} onClick={() => void openFlow(entry.path)}>โฟลว</button>}
          </div>)}
        </div>
        {tree.nextOffset !== null && <button type="button" className={buttonStyle} disabled={busy}
          onClick={() => void load(folder, activeQuery, false, tree.nextOffset ?? 0)}>ดูเพิ่ม</button>}
      </>}
    </div>}
    bottomMain={<div className="space-y-2 p-3">
      <h3 className="font-bold">พรีวิวและบันทึกในเครื่อง</h3>
      {!picked ? <p>เลือกห้องหรือกดรายละเอียดของตึก แล้วลากแถบนี้ขึ้นเพื่อดูและบันทึก</p> : <>
        <p className="break-all">{picked.path}</p>
        {picked.kind === 'file' && !graphOpen && <button type="button" className={buttonStyle} onClick={() => void openFlow(picked.path)}>เปิดแผนภาพโฟลว</button>}
        {fileError && <p role="status">{fileError}</p>}
        {loadedText && <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all">{content}</pre>}
        <label className="block">ป้ายใน Sandbox<input className={inputStyle} value={label} maxLength={120}
          onChange={e => { setSaved(''); setLabel(e.target.value); }} /></label>
        <label className="block">บันทึกใน Sandbox<textarea className={inputStyle} value={note} maxLength={6000}
          onChange={e => { setSaved(''); setNote(e.target.value); }} /></label>
        {draftText !== null ? <label className="block">ร่างข้อความใน Sandbox ไม่ใช่ไฟล์ Git
          <textarea className={inputStyle} value={draftText} maxLength={32768}
            onChange={e => { setSaved(''); setDraftText(e.target.value); }} />
          <button type="button" className={buttonStyle} onClick={() => { setSaved(''); setDraftText(null); }}>ลบร่าง (กดบันทึกเพื่อยืนยัน)</button>
        </label> : loadedText && <button type="button" className={buttonStyle}
          onClick={() => { setSaved(''); setDraftText(content); }}>คัดลอกข้อความมาแก้เป็นร่าง</button>}
        <button type="button" className={buttonStyle} onClick={saveNote}>บันทึกลงเครื่อง</button>
        {saved && <p role="status">{saved}</p>}
      </>}
    </div>}
  />;
}
