# -*- mode: python ; coding: utf-8 -*-
from PyInstaller.utils.hooks import collect_submodules
import PyInstaller.utils.win32.winutils as winutils

# Work around PE checksum failures on some Windows builds.
winutils.update_exe_pe_checksum = lambda _exe_path: None

project_root = os.path.abspath(os.path.join(SPECPATH, '..'))
server_dir = os.path.join(project_root, 'server')
frontend_dist = os.path.join(project_root, 'dist')
runtime_hook = os.path.join(SPECPATH, 'pyi_rth_pypxlib.py')

if not os.path.isdir(frontend_dist) or not os.path.isfile(os.path.join(frontend_dist, 'index.html')):
    raise SystemExit(
        'Frontend is not built. Run "npm run build" before creating the installer.'
    )

# Package only frontend assets: dist/ also holds PyInstaller output folders
# (e.g. dist/WeighingSystem from a previous x64 build), which must not be nested
# into another build's _internal/dist.
frontend_datas = [(os.path.join(frontend_dist, 'index.html'), 'dist')]
frontend_assets = os.path.join(frontend_dist, 'assets')
if os.path.isdir(frontend_assets):
    frontend_datas.append((frontend_assets, 'dist/assets'))

binaries = []
pypxlib_available = False
try:
    import pypxlib

    pypxlib_available = True
    pxlib_ctypes_dir = os.path.join(os.path.dirname(pypxlib.__file__), 'pxlib_ctypes')
    for dll_name in ('pxlib_x64.dll', 'pxlib.dll'):
        dll_path = os.path.join(pxlib_ctypes_dir, dll_name)
        if os.path.isfile(dll_path):
            binaries.append((dll_path, 'pypxlib/pxlib_ctypes'))
except Exception:
    # pypxlib is optional (Metra import); some 32-bit Python builds cannot
    # import its ctypes bindings (union-by-value callbacks are unsupported).
    pass

hiddenimports = [
    'browse',
    'cameras',
    'config_ini',
    'dictionary_import',
    'metra',
    'persistence',
    'reo_client',
    'sqlite_store',
    'text_encoding',
    'vescom',
    'wa',
    'year_db',
    'year_rotation',
    'flask',
    'flask_cors',
    'werkzeug',
    'werkzeug.routing',
    'werkzeug.serving',
    'jinja2',
    'requests',
    'fdb',
    'pythoncom',
    'pywintypes',
    'win32com',
    'win32com.client',
    'win32com.client.dynamic',
]
if pypxlib_available:
    hiddenimports += [
        'pypxlib',
        'pypxlib.pxlib_ctypes',
        'pypxlib.pxlib_ctypes.py3',
    ]
    hiddenimports += collect_submodules('pypxlib')

# Dual-build notes (этап 7 фотофиксация):
# - Full build (default): may include optional opencv-python-headless for RTSP.
#   Do NOT add 'cv2' to excludes; optionally add 'cv2' to hiddenimports if packaging OpenCV.
# - Basic build (without heavy camera deps): set
#     excludes=['cv2', 'opencv', 'numpy.tests', ...]
#   and do not install opencv-python-headless. HTTP snapshot via requests still works;
#   cameras.py lazy-imports cv2 and degrades RTSP to failed with a clear message.
# - video_enabled is a runtime config.ini flag; switching does not require reinstall.

a = Analysis(
    [os.path.join(server_dir, 'launcher.py')],
    pathex=[server_dir],
    binaries=binaries,
    datas=frontend_datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[runtime_hook],
    excludes=[],  # basic build: excludes=['cv2']
    noarchive=False,
    optimize=0,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='WeighingSystem',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=True,
    upx_exclude=[],
    name='WeighingSystem',
)
