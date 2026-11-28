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
    Other,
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
        let mut lines = Vec::new();
        let mut section = "";
        let mut start = 0;
        while start < text.len() {
            let mut end = physical_end(text, start);
            let first = &text[start..end];
            let head = first.trim();
            let kind = if head.is_empty() || head.starts_with(['#', ';']) {
                Kind::Other
            } else if let Some(name) = head.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
                section = name;
                Kind::Section(name)
            } else if let Some((key, _)) = first.split_once('=')
                && !key.trim().is_empty()
            {
                let mut last = start;
                while end < text.len() && text[last..end].trim_end().ends_with('\\') {
                    last = end;
                    end = physical_end(text, end);
                }
                let after_eq = start + key.len() + 1;
                let blanks = text[after_eq..end].len()
                    - text[after_eq..end].trim_start_matches([' ', '\t']).len();
                let value_start = after_eq + blanks;
                Kind::Entry(Entry {
                    section,
                    key: key.trim(),
                    value: join_continuations(&text[value_start..end]),
                    value_start,
                })
            } else {
                Kind::Other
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

    /// Values assigned to `key` in `section`, in file order.
    pub fn values<'s>(&'s self, section: &'s str, key: &'s str) -> impl Iterator<Item = &'s str> {
        self.entries(section, key).map(|(_, entry)| &*entry.value)
    }

    fn entries<'s>(
        &'s self,
        section: &'s str,
        key: &'s str,
    ) -> impl Iterator<Item = (&'s Line<'a>, &'s Entry<'a>)> {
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
        let mut words: Vec<&str> = entry.value.split_whitespace().collect();
        words.push(target);
        out.replace_range(line.span.clone(), &file.rewritten(line, entry, &words));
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
    let entries: Vec<_> = file.entries(UNIT, directive).collect();
    for (line, entry) in entries.into_iter().rev() {
        let words: Vec<&str> = entry.value.split_whitespace().collect();
        if !words.contains(&target) {
            continue;
        }
        found = true;
        let kept: Vec<&str> = words.into_iter().filter(|word| *word != target).collect();
        let replacement = if kept.is_empty() {
            String::new()
        } else {
            file.rewritten(line, entry, &kept)
        };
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

fn join_continuations(raw: &str) -> Cow<'_, str> {
    let mut pieces = raw.split_inclusive('\n').map(|piece| {
        let piece = piece.trim_end();
        piece.strip_suffix('\\').unwrap_or(piece)
    });
    let first = pieces.next().unwrap_or_default();
    match pieces.next() {
        None => Cow::Borrowed(first.trim()),
        Some(second) => {
            let mut joined = format!("{first} {second}");
            for piece in pieces {
                joined.push(' ');
                joined.push_str(piece);
            }
            Cow::Owned(joined.trim().to_owned())
        }
    }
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
}
