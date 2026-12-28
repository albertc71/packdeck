// Prism highlights every code element on the page by itself unless a global says otherwise before its core runs.
const host = globalThis as { Prism?: { manual: boolean } }
host.Prism = { manual: true }
