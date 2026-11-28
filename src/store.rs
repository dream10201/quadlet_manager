//! The Quadlet directory on disk.

use std::fs::{self, Metadata, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, fchown};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use serde::Serialize;

use crate::quadlet::SUFFIX;

/// File name of a `.container` unit, safe to join onto the Quadlet directory.
#[derive(Debug)]
pub struct UnitName(String);

impl UnitName {
    pub fn parse(name: &str) -> Option<Self> {
        let stem = name.strip_suffix(SUFFIX)?;
        let valid = !stem.is_empty()
            && !name.starts_with('.')
            && name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b":-_.\\@".contains(&byte));
        valid.then(|| Self(name.to_owned()))
    }
}

#[derive(Debug, Default)]
pub struct Scan {
    /// `(file name, content)` of every readable unit.
    pub sources: Vec<(String, String)>,
    pub skipped: Vec<Skipped>,
}

#[derive(Debug, Serialize)]
pub struct Skipped {
    pub file: String,
    pub reason: String,
}

pub struct Store {
    dir: PathBuf,
    writes: Mutex<()>,
}

impl Store {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            writes: Mutex::new(()),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn scan(&self) -> io::Result<Scan> {
        let mut scan = Scan::default();
        for entry in fs::read_dir(&self.dir)? {
            let entry = entry?;
            let Ok(file) = entry.file_name().into_string() else {
                continue;
            };
            if !file.ends_with(SUFFIX) || !entry.path().is_file() {
                continue;
            }
            let content = match UnitName::parse(&file) {
                Some(_) => fs::read_to_string(entry.path()).map_err(|error| error.to_string()),
                None => Err("文件名不是合法的单元名".to_owned()),
            };
            match content {
                Ok(content) => scan.sources.push((file, content)),
                Err(reason) => scan.skipped.push(Skipped { file, reason }),
            }
        }
        scan.skipped.sort_by(|a, b| a.file.cmp(&b.file));
        Ok(scan)
    }

    pub fn read(&self, name: &UnitName) -> io::Result<String> {
        fs::read_to_string(self.dir.join(&name.0))
    }

    /// Replaces a unit's content with `edit(current)` and returns the new content.
    pub fn update<E: From<io::Error>>(
        &self,
        name: &UnitName,
        edit: impl FnOnce(&str) -> Result<String, E>,
    ) -> Result<String, E> {
        let _guard = self.writes.lock().unwrap_or_else(PoisonError::into_inner);
        // Resolved first so a symlinked unit is rewritten in place instead of replaced by a file.
        let path = fs::canonicalize(self.dir.join(&name.0))?;
        let current = fs::read_to_string(&path)?;
        let updated = edit(&current)?;
        if updated != current {
            replace(&path, updated.as_bytes())?;
        }
        Ok(updated)
    }
}

/// Swaps in the new content with a rename so a crash never leaves a truncated unit.
fn replace(path: &Path, content: &[u8]) -> io::Result<()> {
    let metadata = fs::metadata(path)?;
    let mut name = path.file_name().unwrap_or_default().to_owned();
    name.push(".tmp");
    let temporary = path.with_file_name(name);
    let result =
        write_new(&temporary, &metadata, content).and_then(|()| fs::rename(&temporary, path));
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn write_new(path: &Path, like: &Metadata, content: &[u8]) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.set_permissions(like.permissions())?;
    // Fails when not running as the owner or root; the unit then becomes ours.
    let _ = fchown(&file, Some(like.uid()), Some(like.gid()));
    file.write_all(content)?;
    file.sync_all()
}

#[cfg(test)]
pub mod testing {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// A scratch directory removed on drop.
    pub struct TempDir(PathBuf);

    impl TempDir {
        pub fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let name = format!(
                "quadlet-manager-test-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            );
            let path = std::env::temp_dir().join(name);
            fs::create_dir(&path).unwrap();
            Self(path)
        }

        pub fn path(&self) -> &Path {
            &self.0
        }

