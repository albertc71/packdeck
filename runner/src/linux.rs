use libc::*;
use std::ffi::CString;

fn limit(resource: __rlimit_resource_t, value: u64) -> bool {
    unsafe {
        setrlimit(
            resource,
            &rlimit {
                rlim_cur: value,
                rlim_max: value,
            },
        ) == 0
    }
}

fn landlock() -> bool {
    unsafe {
        let abi = syscall(SYS_landlock_create_ruleset, 0, 0, 1);
        if abi < 3 {
            return false;
        }
        // ABI 3 added truncate, 5 device ioctl, 9 Unix pathname resolution.
        let rights: u64 =
            (1 << match abi {
                3..=4 => 15,
                5..=8 => 16,
                _ => 17,
            }) - 1;
        let fd = syscall(SYS_landlock_create_ruleset, &rights, 8, 0) as i32;
        if fd < 0 {
            return false;
        }
        let restricted = syscall(SYS_landlock_restrict_self, fd, 0) == 0;
        close(fd);
        restricted
            && open(c"/".as_ptr(), O_RDONLY | O_DIRECTORY) == -1
            && *__errno_location() == EACCES
    }
}

fn filter() -> bool {
    let load = |k| sock_filter {
        code: (BPF_LD | BPF_W | BPF_ABS) as u16,
        jt: 0,
        jf: 0,
        k,
    };
    let eq = |k, jf| sock_filter {
        code: (BPF_JMP | BPF_JEQ | BPF_K) as u16,
        jt: 0,
        jf,
        k,
    };
    let ret = |k| sock_filter {
        code: (BPF_RET | BPF_K) as u16,
        jt: 0,
        jf: 0,
        k,
    };
    let allow = ret(SECCOMP_RET_ALLOW);
    let deny = ret(SECCOMP_RET_ERRNO | EPERM as u32);
    // seccomp_data: architecture at 4, syscall at 0, six little-endian u64 args at 16.
    let mut code = vec![
        load(4),
        sock_filter {
            jt: 1,
            ..eq(0xc000003e, 0)
        },
        ret(SECCOMP_RET_KILL_PROCESS),
        load(0),
    ];
    for nr in [
        SYS_exit,
        SYS_exit_group,
        SYS_brk,
        SYS_munmap,
        SYS_rt_sigreturn,
    ] {
        code.extend([eq(nr as u32, 1), allow]);
    }
    for (nr, fd) in [(SYS_read, 0), (SYS_write, 1)] {
        code.extend([eq(nr as u32, 4), load(16), eq(fd, 1), allow, deny]);
    }
    // SIGIO may also announce writable space. Only a nonblocking check of
    // one descriptor is needed to distinguish that event from a lost reader.
    code.extend([
        eq(SYS_poll as u32, 6),
        load(24),
        eq(1, 3),
        load(32),
        eq(0, 1),
        allow,
        deny,
    ]);
    code.extend([
        eq(SYS_mmap as u32, 5),
        load(32),
        eq((PROT_READ | PROT_WRITE) as u32, 3),
        load(40),
        eq((MAP_PRIVATE | MAP_ANONYMOUS) as u32, 1),
        allow,
        deny,
    ]);
    let prog = sock_fprog {
        len: code.len() as u16,
        filter: code.as_mut_ptr(),
    };
    unsafe {
        syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &prog) == 0
            && syscall(SYS_getpid) == -1
            && *__errno_location() == EPERM
    }
}

// The parent retains the same open file description until close. The worker
// itself must not keep even its own executable open while processing input.
fn reserve() -> bool {
    unsafe {
        let mut loaded: stat = std::mem::zeroed();
        let mut passed: stat = std::mem::zeroed();
        stat(c"/proc/self/exe".as_ptr(), &mut loaded) == 0
            && fstat(3, &mut passed) == 0
            && loaded.st_dev == passed.st_dev
            && loaded.st_ino == passed.st_ino
            && flock(3, LOCK_EX | LOCK_NB) == 0
    }
}

extern "C" fn channel_event(_: i32) {
    unsafe {
        let saved = *__errno_location();
        let mut channel = pollfd {
            fd: 1,
            events: 0,
            revents: 0,
        };
        if poll(&mut channel, 1, 0) != 0 {
            _exit(73);
        }
        *__errno_location() = saved;
    }
}

fn watch() -> bool {
    unsafe {
        let flags = fcntl(1, F_GETFL);
        let timer = itimerval {
            it_interval: timeval {
                tv_sec: 0,
                tv_usec: 0,
            },
            it_value: timeval {
                tv_sec: 2,
                tv_usec: 0,
            },
        };
        flags >= 0
            && signal(SIGIO, channel_event as *const () as sighandler_t) != SIG_ERR
            && fcntl(1, F_SETOWN, getpid()) == 0
            && fcntl(1, F_SETFL, flags | O_ASYNC) == 0
            && fcntl(1, F_GETFL) & O_ASYNC != 0
            && syscall(SYS_setitimer, ITIMER_REAL, &timer, 0) == 0
    }
}

pub fn confine(parent: pid_t) -> bool {
    unsafe {
        if parent <= 0
            || getuid() == 0
            || std::env::vars_os().next().is_some()
            || prctl(PR_SET_PDEATHSIG, SIGKILL) != 0
            || getppid() != parent
            || !reserve()
            || prctl(PR_SET_DUMPABLE, 0) != 0
            || syscall(SYS_close_range, 2u32, u32::MAX, 0) != 0
            || fcntl(3, F_GETFD) != -1
            || *__errno_location() != EBADF
            || fcntl(4, F_GETFD) != -1
            || *__errno_location() != EBADF
            || prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0
            || prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) != 1
        {
            return false;
        }
        let mut mask = std::mem::zeroed();
        if sigemptyset(&mut mask) != 0
            || sigprocmask(SIG_SETMASK, &mask, std::ptr::null_mut()) != 0
            || signal(SIGALRM, SIG_DFL) == SIG_ERR
        {
            return false;
        }
        if !watch() {
            return false;
        }
        channel_event(SIGIO);
    }
    limit(RLIMIT_AS, 192 << 20)
        && limit(RLIMIT_CPU, 2)
        && limit(RLIMIT_STACK, 4 << 20)
        && limit(RLIMIT_CORE, 0)
        && landlock()
        && limit(RLIMIT_NOFILE, 2)
        && filter()
}

pub fn probe(check: &str) -> bool {
    unsafe {
        let result = match check {
            "socket" => socket(AF_INET, SOCK_STREAM, 0),
            "child" => fork(),
            "descriptor" => read(4, [0u8; 1].as_mut_ptr().cast(), 1) as i32,
            path if path.starts_with('/') => open(CString::new(path).unwrap().as_ptr(), O_RDONLY),
            _ => return false,
        };
        result == -1 && *__errno_location() == EPERM
    }
}
