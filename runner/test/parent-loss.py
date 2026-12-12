"""Keep both pipes open to distinguish parent death from ordinary EOF or hangup."""
import ctypes
import os
import signal
import subprocess
import sys

if ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
    raise RuntimeError('cannot observe orphan status')
lease = os.open(sys.argv[1], os.O_RDONLY)
assert lease == 3
read, write = os.pipe()
reader, writer = os.pipe()
parent = os.fork()
if not parent:
    worker = subprocess.Popen([sys.argv[1], str(os.getpid())], env={}, stdin=read,
                              stdout=writer, pass_fds=(lease,))
    os._exit(0 if os.read(reader, 4) == b'PDL1' else 1)
assert os.waitpid(parent, 0)[1] == 0
_, status = os.waitpid(-1, 0)
assert os.waitstatus_to_exitcode(status) == -signal.SIGKILL, status
print('Parent loss: worker killed with both channels still open')
