"""Authenticated, loopback-only PTY transport for the Android Sandbox bridge."""
import argparse
import ast
import base64
import fcntl
import hashlib
import hmac
import json
import os
from pathlib import Path
import posixpath
import pty
import re
import signal
import shutil
import stat
import struct
import subprocess
import tempfile
import termios
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlsplit
import uuid
import zipfile

BUFFER_SIZE = 1024 * 1024
FILE_LIMIT = 32768
PAGE_SIZE = 100


def workspace_path(body, default_root):
    root_name, name = body.get('root', default_root), body.get('path', '')
    if not isinstance(root_name, str) or not isinstance(name, str) or len(root_name) > 4096 or len(name) > 4096:
        raise ValueError('Invalid workspace path')
    root = Path(root_name).expanduser().resolve(strict=True)
    if not root.is_dir():
        raise ValueError('Workspace root must be a folder')
    path = (root / name).resolve(strict=True)
    if not path.is_relative_to(root):
        raise ValueError('Path is outside the workspace folder')
    return root, path


def list_files(body, default_root):
    root, path = workspace_path(body, default_root)
    if not path.is_dir():
        raise ValueError('Select a folder')
    offset = body.get('offset', 0)
    if type(offset) is not int or offset < 0:
        raise ValueError('Invalid file offset')
    entries = []
    with os.scandir(path) as directory:
        for item in directory:
            # Do not follow links outside the selected workspace.
            try:
                target = Path(item.path).resolve(strict=True)
                allowed = target.is_relative_to(root)
                kind = 'folder' if allowed and target.is_dir() else 'file'
                readable = allowed and (target.is_dir() or target.is_file())
            except (OSError, RuntimeError):
                kind, readable = 'file', False
            entries.append(dict(name=item.name, kind=kind, readable=readable))
    entries.sort(key=lambda item: (item['kind'] != 'folder', item['name'].casefold(), item['name']))
    return dict(root=str(root), path=str(path.relative_to(root)),
                entries=entries[offset:offset + PAGE_SIZE],
                nextOffset=offset + PAGE_SIZE if offset + PAGE_SIZE < len(entries) else None)


def read_file(body, default_root):
    root, path = workspace_path(body, default_root)
    # O_NONBLOCK avoids hanging on FIFOs; fstat also rejects devices and sockets.
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValueError('Only regular text files can be opened')
        data = source.read(FILE_LIMIT + 1)
    if len(data) > FILE_LIMIT:
        raise ValueError('File exceeds 32 KiB; open it in the shell')
    if b'\0' in data:
        raise ValueError('Binary file; open it with a suitable tool in the shell')
    return dict(root=str(root), path=str(path.relative_to(root)), content=data.decode('utf-8-sig'),
                size=len(data))


# HBTCity uses local Git without shell or remote fetch.
def city_git(root, *args, literal=True):
    env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
    env.update(GIT_NO_LAZY_FETCH='1', GIT_NO_REPLACE_OBJECTS='1', GIT_TERMINAL_PROMPT='0',
               GIT_CONFIG_GLOBAL='/dev/null', GIT_CONFIG_NOSYSTEM='1')
    return subprocess.check_output(
        ['git', *(['--literal-pathspecs'] if literal else ()), '-c', 'protocol.allow=never', '-C', str(root), *args],
        env=env, stderr=subprocess.DEVNULL, timeout=3)


def city_root(body):
    chosen = body.get('root', '~/W3_HB_team_BXCGICOG')
    if not isinstance(chosen, str) or not chosen.strip() or len(chosen) > 4096:
        raise ValueError('ระบุโฟลเดอร์ Git ใน Termux')
    root = Path(chosen).expanduser().resolve(strict=True)
    if not root.is_dir() or Path(os.fsdecode(city_git(root, 'rev-parse', '--show-toplevel').rstrip(b'\n'))).resolve() != root:
        raise ValueError('เลือกโฟลเดอร์รากของรีโป้ Git')
    return root


EXPORT_LIMIT = 64 * 1024 * 1024
EXPORT_PAGE = 180000


