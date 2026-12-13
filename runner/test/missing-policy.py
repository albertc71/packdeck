"""The worker must refuse before reading input when a required kernel call fails."""
import os
import subprocess
import sys

# Take descriptor 3 before importing ctypes: with libffi's static trampolines (libffi 3.5 on Ubuntu 26.04)
# that import keeps libffi's own file open on the lowest free descriptor.
lease = os.open(sys.argv[1], os.O_RDONLY)
if lease != 3:
    raise RuntimeError('expected executable lease on descriptor 3')

import ctypes as c


class Filter(c.Structure):
    _fields_ = [('code', c.c_ushort), ('yes', c.c_ubyte), ('no', c.c_ubyte), ('value', c.c_uint)]


class Program(c.Structure):
    _fields_ = [('length', c.c_ushort), ('instructions', c.POINTER(Filter))]


def deny(number):
    def install():
        libc = c.CDLL(None)
        # The outer test filter denies exactly one x86-64 syscall with ENOSYS.
        instructions = (Filter * 4)(Filter(32, 0, 0, 0), Filter(21, 0, 1, number),
                                    Filter(6, 0, 0, 0x50000 | 38), Filter(6, 0, 0, 0x7fff0000))
        if libc.prctl(38, 1, 0, 0, 0) or libc.prctl(22, 2, c.byref(Program(4, instructions)), 0, 0):
            os._exit(99)
    return install


for name, number in [('descriptor closure', 436), ('wall timer', 38), ('Landlock ruleset', 444), ('Landlock restrict', 446), ('seccomp', 317)]:
    result = subprocess.run([sys.argv[1], str(os.getpid())], preexec_fn=deny(number),
                            pass_fds=(lease,), env={}, input=b'', capture_output=True, timeout=4)
    if result.returncode != 70 or result.stdout:
        raise RuntimeError(f'{name}: unexpected exit or readiness: {result}')
    print(name, 'unavailable: no readiness')
