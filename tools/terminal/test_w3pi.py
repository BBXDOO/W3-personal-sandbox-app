"""Test the real launcher against stand-ins for phone binaries."""
from pathlib import Path
import os
import tempfile
import unittest
from unittest.mock import patch

from server import BlenderLauncher


class BlenderTest(unittest.TestCase):
    def test_open_and_reuse_display(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for tool, script in {
                'termux-x11': 'exit 42',
                'termux-x11-preference': 'echo "$@" > "$PREFIX/scale"',
                'proot-distro': 'echo "$@" >> "$PREFIX/calls"; exec sleep 10',
            }.items():
                path = root / tool
                path.write_text('#!/bin/sh\n' + script + '\n')
                path.chmod(0o700)
            with patch.object(BlenderLauncher, "display_ready", return_value=True), patch.dict(os.environ, PREFIX=tmp, PATH=tmp+':'+os.environ['PATH']):
                launcher = BlenderLauncher()
                try:
                    self.assertEqual(launcher.launch(), dict(state='started', scaled=True))
                    self.assertEqual(launcher.launch()['state'], 'existing')
                    self.assertIsNone(launcher.display)
                    self.assertEqual((root / 'scale').read_text().strip(), 'displayResolutionMode:native')
                    self.assertEqual((root / 'calls').read_text().splitlines(),
                                     ['login w3pi --shared-tmp -- env DISPLAY=:1 LIBGL_ALWAYS_SOFTWARE=1 blender --python-expr import bpy; bpy.context.preferences.view.ui_scale = 2.0'])
                finally:
                    if launcher.process:
                        launcher.process.terminate()
                        launcher.process.wait(timeout=3)

    def test_legacy_x11_done(self):
        launcher = BlenderLauncher()
        with patch("server.shutil.which", return_value="tool"), patch.object(launcher, "display_ready", return_value=True), patch("server.subprocess.Popen") as spawn, patch("server.subprocess.run") as pref:
            pref.return_value.returncode = 2
            pref.return_value.stdout = b"Broadcast completed: result=2, data=Done"
            with self.assertRaises(ValueError):
                launcher.launch()
            self.assertIn("--python-expr", spawn.call_args.args[0])

    def test_cold_start_and_early_exit(self):
        launcher = BlenderLauncher()
        with patch('server.shutil.which', return_value='tool'), patch.object(launcher, 'display_ready', side_effect=[False, True]), patch('server.subprocess.Popen') as spawn, patch('server.subprocess.run', side_effect=OSError):
            with self.assertRaisesRegex(ValueError, 'w3pi'):
                launcher.launch()
            self.assertEqual(spawn.call_args_list[0].args[0], ['termux-x11', ':1', '-xstartup', 'dbus-launch --exit-with-session xfce4-session'])
            self.assertFalse(launcher.scaled)
            self.assertEqual(spawn.call_args.args[0][-1], 'blender')