def city_export_folders(root, requested):
    if requested is None:
        return [root]
    if not isinstance(requested, list) or not 1 <= len(requested) <= 100:
        raise ValueError('เลือกโฟลเดอร์ที่จะนำเข้า 1 ถึง 100 รายการ')
    folders = set()
    for name in requested:
        if (not isinstance(name, str) or len(name) > 4096 or '\0' in name
                or any(part in ('', '.', '..', '.git') for part in name.split('/'))):
            raise ValueError('พาธโฟลเดอร์นำเข้าไม่ถูกต้อง')
        folder = city_local_path(root, name)
        if not folder.is_dir():
            raise ValueError('เลือกโฟลเดอร์ภายในรีโป้')
        folders.add(folder)
    return [folder for folder in sorted(folders) if folders.isdisjoint(folder.parents)]


def raise_walk_error(error):
    raise error


def city_export(body, action):
    if action == 'export':
        root = city_root(body)
        folders = city_export_folders(root, body.get('folders'))
        key = uuid.uuid4().hex
        archive = Path(tempfile.gettempdir()) / ('w3-city-' + key)
        total = count = 0
        deadline = time.monotonic() + 30
        try:
            with zipfile.ZipFile(archive, 'x', zipfile.ZIP_DEFLATED, compresslevel=1) as output:
                archived_folders = {root}
                for folder, dirs, files in (
                    entry for start in folders for entry in os.walk(start, onerror=raise_walk_error)
                ):
                    parent = Path(folder)
                    dirs[:] = [name for name in sorted(dirs)
                               if name != '.git' and not (parent / name).is_symlink()]
                    missing = [directory for directory in (parent, *parent.parents)
                               if directory.is_relative_to(root) and directory not in archived_folders]
                    for directory in reversed(missing):
                        output.writestr('repo/' + directory.relative_to(root).as_posix() + '/', b'')
                        archived_folders.add(directory)
                        count += 1
                    for name in sorted(files):
                        if name == '.git' or (parent / name).is_symlink():
                            continue
                        path = city_local_path(root, (parent / name).relative_to(root).as_posix())
                        if not path.is_file():
                            continue
                        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
                            info = os.fstat(stream.fileno())
                            if not stat.S_ISREG(info.st_mode):
                                continue
                            if time.monotonic() > deadline or total + info.st_size > EXPORT_LIMIT or count >= 20000:
                                raise ValueError('ชุดนำเข้าเกิน 64 MiB, 20,000 รายการ หรือใช้เวลานานเกินไป')
                            data = stream.read(EXPORT_LIMIT - total + 1)
                        total += len(data)
                        if total > EXPORT_LIMIT:
                            raise ValueError('ชุดนำเข้าเกิน 64 MiB')
                        output.writestr('repo/' + path.relative_to(root).as_posix(), data)
                        count += 1
                    if count >= 20000 or time.monotonic() > deadline:
                        raise ValueError('ชุดนำเข้าเกิน 20,000 รายการ หรือใช้เวลานานเกินไป')
        except BaseException:
            archive.unlink(missing_ok=True)
            raise
        expiry = threading.Timer(300, lambda: archive.unlink(missing_ok=True))
        expiry.daemon = True
        expiry.start()
        return dict(key=key, root=str(root), bytes=archive.stat().st_size, count=count)

    key = body.get('key')
    if not isinstance(key, str) or not re.fullmatch(r'[a-f0-9]{32}', key):
        raise ValueError('Invalid export key')
    archive = Path(tempfile.gettempdir()) / ('w3-city-' + key)
    if action == 'export-close':
        archive.unlink(missing_ok=True)
        return dict(ok=True)
    offset = body.get('offset', 0)
    if type(offset) is not int or offset < 0:
        raise ValueError('Invalid export offset')
    with archive.open('rb') as stream:
        stream.seek(offset)
        return dict(data=base64.b64encode(stream.read(EXPORT_PAGE)).decode('ascii'))


