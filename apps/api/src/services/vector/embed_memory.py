"""Small, dependency-free memory measurements for the embedding sidecar."""

import resource
import sys
import ctypes
import os
from functools import lru_cache

MIB = 1024 * 1024


class _DarwinRUsageInfoV0(ctypes.Structure):
    # Apple XNU's rusage_info_v0. Physical footprint is what Activity Monitor
    # calls Memory; it can diverge from resident size for MPS allocations.
    _fields_ = [
        ('uuid', ctypes.c_uint8 * 16),
        ('user_time', ctypes.c_uint64),
        ('system_time', ctypes.c_uint64),
        ('pkg_idle_wkups', ctypes.c_uint64),
        ('interrupt_wkups', ctypes.c_uint64),
        ('pageins', ctypes.c_uint64),
        ('wired_size', ctypes.c_uint64),
        ('resident_size', ctypes.c_uint64),
        ('phys_footprint', ctypes.c_uint64),
        ('proc_start_abstime', ctypes.c_uint64),
        ('proc_exit_abstime', ctypes.c_uint64),
    ]


def peak_rss_mb(raw_rss=None, platform=None):
    """Return peak process RSS in MiB (Darwin reports bytes, Linux KiB)."""
    if raw_rss is None:
        raw_rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    if platform is None:
        platform = sys.platform
    rss_bytes = raw_rss if platform == 'darwin' else raw_rss * 1024
    return rss_bytes / MIB


@lru_cache(maxsize=1)
def _proc_pid_rusage():
    libproc = ctypes.CDLL('/usr/lib/libproc.dylib')
    function = libproc.proc_pid_rusage
    function.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.POINTER(_DarwinRUsageInfoV0)]
    function.restype = ctypes.c_int
    return libproc, function


def phys_footprint_mb():
    """Read this process's current macOS physical footprint without vmmap."""
    if sys.platform != 'darwin':
        return None
    try:
        usage = _DarwinRUsageInfoV0()
        _, proc_pid_rusage = _proc_pid_rusage()
        if proc_pid_rusage(os.getpid(), 0, ctypes.byref(usage)) != 0:
            return None
        return usage.phys_footprint / MIB
    except (OSError, AttributeError):
        return None


def over_memory_limit(limit_mb, peak_rss, mps_driver, footprint=None):
    """Any observable memory counter may trip the process guard."""
    return limit_mb > 0 and max(peak_rss, mps_driver or 0, footprint or 0) >= limit_mb
