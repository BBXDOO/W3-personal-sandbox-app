"""Exercise the actual HTTP/PTY entry points, including session continuity."""
import base64
import io
import json
import os
from pathlib import Path
import socket
import signal
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import time
import unittest
import zipfile
from urllib.error import HTTPError
from urllib.request import Request, urlopen


class TerminalIntegration(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.token = 'test-only-' + 'a' * 64
        token_file = self.root / 'token'
        token_file.write_text(self.token)
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            self.port = listener.getsockname()[1]
        env = dict(os.environ, HOME=str(self.root), SHELL='/bin/bash')
        self.process = subprocess.Popen([sys.executable, str(Path(__file__).with_name('server.py')),
                                         '--port', str(self.port), '--token-file', str(token_file)], env=env, start_new_session=True)
        for _ in range(100):
            try:
                self.request('GET', '/health')
                break
            except OSError:
                time.sleep(.05)
        else:
            self.fail('server did not start')

    def tearDown(self):
        try:
            for session in self.request('GET', '/sessions')['sessions']:
                self.request('POST', f"/sessions/{session['id']}/close")
        finally:
            os.killpg(self.process.pid, signal.SIGTERM)
            self.process.wait(timeout=5)
            self.temp.cleanup()

    def request(self, method, path, body=None, token=None):
        data = json.dumps(body or {}).encode() if method == 'POST' else None
        request = Request(f'http://127.0.0.1:{self.port}{path}', data=data, method=method,
                          headers={'Authorization': 'Bearer ' + (self.token if token is None else token),
                                   'Content-Type': 'application/json'})
        with urlopen(request, timeout=5) as response:
            return json.load(response)

    def test_blender_fixed_request_only(self):
        self.assertIn('w3pi-v1', self.request('GET', '/health')['capabilities'])
        for body, token, status in [({}, 'wrong', 401), ({'command': 'ignored'}, None, 400)]:
            with self.assertRaises(HTTPError) as error:
                self.request('POST', '/w3pi', body, token)
            self.assertEqual(error.exception.code, status)

    def wait_output(self, session, marker, offset=0):
        output = b''
        for _ in range(150):
            result = self.request('GET', f'/sessions/{session}/output?offset={offset}')
            output += base64.b64decode(result['data'])
            offset = result['offset']
            if marker in output:
                return output, offset
            time.sleep(.03)
        self.fail(f'output marker missing: {marker!r}')

    def test_auth_and_validation(self):
        with self.assertRaises(HTTPError) as error:
            self.request('GET', '/health', token='wrong')
        self.assertEqual(error.exception.code, 401)
        self.assertEqual(self.request('GET', '/health')['service'], 'w3-terminal')
        with self.assertRaises(HTTPError) as error:
            self.request('POST', '/sessions', {'cwd': str(self.root / 'missing')})
        self.assertEqual(error.exception.code, 400)
        session = self.request('GET', '/sessions')['sessions'][0]['id']
        for body in [{'cols': 0}, {'rows': 9999}]:
            with self.assertRaises(HTTPError):
                self.request('POST', f'/sessions/{session}/resize', body)
        with self.assertRaises(HTTPError):
            self.request('POST', f'/sessions/{session}/input', {'data': 3})

    def test_city_flow_has_only_resolved_local_refs_and_correct_direction(self):
        repo = self.root / 'flow'
        repo.mkdir()
        def git(*args):
            subprocess.run(['git','-C',str(repo),*args],check=True,capture_output=True)
        git('init','-q')
        git('config','user.name','HBTCity Flow test')
        git('config','user.email','test@invalid.example')
        files = {
            'docs/start.md': '[Core](core.md#explain)\n[External](https://domain.invalid)\n~~~txt\n[fake](ignored.md)\n~~~\n',
            'docs/core.md': '---\nDERIVED_FROM:\n  - docs/basis.md\n---\n[Next](done.md)\n',
            'docs/basis.md': '# Source\n',
            'docs/done.md': '# Done\n',
            'docs/ignored.md': '# Example only\n',
            'code/main.py': 'from . import helper\nimport missing_mod\n',
            'code/helper.py': 'raise RuntimeError("Must never run")\n',
            'web/start.ts': '/*\nimport "./hidden"\n*/\nimport { next } from "./next";\n',
            'web/next.ts': 'export const next = 3;\n',
            'web/hidden.ts': 'export const fake = 4;\n',
        }
        for path, content in files.items():
            dest = repo / path
            dest.parent.mkdir(exist_ok=True)
            dest.write_text(content, encoding='utf-8')
        git('add','.')
        git('commit','-qm','flow fixtures')
        base = {'root': str(repo)}
        frozen = self.request('POST','/city/tree',base)['revision']
        pinned = dict(base,revision=frozen)
        self.assertIn('hbtcity-flow-v1', self.request('GET','/health')['capabilities'])
        (repo/'docs/start.md').write_text('not committed',encoding='utf-8')
        for path, expected in (
            ('docs/core.md', {('docs/start.md','docs/core.md','link'),('docs/basis.md','docs/core.md','derived'),('docs/core.md','docs/done.md','link')}),
            ('docs/ignored.md', set()),
            ('code/helper.py', {('code/main.py','code/helper.py','import')}),
            ('web/start.ts', {('web/start.ts','web/next.ts','import')}),
        ):
            with self.subTest(path=path):
                graph = self.request('POST','/city/flow',dict(pinned,path=path))
                self.assertEqual(graph['revision'],frozen)
                self.assertEqual({(x['source'],x['target'],x['kind']) for x in graph['edges']},expected)
                self.assertTrue(all(x['line'] > 0 and x['evidence'] in files for x in graph['edges']))
        for request, token in ((dict(pinned,path='../token'),None),(dict(base,path='docs/core.md'),None),(dict(pinned,path='docs/core.md'),'wrong')):
            with self.assertRaises(HTTPError):
                self.request('POST','/city/flow',request,token=token)

    def test_city_export_copies_original_bytes_and_tree(self):
        repo = self.root / 'export'
        subprocess.run(['git', 'init', '-q', str(repo)], check=True)
        (repo / 'เขต' / 'empty').mkdir(parents=True)
        payload = os.urandom(230000)
        (repo / 'เขต' / 'data.bin').write_bytes(payload)
        (repo / 'README.md').write_bytes(b'line\r\n')
        (repo / 'outside').symlink_to(self.root / 'token')
        imported = self.request('POST', '/city/export', dict(root=str(repo)))
        data = bytearray()
        while len(data) < imported['bytes']:
            result = self.request('POST', '/city/export-page', dict(key=imported['key'], offset=len(data)))
            page = base64.b64decode(result['data'])
            self.assertTrue(page)
            data.extend(page)
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            self.assertEqual(set(archive.namelist()), {'repo/เขต/', 'repo/เขต/empty/', 'repo/เขต/data.bin', 'repo/README.md'})
            self.assertEqual(archive.read('repo/เขต/data.bin'), payload)
            self.assertEqual(archive.read('repo/README.md'), b'line\r\n')
        self.request('POST', '/city/export-close', dict(key=imported['key']))
        with self.assertRaises(HTTPError):
            self.request('POST', '/city/export-page', dict(key=imported['key']))

    def test_city_export_selected_folders_preserves_paths_and_excludes_siblings(self):
        repo = self.root / 'scoped'
        subprocess.run(['git', 'init', '-q', str(repo)], check=True)
        selected = repo / 'protocol' / 'w3lgu'
        selected.mkdir(parents=True)
        (selected / 'README.md').write_text('latest')
        (selected / 'nested').mkdir()
        (repo / 'protocol' / 'sibling').mkdir()
        (repo / 'outside').symlink_to(selected)
        base = dict(root=str(repo))
        root = self.request('POST', '/city/tree', dict(base, working=True))
        self.assertEqual([entry['path'] for entry in root['entries']], ['protocol'])
        exported = self.request('POST', '/city/export',
                                dict(base, folders=['protocol/w3lgu/nested', 'protocol/w3lgu']))
        try:
            raw = self.request('POST', '/city/export-page', dict(key=exported['key']))['data']
            with zipfile.ZipFile(io.BytesIO(base64.b64decode(raw))) as archive:
                self.assertEqual(set(archive.namelist()),
                                 {'repo/protocol/', 'repo/protocol/w3lgu/', 'repo/protocol/w3lgu/nested/',
                                  'repo/protocol/w3lgu/README.md'})
        finally:
            self.request('POST', '/city/export-close', dict(key=exported['key']))
        for path in ['../', '/tmp', '.git', 'outside', 'protocol/w3lgu/README.md']:
            with self.subTest(path=path), self.assertRaises(HTTPError):
                self.request('POST', '/city/export', dict(base, folders=[path]))

    def test_city_experiment_edits_and_reanalyzes_uncommitted_files(self):
        repo = self.root / 'experiment'
        subprocess.run(['git', 'init', '-q', str(repo)], check=True)
        (repo / 'ทดลอง').mkdir()
        doc = repo / 'ทดลอง' / 'README.md'
        doc.write_bytes(b'No links\r\n')
        (repo / 'target.py').write_text('pass\n')
        (repo / 'outside.md').symlink_to(self.root / 'token')
        base = dict(root=str(repo), working=True)
        entries = self.request('POST', '/city/tree', base)['entries']
        self.assertEqual([row['path'] for row in entries], ['ทดลอง', 'target.py'])
        file = dict(base, path='ทดลอง/README.md')
        before = self.request('POST', '/city/file', file)
        self.assertEqual(self.request('POST', '/city/flow', file)['edges'], [])
        content = '[Target](../target.py)\r\n'
        self.request('POST', '/city/write', dict(file, version=before['version'], content=content))
        self.assertEqual(doc.read_bytes(), content.encode())
        outgoing = self.request('POST', '/city/flow', file)['edges']
        incoming = self.request('POST', '/city/flow', dict(base, path='target.py'))['edges']
        self.assertEqual(outgoing, incoming)
        self.assertEqual([(edge['target'], edge['line']) for edge in outgoing], [('target.py', 1)])
        doc.write_text('External change')
        with self.assertRaises(HTTPError):
            self.request('POST', '/city/write', dict(file, version=before['version'], content='stale'))
        self.assertEqual(doc.read_text(), 'External change')
        self.assertEqual(self.request('POST', '/city/flow', file)['edges'], [])
        with self.assertRaises(HTTPError):
            self.request('POST', '/city/file', dict(base, path='outside.md'))

    def test_city_reads_pinned_local_git_only(self):
        repo = self.root / 'city'
        repo.mkdir()
        def git(*args):
            subprocess.run(['git', '-C', str(repo), *args], check=True, capture_output=True)
        git('init', '-q')
        git('config', 'user.name', 'HBTCity test')
        git('config', 'user.email', 'test@invalid.example')
        (repo / 'เขต').mkdir()
        (repo / 'เขต' / 'ห้อง.txt').write_text('รุ่นแรก', encoding='utf-8')
        (repo / 'link.txt').symlink_to('/etc/hosts')
        (repo / 'large.txt').write_text('a' * 32769)
        for i in range(103):
            (repo / f'file-{i:03}.txt').write_text(str(i))
        git('add', '.')
        git('commit', '-qm', 'first')
        base = {'root': str(repo)}
        self.assertIn('hbtcity-v1', self.request('GET', '/health')['capabilities'])
        with self.assertRaises(HTTPError) as denied:
            self.request('POST', '/city/tree', base, token='wrong')
        self.assertEqual(denied.exception.code, 401)
        root = self.request('POST', '/city/tree', base)
        self.assertEqual(root['entries'][0]['path'], 'เขต')
        self.assertEqual(len(root['entries']), 100)
        pinned = dict(base, revision=root['revision'])
        next_page = self.request('POST', '/city/tree', dict(pinned, offset=root['nextOffset']))
        self.assertEqual(len(next_page['entries']), 6)
        folder = self.request('POST', '/city/tree', dict(pinned, path='เขต'))
        self.assertEqual(folder['entries'][0]['path'], 'เขต/ห้อง.txt')
        search = self.request('POST', '/city/tree', dict(pinned, query='ห้อง'))
        self.assertEqual(search['total'], 1)
        (repo / 'เขต' / 'ห้อง.txt').write_text('รุ่นสอง', encoding='utf-8')
        git('add', '.')
        git('commit', '-qm', 'second')
        (repo / 'local.txt').write_text('not tracked')
        (repo / 'เขต' / 'ห้อง.txt').write_text('not committed')
        self.assertEqual(self.request('POST', '/city/file', dict(pinned, path='เขต/ห้อง.txt'))['content'], 'รุ่นแรก')
        current = self.request('POST', '/city/tree', base)
        self.assertNotEqual(current['revision'], root['revision'])
        self.assertEqual(self.request('POST', '/city/file', dict(base, revision=current['revision'], path='เขต/ห้อง.txt'))['content'], 'รุ่นสอง')
        for path in ('link.txt', 'large.txt', 'local.txt', '../token', '/etc/hosts'):
            with self.subTest(path=path), self.assertRaises(HTTPError):
                self.request('POST', '/city/file', dict(pinned, path=path))
        self.assertEqual((repo / 'เขต' / 'ห้อง.txt').read_text(), 'not committed')

    def test_real_repo_python_state_interrupt_and_exit(self):
        repo = self.root / 'repo'
        repo.mkdir()
        subprocess.run(['git', 'init', '-q', str(repo)], check=True)
        (repo / 'sample.txt').write_text('sample')
        session = self.request('POST', '/sessions', {'cwd': str(repo)})['id']
        self.request('POST', f'/sessions/{session}/resize', {'cols': 96, 'rows': 30})
        self.request('POST', f'/sessions/{session}/input', {'data': "export W3_TEST_VAR=retained; cd ..; printf 'READY_%s\\n' ok\r"})
        _, offset = self.wait_output(session, b'READY_ok')
        self.request('POST', f'/sessions/{session}/input', {'data': "printf '%s\\n' \"$W3_TEST_VAR\"; pwd; python3 -c 'print(6*7)'; git -C repo status --porcelain; stty size; printf 'DONE_%s\\n' ok\r"})
        output, offset = self.wait_output(session, b'DONE_ok', offset)
        self.assertIn(b'retained', output)
        self.assertIn(str(self.root).encode(), output)
        self.assertIn(b'42', output)
        self.assertIn(b'?? sample.txt', output)
        self.assertIn(b'30 96', output)
        # Attach again using the public session list, then interrupt a foreground process.
        self.assertIn(session, [s['id'] for s in self.request('GET', '/sessions')['sessions']])
        self.request('POST', f'/sessions/{session}/input', {'data': 'sleep 30\r'})
        time.sleep(.15)
        self.request('POST', f'/sessions/{session}/input', {'data': '\x03'})
        self.request('POST', f'/sessions/{session}/input', {'data': "printf 'INTERRUPTED_%s\\n' ok\r"})
        _, offset = self.wait_output(session, b'INTERRUPTED_ok', offset)
        self.request('POST', f'/sessions/{session}/input', {'data': 'exit 7\r'})
        for _ in range(100):
            result = self.request('GET', f'/sessions/{session}/output?offset={offset}')
            if result['exitCode'] is not None:
                self.assertEqual(result['exitCode'], 7)
                break
            time.sleep(.03)
        else:
            self.fail('shell exit status missing')

    def test_explorer_reads_real_files_without_changing_shell_or_repo(self):
        repo = self.root / 'repo'
        repo.mkdir()
        (repo / 'folder').mkdir()
        content = '<script>not HTML</script>\nสวัสดี 🖥\n'
        (repo / 'file.txt').write_text(content, encoding='utf-8')
        (repo / 'folder' / 'nested.py').write_text('print(42)\n')
        (repo / 'linked.txt').symlink_to(repo / 'file.txt')
        session = self.request('POST', '/sessions', {'cwd': str(repo)})['id']
        files = f'/sessions/{session}/files'
        read = f'/sessions/{session}/read'
        self.assertIn('files-v1', self.request('GET', '/health')['capabilities'])
        listing = self.request('POST', files)
        self.assertEqual(listing['root'], str(repo))
        self.assertEqual(listing['entries'][0]['name'], 'folder')
        self.assertEqual(self.request('POST', files, {'path': 'folder'})['entries'][0]['name'], 'nested.py')
        result = self.request('POST', read, {'path': 'file.txt'})
        self.assertEqual(result['content'], content)
        self.assertEqual(result['size'], len(content.encode('utf-8')))
        self.assertEqual(self.request('POST', read, {'path': 'linked.txt'})['content'], content)
        self.assertEqual((repo / 'file.txt').read_text(), content)
        # Browsing another selected folder never sends cd/input to the running shell.
        self.assertEqual(self.request('POST', files, {'root': str(self.root)})['root'], str(self.root))
        self.request('POST', f'/sessions/{session}/input', {'data': "printf 'CWD_%s\\n' \"$PWD\"\r"})
        self.wait_output(session, ('CWD_' + str(repo)).encode())
        # Listings are paged and stable; hidden files and spaces remain accessible.
        for index in range(108):
            (repo / f'item {index:03d}').touch()
        (repo / '.hidden').write_text('hidden')
        first = self.request('POST', files)
        second = self.request('POST', files, {'offset': first['nextOffset']})
        self.assertEqual(len(first['entries']), 100)
        self.assertIsNone(second['nextOffset'])
        self.assertEqual(len({item['name'] for item in first['entries'] + second['entries']}), 112)
        self.assertEqual(self.request('POST', read, {'path': '.hidden'})['content'], 'hidden')

    def test_explorer_rejects_escape_binary_large_special_and_unauthenticated_reads(self):
        repo = self.root / 'repo'
        repo.mkdir()
        (self.root / 'outside').write_text('private')
        (repo / 'escape').symlink_to(self.root / 'outside')
        (repo / 'broken').symlink_to(repo / 'missing')
        (repo / 'binary').write_bytes(b'a\x00b')
        (repo / 'bad-encoding').write_bytes(b'\xff')
        (repo / 'large').write_bytes(b'a' * 32769)
        os.mkfifo(repo / 'pipe')
        session = self.request('POST', '/sessions', {'cwd': str(repo)})['id']
        files, read = f'/sessions/{session}/files', f'/sessions/{session}/read'
        for path in ('../outside', str(self.root / 'outside'), 'escape', 'broken', 'binary', 'bad-encoding', 'large', 'pipe', '.'):
            with self.subTest(path=path), self.assertRaises(HTTPError) as error:
                self.request('POST', read, {'path': path})
            self.assertEqual(error.exception.code, 400)
        for endpoint in (files, read):
            with self.assertRaises(HTTPError) as error:
                self.request('POST', endpoint, token='wrong')
            self.assertEqual(error.exception.code, 401)
        listing = self.request('POST', files)
        self.assertFalse(next(item for item in listing['entries'] if item['name'] == 'escape')['readable'])
        for body in ({'offset': -1}, {'offset': '0'}, {'path': '../'}, {'root': []}):
            with self.assertRaises(HTTPError):
                self.request('POST', files, body)

    def test_old_service_upgrade_preserves_running_service(self):
        class OldService(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"service":"w3-terminal","protocol":1}')
            def log_message(self, *_args):
                pass
        old = ThreadingHTTPServer(('127.0.0.1', 0), OldService)
        thread = threading.Thread(target=old.serve_forever, daemon=True)
        thread.start()
        try:
            script = self.bootstrap(self.token).replace(f'PORT = {self.port}', f'PORT = {old.server_port}')
            result = subprocess.run(['/bin/bash', '-s'], input=script, text=True, capture_output=True, timeout=5)
            self.assertEqual(result.returncode, 1)
            self.assertIn('ORIGINAL Termux service tab', result.stderr)
            with urlopen(f'http://127.0.0.1:{old.server_port}/health', timeout=2) as response:
                self.assertEqual(json.load(response)['protocol'], 1)
        finally:
            old.shutdown()
            old.server_close()
            thread.join(timeout=2)

    def test_session_limit_and_bounded_replay(self):
        first = self.request('GET', '/sessions')['sessions'][0]['id']
        for _ in range(3):
            self.request('POST', '/sessions', {'cwd': str(self.root)})
        with self.assertRaises(HTTPError) as error:
            self.request('POST', '/sessions')
        self.assertEqual(error.exception.code, 409)
        self.request('POST', f'/sessions/{first}/input', {'data': "python3 -c \"print('x'*1100000)\"\r"})
        for _ in range(100):
            result = self.request('GET', f'/sessions/{first}/output?offset=0')
            if result['truncated']:
                break
            time.sleep(.03)
        self.assertTrue(result['truncated'])
        self.assertLessEqual(len(base64.b64decode(result['data'])), 65536)
        self.request('POST', f'/sessions/{first}/close')
        replacement = self.request('POST', '/sessions')['id']
        self.assertNotEqual(first, replacement)

    def bootstrap(self, token):
        folder = Path(__file__).parent
        source = base64.encodebytes((folder / 'server.py').read_bytes()).decode()
        script = (folder / 'bootstrap.py').read_text().replace('__W3_TOKEN__', token).replace('__W3_SOURCE__', source).replace('PORT = 8766', f'PORT = {self.port}')
        return "python - <<'W3_SANDBOX_SETUP'\n" + script + '\nW3_SANDBOX_SETUP\n'

    def test_bootstrap_reuses_sessions_and_rejects_other_key(self):
        original = self.request('GET', '/sessions')['sessions']
        for token, expected in [(self.token, 0), ('b' * 64, 1)]:
            result = subprocess.run(['/bin/bash', '-s'], input=self.bootstrap(token), text=True,
                                    capture_output=True, timeout=5)
            self.assertEqual(result.returncode, expected)
        self.assertEqual(self.request('GET', '/sessions')['sessions'], original)
        self.assertFalse((self.root / '.local/share/w3-sandbox/token').exists())

    def test_bootstrap_installs_packaged_source_and_starts_real_shell(self):
        for session in self.request('GET', '/sessions')['sessions']:
            self.request('POST', f"/sessions/{session['id']}/close")
        os.killpg(self.process.pid, signal.SIGTERM)
        self.process.wait(timeout=5)
        env = dict(os.environ, HOME=str(self.root), SHELL='/bin/bash')
        self.process = subprocess.Popen(['/bin/bash', '-s'], stdin=subprocess.PIPE,
                                        stdout=subprocess.DEVNULL, env=env, start_new_session=True)
        self.process.stdin.write(self.bootstrap(self.token).encode())
        self.process.stdin.close()
        for _ in range(100):
            try:
                self.request('GET', '/health')
                break
            except OSError:
                time.sleep(.05)
        else:
            self.fail('bootstrap did not start terminal')
        installed = self.root / '.local/share/w3-sandbox'
        self.assertEqual((installed / 'server.py').read_bytes(), Path(__file__).with_name('server.py').read_bytes())
        self.assertEqual((installed / 'token').read_text(), self.token)
        self.assertEqual((installed / 'token').stat().st_mode & 0o777, 0o600)
        session = self.request('GET', '/sessions')['sessions'][0]['id']
        self.request('POST', f'/sessions/{session}/input', {'data': "printf 'BOOTSTRAP_%s\\n' ok\r"})
        self.wait_output(session, b'BOOTSTRAP_ok')


if __name__ == '__main__':
    unittest.main()