def city_snapshot(body, read=False, flow=False, write=False):
    root = city_root(body)
    path = body.get('path', '')
    if (not isinstance(path, str) or len(path) > 4096 or '\0' in path
            or (path and any(part in ('', '.', '..') for part in path.split('/')))):
        raise ValueError('Invalid Git path')
    if body.get('working') is True:
        return city_working(root, path, body, read, flow, write)
    if write:
        raise ValueError('เลือกชุดทดลองก่อนบันทึก')
    revision = body.get('revision', '')
    if revision and (not isinstance(revision, str) or not re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}', revision)):
        raise ValueError('Invalid Git revision')
    if (read or flow) and not revision:
        raise ValueError('Select a snapshot first')
    sha = city_git(root, 'rev-parse', '--verify', (revision or 'HEAD') + '^{commit}').decode().strip()
    if revision and revision != sha:
        raise ValueError('Invalid Git commit')
    if flow:
        return city_flow(root, sha, path)
    if read:
        if not path:
            raise ValueError('Select a regular text file')
        raw = city_git(root, 'ls-tree', '-z', sha, '--', path)
        meta, sep, name = raw.removesuffix(b'\0').partition(b'\t')
        parts = meta.split()
        if not sep or name != os.fsencode(path) or len(parts) != 3 or parts[0] not in (b'100644', b'100755') or parts[1] != b'blob':
            raise ValueError('เปิดได้เฉพาะไฟล์ข้อความปกติที่อยู่ใน commit')
        oid = parts[2].decode()
        if int(city_git(root, 'cat-file', '-s', oid)) > FILE_LIMIT:
            raise ValueError('ไฟล์ใหญ่กว่า 32 KiB โปรดเปิดใน Terminal')
        data = city_git(root, 'cat-file', 'blob', oid)
        if b'\0' in data:
            raise ValueError('ไม่สามารถพรีวิวไฟล์ไบนารี')
        return dict(revision=sha, path=path, content=data.decode('utf-8-sig'))
    query, offset = body.get('query', ''), body.get('offset', 0)
    if not isinstance(query, str) or len(query) > 256 or type(offset) is not int or offset < 0:
        raise ValueError('Invalid search')
    # Directory browse is one level; search walks the committed tree.
    tree = sha + (':' + path if path and not query else '')
    args = ['ls-tree', '-z', '-l']
    if query:
        args += ['-r', '-t']
    raw = city_git(root, *args, tree)
    rows = []
    for row in raw.split(b'\0'):
        if not row:
            continue
        meta, name = row.split(b'\t', 1)
        try:
            name = name.decode('utf-8')
        except UnicodeDecodeError:
            continue
        mode, kind, _oid, size = meta.decode().split()
        if query and query.casefold() not in name.casefold():
            continue
        full = path + '/' + name if path and not query else name
        rows.append(dict(path=full, kind='folder' if kind == 'tree' else 'file',
                         readable=mode in ('100644', '100755') and size.isdigit() and int(size) <= FILE_LIMIT))
    rows.sort(key=lambda x: (x['kind'] != 'folder', x['path'].casefold(), x['path']))
    return city_page(root, sha, rows, offset)


def city_page(root, sha, rows, offset):
    # Keep each response under the Android bridge's response limit even for long paths.
    page = []
    size = 0
    for entry in rows[offset:offset + PAGE_SIZE]:
        size += len(json.dumps(entry))
        if size > 180000:
            break
        page.append(entry)
    following = offset + len(page)
    return dict(root=str(root), revision=sha, entries=page, total=len(rows),
                nextOffset=following if following < len(rows) else None)


def city_local_path(root, path):
    target = root / path
    if '.git' in path.split('/') or target.resolve(strict=True) != target:
        raise ValueError('พาธต้องอยู่ในชุดทดลองและเปิดผ่านไฟล์จริง')
    return target


