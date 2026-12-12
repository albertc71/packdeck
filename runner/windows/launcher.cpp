#define _WIN32_WINNT 0x0A00
#include <winsock2.h>
#include <windows.h>
#include <userenv.h>
#include <winternl.h>
#include <wincrypt.h>
#include <bcrypt.h>
#include <objbase.h>
#pragma comment(lib, "crypt32.lib")
#include <string>
#include <vector>
#pragma comment(lib, "userenv.lib")
#pragma comment(lib, "advapi32.lib")
extern "C" int packdeck_stdio();

// GetNamedPipeHandleState reports modes, not whether the reader is still
// present. FilePipeLocalInformation is a native query, absent from Win32.
static bool connected(HANDLE pipe) {
    struct PipeLocalInformation {
        ULONG type, configuration, maximum, current, inboundQuota, readable;
        ULONG outboundQuota, writable, state, end;
    } info{};
    constexpr ULONG pipeLocalInformation = 24, connectedState = 3;
    using Query = NTSTATUS (NTAPI *)(HANDLE, PIO_STATUS_BLOCK, PVOID, ULONG, ULONG);
    static auto query = reinterpret_cast<Query>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtQueryInformationFile"));
    IO_STATUS_BLOCK status{};
    return query && query(pipe, &status, &info, sizeof(info), pipeLocalInformation) == 0 &&
        status.Information == sizeof(info) && info.state == connectedState;
}

// A synchronous pipe query can queue behind the child's blocked write. Only
// this broker thread touches the pipe after resume, never the deadline waiter.
static DWORD WINAPI watchReader(void *pipe) {
    while (connected(pipe)) Sleep(10);
    return 73;
}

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

// Keep the broker image pinned against replacement and require the suspended
// process image to have the same file identity, not merely the same path.
static HANDLE image(HANDLE process, wchar_t *path, FILE_ID_INFO &id) {
    DWORD size = 32768;
    if (!QueryFullProcessImageNameW(process, 0, path, &size)) return INVALID_HANDLE_VALUE;
    HANDLE file = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
                              FILE_ATTRIBUTE_NORMAL, nullptr);
    if (!GetFileInformationByHandleEx(file, FileIdInfo, &id, sizeof(id))) return INVALID_HANDLE_VALUE;
    return file;
}

static bool pinned(HANDLE file, const wchar_t *expected) {
    LARGE_INTEGER size;
    if (!GetFileSizeEx(file, &size) || size.QuadPart <= 0 || size.QuadPart > (32 << 20)) return false;
    std::vector<BYTE> bytes(size.LowPart);
    BYTE digest[32];
    DWORD count, length = sizeof(digest);
    if (!ReadFile(file, bytes.data(), size.LowPart, &count, nullptr) || count != size.LowPart ||
        !CryptHashCertificate2(BCRYPT_SHA256_ALGORITHM, 0, nullptr, bytes.data(), count, digest, &length)) return false;
    wchar_t hex[65];
    for (int i = 0; i < 32; ++i) swprintf_s(hex + 2*i, 3, L"%02x", digest[i]);
    return !wcscmp(hex, expected);
}

// The native validation build probes a disposable, known-readable file, not
// a guest-supplied path. This mode never enters the interpreter.
static int probe(const wchar_t *canary) {
    HANDLE file = CreateFileW(canary, GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, 0, nullptr);
    if (file != INVALID_HANDLE_VALUE || GetLastError() != ERROR_ACCESS_DENIED) return 71;
    WSADATA data;
    if (WSAStartup(MAKEWORD(2, 2), &data) != 0) return 71;
    if (socket(AF_INET, SOCK_STREAM, 0) != INVALID_SOCKET || WSAGetLastError() != WSAEACCES) return 71;
    wchar_t exe[32768], command[] = L"packdeck-worker";
    STARTUPINFOW start{};
    PROCESS_INFORMATION child{};
    start.cb = sizeof(start);
    if (!GetModuleFileNameW(nullptr, exe, ARRAYSIZE(exe)) ||
        CreateProcessW(exe, command, nullptr, nullptr, FALSE, CREATE_SUSPENDED, nullptr, nullptr, &start, &child)) return 71;
    return GetLastError() == ERROR_ACCESS_DENIED ? 0 : 71;
}