        pub fn write(&self, name: &str, content: impl AsRef<[u8]>) -> PathBuf {
            let path = self.0.join(name);
            fs::write(&path, content).unwrap();
            path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::{PermissionsExt, symlink};

    use super::testing::TempDir;
    use super::*;

    fn name(file: &str) -> UnitName {
        UnitName::parse(file).unwrap()
    }

    fn append(suffix: &str) -> impl FnOnce(&str) -> io::Result<String> {
        move |current| Ok(format!("{current}{suffix}"))
    }

    #[test]
    fn unit_names_cannot_escape_the_directory() {
        for valid in [
            "a.container",
            "my-app_1.container",
            "tpl@.container",
            "x\\x2d.container",
        ] {
            assert!(UnitName::parse(valid).is_some(), "{valid}");
        }
        for invalid in [
            ".container",
            "..container",
            ".hidden.container",
            "../a.container",
            "a/b.container",
            "a b.container",
            "a.service",
            "a.container.tmp",
            "a\0.container",
            "",
        ] {
            assert!(UnitName::parse(invalid).is_none(), "{invalid:?}");
        }
    }

    #[test]
    fn scan_reads_units_and_reports_what_it_cannot_use() {
        let dir = TempDir::new();
        dir.write("b.container", "[Container]\nImage=b\n");
        dir.write("a.container", "[Container]\nImage=a\n");
        dir.write("bad name.container", "");
        dir.write("binary.container", [0xff, 0xfe]);
        dir.write("notes.txt", "");
        dir.write("a.container.tmp", "");
        fs::create_dir(dir.path().join("dir.container")).unwrap();
        symlink(
            dir.path().join("a.container"),
            dir.path().join("link.container"),
        )
        .unwrap();

        let mut scan = Store::new(dir.path().to_owned()).scan().unwrap();
        scan.sources.sort();
        let files: Vec<&str> = scan.sources.iter().map(|(file, _)| file.as_str()).collect();
        assert_eq!(files, ["a.container", "b.container", "link.container"]);
        assert_eq!(scan.sources[2].1, "[Container]\nImage=a\n");
        let skipped: Vec<&str> = scan.skipped.iter().map(|s| s.file.as_str()).collect();
        assert_eq!(skipped, ["bad name.container", "binary.container"]);
    }

    #[test]
    fn scan_fails_for_a_missing_directory() {
        let dir = TempDir::new();
        assert!(Store::new(dir.path().join("missing")).scan().is_err());
    }

    #[test]
    fn update_replaces_content_and_keeps_permissions() {
        let dir = TempDir::new();
        let path = dir.write("a.container", "one\n");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        let store = Store::new(dir.path().to_owned());

        assert_eq!(
            store.update(&name("a.container"), append("two\n")).unwrap(),
            "one\ntwo\n"
        );
        assert_eq!(store.read(&name("a.container")).unwrap(), "one\ntwo\n");
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o7777,
            0o640
        );
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn update_writes_through_symlinks() {
        let dir = TempDir::new();
        let real = TempDir::new();
        let target = real.write("real.container", "one\n");
        symlink(&target, dir.path().join("a.container")).unwrap();
        let store = Store::new(dir.path().to_owned());

        store.update(&name("a.container"), append("two\n")).unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "one\ntwo\n");
        assert!(dir.path().join("a.container").is_symlink());
    }

    #[test]
    fn update_leaves_the_file_alone_when_the_edit_fails() {
        let dir = TempDir::new();
        let path = dir.write("a.container", "one\n");
        let store = Store::new(dir.path().to_owned());

        let result = store.update(&name("a.container"), |_| Err(io::Error::other("rejected")));
        assert_eq!(result.unwrap_err().to_string(), "rejected");
        assert_eq!(fs::read_to_string(&path).unwrap(), "one\n");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn update_recovers_from_a_stale_temporary_file() {
        let dir = TempDir::new();
        let path = dir.write("a.container", "one\n");
        dir.write("a.container.tmp", "leftover");
        let store = Store::new(dir.path().to_owned());

        store.update(&name("a.container"), append("two\n")).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "one\ntwo\n");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn missing_units_are_not_found() {
        let dir = TempDir::new();
        let store = Store::new(dir.path().to_owned());
        let missing = name("a.container");
        assert_eq!(
            store.read(&missing).unwrap_err().kind(),
            io::ErrorKind::NotFound
        );
        let error = store.update(&missing, append("x")).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
    }
}