def city_local_text(target):
    fd = os.open(target, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError('เลือกไฟล์ข้อความปกติ')
        data = stream.read(FILE_LIMIT + 1)
    if len(data) > FILE_LIMIT or b'\0' in data:
        raise ValueError('เปิดได้เฉพาะไฟล์ข้อความ UTF-8 ขนาดไม่เกิน 32 KiB')
    data.decode('utf-8-sig')
    return data


def city_working(root, path, body, read, flow, write):
    target = city_local_path(root, path)
    if flow:
        return city_local_flow(root, path)
    if read or write:
        data = city_local_text(target)
        version = hashlib.sha256(data).hexdigest()
        if read:
            return dict(content=data.decode('utf-8-sig'), version=version)
        content = body.get('content')
        if not isinstance(content, str) or '\0' in content:
            raise ValueError('เนื้อหาต้องเป็นข้อความ')
        new_data = content.encode('utf-8-sig' if data.startswith(b'\xef\xbb\xbf') else 'utf-8')
        if len(new_data) > FILE_LIMIT:
            raise ValueError('ไฟล์ใหญ่กว่า 32 KiB')
        if body.get('version') != version:
            raise ValueError('ไฟล์เปลี่ยนใน Termux แล้ว คัดลอกงานที่แก้ไว้แล้วเปิดไฟล์ใหม่')
        with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as temp:
            temp_path = Path(temp.name)
        try:
            temp_path.write_bytes(new_data)
            temp_path.chmod(stat.S_IMODE(target.stat().st_mode))
            if city_local_text(city_local_path(root, path)) != data:
                raise ValueError('ไฟล์เปลี่ยนใน Termux ระหว่างบันทึก')
            temp_path.replace(target)
        finally:
            temp_path.unlink(missing_ok=True)
        return dict(version=hashlib.sha256(new_data).hexdigest())
    query, offset = body.get('query', ''), body.get('offset', 0)
    if not isinstance(query, str) or len(query) > 256 or type(offset) is not int or offset < 0:
        raise ValueError('Invalid search')
    rows = []
    folders = os.walk(root) if query else [(target, [], [])]
    for folder, directories, _ in folders:
        directories[:] = [name for name in directories if name != '.git']
        for item in Path(folder).iterdir():
            name = item.relative_to(root).as_posix()
            if item.name == '.git' or item.is_symlink() or query.casefold() not in name.casefold():
                continue
            try:
                info = item.stat(follow_symlinks=False)
            except FileNotFoundError:
                continue
            kind = 'folder' if stat.S_ISDIR(info.st_mode) else 'file'
            rows.append(dict(path=name, kind=kind,
                             readable=stat.S_ISREG(info.st_mode) and info.st_size <= FILE_LIMIT))
    rows.sort(key=lambda row: (row['kind'] != 'folder', row['path'].casefold(), row['path']))
    return city_page(root, '', rows, offset)


FLOW_FILE_TYPES = ('.md', '.markdown', '.py', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs')
FLOW_EDGE_LIMIT = 48
FLOW_SCAN_LIMIT = 40


def flow_path(directory, spec, known, variants=('',), root_first=False):
    """Resolve a literal reference to an existing regular tracked path."""
    if not spec or '\\' in spec or re.match(r'^(?:[A-Za-z][A-Za-z0-9+.-]*:|//|#)', spec):
        return None
    spec = unquote(spec.split('#', 1)[0].split('?', 1)[0])
    if not spec or '\0' in spec:
        return None
    if spec.startswith('/'):
        bases = (spec.lstrip('/'),)
    elif spec.startswith('.'):
        bases = (posixpath.join(directory, spec),)
    elif root_first:
        bases = (spec, posixpath.join(directory, spec))
    else:
        bases = (posixpath.join(directory, spec),)
    for base in bases:
        base = posixpath.normpath(base)
        if base in ('.', '..') or base.startswith('../'):
            continue
        for suffix in variants:
            if base + suffix in known:
                return base + suffix
    return None


def flow_refs(path, content, known):
    parent = posixpath.dirname(path)
    if path.lower().endswith(('.md', '.markdown')):
        fenced, front, derived = '', False, False
        for line_no, line in enumerate(content.splitlines(), 1):
            short = line.strip()
            if line_no == 1 and short == '---':
                front = True
                continue
            if front:
                if short == '---':
                    front = derived = False
                    continue
                header = re.match(r'^DERIVED_FROM:\s*(.*)$', line)
                if header:
                    derived = not header[1] or header[1] == '['
                    for value in header[1].strip('[] ').split(',') if header[1] != '[' else ():
                        dest = flow_path(parent, value.strip(" \"'"), known, root_first=True)
                        if dest and dest != path:
                            yield dict(source=dest, target=path, kind='derived', evidence=path, line=line_no)
                    continue
                m = re.match(r'^\s*-\s+(.+)$', line) if derived else None
                if m:
                    dest = flow_path(parent, m[1].strip(" \"'"), known, root_first=True)
                    if dest and dest != path:
                        yield dict(source=dest, target=path, kind='derived', evidence=path, line=line_no)
                elif short and not line[0].isspace():
                    derived = False
                continue
            marker = re.match(r'^\s*(' + chr(96)*3 + r'+|~~~+)', line)
            if marker:
                if not fenced:
                    fenced = marker[1]
                elif marker[1].startswith(fenced):
                    fenced = ''
                continue
            if fenced:
                continue
            clean = re.sub(chr(96) + r'[^' + chr(96) + r']*' + chr(96), '', line)
            for m in re.finditer(r'(?<!!)\[[^\]\n]+\]\(\s*(?:<([^>\n]+)>|([^\s)]+))', clean):
                dest = flow_path(parent, m[1] or m[2], known)
                if dest and dest != path:
                    yield dict(source=path, target=dest, kind='link', evidence=path, line=line_no)
    elif path.lower().endswith('.py'):
        try:
            parsed = ast.parse(content)
        except (SyntaxError, ValueError, RecursionError):
            return
        for node in ast.walk(parsed):
            if not isinstance(node, (ast.Import, ast.ImportFrom)):
                continue
            if isinstance(node, ast.Import):
                specs = [(x.name.replace('.', '/'), True) for x in node.names]
            else:
                mod = (node.module or '').replace('.', '/')
                stem = ('./' + '../' * (node.level - 1)) if node.level else ''
                specs = [(stem + ((mod + '/') if mod else '') + x.name, not node.level) for x in node.names if x.name != '*']
                if mod:
                    specs.append((stem + mod, not node.level))
            for spec, absolute in specs:
                variants = ('.py', '/__init__.py')
                dest = flow_path(parent, spec, known, variants, root_first=absolute)
                if not dest and absolute:
                    dest = flow_path('', 'src/' + spec, known, variants, root_first=True)
                if dest and dest != path:
                    yield dict(source=path, target=dest, kind='import', evidence=path, line=node.lineno)
    elif path.lower().endswith(FLOW_FILE_TYPES):
        content = re.sub(r'/\*.*?\*/', lambda m: ''.join('\n' if c == '\n' else ' ' for c in m[0]), content, flags=re.S)
        # Static relative imports/exports only, not aliases or dynamic expressions.
        for m in re.finditer(r"(?m)^[ \t]*(?:import|export)\s+(?:[^;'\"\\]{0,500}?\bfrom\s+)?['\"](\.{1,2}/[^'\"\n]+)['\"]", content):
            dest = flow_path(parent, m[1], known, ('', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js'))
            if dest and dest != path:
                yield dict(source=path, target=dest, kind='import', evidence=path, line=content.count('\n', 0, m.start()) + 1)


def city_local_flow(root, path):
    # Tracked and new non-ignored files participate in reference resolution.
    raw = city_git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard')
    known = set()
    for item in raw.split(b'\0'):
        try:
            name = item.decode('utf-8')
            if name and city_local_path(root, name).is_file():
                known.add(name)
        except (UnicodeError, ValueError, OSError, RuntimeError):
            continue
    known.add(path)
    leaf = posixpath.basename(path)
    stem = posixpath.splitext(leaf)[0]
    tokens = {leaf, path, stem} - {''}
    partial = False
    try:
        raw = city_git(root, 'grep', '--untracked', '-I', '-l', '-z', '-F', '--full-name',
                       *(item for token in sorted(tokens) for item in ('-e', token)), '--',
                       *(glob for suffix in FLOW_FILE_TYPES for glob in ('*' + suffix, '*' + suffix.upper())),
                       literal=False)
    except subprocess.CalledProcessError as error:
        if error.returncode != 1:
            raise
        raw = b''
    except subprocess.TimeoutExpired:
        raw = b''
        partial = True
    picked = {name.decode('utf-8', errors='replace') for name in raw.split(b'\0')}
    candidates = sorted((picked & known) - {path},
                        key=lambda name: (posixpath.dirname(name) != posixpath.dirname(path), name))
    hits = {}
    partial = partial or len(candidates) > FLOW_SCAN_LIMIT
    source_skipped = True
    for candidate in [path, *candidates[:FLOW_SCAN_LIMIT]]:
        if not candidate.lower().endswith(FLOW_FILE_TYPES):
            continue
        try:
            content = city_local_text(city_local_path(root, candidate)).decode('utf-8-sig')
        except (ValueError, OSError):
            if candidate != path:
                partial = True
            continue
        if candidate == path:
            source_skipped = False
        for edge in flow_refs(candidate, content, known):
            if path in (edge['source'], edge['target']):
                hits.setdefault((edge['source'], edge['target'], edge['kind']), edge)
    edges = []
    remaining = 150000
    for edge in hits.values():
        remaining -= len(json.dumps(edge))
        if remaining < 0 or len(edges) >= FLOW_EDGE_LIMIT:
            partial = True
            break
        edges.append(edge)
    return dict(revision='', focus=path, edges=edges, partial=partial, sourceSkipped=source_skipped)


def city_flow(root, sha, path):
    raw = city_git(root, 'ls-tree', '-r', '-z', '-l', sha)
    known = {}
    for row in raw.split(b'\0'):
        if not row:
            continue
        meta, n = row.split(b'\t', 1)
        mode, kind, oid, size = meta.decode().split()
        if kind == 'blob' and mode in ('100644', '100755'):
            try:
                known[n.decode('utf-8')] = (oid, int(size))
            except (UnicodeDecodeError, ValueError):
                pass
    if path not in known:
        raise ValueError('เลือกไฟล์ที่ Git ติดตามเพื่อดูโฟลว')
    hits, seen = [], set()
    remaining_bytes = 150000
    edge_limited = False

    def collect(candidate):
        nonlocal remaining_bytes, edge_limited
        oid, size = known[candidate]
        if size > FILE_LIMIT or not candidate.lower().endswith(FLOW_FILE_TYPES):
            return
        try:
            data = city_git(root, 'cat-file', 'blob', oid).decode('utf-8-sig')
        except UnicodeError:
            return
        for edge in flow_refs(candidate, data, known):
            if path not in (edge['source'], edge['target']):
                continue
            key = tuple(edge[k] for k in ('source', 'target', 'kind'))
            if key not in seen:
                byte_cost = len(json.dumps(edge))
                if len(hits) >= FLOW_EDGE_LIMIT or byte_cost > remaining_bytes:
                    edge_limited = True
                    return
                remaining_bytes -= byte_cost
                seen.add(key)
                hits.append(edge)

    collect(path)
    leaf = posixpath.basename(path)
    stem = posixpath.splitext(leaf)[0]
    # grep is only a fast candidate filter; a parsed resolved path supplies each edge.
    tokens = {leaf, path}
    if stem and stem != '__init__':
        tokens.add(stem)
    elif stem == '__init__' and '/' in path:
        tokens.add(posixpath.basename(posixpath.dirname(path)))
    grep_timed_out = False
    try:
        picked = city_git(root, 'grep', '-I', '-l', '-z', '-F', '--full-name',
                          *(item for tok in sorted(tokens) for item in ('-e', tok)), sha, '--',
                          *(glob for s in FLOW_FILE_TYPES for glob in ('*' + s, '*'+ s.upper())), literal=False)
    except subprocess.CalledProcessError as error:
        if error.returncode != 1:
            raise
        picked = b''
    except subprocess.TimeoutExpired:
        picked = b''
        grep_timed_out = True
    candidates = []
    for row in picked.split(b'\0'):
        try:
            n = row.decode('utf-8').partition(':')[2]
        except UnicodeDecodeError:
            continue
        if n != path and n in known and known[n][1] <= FILE_LIMIT:
            candidates.append(n)
    candidates = sorted(set(candidates), key=lambda p: (posixpath.dirname(p) != posixpath.dirname(path), p))
    count = 0
    budget = time.monotonic() + 2.2
    for candidate in candidates[:FLOW_SCAN_LIMIT]:
        if edge_limited or time.monotonic() >= budget:
            break
        collect(candidate)
        count += 1
    return dict(revision=sha, focus=path, edges=hits[:FLOW_EDGE_LIMIT],
                partial=len(candidates) > count or edge_limited or grep_timed_out,
                sourceSkipped=known[path][1] > FILE_LIMIT or not path.lower().endswith(FLOW_FILE_TYPES))


class Session:
    def __init__(self, cwd, cols, rows):
        self.id = uuid.uuid4().hex
        self.cwd = cwd
        self.lock = threading.Lock()
        self.input_lock = threading.Lock()
        self.output = bytearray()
        self.start = 0
        self.exit_code = None
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            os.chdir(cwd)
            os.environ['TERM'] = 'xterm-256color'
            os.environ['COLORTERM'] = 'truecolor'
            shell = os.environ.get('SHELL') or shutil.which('bash') or '/bin/sh'
            os.execv(shell, [shell, '-l'])
        self.resize(cols, rows)
        threading.Thread(target=self.read_output, daemon=True).start()

    def resize(self, cols, rows):
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))

    def read_output(self):
        try:
            while True:
                chunk = os.read(self.fd, 16384)
                if not chunk:
                    break
                with self.lock:
                    self.output.extend(chunk)
                    excess = max(0, len(self.output) - BUFFER_SIZE)
                    if excess:
                        del self.output[:excess]
                        self.start += excess
        except OSError:
            pass
        finally:
            _, status = os.waitpid(self.pid, 0)
            with self.lock:
                self.exit_code = os.waitstatus_to_exitcode(status)
            os.close(self.fd)

    def snapshot(self, offset):
        with self.lock:
            position = max(self.start, min(offset, self.start + len(self.output)))
            data = self.output[position - self.start:position - self.start + 65536]
            return dict(data=base64.b64encode(data).decode(), offset=position + len(data),
                        truncated=offset < self.start, exitCode=self.exit_code)

    def close(self):
        if self.exit_code is None:
            try:
                foreground = os.tcgetpgrp(self.fd)
                if foreground != self.pid:
                    os.killpg(foreground, signal.SIGHUP)
                os.killpg(self.pid, signal.SIGHUP)
            except OSError:
                pass


class BlenderLauncher:
    """One W3PI session per local service. No command or path comes from the client."""
    def __init__(self):
        self.lock = threading.Lock()
        self.process = None
        self.display = None
        self.scaled = False

    def launch(self):
        with self.lock:
            if self.process is not None and self.process.poll() is None:
                return dict(state='existing', scaled=self.scaled)
            for tool in ('termux-x11', 'proot-distro'):
                if not shutil.which(tool):
                    raise ValueError('ไม่พบ ' + tool + ' ใน Termux ดูคู่มือ W3PI')
            prefix = Path(os.environ.get('PREFIX', '/data/data/com.termux/files/usr'))
            sock = prefix / 'tmp/.X11-unix/X1'
            home = Path.home()
            options = dict(cwd=home, stdin=subprocess.DEVNULL, start_new_session=True)
            if not self.display_ready(sock):
                if self.display is None or self.display.poll() is not None:
                    if not all(shutil.which(t) for t in ('dbus-launch', 'xfce4-session')):
                        raise ValueError('ต้องติดตั้ง xfce ใน Termux ก่อน')
                    self.display = subprocess.Popen(
                        ['termux-x11', ':1', '-xstartup', 'dbus-launch --exit-with-session xfce4-session'],
                        **options)
                for _ in range(60):
                    if self.display_ready(sock):
                        break
                    time.sleep(.15)
                else:
                    raise ValueError('จอ :1 ยังไม่พร้อม ตรวจ Termux:X11 แล้วลองใหม่')
            try:
                scale = subprocess.run(['termux-x11-preference', 'displayResolutionMode:native'], timeout=5, cwd=home, capture_output=True)
                # Older X11 ordered broadcasts report success as 2 with "Done".
                self.scaled = scale.returncode == 0 or (scale.returncode == 2 and b"Done" in scale.stdout)
            except (OSError, subprocess.TimeoutExpired):
                self.scaled = False
            # Avoid doubling UI size on top of an existing scaled X11 desktop.
            ui = ['--python-expr', 'import bpy; bpy.context.preferences.view.ui_scale = 2.0'] if self.scaled else []
            self.process = subprocess.Popen(
                ['proot-distro', 'login', 'w3pi', '--shared-tmp', '--',
                 'env', 'DISPLAY=:1', 'LIBGL_ALWAYS_SOFTWARE=1', 'blender', *ui], **options)
            try:
                self.process.wait(timeout=1.2)
            except subprocess.TimeoutExpired:
                return dict(state='started', scaled=self.scaled)
            raise ValueError('Blender ปิดทันที ตรวจห้อง w3pi และคำสั่ง blender ใน Termux')

    @staticmethod
    def display_ready(path):
        import socket
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                client.settimeout(.15)
                client.connect(str(path))
                return True
        except OSError:
            return False


class TerminalServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, token):
        super().__init__(address, Handler)
        self.token = token
        self.blender = BlenderLauncher()
        self.sessions = {}
        self.sessions_lock = threading.Lock()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass  # Request headers and terminal input can contain private data.

    def reply(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(data)

    def dispatch(self):
        if not hmac.compare_digest(self.headers.get('Authorization', ''), 'Bearer ' + self.server.token):
            self.reply(401, dict(error='Authentication required'))
            return
        try:
            url = urlsplit(self.path)
            body = {}
            if self.command == 'POST':
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 <= length <= 131072:
                    raise ValueError('Request too large')
                body = json.loads(self.rfile.read(length) or b'{}')
                if not isinstance(body, dict):
                    raise ValueError('JSON object required')
            if self.command == 'GET' and url.path == '/health':
                self.reply(200, dict(ok=True, service='w3-terminal', protocol=1, capabilities=['w3pi-v2', 'files-v1', 'hbtcity-v1', 'hbtcity-flow-v1', 'hbtcity-working-v1', 'hbtcity-export-v1', 'hbtcity-export-folders-v1']))
                return
            if self.command == 'POST' and url.path == '/w3pi':
                if body:
                    raise ValueError('W3PI takes no parameters')
                self.reply(200, self.server.blender.launch())
                return
            if self.command == 'POST' and url.path in ('/city/export', '/city/export-page', '/city/export-close'):
                self.reply(200, city_export(body, url.path.rsplit('/', 1)[1]))
                return
            if self.command == 'POST' and url.path in ('/city/tree', '/city/file', '/city/flow', '/city/write'):
                self.reply(200, city_snapshot(body, read=url.path == '/city/file', flow=url.path == '/city/flow', write=url.path == '/city/write'))
                return
            if url.path == '/sessions':
                with self.server.sessions_lock:
                    if self.command == 'GET':
                        result = [dict(id=s.id, cwd=s.cwd, exitCode=s.exit_code)
                                  for s in self.server.sessions.values()]
                        self.reply(200, dict(sessions=result))
                        return
                    if self.command != 'POST':
                        raise ValueError('Unsupported method')
                    if len(self.server.sessions) >= 4:
                        self.reply(409, dict(error='Close an existing session first (maximum 4)'))
                        return
                    cwd = str(Path(body.get('cwd', '~')).expanduser().resolve(strict=True))
                    if not Path(cwd).is_dir():
                        raise ValueError('Working directory must be a folder')
                    session = Session(cwd, *self.dimensions(body))
                    self.server.sessions[session.id] = session
                    self.reply(201, dict(id=session.id, cwd=cwd, exitCode=None))
                    return
            parts = url.path.strip('/').split('/')
            if len(parts) != 3 or parts[0] != 'sessions':
                self.reply(404, dict(error='Unknown endpoint'))
                return
            with self.server.sessions_lock:
                session = self.server.sessions.get(parts[1])
            if session is None:
                self.reply(404, dict(error='Session no longer exists'))
                return
            action = parts[2]
            if action in ('files', 'read') and self.command == 'POST':
                result = list_files(body, session.cwd) if action == 'files' else read_file(body, session.cwd)
                self.reply(200, result)
            elif action == 'output' and self.command == 'GET':
                offset = int(parse_qs(url.query).get('offset', ['0'])[0])
                self.reply(200, session.snapshot(offset))
            elif action == 'input' and self.command == 'POST':
                if session.exit_code is not None:
                    self.reply(409, dict(error='Shell has exited'))
                    return
                if not isinstance(body.get('data'), str):
                    raise ValueError('Input must be text')
                data = body['data'].encode('utf-8')
                if len(data) > 65536:
                    raise ValueError('Input exceeds 64 KiB')
                with session.input_lock:
                    while data:
                        data = data[os.write(session.fd, data):]
                self.reply(200, dict(ok=True))
            elif action == 'resize' and self.command == 'POST':
                session.resize(*self.dimensions(body))
                self.reply(200, dict(ok=True))
            elif action == 'close' and self.command == 'POST':
                session.close()
                with self.server.sessions_lock:
                    self.server.sessions.pop(session.id, None)
                self.reply(200, dict(ok=True))
            else:
                self.reply(404, dict(error='Unknown endpoint'))
        except subprocess.SubprocessError:
            self.reply(400, dict(error='อ่าน Git ในเครื่องไม่สำเร็จ โปรดตรวจพาธ รีโป้ และ commit ใน Termux'))
        except (ValueError, KeyError, TypeError, OSError, RuntimeError) as error:
            self.reply(400, dict(error=str(error)))

    @staticmethod
    def dimensions(body):
        cols, rows = int(body.get('cols', 80)), int(body.get('rows', 24))
        if not 2 <= cols <= 500 or not 2 <= rows <= 300:
            raise ValueError('Invalid terminal dimensions')
        return cols, rows

    do_GET = dispatch
    do_POST = dispatch


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int, default=8766)
    parser.add_argument('--token-file', required=True)
    args = parser.parse_args()
    token = Path(args.token_file).read_text().strip()
    if len(token) < 32:
        raise SystemExit('Token must contain at least 32 characters')
    server = TerminalServer(('127.0.0.1', args.port), token)
    repo = Path.home() / 'W3_HB_team_BXCGICOG'
    initial = Session(str(repo if repo.is_dir() else Path.home()), 80, 24)
    server.sessions[initial.id] = initial
    try:
        server.serve_forever()
    finally:
        for session in server.sessions.values():
            session.close()
        server.server_close()


if __name__ == '__main__':
    main()
