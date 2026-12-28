// The stylesheet leaves the scroll bars to macOS, which lays its own over the page, and draws them on other systems.
if (navigator.platform.startsWith("Mac")) document.documentElement.dataset.scrollBars = "system"
