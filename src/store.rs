use std::collections::HashMap;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, fchown};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, PoisonError};

use axum::body::Bytes;
use serde::Serialize;

use crate::quadlet::{self, Directive, Unit, section, version};

pub const MAX_SIZE: usize = 1 << 20;

#[derive(Debug)]
pub struct UnitName(String);

impl UnitName {
    pub fn parse(name: &str) -> Option<Self> {
        section(name)?;
        valid_name(name).then(|| Self(name.to_owned()))
    }

    pub fn group(&self) -> &'static str {
        section(&self.0).unwrap()
    }
}

fn valid_name(name: &str) -> bool {
    !name.starts_with('.')
        && name.len() <= 255
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b":-_.\\@".contains(&byte))
}

#[derive(Serialize, PartialEq, Eq)]
struct Skipped {
    file: String,
    reason: String,
}

#[derive(Serialize)]
struct Graph<'a> {
    dir: &'a Path,
    units: Vec<&'a mut Unit>,
    cycle: Vec<String>,
    skipped: &'a [Skipped],
}

#[derive(Clone)]
pub struct Snapshot {
    pub body: Bytes,
    pub etag: String,
}

#[derive(PartialEq, Eq)]
struct Stamp {
    device: u64,
    inode: u64,
    size: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}

impl From<&Metadata> for Stamp {
    fn from(m: &Metadata) -> Self {
        Self {
            device: m.dev(),
            inode: m.ino(),
            size: m.len(),
            modified: (m.mtime(), m.mtime_nsec()),
            changed: (m.ctime(), m.ctime_nsec()),
        }
    }
}

struct Cached {
    stamp: Stamp,
    unit: Unit,
    seen: bool,
}

#[derive(Default)]
struct Cache {
    files: HashMap<String, Cached>,
    skipped: Vec<Skipped>,
    snapshot: Option<Snapshot>,
}

pub struct Store {
    dir: PathBuf,
    cache: Mutex<Cache>,
}

