#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
mod linux;

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
fn main() {
    let mut args = std::env::args().skip(1);
    let parent = args.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let probe = args.next();
    if !linux::confine(parent) {
        std::process::exit(70);
    }
    if let Some(check) = probe {
        std::process::exit(if linux::probe(&check) { 0 } else { 71 });
    }
    if packdeck_worker::serve(std::io::stdin().lock(), std::io::stdout().lock()).is_none() {
        std::process::exit(72);
    }
}

#[cfg(not(all(target_os = "linux", target_arch = "x86_64")))]
fn main() {
    std::process::exit(70);
}
