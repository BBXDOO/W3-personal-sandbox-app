import { unzip } from 'fflate';
import { terminalRequest } from '../terminal/terminalClient';
import type { CityEdge, CityGraph } from './CityFlow';

export type ProjectRepository = {
  id: string;
  root: string;
  version: string;
  folders: string[];
  files: Record<string, Blob>;
};

const TEXT_LIMIT = 32768;
const decoder = new TextDecoder('utf-8', { fatal: true });
const flowFile = /\.(?:md|markdown|[cm]?jsx?|tsx?)$/i;

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('w3-project-repositories', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('repositories', { keyPath: 'id' });
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

export async function readProjectRepository(id: string): Promise<ProjectRepository | undefined> {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction('repositories').objectStore('repositories').get(id);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally { db.close(); }
}

async function saveRepository(repo: ProjectRepository, previous?: string) {
  const db = await database();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('repositories', 'readwrite');
      const store = transaction.objectStore('repositories');
      const check = store.get(repo.id);
      check.onsuccess = () => {
        if (check.result?.version !== previous) transaction.abort();
        else store.put(repo);
      };
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error || new Error('สำเนาโครงการเปลี่ยน กรุณาเปิดใหม่'));
    });
  } finally { db.close(); }
}

export async function appendProjectRepository(id: string, root: string, selected: string[] | undefined,
  progress: (percent: number) => void) {
  const previous = await readProjectRepository(id);
  const health = await terminalRequest<{ capabilities: string[] }>('GET', '/health');
  if (!health.capabilities.includes('hbtcity-export-folders-v1')) {
    throw new Error('หยุดบริการ Terminal เดิมใน Termux แล้วเริ่มบริการรุ่นใหม่ก่อนนำเข้าโฟลเดอร์');
  }
  const archive = await terminalRequest<{ key: string; root: string; bytes: number; count: number }>(
    'POST', '/city/export', { root, folders: selected }, 40000);
  try {
    if (!Number.isSafeInteger(archive.bytes) || archive.bytes < 22 || archive.bytes > 72 * 1024 * 1024) {
      throw new Error('ขนาดชุดนำเข้าไม่ถูกต้อง');
    }
    const bytes = new Uint8Array(archive.bytes);
    for (let offset = 0; offset < bytes.length;) {
      const page = await terminalRequest<{ data: string }>('POST', '/city/export-page', { key: archive.key, offset });
      const decoded = atob(page.data);
      if (!decoded.length || offset + decoded.length > bytes.length) throw new Error('ข้อมูลนำเข้าไม่ครบ');
      for (let i = 0; i < decoded.length; i++) bytes[offset + i] = decoded.charCodeAt(i);
      offset += decoded.length;
      progress(Math.floor(100 * offset / bytes.length));
    }
    const entries = await new Promise<Record<string, Uint8Array>>((resolve, reject) => {
      unzip(bytes, (error, result) => error ? reject(error) : resolve(result));
    });
    const files: Record<string, Blob> = Object.create(null);
    const folders: string[] = [];
    for (const [name, data] of Object.entries(entries)) {
      if (!name.startsWith('repo/')) throw new Error('พาธนำเข้าไม่ถูกต้อง');
      const path = name.slice(5).replace(/\/$/, '');
      if (path.split('/').some(part => ['', '.', '..', '.git'].includes(part))) throw new Error('พาธนำเข้าไม่ถูกต้อง');
      if (name.endsWith('/')) folders.push(path);
      else files[path] = new Blob([Uint8Array.from(data)]);
    }
    const nextFiles = { ...previous?.files, ...files };
    const nextFolders = new Set([...(previous?.folders ?? []), ...folders]);
    for (const folder of nextFolders) {
      if (Object.hasOwn(nextFiles, folder)) {
        throw new Error(`พาธชนกันระหว่างไฟล์กับโฟลเดอร์: ${folder}`);
      }
    }
    await saveRepository({ id, root: previous?.root ?? archive.root, version: crypto.randomUUID(),
      files: nextFiles, folders: [...nextFolders] }, previous?.version);
    return archive.count;
  } finally {
    void terminalRequest('POST', '/city/export-close', { key: archive.key }).catch(() => {});
  }
}

export async function projectText(blob?: Blob) {
  if (!blob || blob.size > TEXT_LIMIT) throw new Error('เปิดเอดิเตอร์ได้เฉพาะไฟล์ข้อความ UTF-8 ไม่เกิน 32 KiB');
  const bytes = await blob.arrayBuffer();
  const text = decoder.decode(bytes);
  if (text.includes('\0')) throw new Error('ไฟล์นี้เป็นไบนารี');
  return text;
}

export async function editProjectFile(repo: ProjectRepository, path: string, text: string) {
  const original = repo.files[path];
  if (!original) throw new Error('ไม่พบไฟล์ในสำเนาโปรเจกต์');
  const header = new Uint8Array(await original.slice(0, 3).arrayBuffer());
  const bom = header[0] === 239 && header[1] === 187 && header[2] === 191 ? '\uFEFF' : '';
  const blob = new Blob([bom, text]);
  if (blob.size > TEXT_LIMIT || text.includes('\0')) throw new Error('ไฟล์ต้องเป็นข้อความ UTF-8 ไม่เกิน 32 KiB');
  const next = { ...repo, files: { ...repo.files, [path]: blob }, version: crypto.randomUUID() };
  await saveRepository(next, repo.version);
  return next;
}

function resolveReference(path: string, reference: string, files: Set<string>, variants: string[]) {
  if (/^(?:[a-z][a-z\d+.-]*:|\/|#)/i.test(reference)) return;
  let spec: string;
  try { spec = decodeURIComponent(reference.split(/[?#]/)[0]); } catch { return; }
  const parts = path.split('/').slice(0, -1);
  for (const part of spec.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return;
      parts.pop();
    } else parts.push(part);
  }
  return variants.map(suffix => parts.join('/') + suffix).find(candidate => files.has(candidate));
}

export async function projectFlow(repo: ProjectRepository, focus: string): Promise<CityGraph> {
  const known = new Set(Object.keys(repo.files));
  const candidates = [focus, ...[...known].filter(path => path !== focus && flowFile.test(path))];
  const edges = new Map<string, CityEdge>();
  const scan = candidates.slice(0, 500);
  for (const path of scan) {
    if (!flowFile.test(path)) continue;
    let text: string;
    try { text = await projectText(repo.files[path]); } catch { continue; }
    const markdown = /\.markdown$|\.md$/i.test(path);
    const pattern = markdown ? /(?<!!)\[[^\]\n]+\]\(\s*(?:<([^>\n]+)>|([^\s)]+))/g
      : /^[ \t]*(?:import|export)\s+(?:[^;'"\\]{0,500}?\bfrom\s+)?['"](\.{1,2}\/[^'"\n]+)['"]/gm;
    const kind = markdown ? 'link' : 'import';
    const variants = markdown ? [''] : ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js'];
    if (markdown) text = text.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[^\n]*$/gm, block => block.replace(/[^\n]/g, ' '));
    for (const match of text.matchAll(pattern)) {
      const target = resolveReference(path, match[1] || match[2], known, variants);
      if (!target || target === path || (path !== focus && target !== focus)) continue;
      const key = JSON.stringify([path, target, kind]);
      if (!edges.has(key)) edges.set(key, { source: path, target, kind, evidence: path, line: text.slice(0, match.index).split('\n').length });
    }
  }
  return { focus, revision: repo.version, edges: [...edges.values()].slice(0, 48),
    partial: candidates.length > scan.length || edges.size > 48, sourceSkipped: !flowFile.test(focus) };
}