int wmain(int argc, wchar_t** argv) {
    if (argc != 3 && argc != 4) return 70;
    PSID sid = nullptr;
    if (!wcscmp(argv[1], L"worker")) {
        BOOL inJob = FALSE;
        if (FAILED(DeriveAppContainerSidFromAppContainerName(argv[2], &sid)) ||
            !restricted(GetCurrentProcessToken(), sid) || !IsProcessInJob(GetCurrentProcess(), nullptr, &inJob) || !inJob) return 70;
        return argc == 4 ? probe(argv[3]) : packdeck_stdio();
    }
    HANDLE lease = CreateMutexW(nullptr, TRUE, L"Local\\Packdeck.Worker.v1");
    if (!lease || GetLastError() == ERROR_ALREADY_EXISTS) return 70;
    GUID guid;
    wchar_t nonce[40];
    if (FAILED(CoCreateGuid(&guid)) || !StringFromGUID2(guid, nonce, ARRAYSIZE(nonce))) return 70;
    auto identity = std::wstring(L"Packdeck.Worker.") + std::wstring(nonce + 1, 36);
    if (FAILED(DeriveAppContainerSidFromAppContainerName(identity.c_str(), &sid))) return 70;
    auto command = std::wstring(L"packdeck-worker worker ") + identity;
    if (argc == 4) {
        if (wcschr(argv[3], L'"')) return 70;
        command += std::wstring(L" \"") + argv[3] + L"\"";
    }
    wchar_t exe[32768], loaded[32768];
    FILE_ID_INFO original{}, actual{};
    HANDLE file = image(GetCurrentProcess(), exe, original);
    if (file == INVALID_HANDLE_VALUE || !pinned(file, argv[2])) return 70;
    ULONGLONG deadline = GetTickCount64() + 2000;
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
    wchar_t cwd[MAX_PATH], env[2] = {};
    UINT c = GetSystemDirectoryW(cwd, ARRAYSIZE(cwd));
    PROCESS_INFORMATION child{};
    if (!c || c >= ARRAYSIZE(cwd) ||
        !CreateProcessW(exe, command.data(), nullptr, nullptr, TRUE, CREATE_SUSPENDED | CREATE_NO_WINDOW |
            EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT, env, cwd, &start.StartupInfo, &child)) return 70;
    HANDLE token;
    BOOL member = FALSE;
    if (image(child.hProcess, loaded, actual) == INVALID_HANDLE_VALUE || memcmp(&original, &actual, sizeof(actual)) ||
        !OpenProcessToken(child.hProcess, TOKEN_QUERY, &token) || !restricted(token, sid) ||
        !IsProcessInJob(child.hProcess, job, &member) || !member || WaitForSingleObject(parent, 0) != WAIT_TIMEOUT ||
        !connected(pipes[1])) return 70;
    HANDLE reader = CreateThread(nullptr, 0, watchReader, pipes[1], 0, nullptr);
    if (!reader || GetTickCount64() >= deadline || ResumeThread(child.hThread) != 1) return 70;
    HANDLE watch[] = {parent, reader, child.hProcess};
    ULONGLONG now = GetTickCount64();
    DWORD remaining = now < deadline ? static_cast<DWORD>(deadline - now) : 0;
    DWORD result = WaitForMultipleObjects(ARRAYSIZE(watch), watch, FALSE, remaining);
    if (result != WAIT_OBJECT_0 + 2 || GetTickCount64() >= deadline) {
        DWORD reason = result == WAIT_TIMEOUT || GetTickCount64() >= deadline ? 74 :
                       result == WAIT_OBJECT_0 + 1 ? 73 : 70;
        // Cancel a pending write before process teardown waits for the observer.
        TerminateJobObject(job, reason);
        return reason;
    }
    DWORD code;
    if (!GetExitCodeProcess(child.hProcess, &code)) return 70;
    return code == 0 ? 0 : 72;
}
