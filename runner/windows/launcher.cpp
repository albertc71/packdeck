#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <userenv.h>
#include <string>
#include <vector>
#pragma comment(lib, "userenv.lib")
#pragma comment(lib, "advapi32.lib")
extern "C" int packdeck_stdio();

static bool restricted(HANDLE token, PSID expected) {
    DWORD size, flag;
    for (auto kind : {TokenIsAppContainer, TokenIsLessPrivilegedAppContainer}) {
        if (!GetTokenInformation(token, kind, &flag, sizeof(flag), &size) || flag != 1) return false;
    }
    TOKEN_GROUPS caps{};
    if (!GetTokenInformation(token, TokenCapabilities, &caps, sizeof(caps), &size) || caps.GroupCount) return false;
    alignas(void*) BYTE buffer[sizeof(TOKEN_APPCONTAINER_INFORMATION) + SECURITY_MAX_SID_SIZE];
    if (!GetTokenInformation(token, TokenAppContainerSid, buffer, sizeof(buffer), &size)) return false;
    auto sid = reinterpret_cast<TOKEN_APPCONTAINER_INFORMATION*>(buffer)->TokenAppContainer;
    return sid && EqualSid(sid, expected);
}

// This broker and the LPAC worker are the same pinned executable. No process
// receives a module until the suspended child's token and job have been checked.
int wmain(int argc, wchar_t** argv) {
    if (argc != 2) return 70;
    PSID sid = nullptr;
    if (FAILED(DeriveAppContainerSidFromAppContainerName(L"Packdeck.IsolatedWorker.v1", &sid))) return 70;
    if (!wcscmp(argv[1], L"worker")) {
        BOOL inJob = FALSE;
        if (!restricted(GetCurrentProcessToken(), sid) || !IsProcessInJob(GetCurrentProcess(), nullptr, &inJob) || !inJob) return 70;
        return packdeck_stdio();
    }
    HANDLE parent = OpenProcess(SYNCHRONIZE, FALSE, wcstoul(argv[1], nullptr, 10));
    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE |
        JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_PROCESS_MEMORY;
    limits.BasicLimitInformation.ActiveProcessLimit = 1;
    limits.ProcessMemoryLimit = 192u << 20;
    if (!parent || !job || !SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) return 70;
    HANDLE pipes[] = {GetStdHandle(STD_INPUT_HANDLE), GetStdHandle(STD_OUTPUT_HANDLE)};
    for (HANDLE pipe : pipes) {
        if (GetFileType(pipe) != FILE_TYPE_PIPE || !SetHandleInformation(pipe, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) return 70;
    }
    SIZE_T length = 0;
    InitializeProcThreadAttributeList(nullptr, 4, 0, &length);
    std::vector<BYTE> storage(length);
    auto attrs = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
    SECURITY_CAPABILITIES caps{sid, nullptr, 0, 0};
    DWORD policy = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
    // Atomic job assignment also covers a broker killed during CreateProcess.
    if (!InitializeProcThreadAttributeList(attrs, 4, 0, &length) ||
        !UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &caps, sizeof(caps), nullptr, nullptr) ||
        !UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY, &policy, sizeof(policy), nullptr, nullptr) ||
        !UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, pipes, sizeof(pipes), nullptr, nullptr) ||
        !UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, &job, sizeof(job), nullptr, nullptr)) return 70;
    STARTUPINFOEXW start{};
    start.StartupInfo.cb = sizeof(start);
    start.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    start.StartupInfo.hStdInput = pipes[0];
    start.StartupInfo.hStdOutput = pipes[1];
    start.lpAttributeList = attrs;
    wchar_t exe[32768], cwd[MAX_PATH], env[2] = {}, command[] = L"packdeck-worker worker";
    DWORD n = GetModuleFileNameW(nullptr, exe, ARRAYSIZE(exe));
    UINT c = GetSystemDirectoryW(cwd, ARRAYSIZE(cwd));
    PROCESS_INFORMATION child{};
    if (!n || n >= ARRAYSIZE(exe) || !c || c >= ARRAYSIZE(cwd) ||
        !CreateProcessW(exe, command, nullptr, nullptr, TRUE, CREATE_SUSPENDED | CREATE_NO_WINDOW |
            EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT, env, cwd, &start.StartupInfo, &child)) return 70;
    HANDLE token;
    BOOL member = FALSE;
    if (!OpenProcessToken(child.hProcess, TOKEN_QUERY, &token) || !restricted(token, sid) ||
        !IsProcessInJob(child.hProcess, job, &member) || !member || WaitForSingleObject(parent, 0) != WAIT_TIMEOUT ||
        ResumeThread(child.hThread) != 1) return 70;
    HANDLE watch[] = {parent, child.hProcess};
    DWORD code;
    if (WaitForMultipleObjects(2, watch, FALSE, 2000) != WAIT_OBJECT_0 + 1 || !GetExitCodeProcess(child.hProcess, &code)) return 70;
    return code == 0 ? 0 : 72;
}
