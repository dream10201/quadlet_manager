//! Line-preserving access to systemd unit file syntax.

use std::borrow::Cow;
use std::ops::Range;

const UNIT: &str = "Unit";

pub struct UnitFile<'a> {
    text: &'a str,
    lines: Vec<Line<'a>>,
}

/// A logical line: one physical line plus its backslash continuations.
struct Line<'a> {
    span: Range<usize>,
    kind: Kind<'a>,
}

enum Kind<'a> {
    Invalid,
    Section(&'a str),
    Entry(Entry<'a>),
}

struct Entry<'a> {
    section: &'a str,
    key: &'a str,
    value: Cow<'a, str>,
    /// Offset of the value, past `=` and the blanks following it.
    value_start: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub enum EditError {
    AlreadyPresent,
    NotFound,
}

impl<'a> UnitFile<'a> {
    pub fn parse(text: &'a str) -> Self {
        let mut lines = Vec::with_capacity((text.len() / 24).min(64));
        let mut section = "";
        let mut start = if text.starts_with('\u{feff}') { 3 } else { 0 };
        while start < text.len() {
            let mut end = physical_end(text, start);
            let first = &text[start..end];
            let head = first.trim();
            let kind = if head.is_empty() || head.starts_with(['#', ';']) {
                start = end;
                continue;
            } else if let Some(name) = head.strip_prefix('[').and_then(|s| s.strip_suffix(']'))
                && !name.is_empty()
                && !name.contains(['[', ']'])
            {
                section = name;
                Kind::Section(name)
            } else if let Some((key, _)) = first.split_once('=')
                && !key.trim().is_empty()
                && !key.trim().contains(['[', ']'])
            {
                let first_end = end;
                let mut last = start;
                while end < text.len() && text[last..end].trim_end().ends_with('\\') {
                    loop {
                        last = end;
                        end = physical_end(text, end);
                        if end == text.len() || !comment(&text[last..end]) {
                            break;
                        }
                    }
                }
                let after_eq = start + key.len() + 1;
                let blanks = text[after_eq..end].len()
                    - text[after_eq..end].trim_start_matches([' ', '\t']).len();
                let value_start = after_eq + blanks;
                Kind::Entry(Entry {
                    section,
                    key: key.trim(),
                    value: if first_end == end {
                        let value = text[value_start..end].trim();
                        Cow::Borrowed(value.strip_suffix('\\').unwrap_or(value).trim_end())
                    } else {
                        Cow::Owned(join_continuations(&text[value_start..end]))
                    },
                    value_start,
                })
            } else {
                Kind::Invalid
            };
            lines.push(Line {
                span: start..end,
                kind,
            });
            start = end;
        }
        Self { text, lines }
    }

    pub fn has_section(&self, name: &str) -> bool {
        self.lines
            .iter()
            .any(|line| matches!(line.kind, Kind::Section(s) if s == name))
    }

    pub fn validate(&self, group: &str) -> Result<(), String> {
        if self.text.contains('\0') {
            return Err("文件含 NUL 字符".into());
        }
        for line in &self.lines {
            let problem = match &line.kind {
                Kind::Invalid => "需要 [段名] 或 键=值",
                Kind::Entry(entry) if entry.section.is_empty() => "配置项必须写在段内",
                Kind::Entry(entry) if entry.key.contains(char::is_whitespace) => {
                    "配置项名称不能包含空白"
                }
                _ => continue,
            };
            let number = self.text[..line.span.start]
                .bytes()
                .filter(|b| *b == b'\n')
                .count()
                + 1;
            return Err(format!("第 {number} 行：{problem}"));
        }
        if !self.has_section(group) {
            return Err(format!("缺少 [{group}] 段"));
        }
        let has = |key| {
            self.values(group, key)
                .next_back()
                .is_some_and(|v| !v.is_empty())
        };
        match group {
            "Container" if has("Image") && has("Rootfs") => {
                Err("Image 与 Rootfs 不能同时设置".into())
            }
            "Container" if !has("Image") && !has("Rootfs") => Err("请设置 Image 或 Rootfs".into()),
            "Image" if !has("Image") => Err("缺少 Image".into()),
            "Artifact" if !has("Artifact") => Err("缺少 Artifact".into()),
            "Kube" if !has("Yaml") => Err("缺少 Yaml".into()),
            "Build" if !has("ImageTag") => Err("缺少 ImageTag".into()),
            "Build"
                if !has("File")
                    && !has("SetWorkingDirectory")
                    && self
                        .values("Service", "WorkingDirectory")
                        .next_back()
                        .is_none_or(str::is_empty) =>
            {
                Err("缺少构建目录或 File".into())
            }
            _ => Ok(()),
        }
    }

    pub fn values<'s>(
        &'s self,
        section: &'s str,
        key: &'s str,
    ) -> impl DoubleEndedIterator<Item = &'s str> {
        self.entries(section, key).map(|(_, entry)| &*entry.value)
    }

    fn entries<'s>(
        &'s self,
        section: &'s str,
        key: &'s str,
    ) -> impl DoubleEndedIterator<Item = (&'s Line<'a>, &'s Entry<'a>)> {
        self.lines.iter().filter_map(move |line| match &line.kind {
            Kind::Entry(entry) if entry.section == section && entry.key == key => {
                Some((line, entry))
            }
            _ => None,
        })
    }

    /// `line` rewritten to carry `words` as its value, keeping its key formatting and terminator.
    fn rewritten(&self, line: &Line, entry: &Entry, words: &[&str]) -> String {
        format!(
            "{}{}{}",
            &self.text[line.span.start..entry.value_start],
            words.join(" "),
            terminator(&self.text[line.span.clone()])
        )
    }

    fn eol(&self) -> &'static str {
        if self.text.contains("\r\n") {
            "\r\n"
        } else {
            "\n"
        }
    }
}

