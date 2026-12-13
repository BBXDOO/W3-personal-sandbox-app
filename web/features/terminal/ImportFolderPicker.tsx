import { useEffect, useState } from 'react';
import { terminalRequest } from './terminalClient';

type FolderPage = {
  root: string;
  entries: { path: string; kind: 'file' | 'folder' }[];
  nextOffset: number | null;
};

export default function ImportFolderPicker({ source, onClose, onImport }: {
  source: string;
  onClose(): void;
  onImport(root: string, paths?: string[]): void;
}) {
  const [location, setLocation] = useState({ path: '', offset: 0 });
  const [root, setRoot] = useState(source);
  const [folders, setFolders] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    const load = async () => {
      setBusy(true);
      setError('');
      try {
        const health = await terminalRequest<{ capabilities: string[] }>('GET', '/health');
        if (!health.capabilities.includes('hbtcity-export-folders-v1')) {
          throw new Error('หยุดบริการ Terminal เดิมใน Termux แล้วเริ่มบริการรุ่นใหม่ก่อนนำเข้าโฟลเดอร์');
        }
        const page = await terminalRequest<FolderPage>('POST', '/city/tree',
          { root: source, path: location.path, offset: location.offset, working: true });
        if (!active) return;
        const paths = page.entries.filter(entry => entry.kind === 'folder').map(entry => entry.path);
        setRoot(page.root);
        setFolders(current => location.offset ? [...current, ...paths] : paths);
        setNext(page.nextOffset);
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : 'เปิดรายการโฟลเดอร์ไม่สำเร็จ');
      } finally {
        if (active) setBusy(false);
      }
    };
    void load();
    return () => { active = false; };
  }, [source, location]);

  const navigate = (path: string) => {
    setBusy(true);
    setFolders([]);
    setNext(null);
    setLocation({ path, offset: 0 });
  };
  return <div className="terminal-dialog-backdrop">
    <section className="terminal-dialog" role="dialog" aria-modal="true" aria-labelledby="import-folder-title">
      <h2 id="import-folder-title">เลือกโฟลเดอร์นำเข้า</h2>
      <p className="break-all">{root}{location.path ? '/' + location.path : ''}</p>
      {location.path && <button type="button" disabled={busy}
        onClick={() => navigate(location.path.split('/').slice(0, -1).join('/'))}>← โฟลเดอร์แม่</button>}
      {error && <p role="alert">{error}</p>}
      {busy && <p role="status">กำลังอ่านโฟลเดอร์…</p>}
      {!busy && !error && !folders.length && next === null && <p>ไม่มีโฟลเดอร์ย่อย</p>}
      <ul className="max-h-[38vh] space-y-1 overflow-auto">
        {folders.map(path => <li key={path} className="flex items-center justify-between gap-2">
          <label className="min-w-0 break-all">
            <input type="checkbox" className="mr-2" checked={selected.includes(path)}
              disabled={busy || (selected.length >= 100 && !selected.includes(path))}
              onChange={event => setSelected(event.target.checked ? [...selected, path] : selected.filter(item => item !== path))} />
            {path.split('/').at(-1)}
          </label>
          <button type="button" disabled={busy} onClick={() => navigate(path)} aria-label={'เปิด ' + path}>เปิด</button>
        </li>)}
      </ul>
      {next !== null && <button type="button" disabled={busy}
        onClick={() => setLocation({ ...location, offset: next })}>ดูโฟลเดอร์เพิ่ม</button>}
      <p>หนึ่งรอบนำเข้าได้สูงสุด 64 MiB</p>
      <p>ไฟล์พาธซ้ำจะใช้ฉบับจาก Termux รอบนี้</p>
      {selected.length > 0 && <ul className="max-h-[12vh] overflow-auto text-sm">
        {selected.map(path => <li key={path} className="break-all">
          <button type="button" onClick={() => setSelected(current => current.filter(item => item !== path))}
            aria-label={'เอา ' + path + ' ออกจากรายการ'}>× {path}</button>
        </li>)}
      </ul>}
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={onClose}>ยกเลิก</button>
        <button type="button" disabled={busy || !!error || !!location.path || !!selected.length}
          onClick={() => onImport(root)}>นำเข้าทั้งรูท</button>
        <button type="button" disabled={busy || !selected.length || !!error}
          onClick={() => onImport(root, selected)}>นำเข้า {selected.length} โฟลเดอร์</button>
      </div>
    </section>
  </div>;
}
