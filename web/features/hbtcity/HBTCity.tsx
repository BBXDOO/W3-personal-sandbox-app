import { useEffect, useRef, useState } from 'react';
import { SplitLayout60_40 } from '../../ui/layout/SplitLayout60_40';
import CityFlow, { type CityGraph, type CityEdge } from './CityFlow';
import { editProjectFile, projectFlow, projectText, readProjectRepository, type ProjectRepository } from './projectRepository';
import { terminalBridge, terminalRequest } from '../terminal/terminalClient';

type Entry = { path: string; kind: 'folder' | 'file'; readable: boolean };
type Tree = { local?: boolean; working?: boolean; root: string; revision: string; entries: Entry[]; total: number; nextOffset: number | null };
function projectTree(repo: ProjectRepository, folder: string, term: string, offset: number): Tree {
  const parent = folder ? folder + '/' : '';
  const matches = (path: string) => term ? path.toLowerCase().includes(term.toLowerCase())
    : path.startsWith(parent) && path !== folder && !path.slice(parent.length).includes('/');
  const entries: Entry[] = [
    ...repo.folders.filter(matches).map(path => ({ path, kind: 'folder' as const, readable: false })),
    ...Object.entries(repo.files).filter(([path]) => matches(path)).map(([path, blob]) =>
      ({ path, kind: 'file' as const, readable: blob.size <= 32768 })),
  ];
  entries.sort((a, b) => (a.kind === b.kind ? a.path.localeCompare(b.path) : a.kind === 'folder' ? -1 : 1));
  return { local: true, root: 'project:' + repo.root, revision: repo.version, total: entries.length,
    entries: entries.slice(offset, offset + 100), nextOffset: offset + 100 < entries.length ? offset + 100 : null };
}

const DEFAULT_ROOT = '~/W3_HB_team_BXCGICOG';