/// Adds `target` to `directive` in `[Unit]`, leaving every other line untouched.
pub fn add_dependency(text: &str, directive: &str, target: &str) -> Result<String, EditError> {
    let file = UnitFile::parse(text);
    let mut existing = None;
    for (line, entry) in file.entries(UNIT, directive) {
        if entry.value.split_whitespace().any(|word| word == target) {
            return Err(EditError::AlreadyPresent);
        }
        existing = Some((line, entry));
    }

    let mut out = text.to_owned();
    let eol = file.eol();
    if let Some((line, entry)) = existing {
        let last = text[line.span.clone()]
            .lines()
            .next_back()
            .unwrap_or_default();
        if comment(last) || last.trim().is_empty() || last.trim_end().ends_with('\\') {
            out.insert_str(entry.value_start, &format!("{target} "));
            return Ok(out);
        }
        let at = text[..line.span.end]
            .trim_end()
            .len()
            .max(entry.value_start);
        let space = if entry.value.is_empty() { "" } else { " " };
        out.insert_str(at, &format!("{space}{target}"));
    } else if let Some(header) = file
        .lines
        .iter()
        .position(|line| matches!(line.kind, Kind::Section(UNIT)))
    {
        let anchor = file.lines[header + 1..]
            .iter()
            .take_while(|line| !matches!(line.kind, Kind::Section(_)))
            .filter(|line| matches!(line.kind, Kind::Entry(_)))
            .last()
            .unwrap_or(&file.lines[header]);
        let lead = if terminator(&text[anchor.span.clone()]).is_empty() {
            eol
        } else {
            ""
        };
        out.insert_str(anchor.span.end, &format!("{lead}{directive}={target}{eol}"));
    } else {
        let at = file
            .lines
            .iter()
            .find(|line| matches!(line.kind, Kind::Section(_)))
            .map_or(text.len(), |line| line.span.start);
        let lead = if at > 0 && !text[..at].ends_with('\n') {
            eol
        } else {
            ""
        };
        let gap = if at < text.len() { eol } else { "" };
        out.insert_str(
            at,
            &format!("{lead}[{UNIT}]{eol}{directive}={target}{eol}{gap}"),
        );
    }
    Ok(out)
}

/// Removes every occurrence of `target` from `directive` in `[Unit]`, leaving every other line untouched.
pub fn remove_dependency(text: &str, directive: &str, target: &str) -> Result<String, EditError> {
    let file = UnitFile::parse(text);
    let mut out = text.to_owned();
    let mut found = false;
    for (line, entry) in file.entries(UNIT, directive).rev() {
        if !entry.value.split_whitespace().any(|word| word == target) {
            continue;
        }
        found = true;
        let kept: Vec<&str> = entry
            .value
            .split_whitespace()
            .filter(|word| *word != target)
            .collect();
        let mut replacement: String = text[line.span.clone()]
            .split_inclusive('\n')
            .skip(1)
            .filter(|s| comment(s))
            .collect();
        if !kept.is_empty() {
            replacement.push_str(&file.rewritten(line, entry, &kept));
        }
        out.replace_range(line.span.clone(), &replacement);
    }
    if found {
        Ok(out)
    } else {
        Err(EditError::NotFound)
    }
}

