#include <signal.h>
#include <sys/time.h>

static bool deadline(void) {
    sigset_t mask;
    struct itimerval timer = { .it_value = { .tv_sec = 2 } };
    return !sigemptyset(&mask) && !sigaddset(&mask, SIGALRM) &&
        !sigprocmask(SIG_UNBLOCK, &mask, NULL) && signal(SIGALRM, SIG_DFL) != SIG_ERR &&
        !setitimer(ITIMER_REAL, &timer, NULL);
}
