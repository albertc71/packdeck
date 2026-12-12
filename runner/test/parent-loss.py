"""Keep the request pipe open to distinguish parent death from an ordinary EOF."""
import ctypes
import os
import signal
import subprocess
import sys

if ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
    raise RuntimeError('cannot observe orphan status')
read, write = os.pipe()
parent = os.fork()
if not parent:
    worker = subprocess.Popen([sys.argv[1], str(os.getpid())], env={}, stdin=read, stdout=subprocess.PIPE)
    os._exit(0 if worker.stdout.read(4) == b'PDL1' else 1)
assert os.waitpid(parent, 0)[1] == 0
_, status = os.waitpid(-1, 0)
assert os.waitstatus_to_exitcode(status) == -signal.SIGKILL, status
print('Parent loss: worker killed with input still open')