export default function HBTCity({ projectId }: { projectId: string }) {
  const rootKey = JSON.stringify(['hbtcity-root-v1', projectId]);
  const [root, setRoot] = useState(() => {
    try { return localStorage.getItem(rootKey) || DEFAULT_ROOT; } catch { return DEFAULT_ROOT; }
  });
  const [repository, setRepository] = useState<ProjectRepository>();
  const [tree, setTree] = useState<Tree>();
  const [folder, setFolder] = useState('');
  const [query, setQuery] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [picked, setPicked] = useState<Entry>();
  const [content, setContent] = useState('');
  const [fileVersion, setFileVersion] = useState('');
  const [editor, setEditor] = useState<{ text: string; editing: boolean }>();
  const [editorError, setEditorError] = useState('');
  const [savingFile, setSavingFile] = useState(false);
  const [loadedText, setLoadedText] = useState(false);
  const [draftText, setDraftText] = useState<string | null>(null);
  const [fileError, setFileError] = useState('');
  const [label, setLabel] = useState('');
  const [note, setNote] = useState('');
  const [saved, setSaved] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [graph, setGraph] = useState<CityGraph>();
  const [concepts, setConcepts] = useState<CityEdge[]>([]);
  const [conceptTarget, setConceptTarget] = useState('');
  const [conceptLabel, setConceptLabel] = useState('');
  const [conceptError, setConceptError] = useState('');
  const [flowChange, setFlowChange] = useState('');
  const [graphOpen, setGraphOpen] = useState(false);
  const [graphBusy, setGraphBusy] = useState(false);
  const [graphError, setGraphError] = useState('');
  const graphRequest = useRef(0);
  const request = useRef(0);
  const preview = useRef(0);
  const bridge = terminalBridge();
  const keyFor = (rootPath: string, path: string) => JSON.stringify(['hbtcity-note-v1', projectId, rootPath, path]);

  const conceptKey = (rootPath: string) => JSON.stringify(['hbtcity-concepts', projectId, rootPath]);

  function saveConcepts(next: CityEdge[]) {
    if (!tree) return;
    try {
      localStorage.setItem(conceptKey(tree.root), JSON.stringify(next));
      setConcepts(next);
      setConceptError('');
    } catch { setConceptError('บันทึกเส้นคอนเซปต์ไม่สำเร็จ'); }
  }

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

  async function load(path: string, term: string, refresh = false, offset = 0, working = tree?.working ?? false, local = tree?.local ?? false) {
    const serial = ++request.current;
    setBusy(true);
    setStatus('');
    try {
      const imported = local ? (refresh ? await readProjectRepository(projectId) : repository) : undefined;
      if (local && !imported) throw new Error('ยังไม่มีสำเนา เปิด Terminal แล้วกดนำเข้าโปรเจกต์');
      if (!local && (refresh || !tree)) {
        const health = await terminalRequest<{ capabilities?: string[] }>('GET', '/health');
        if (working && !health.capabilities?.includes('hbtcity-working-v1')) {
          throw new Error('ชุดทดลองต้องใช้บริการ Terminal รุ่นใหม่');
        }
        if (!health.capabilities?.includes('hbtcity-v1')) {
          throw new Error('บริการ Terminal รุ่นเดิม: หยุดบริการในแท็บ Termux เดิม แล้วใช้ปุ่มเตรียม Terminal เพื่อเริ่มรุ่นใหม่');
        }
      }
      const data = imported ? projectTree(imported, path, term, offset) : await terminalRequest<Tree>('POST', '/city/tree', {
        root: refresh || !tree ? root.trim() || DEFAULT_ROOT : tree.root,
        revision: refresh ? '' : tree?.revision || '', path, query: term, offset, working,
      });
      if (serial !== request.current) return;
      setRepository(imported);
      setTree(offset && tree ? { ...data, entries: [...tree.entries, ...data.entries] } : { ...data, working });
      setFolder(path);
      if (refresh) {
        try {
          const stored: unknown = JSON.parse(localStorage.getItem(conceptKey(data.root)) || '[]');
          setConcepts(Array.isArray(stored) ? stored.filter(edge => edge?.kind === 'concept'
            && typeof edge.source === 'string' && typeof edge.target === 'string'
            && typeof edge.evidence === 'string') : []);
        } catch { setConcepts([]); }
        setConceptError('');
      }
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
      if (!local) {
        try { localStorage.setItem(rootKey, data.root); } catch { /* path can be reentered */ }
      }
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
    setFileVersion('');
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
      setFileError('เปิดเอดิเตอร์ได้เฉพาะไฟล์ข้อความ UTF-8 ไม่เกิน 32 KiB');
      return;
    }
    try {
      const data = repository ? { content: await projectText(repository.files[entry.path]), version: repository.version }
        : await terminalRequest<{ content: string; version?: string }>('POST', '/city/file', {
        root: tree.root, path: entry.path, revision: tree.revision, working: tree.working,
      });
      if (serial === preview.current) { setContent(data.content); setLoadedText(true); setFileVersion(repository ? data.version ?? '' : ''); }
    } catch (error) {
      if (serial === preview.current) setFileError(error instanceof Error ? error.message : 'อ่านไฟล์ไม่สำเร็จ');
    }
  }

  async function openFlow(path: string, localRepository = repository) {
    if (!tree) return;
    const serial = ++graphRequest.current;
    setGraphBusy(true);
    setGraphOpen(true);
    setGraphError('');
    setFlowChange('');
    if (graph?.focus !== path) setGraph(undefined);
    try {
      const data = localRepository ? await projectFlow(localRepository, path) : await terminalRequest<CityGraph>('POST', '/city/flow', {
        root: tree.root, revision: tree.revision, path, working: tree.working,
      });
      if (serial === graphRequest.current) {
        if ((tree.working || tree.local) && graph?.focus === path) {
          const edgeKey = (edge: CityEdge) => JSON.stringify([edge.source, edge.target, edge.kind]);
          const previous = new Set(graph.edges.map(edgeKey));
          const current = new Set(data.edges.map(edgeKey));
          const added = [...current].filter(key => !previous.has(key)).length;
          const removed = [...previous].filter(key => !current.has(key)).length;
          setFlowChange(`ผลเทียบผังรอบก่อน · เพิ่ม ${added} เส้น · หาย ${removed} เส้น`);
        }
        setGraph(data);
      }
    } catch (e) {
      if (serial === graphRequest.current) setGraphError(e instanceof Error ? e.message : 'อ่านโฟลวไม่สำเร็จ');
    } finally {
      if (serial === graphRequest.current) setGraphBusy(false);
    }
  }

  async function saveFile() {
    if (!repository || !picked || !editor || !fileVersion) return;
    const text = content.includes('\r\n') && !content.replace(/\r\n/g, '').includes('\n')
      ? editor.text.replace(/\n/g, '\r\n') : editor.text;
    setSavingFile(true);
    setEditorError('');
    try {
      const next = await editProjectFile(repository, picked.path, text);
      setRepository(next);
      setFileVersion(next.version);
      setContent(text);
      setEditor({ text, editing: false });
      if (graphOpen && graph) void openFlow(graph.focus, next);
    } catch (error) {
      setEditorError(error instanceof Error ? error.message : 'บันทึกไฟล์ไม่สำเร็จ');
    } finally {
      setSavingFile(false);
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
  return <><SplitLayout60_40 previewKey="w3.personal.hbtcity.preview" defaultPreview={15} showTools={false}
    topLeft={<div className="space-y-3 p-3">
      <h3 className="font-bold">ตั้งค่า HBTCity</h3>
      <label className="block">โฟลเดอร์ Git ใน Termux
        <input className={inputStyle} value={root} onChange={e => setRoot(e.target.value)} maxLength={4096} />
      </label>
      <button type="button" className={buttonStyle} disabled={busy || !bridge} onClick={() => { setQuery(''); void load('', '', true, 0, false, false); }}>อ่าน commit ล่าสุดในเครื่อง</button>
      <button type="button" className={buttonStyle} disabled={busy || !bridge}
        onClick={() => { setQuery(''); void load('', '', true, 0, true, false); }}>อ่านโฟลเดอร์ใน Termux</button>
      <button type="button" className={buttonStyle} disabled={!bridge} onClick={() => bridge?.prepareTerminal()}>เตรียม Terminal</button>
      <p>ไม่มีการ pull, push หรือส่งข้อมูลออกจากเครื่อง</p>
      <p>ตึกคือโฟลเดอร์ ห้องคือไฟล์ ส่วนเขตในเอกสารเมืองไม่ใช่การจัดหมวดอัตโนมัติ</p>
    </div>}
    topRight={<div className="space-y-3 p-3">
      <h2 className="text-xl font-bold">HBTCity</h2>
      <button type="button" className={buttonStyle} disabled={busy}
        onClick={() => { setQuery(''); void load('', '', true, 0, false, true); }}>สำเนาในโปรเจกต์</button>
      {!bridge && <p>เปิดในแอป Android เพื่ออ่าน Git ใน Termux</p>}
      {!tree && bridge && <button type="button" className={buttonStyle} disabled={busy} onClick={() => void load('', '', true)}>เปิดแผนที่จาก Git ในเครื่อง</button>}
      {!tree && <p className="text-sm">ถ้ารีโป้อยู่คนละโฟลเดอร์ ให้เปิด «รายการ / เพิ่ม» เพื่อเปลี่ยนพาธ</p>}
      {status && <p role="status">{status}</p>}
      {busy && <p role="status">กำลังเปิดแหล่งข้อมูล…</p>}
      {tree && graphOpen && <div className="space-y-2">
        <button type="button" className={buttonStyle} onClick={closeFlow}>← กลับแผนที่ตึก</button>
        {graphBusy && <p role="status">กำลังอ่านเส้นจากไฟล์…</p>}
        {graphError && <p role="status">{graphError}</p>}
        {graphError && <button type="button" className={buttonStyle} disabled={!bridge} onClick={() => bridge?.prepareTerminal()}>เตรียม Terminal</button>}
        {graph && (tree.working || tree.local) && <button type="button" className={buttonStyle} disabled={graphBusy}
          onClick={() => void openFlow(graph.focus)}>วิเคราะห์ใหม่</button>}
        {flowChange && <p role="status">{flowChange}</p>}
        {graph && (tree.working || tree.local) && <form className="space-y-1" onSubmit={e => {
          e.preventDefault();
          const target = conceptTarget.trim();
          if (!target || target === graph.focus) return;
          saveConcepts([...concepts.filter(edge => edge.source !== graph.focus || edge.target !== target),
            { source: graph.focus, target, kind: 'concept', evidence: conceptLabel.trim(), line: 0 }]);
          setConceptTarget('');
          setConceptLabel('');
        }}>
          <label className="block">ปลายทางของ {graph.focus}
            <input className={inputStyle} value={conceptTarget} onChange={e => setConceptTarget(e.target.value)}
              maxLength={4096} placeholder="พาธไฟล์หรือชื่อโหนดคอนเซปต์" required />
          </label>
          <input className={inputStyle} value={conceptLabel} onChange={e => setConceptLabel(e.target.value)}
            maxLength={120} aria-label="ชื่อข้อมูลบนเส้น" placeholder="ชื่อข้อมูลบนเส้น เช่น request" />
          <button className={buttonStyle}>เพิ่มเส้นคอนเซปต์</button>
          {conceptError && <p role="alert">{conceptError}</p>}
        </form>}
        {graph && <CityFlow data={tree.working || tree.local ? { ...graph, edges: [...graph.edges,
          ...concepts.filter(edge => edge.source === graph.focus || edge.target === graph.focus)] } : graph}
          onRemoveConcept={edge => saveConcepts(concepts.filter(item => item !== edge))} onSelect={path=>void openFlow(path)}
          onOpen={path=>void pick({path, kind:'file', readable:true})} />}
      </div>}
      {tree && !graphOpen && <>
        <p className="break-all text-sm">{tree.local ? 'สำเนาในโปรเจกต์' : tree.working ? 'โฟลเดอร์ใน Termux' : 'Commit ' + tree.revision.slice(0, 12)} · {tree.total.toLocaleString()} {activeQuery ? 'รายการที่พบ' : 'รายการในโฟลเดอร์'}</p>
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
        {loadedText && <button type="button" className={buttonStyle} onClick={() => {
          setEditorError(''); setEditor({ text: content, editing: false });
        }}>อ่านเต็มจอ</button>}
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
  />
    {editor && <section role="dialog" aria-modal="true" aria-label="ไฟล์เต็มจอ"
      className="fixed inset-0 z-[100] flex flex-col gap-2 bg-slate-950 p-3 text-slate-100">
      <header className="flex flex-wrap items-center gap-2">
        <button type="button" className={buttonStyle} disabled={savingFile} onClick={() => {
          if (editor.text !== (editor.editing ? content.replace(/\r\n/g, '\n') : content) && !window.confirm('ปิดไฟล์โดยไม่บันทึกการแก้ไขหรือไม่?')) return;
          setEditor(undefined);
        }}>กลับ</button>
        {fileVersion && !editor.editing && <button type="button" className={buttonStyle}
          onClick={() => setEditor({ text: editor.text.replace(/\r\n/g, '\n'), editing: true })}>แก้ไข</button>}
        {editor.editing && <button type="button" className={buttonStyle} disabled={savingFile || editor.text === content.replace(/\r\n/g, '\n')}
          onClick={() => void saveFile()}>บันทึกในโปรเจกต์</button>}
        <span className="break-all">{picked?.path}</span>
      </header>
      {editorError && <p role="alert">{editorError}</p>}
      {editor.editing ? <textarea aria-label="เนื้อหาไฟล์" spellCheck={false} disabled={savingFile}
        className="min-h-0 flex-1 resize-none bg-transparent p-2 font-mono"
        value={editor.text} onChange={e => setEditor({ text: e.target.value, editing: true })} />
        : <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words">{editor.text}</pre>}
    </section>}
  </>;
}