impl Store {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir: dir.canonicalize().unwrap_or(dir),
            cache: Mutex::default(),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn resolve(&self, path: PathBuf) -> io::Result<PathBuf> {
        if !fs::symlink_metadata(&path)?.is_symlink() {
            return Ok(path);
        }
        let target = path.canonicalize()?;
        if target.parent() != Some(&self.dir)
            || target.extension() != path.extension()
            || !target
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(valid_name)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "只允许指向同一目录内同类型文件的符号链接",
            ));
        }
        Ok(target)
    }

    pub fn scan(&self) -> io::Result<Snapshot> {
        let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        self.scan_locked(&mut cache)
    }

    fn scan_locked(&self, cache: &mut Cache) -> io::Result<Snapshot> {
        for item in cache.files.values_mut() {
            item.seen = false;
        }
        let mut skipped = Vec::new();
        for entry in fs::read_dir(&self.dir)? {
            let entry = entry?;
            let Ok(file) = entry.file_name().into_string() else {
                continue;
            };
            if section(&file).is_none() {
                continue;
            }
            if let Err(error) = self.scan_one(cache, &entry, &file) {
                skipped.push(Skipped {
                    file,
                    reason: error.to_string(),
                });
            }
        }
        let count = cache.files.len();
        cache.files.retain(|_, item| item.seen);
        skipped.sort_unstable_by(|a, b| a.file.cmp(&b.file));
        if count == cache.files.len()
            && cache.skipped == skipped
            && let Some(snapshot) = &cache.snapshot
        {
            return Ok(snapshot.clone());
        }

        let mut units: Vec<_> = cache
            .files
            .values_mut()
            .map(|item| &mut item.unit)
            .collect();
        let cycle = quadlet::analyze(&mut units);
        let body = serde_json::to_vec(&Graph {
            dir: &self.dir,
            units,
            cycle,
            skipped: &skipped,
        })?;
        let snapshot = Snapshot {
            etag: format!("\"{}\"", version(&body)),
            body: body.into(),
        };
        cache.skipped = skipped;
        cache.snapshot = Some(snapshot.clone());
        Ok(snapshot)
    }

    fn scan_one(&self, cache: &mut Cache, entry: &fs::DirEntry, file: &str) -> io::Result<()> {
        if !valid_name(file) {
            return Err(io::Error::other("文件名不是合法的单元名"));
        }
        let kind = entry.file_type()?;
        if kind.is_dir() {
            return Ok(());
        }
        if !kind.is_file() && !kind.is_symlink() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "不是普通文件"));
        }
        let target = if kind.is_symlink() {
            Some(self.resolve(entry.path())?)
        } else {
            None
        };
        if let Some(item) = cache.files.get_mut(file) {
            let metadata = match &target {
                Some(path) => fs::symlink_metadata(path)?,
                None => entry.metadata()?,
            };
            if item.stamp == Stamp::from(&metadata) {
                item.seen = true;
                return Ok(());
            }
        }
        let (text, meta) = read_unit(&target.unwrap_or_else(|| entry.path()))?;
        cache.files.insert(
            file.into(),
            Cached {
                stamp: Stamp::from(&meta),
                unit: Unit::parse(file.into(), &text),
                seen: true,
            },
        );
        cache.snapshot = None;
        Ok(())
    }

    pub fn read(&self, name: &UnitName) -> io::Result<String> {
        Ok(read_unit(&self.resolve(self.dir.join(&name.0))?)?.0)
    }

    pub fn create(&self, name: &UnitName, content: &str) -> io::Result<()> {
        let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        let path = self.dir.join(&name.0);
        atomic_write(&path, content, None, |temporary| {
            fs::hard_link(temporary, &path)
        })?;
        cache.files.remove(&name.0);
        cache.snapshot = None;
        Ok(())
    }

    pub fn update<E: From<io::Error>>(
        &self,
        name: &UnitName,
        order: Option<(&str, Directive)>,
        edit: impl FnOnce(&str) -> Result<String, E>,
    ) -> Result<String, E> {
        let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        let source = self.dir.join(&name.0);
        let path = self.resolve(source.clone())?;
        let (current, meta) = read_unit(&path)?;
        let updated = edit(&current)?;
        if updated != current {
            if let Some((target, direction)) = order {
                self.scan_locked(&mut cache)?;
                quadlet::check_order(
                    cache.files.values().map(|entry| &entry.unit),
                    &name.0,
                    target,
                    direction,
                )
                .map_err(|message| io::Error::new(io::ErrorKind::InvalidInput, message))?;
            }
            atomic_write(&path, &updated, Some(&meta), |temporary| {
                if self.resolve(source)? != path
                    || Stamp::from(&fs::symlink_metadata(&path)?) != Stamp::from(&meta)
                {
                    return Err(io::ErrorKind::ResourceBusy.into());
                }
                fs::rename(temporary, &path)
            })?;
            cache.files.remove(&name.0);
            cache.snapshot = None;
        }
        Ok(updated)
    }
}

fn read_unit(path: &Path) -> io::Result<(String, Metadata)> {
    let file = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(io::Error::other("不是普通文件"));
    }
    if metadata.len() > MAX_SIZE as u64 {
        return Err(io::ErrorKind::FileTooLarge.into());
    }
    let mut text = String::with_capacity(metadata.len() as usize + 1);
    file.take(MAX_SIZE as u64 + 1).read_to_string(&mut text)?;
    check_size(&text)?;
    Ok((text, metadata))
}

fn check_size(text: &str) -> io::Result<()> {
    if text.len() > MAX_SIZE {
        return Err(io::Error::new(
            io::ErrorKind::FileTooLarge,
            "文件超过 1 MiB",
        ));
    }
    Ok(())
}

