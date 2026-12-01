"""Local TDLib state protected by the signed-in Windows user's Data Protection API."""

import base64
import ctypes
from ctypes import wintypes
import getpass
import json
import os
from pathlib import Path
import re
import secrets

from delivery import PilotError


class Blob(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("data", ctypes.POINTER(ctypes.c_ubyte))]


def protect(data, *, decrypt=False):
    crypt = ctypes.WinDLL("crypt32", use_last_error=True)
    local_free = ctypes.WinDLL("kernel32", use_last_error=True).LocalFree
    local_free.argtypes = [ctypes.c_void_p]
    local_free.restype = ctypes.c_void_p
    buffer = (ctypes.c_ubyte * len(data)).from_buffer_copy(data)
    src, dst = Blob(len(data), buffer), Blob()
    # No user-interface fallback, machine-wide scope, or external entropy.
    function = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    function.argtypes = [ctypes.POINTER(Blob), ctypes.c_void_p, ctypes.POINTER(Blob),
                         ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(Blob)]
    function.restype = wintypes.BOOL
    if not function(ctypes.byref(src), None, None, None, None, 1, ctypes.byref(dst)):
        raise PilotError("Windows could not unlock or protect the local TDLib profile.")
    try:
        return ctypes.string_at(dst.data, dst.size)
    finally:
        local_free(dst.data)


def profile_directory():
    if os.name != "nt" or not os.environ.get("LOCALAPPDATA"):
        raise PilotError("The local TDLib profile requires a Windows user account.")
    directory = Path(os.environ["LOCALAPPDATA"]) / "WosRewards" / "tdlib-staging"
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def app_parameters(directory, *, reconfigure=False, interactive=True):
    blob = directory / "app.dpapi"
    params = {}
    if blob.exists():
        params = json.loads(protect(blob.read_bytes(), decrypt=True))
        if not reconfigure:
            return params
    elif (directory / "database").exists():
        raise PilotError("The application profile is missing. Restore its DPAPI file to unlock the existing session.")
    if not interactive:
        raise PilotError("The pilot requires an already configured and signed-in Windows profile.")
    api_id = getpass.getpass("Telegram application api_id (hidden): ").strip()
    api_hash = getpass.getpass("Telegram application api_hash (hidden): ").strip()
    if not re.fullmatch(r"[1-9][0-9]{0,9}", api_id) or int(api_id) >= 2**31:
        raise PilotError("Invalid Telegram application ID.")
    if not re.fullmatch(r"[a-fA-F0-9]{32}", api_hash):
        raise PilotError("Invalid Telegram application hash.")
    if not params:
        params["database_encryption_key"] = base64.b64encode(secrets.token_bytes(32)).decode("ascii")
    params.update(api_id=int(api_id), api_hash=api_hash)
    temporary = blob.with_suffix(".tmp")
    temporary.write_bytes(protect(json.dumps(params).encode("ascii")))
    temporary.replace(blob)
    return params