fn physical_end(text: &str, from: usize) -> usize {
    text[from..]
        .find('\n')
        .map_or(text.len(), |newline| from + newline + 1)
}

fn terminator(line: &str) -> &'static str {
    if line.ends_with("\r\n") {
        "\r\n"
    } else if line.ends_with('\n') {
        "\n"
    } else {
        ""
    }
}

fn comment(line: &str) -> bool {
    line.trim_start().starts_with(['#', ';'])
}

fn join_continuations(raw: &str) -> String {
    let mut joined = String::with_capacity(raw.len());
    for (i, piece) in raw.lines().enumerate() {
        if i > 0 && comment(piece) {
            continue;
        }
        let piece = piece.trim_end();
        let value = piece.strip_suffix('\\').unwrap_or(piece).trim();
        if !value.is_empty() {
            if !joined.is_empty() {
                joined.push(' ');
            }
            joined.push_str(value);
        }
    }
    joined
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "\
# header comment
[Unit]
Description = demo
After=local-fs.target network-online.target
  Wants = network-online.target
; trailing comment

[Container]
Image=example.org/app:1
Network=a
Network=b:ip=10.0.0.2

[Install]
WantedBy=default.target
";

    fn values<'a>(file: &'a UnitFile, section: &'a str, key: &'a str) -> Vec<&'a str> {
        file.values(section, key).collect()
    }

    #[test]
    fn parses_sections_keys_and_comments() {
        let file = UnitFile::parse(SAMPLE);
        assert_eq!(values(&file, "Unit", "Description"), ["demo"]);
        assert_eq!(values(&file, "Unit", "Wants"), ["network-online.target"]);
        assert_eq!(
            values(&file, "Container", "Network"),
            ["a", "b:ip=10.0.0.2"]
        );
        assert!(values(&file, "Container", "After").is_empty());
        assert!(file.has_section("Install"));
        assert!(!file.has_section("Service"));
    }

    #[test]
    fn ignores_commented_sections_and_keys_outside_sections() {
        let file = UnitFile::parse("After=a.service\n# [Container]\n;After=b.service\n");
        assert!(!file.has_section("Container"));
        assert!(values(&file, "Unit", "After").is_empty());
    }

    #[test]
    fn joins_continuation_lines() {
        let file = UnitFile::parse(
            "[Unit]\nAfter=a.service \\\n  b.service\\\nc.service\nWants=d.service\n",
        );
        let after: Vec<&str> = file
            .values("Unit", "After")
            .flat_map(str::split_whitespace)
            .collect();
        assert_eq!(after, ["a.service", "b.service", "c.service"]);
        assert_eq!(values(&file, "Unit", "Wants"), ["d.service"]);
    }

    #[test]
    fn edits_only_touch_the_unit_section() {
        let text = "[Unit]\nAfter=a.service\n[Service]\nAfter=a.service b.service\n[Unit]\nWants=a.service\n";
        assert_eq!(
            remove_dependency(text, "After", "a.service").unwrap(),
            "[Unit]\n[Service]\nAfter=a.service b.service\n[Unit]\nWants=a.service\n"
        );
        assert_eq!(
            remove_dependency(text, "After", "b.service"),
            Err(EditError::NotFound)
        );
        assert_eq!(
            add_dependency(text, "Wants", "b.service").unwrap(),
            "[Unit]\nAfter=a.service\n[Service]\nAfter=a.service b.service\n[Unit]\nWants=a.service b.service\n"
        );
        assert_eq!(
            add_dependency(text, "Requires", "b.service").unwrap(),
            "[Unit]\nAfter=a.service\nRequires=b.service\n[Service]\nAfter=a.service b.service\n[Unit]\nWants=a.service\n"
        );
    }

    #[test]
    fn blank_line_ends_a_continuation() {
        let file = UnitFile::parse("[Unit]\nAfter=a.service \\\n\nWants=b.service\n");
        assert_eq!(values(&file, "Unit", "After"), ["a.service"]);
        assert_eq!(values(&file, "Unit", "Wants"), ["b.service"]);
    }

    #[test]
    fn add_appends_to_the_existing_line() {
        let out = add_dependency(SAMPLE, "Wants", "db.service").unwrap();
        assert_eq!(
            out,
            SAMPLE.replace(
                "  Wants = network-online.target\n",
                "  Wants = network-online.target db.service\n"
            )
        );
    }

    #[test]
    fn add_inserts_a_new_line_after_the_last_unit_entry() {
        let out = add_dependency(SAMPLE, "Requires", "db.service").unwrap();
        assert_eq!(
            out,
            SAMPLE.replace(
                "  Wants = network-online.target\n",
                "  Wants = network-online.target\nRequires=db.service\n"
            )
        );
    }

    #[test]
    fn add_rejects_duplicates() {
        assert_eq!(
            add_dependency(SAMPLE, "After", "local-fs.target"),
            Err(EditError::AlreadyPresent)
        );
    }

    #[test]
    fn add_creates_the_unit_section_ahead_of_the_first_header() {
        let out = add_dependency("# note\n[Container]\nImage=x\n", "After", "db.service").unwrap();
        assert_eq!(
            out,
            "# note\n[Unit]\nAfter=db.service\n\n[Container]\nImage=x\n"
        );
    }

    #[test]
    fn add_handles_a_missing_final_newline() {
        assert_eq!(
            add_dependency("[Unit]\nDescription=x", "After", "db.service").unwrap(),
            "[Unit]\nDescription=x\nAfter=db.service\n"
        );
        assert_eq!(
            add_dependency("[Unit]\nAfter=a.service", "After", "db.service").unwrap(),
            "[Unit]\nAfter=a.service db.service"
        );
        assert_eq!(
            add_dependency("[Unit]", "After", "db.service").unwrap(),
            "[Unit]\nAfter=db.service\n"
        );
    }

    #[test]
    fn add_keeps_crlf_line_endings() {
        let out = add_dependency("[Unit]\r\nAfter=a.service\r\n", "Wants", "b.service").unwrap();
        assert_eq!(out, "[Unit]\r\nAfter=a.service\r\nWants=b.service\r\n");
        let out = add_dependency(&out, "After", "b.service").unwrap();
        assert_eq!(
            out,
            "[Unit]\r\nAfter=a.service b.service\r\nWants=b.service\r\n"
        );
    }

    #[test]
    fn remove_drops_the_word_or_the_whole_line() {
        let out = remove_dependency(SAMPLE, "After", "local-fs.target").unwrap();
        assert_eq!(
            out,
            SAMPLE.replace(
                "After=local-fs.target network-online.target\n",
                "After=network-online.target\n"
            )
        );
        let out = remove_dependency(SAMPLE, "Wants", "network-online.target").unwrap();
        assert_eq!(out, SAMPLE.replace("  Wants = network-online.target\n", ""));
    }

    #[test]
    fn remove_clears_every_occurrence_and_collapses_continuations() {
        let text = "[Unit]\nAfter=a.service \\\n  b.service\nAfter=b.service\nAfter=c.service b.service\n[Container]\n";
        assert_eq!(
            remove_dependency(text, "After", "b.service").unwrap(),
            "[Unit]\nAfter=a.service\nAfter=c.service\n[Container]\n"
        );
    }

    #[test]
    fn remove_reports_missing_targets() {
        assert_eq!(
            remove_dependency(SAMPLE, "Requires", "db.service"),
            Err(EditError::NotFound)
        );
        assert_eq!(
            remove_dependency(SAMPLE, "Wants", "local-fs.target"),
            Err(EditError::NotFound)
        );
    }

    #[test]
    fn add_then_remove_restores_the_original() {
        let added = add_dependency(SAMPLE, "PartOf", "db.service").unwrap();
        assert_eq!(
            remove_dependency(&added, "PartOf", "db.service").unwrap(),
            SAMPLE
        );
    }

    #[test]
    fn dependency_edits_keep_comments_inside_continuations() {
        let text = "[Unit]\r\nAfter=one.service \\\r\n# note\r\n ; other\r\n  two.service\r\n";
        let added = add_dependency(text, "After", "three.service").unwrap();
        assert_eq!(
            added,
            text.replace("two.service", "two.service three.service")
        );
        let removed = remove_dependency(&added, "After", "two.service").unwrap();
        assert_eq!(
            removed,
            "[Unit]\r\n# note\r\n ; other\r\nAfter=one.service three.service\r\n"
        );
    }
}