fn atomic_write(
    path: &Path,
    content: &str,
    like: Option<&Metadata>,
    commit: impl FnOnce(&Path) -> io::Result<()>,
) -> io::Result<()> {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    check_size(content)?;
    let (temporary, mut file) = loop {
        let temp = path.with_file_name(format!(
            ".qm-{}-{}.tmp",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temp)
        {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            result => break (temp, result?),
        }
    };
    let result = (|| {
        file.write_all(content.as_bytes())?;
        if let Some(meta) = like {
            let ours = file.metadata()?;
            if (ours.uid(), ours.gid()) != (meta.uid(), meta.gid()) {
                fchown(&file, Some(meta.uid()), Some(meta.gid()))?;
            }
            file.set_permissions(meta.permissions())?;
        }
        file.sync_all()?;
        commit(&temporary)
    })();
    if result.is_err() || like.is_none() {
        let _ = fs::remove_file(&temporary);
    }
    result?;
    File::open(path.parent().unwrap())?.sync_all()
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

        let snapshot = Store::new(dir.path().to_owned()).scan().unwrap();
        let graph: serde_json::Value = serde_json::from_slice(&snapshot.body).unwrap();
        let names = |key: &str| {
            graph[key]
                .as_array()
                .unwrap()
                .iter()
                .map(|u| u["file"].as_str().unwrap())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            names("units"),
            ["a.container", "b.container", "link.container"]
        );
        assert_eq!(graph["units"][2]["image"], "a");
        assert_eq!(names("skipped"), ["bad name.container", "binary.container"]);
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
            store
                .update(&name("a.container"), None, append("two\n"))
                .unwrap(),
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
        let target = dir.write("real.container", "one\n");
        symlink(&target, dir.path().join("a.container")).unwrap();
        let store = Store::new(dir.path().to_owned());

        store
            .update(&name("a.container"), None, append("two\n"))
            .unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "one\ntwo\n");
        assert!(dir.path().join("a.container").is_symlink());
    }

    #[test]
    fn update_leaves_the_file_alone_when_the_edit_fails() {
        let dir = TempDir::new();
        let path = dir.write("a.container", "one\n");
        let store = Store::new(dir.path().to_owned());

        let result = store.update(&name("a.container"), None, |_| {
            Err(io::Error::other("rejected"))
        });
        assert_eq!(result.unwrap_err().to_string(), "rejected");
        assert_eq!(fs::read_to_string(&path).unwrap(), "one\n");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn update_leaves_unrelated_temporary_files_alone() {
        let dir = TempDir::new();
        let path = dir.write("a.container", "one\n");
        dir.write("a.container.tmp", "leftover");
        let store = Store::new(dir.path().to_owned());

        store
            .update(&name("a.container"), None, append("two\n"))
            .unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "one\ntwo\n");
        assert_eq!(
            fs::read_to_string(dir.path().join("a.container.tmp")).unwrap(),
            "leftover"
        );
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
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
        let error = store.update(&missing, None, append("x")).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
    }

    #[test]
    fn links_cannot_change_type_or_leave_the_directory() {
        let dir = TempDir::new();
        let outside = TempDir::new();
        let store = Store::new(dir.path().to_owned());
        for (source, target) in [
            ("a.container", outside.write("a.container", "secret")),
            ("b.container", dir.write("b.txt", "secret")),
        ] {
            symlink(&target, dir.path().join(source)).unwrap();
            assert!(store.read(&name(source)).is_err());
            assert!(store.update(&name(source), None, append("!")).is_err());
            assert_eq!(fs::read_to_string(target).unwrap(), "secret");
        }
        let snapshot = store.scan().unwrap();
        let graph: serde_json::Value = serde_json::from_slice(&snapshot.body).unwrap();
        assert_eq!(graph["skipped"].as_array().unwrap().len(), 2);
        assert!(graph["units"].as_array().unwrap().is_empty());
    }

    #[test]
    fn update_checks_the_file_again_after_editing() {
        let dir = TempDir::new();
        dir.write("a.container", "old");
        let store = Store::new(dir.path().to_owned());
        let result: io::Result<_> = store.update(&name("a.container"), None, |_| {
            dir.write("a.container", "external");
            Ok("new".into())
        });
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::ResourceBusy);
        assert_eq!(store.read(&name("a.container")).unwrap(), "external");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
