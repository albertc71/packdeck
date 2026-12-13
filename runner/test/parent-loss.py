"""Keep both pipes open to distinguish parent death from ordinary EOF or hangup."""
import os
import signal
import subprocess
import sys

# Take descriptor 3 before importing ctypes: with libffi's static trampolines (libffi 3.5 on Ubuntu 26.04)
# that import keeps libffi's own file open on the lowest free descriptor.
lease = os.open(sys.argv[1], os.O_RDONLY)
if lease != 3:
    raise RuntimeError('expected executable lease on descriptor 3')

import ctypes

if ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
    raise RuntimeError('cannot observe orphan status')
read, write = os.pipe()
reader, writer = os.pipe()
parent = os.fork()
if not parent:
    worker = subprocess.Popen([sys.argv[1], str(os.getpid())], env={}, stdin=read,
                              stdout=writer, pass_fds=(lease,))
    os._exit(0 if os.read(reader, 4) == b'PDL1' else 1)
_, parent_status = os.waitpid(parent, 0)
if parent_status != 0:
    raise RuntimeError(f'parent did not observe readiness: {parent_status}')
_, status = os.waitpid(-1, 0)
if os.waitstatus_to_exitcode(status) != -signal.SIGKILL:
    raise RuntimeError(f'unexpected orphan exit: {status}')
print('Parent loss: worker killed with both channels still open')
