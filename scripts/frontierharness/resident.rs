use std::fs;
use std::io::{self, Write};
use std::path::Path;
use std::thread;
use std::time::Duration;

fn rss(pid: u32) -> Option<u64> {
    let status = fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    let value = status
        .lines()
        .find_map(|line| line.strip_prefix("VmRSS:"))?;
    value.split_whitespace().next()?.parse().ok()
}

// Child lists are per thread. Count only instances of the CLI executable, never
// builds, tests or user commands that happen to be running in the task.
fn children(pid: u32, binary: &Path) -> io::Result<Vec<u32>> {
    let mut found = Vec::new();
    for task in fs::read_dir(format!("/proc/{pid}/task"))? {
        let Ok(list) = fs::read_to_string(task?.path().join("children")) else {
            continue;
        };
        for child in list
            .split_whitespace()
            .filter_map(|s| s.parse::<u32>().ok())
        {
            if fs::read_link(format!("/proc/{child}/exe")).is_ok_and(|p| p == binary) {
                found.push(child);
            }
        }
    }
    Ok(found)
}

#[derive(Default)]
struct Peaks {
    main: u64,
    children: u64,
    concurrent: u64,
}

impl Peaks {
    fn update(&mut self, main: u64, children: u64) -> bool {
        let changed =
            main > self.main || children > self.children || main + children > self.concurrent;
        self.main = self.main.max(main);
        self.children = self.children.max(children);
        self.concurrent = self.concurrent.max(main + children);
        changed
    }
}

fn observe() -> io::Result<()> {
    let status = fs::read_to_string("/proc/self/status")?;
    let parent = status
        .lines()
        .find_map(|line| line.strip_prefix("PPid:"))
        .and_then(|value| value.trim().parse::<u32>().ok())
        .ok_or_else(|| io::Error::other("missing parent"))?;
    let binary = fs::canonicalize("/usr/local/bin/best-agent")?;
    let interval = Duration::from_millis(100);
    let pid = loop {
        if let Some(pid) = children(parent, &binary)?.first() {
            break *pid;
        }
        thread::sleep(interval);
    };
    let mut peaks = Peaks::default();
    while let Some(main) = rss(pid) {
        let other = children(pid, &binary)?.into_iter().filter_map(rss).sum();
        if peaks.update(main, other) {
            let record = format!("{} {} {}\n", peaks.main, peaks.children, peaks.concurrent);
            // The trial stops the proxy immediately after CLI exit.
            fs::File::create_new("/logs/agent/resident.tmp")?.write_all(record.as_bytes())?;
            fs::rename("/logs/agent/resident.tmp", "/logs/agent/resident.kib")?;
        }
        thread::sleep(interval);
    }
    Ok(())
}

pub fn start() {
    thread::spawn(|| {
        if let Err(error) = observe() {
            eprintln!("RSS observation ended: {}", error.kind());
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peaks_measure_simultaneous_samples() {
        let mut peaks = Peaks::default();
        assert!(peaks.update(100, 0));
        assert!(peaks.update(60, 50));
        assert!(!peaks.update(10, 20));
        assert_eq!(
            (peaks.main, peaks.children, peaks.concurrent),
            (100, 50, 110)
        );
    }

    #[test]
    fn identifies_a_child_by_executable_and_reads_resident_pages() {
        let sleep = fs::canonicalize("/bin/sleep").unwrap();
        let mut child = std::process::Command::new(&sleep)
            .arg("15")
            .spawn()
            .unwrap();
        let matched = children(std::process::id(), &sleep).unwrap();
        let reading = (0..100).find_map(|_| {
            thread::sleep(Duration::from_millis(10));
            rss(child.id()).filter(|n| *n > 0)
        });
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(matched.contains(&child.id()));
        assert!(reading.is_some());
    }
}
