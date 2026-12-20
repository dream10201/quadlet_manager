use std::collections::{HashMap, HashSet, VecDeque};
use std::hash::{DefaultHasher, Hash, Hasher};

use serde::{Deserialize, Serialize};

use crate::unitfile::UnitFile;

pub fn section(file: &str) -> Option<&'static str> {
    Some(match file.rsplit_once('.')?.1 {
        "container" => "Container",
        "network" => "Network",
        "volume" => "Volume",
        "pod" => "Pod",
        "kube" => "Kube",
        "image" => "Image",
        "build" => "Build",
        "artifact" => "Artifact",
        _ => return None,
    })
}

pub fn version(content: impl Hash) -> String {
    let mut hasher = DefaultHasher::new();
    content.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Directive {
    Requires,
    Wants,
    BindsTo,
    PartOf,
    After,
    Before,
}

impl Directive {
    const ALL: [Self; 6] = [
        Self::Requires,
        Self::Wants,
        Self::BindsTo,
        Self::PartOf,
        Self::After,
        Self::Before,
    ];

    pub const fn key(self) -> &'static str {
        match self {
            Self::Requires => "Requires",
            Self::Wants => "Wants",
            Self::BindsTo => "BindsTo",
            Self::PartOf => "PartOf",
            Self::After => "After",
            Self::Before => "Before",
        }
    }

    pub const fn pulls(self) -> bool {
        matches!(self, Self::Requires | Self::Wants | Self::BindsTo)
    }

    pub const fn orders(self) -> bool {
        matches!(self, Self::After | Self::Before)
    }
}

#[derive(Debug, Serialize)]
pub struct Unit {
    pub file: String,
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
    pub service: String,
    pub description: Option<String>,
    pub image: Option<String>,
    pub container_name: Option<String>,
    pub pod: Option<String>,
    pub networks: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub ports: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_name: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub conflicts: Vec<String>,
    /// Targets of `WantedBy=`, `RequiredBy=` and `UpheldBy=`.
    pub install: Vec<String>,
    pub links: Vec<Link>,
    /// Startup stage implied by `After=`/`Before=`; `None` behind an ordering cycle.
    pub batch: Option<usize>,
    pub autostart: Autostart,
}

/// Everything a unit declares about one dependency target.
#[derive(Debug, Serialize)]
pub struct Link {
    pub target: String,
    /// File of the unit in this directory that `target` names.
    pub unit: Option<String>,
    pub directives: Vec<Directive>,
    /// Whether either side orders the two with `After=`/`Before=`.
    pub ordered: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Autostart {
    /// Has an `[Install]` target.
    Enabled,
    /// Started by an autostarting unit that requires or wants it.
    Pulled,
    Manual,
}

impl Unit {
    pub fn parse(file: String, text: &str) -> Self {
        let parsed = UnitFile::parse(text);
        let group = section(&file).expect("validated Quadlet file name");
        let last = |section, key| {
            parsed
                .values(section, key)
                .next_back()
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
        };

        let (stem, extension) = file.rsplit_once('.').unwrap();
        let service = match last(group, "ServiceName") {
            Some(name) => format!("{name}.service"),
            None if matches!(group, "Container" | "Kube") => format!("{stem}.service"),
            None => match stem.strip_suffix('@') {
                Some(name) => format!("{name}-{extension}@.service"),
                None => format!("{stem}-{extension}.service"),
            },
        };

        let mut positions = HashMap::new();
        let mut links: Vec<Link> = Vec::new();
        for directive in Directive::ALL {
            let targets = parsed
                .values("Unit", directive.key())
                .flat_map(str::split_whitespace);
            for target in targets {
                let at = *positions.entry(target).or_insert_with(|| {
                    links.push(Link {
                        target: target.to_owned(),
                        unit: None,
                        directives: Vec::new(),
                        ordered: false,
                    });
                    links.len() - 1
                });
                if !links[at].directives.contains(&directive) {
                    links[at].directives.push(directive);
                }
            }
        }

        // An empty assignment resets a Quadlet list key.
        let mut networks: Vec<String> = Vec::new();
        for value in parsed.values(group, "Network") {
            let name = value.split(':').next().unwrap_or_default();
            if value.is_empty() {
                networks.clear();
            } else if !networks.iter().any(|network| network == name) {
                networks.push(name.to_owned());
            }
        }

        let mut ports = Vec::new();
        if matches!(group, "Container" | "Pod" | "Kube") {
            for port in parsed.values(group, "PublishPort") {
                if port.is_empty() {
                    ports.clear();
                } else {
                    ports.push(port.to_owned());
                }
            }
        }
        let resource_name = match group {
            "Pod" => last(group, "PodName"),
            "Network" => last(group, "NetworkName"),
            "Volume" => last(group, "VolumeName"),
            _ => None,
        };
        let conflicts = parsed
            .values("Unit", "Conflicts")
            .flat_map(str::split_whitespace)
            .map(str::to_owned)
            .collect();

        let mut install: Vec<String> = Vec::new();
        for key in ["WantedBy", "RequiredBy", "UpheldBy"] {
            for target in parsed
                .values("Install", key)
                .flat_map(str::split_whitespace)
            {
                if !install.iter().any(|known| known == target) {
                    install.push(target.to_owned());
                }
            }
        }

        Self {
            version: version(text),
            problem: parsed.validate(group).err(),
            description: last("Unit", "Description"),
            image: last(group, "Image"),
            container_name: last("Container", "ContainerName"),
            pod: last("Container", "Pod"),
            networks,
            ports,
            resource_name,
            conflicts,
            install,
            links,
            batch: None,
            autostart: Autostart::Manual,
            service,
            file,
        }
    }
}

pub fn analyze(units: &mut [&mut Unit]) -> Vec<String> {
    units.sort_unstable_by(|a, b| a.file.cmp(&b.file));
    let n = units.len();
    let mut index = HashMap::with_capacity(n * 2);
    for (i, unit) in units.iter().enumerate() {
        index.insert(unit.file.as_str(), Some(i));
        index
            .entry(unit.service.as_str())
            .and_modify(|v| *v = None)
            .or_insert(Some(i));
    }
    let mut successors = vec![Vec::new(); n];
    let mut predecessors = vec![Vec::new(); n];
    let mut ordered = HashSet::new();
    let mut pulled = vec![Vec::new(); n];
    let mut targets = Vec::new();
    for (i, unit) in units.iter().enumerate() {
        for link in &unit.links {
            let target = index
                .get(link.target.as_str())
                .copied()
                .flatten()
                .filter(|&j| j != i);
            targets.push(target);
            let Some(j) = target else { continue };
            for &d in &link.directives {
                if d.orders() {
                    let (from, to) = if d == Directive::After {
                        (j, i)
                    } else {
                        (i, j)
                    };
                    successors[from].push(to);
                    predecessors[to].push(from);
                    ordered.insert((i.min(j), i.max(j)));
                } else if d.pulls() {
                    pulled[i].push(j);
                }
            }
        }
    }
    let mut remaining: Vec<_> = predecessors.iter().map(Vec::len).collect();
    let mut ready: VecDeque<_> = (0..n).filter(|&i| remaining[i] == 0).collect();
    let mut levels = vec![0; n];
    while let Some(i) = ready.pop_front() {
        for &j in &successors[i] {
            levels[j] = levels[j].max(levels[i] + 1);
            remaining[j] -= 1;
            if remaining[j] == 0 {
                ready.push_back(j);
            }
        }
    }
    let cycle = find_cycle(&predecessors, &remaining)
        .into_iter()
        .map(|i| units[i].file.clone())
        .collect();
    let mut pending = Vec::new();
    let files: Vec<_> = units.iter().map(|u| u.file.clone()).collect();
    let mut targets = targets.into_iter();
    for (i, unit) in units.iter_mut().enumerate() {
        unit.batch = (remaining[i] == 0).then_some(levels[i]);
        unit.autostart = if unit.install.is_empty() {
            Autostart::Manual
        } else {
            pending.push(i);
            Autostart::Enabled
        };
        for link in &mut unit.links {
            let target = targets.next().unwrap();
            link.unit = target.map(|j| files[j].clone());
            link.ordered = link.directives.iter().any(|d| d.orders())
                || target.is_some_and(|j| ordered.contains(&(i.min(j), i.max(j))));
        }
    }
    while let Some(i) = pending.pop() {
        for &j in &pulled[i] {
            if units[j].autostart == Autostart::Manual {
                units[j].autostart = Autostart::Pulled;
                pending.push(j);
            }
        }
    }
    cycle
}

pub fn check_order<'a>(
    units: impl Iterator<Item = &'a Unit>,
    file: &str,
    target: &str,
    direction: Directive,
) -> Result<(), &'static str> {
    let mut resolved = None;
    let mut next: HashMap<&str, Vec<&str>> = HashMap::new();
    for unit in units {
        let source = unit.file.as_str();
        if (source == target || unit.service == target) && resolved.replace(source).is_some() {
            return Err("目标服务名对应多个文件");
        }
        for link in &unit.links {
            let Some(named) = link.unit.as_deref() else {
                continue;
            };
            for &d in &link.directives {
                if d == direction {
                    next.entry(source).or_default().push(named);
                } else if d.orders() {
                    next.entry(named).or_default().push(source);
                }
            }
        }
    }
    let Some(start) = resolved else { return Ok(()) };
    let mut pending = vec![start];
    let mut visited = HashSet::new();
    while let Some(at) = pending.pop() {
        if at == file {
            return Err("添加后将形成 After / Before 启动顺序环");
        }
        if visited.insert(at)
            && let Some(others) = next.get(at)
        {
            pending.extend(others);
        }
    }
    Ok(())
}

fn find_cycle(predecessors: &[Vec<usize>], remaining: &[usize]) -> Vec<usize> {
    let Some(mut at) = remaining.iter().position(|&n| n != 0) else {
        return Vec::new();
    };
    let mut path = Vec::new();
    let mut seen = vec![None; remaining.len()];
    loop {
        if let Some(start) = seen[at] {
            return path.split_off(start);
        }
        seen[at] = Some(path.len());
        path.push(at);
        at = *predecessors[at]
            .iter()
            .find(|&&p| remaining[p] != 0)
            .expect("unplaced predecessor");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Analysis {
        units: Vec<Unit>,
        cycle: Vec<String>,
    }

    fn analyze_units(sources: &[(&str, &str)]) -> Analysis {
        let mut units: Vec<_> = sources
            .iter()
            .map(|(file, text)| Unit::parse(file.to_string(), text))
            .collect();
        let cycle = analyze(&mut units.iter_mut().collect::<Vec<_>>());
        Analysis { units, cycle }
    }

    fn unit<'a>(analysis: &'a Analysis, file: &str) -> &'a Unit {
        analysis
            .units
            .iter()
            .find(|unit| unit.file == file)
            .unwrap()
    }

    fn link<'a>(analysis: &'a Analysis, file: &str, target: &str) -> &'a Link {
        unit(analysis, file)
            .links
            .iter()
            .find(|link| link.target == target)
            .unwrap()
    }

    #[test]
    fn directive_keys_match_their_json_names() {
        for directive in Directive::ALL {
            assert_eq!(
                serde_json::to_string(&directive).unwrap(),
                format!("\"{}\"", directive.key())
            );
        }
    }

    #[test]
    fn reads_unit_fields() {
        let analysis = analyze_units(&[(
            "app.container",
            "[Unit]\nDescription=old\nDescription=My App\n\
             [Container]\nImage=example.org/app:1\nContainerName=app\nPod=web.pod\n\
             Network=stale\nNetwork=\nNetwork=proxy:ip=10.0.0.2\nNetwork=host\nNetwork=proxy\n\
             [Install]\nWantedBy=multi-user.target default.target\nRequiredBy=x.target\n",
        )]);
        let app = unit(&analysis, "app.container");
        assert_eq!(app.service, "app.service");
        assert_eq!(app.description.as_deref(), Some("My App"));
        assert_eq!(app.image.as_deref(), Some("example.org/app:1"));
        assert_eq!(app.container_name.as_deref(), Some("app"));
        assert_eq!(app.pod.as_deref(), Some("web.pod"));
        assert_eq!(app.networks, ["proxy", "host"]);
        assert_eq!(
            app.install,
            ["multi-user.target", "default.target", "x.target"]
        );
        assert_eq!(app.autostart, Autostart::Enabled);
    }

    #[test]
    fn groups_directives_by_target_and_resolves_units() {
        let analysis = analyze_units(&[
            (
                "app.container",
                "[Unit]\nAfter=network-online.target db.service cache.container\n\
                 Requires=db.service\nWants=cache.container db.service\nAfter=app.service\n",
            ),
            ("db.container", "[Container]\nImage=db\n"),
            ("redis.container", "[Container]\nServiceName=cache\n"),
        ]);
        let targets: Vec<&str> = unit(&analysis, "app.container")
            .links
            .iter()
            .map(|link| link.target.as_str())
            .collect();
        assert_eq!(
            targets,
            [
                "db.service",
                "cache.container",
                "network-online.target",
                "app.service"
            ]
        );

        let db = link(&analysis, "app.container", "db.service");
        assert_eq!(db.unit.as_deref(), Some("db.container"));
        assert_eq!(
            db.directives,
            [Directive::Requires, Directive::Wants, Directive::After]
        );

        assert_eq!(unit(&analysis, "redis.container").service, "cache.service");
        assert_eq!(
            link(&analysis, "app.container", "cache.container").unit,
            None
        );
        assert_eq!(
            link(&analysis, "app.container", "network-online.target").unit,
            None
        );
        assert_eq!(link(&analysis, "app.container", "app.service").unit, None);
    }

    #[test]
    fn resolves_quadlet_file_names_and_service_overrides() {
        let analysis = analyze_units(&[
            (
                "app.container",
                "[Unit]\nAfter=db.container cache.service\n",
            ),
            ("db.container", ""),
            ("redis.container", "[Container]\nServiceName=cache\n"),
        ]);
        assert_eq!(
            link(&analysis, "app.container", "db.container")
                .unit
                .as_deref(),
            Some("db.container")
        );
        assert_eq!(
            link(&analysis, "app.container", "cache.service")
                .unit
                .as_deref(),
            Some("redis.container")
        );
        assert_eq!(unit(&analysis, "app.container").batch, Some(1));
    }

    #[test]
    fn layers_units_by_after_and_before() {
        let analysis = analyze_units(&[
            ("a.container", "[Unit]\nBefore=b.service\n"),
            ("b.container", "[Unit]\nAfter=network-online.target\n"),
            (
                "c.container",
                "[Unit]\nAfter=b.service a.service\nRequires=d.service\n",
            ),
            ("d.container", ""),
        ]);
        let batch = |file| unit(&analysis, file).batch;
        assert_eq!(batch("a.container"), Some(0));
        assert_eq!(batch("b.container"), Some(1));
        assert_eq!(batch("c.container"), Some(2));
        assert_eq!(batch("d.container"), Some(0));
        assert!(analysis.cycle.is_empty());
    }

    #[test]
    fn reports_an_ordering_cycle_and_keeps_placing_other_units() {
        let analysis = analyze_units(&[
            ("a.container", "[Unit]\nAfter=c.service\n"),
            ("b.container", "[Unit]\nAfter=a.service\n"),
            ("c.container", "[Unit]\nAfter=b.service\n"),
            ("d.container", "[Unit]\nAfter=a.service\n"),
            ("e.container", ""),
        ]);
        assert_eq!(
            analysis.cycle,
            ["a.container", "c.container", "b.container"]
        );
        for file in ["a.container", "b.container", "c.container", "d.container"] {
            assert_eq!(unit(&analysis, file).batch, None);
        }
        assert_eq!(unit(&analysis, "e.container").batch, Some(0));
    }

    #[test]
    fn ordered_reflects_constraints_declared_by_either_side() {
        let analysis = analyze_units(&[
            (
                "app.container",
                "[Unit]\nRequires=db.service cache.service ext.service\nWants=net.target\nAfter=net.target\n",
            ),
            ("db.container", "[Unit]\nBefore=app.service\n"),
            ("cache.container", ""),
        ]);
        assert!(link(&analysis, "app.container", "db.service").ordered);
        assert!(!link(&analysis, "app.container", "cache.service").ordered);
        assert!(!link(&analysis, "app.container", "ext.service").ordered);
        assert!(link(&analysis, "app.container", "net.target").ordered);
        assert!(link(&analysis, "db.container", "app.service").ordered);
    }

    #[test]
    fn autostart_follows_pulling_dependencies() {
        let analysis = analyze_units(&[
            (
                "app.container",
                "[Unit]\nRequires=db.service\nAfter=idle.service\n[Install]\nWantedBy=default.target\n",
            ),
            (
                "db.container",
                "[Unit]\nWants=cache.service\nPartOf=idle.service\n",
            ),
            ("cache.container", ""),
            ("idle.container", ""),
        ]);
        let autostart = |file| unit(&analysis, file).autostart;
        assert_eq!(autostart("app.container"), Autostart::Enabled);
        assert_eq!(autostart("db.container"), Autostart::Pulled);
        assert_eq!(autostart("cache.container"), Autostart::Pulled);
        assert_eq!(autostart("idle.container"), Autostart::Manual);
    }

    #[test]
    fn quadlet_types_have_distinct_services_and_required_fields() {
        for (file, body, service) in [
            (
                "test.container",
                "[Container]\nRootfs=/srv/os",
                "test.service",
            ),
            ("test.kube", "[Kube]\nYaml=kube.yaml", "test.service"),
            ("test.pod", "[Pod]", "test-pod.service"),
            ("test@.network", "[Network]", "test-network@.service"),
            ("test.volume", "[Volume]", "test-volume.service"),
            ("test.image", "[Image]\nImage=x", "test-image.service"),
            (
                "test.build",
                "[Build]\nImageTag=local\nFile=/srv/Containerfile",
                "test-build.service",
            ),
            (
                "test.artifact",
                "[Artifact]\nArtifact=example.org/a:1",
                "test-artifact.service",
            ),
            (
                "test.pod",
                "[Pod]\nServiceName=override",
                "override.service",
            ),
        ] {
            let unit = Unit::parse(file.into(), body);
            assert_eq!(unit.service, service);
            assert_eq!(unit.problem, None);
        }
        for (file, body) in [
            ("test.container", "[Container]\nImage=x\nImage="),
            ("test.container", "[Container]\nImage=x\nRootfs=y"),
            ("test.kube", "[Kube]"),
            ("test.volume", "[Network]"),
            ("test.build", "[Build]\nImageTag=x"),
        ] {
            assert!(Unit::parse(file.into(), body).problem.is_some());
        }
    }

    #[test]
    fn ambiguous_service_names_do_not_resolve_to_an_arbitrary_file() {
        let analysis = analyze_units(&[
            ("test.container", "[Container]\nImage=x"),
            ("test.kube", "[Kube]\nYaml=y"),
            ("db.container", "[Unit]\nAfter=test.service test.kube"),
        ]);
        assert_eq!(link(&analysis, "db.container", "test.service").unit, None);
        assert_eq!(
            link(&analysis, "db.container", "test.kube").unit.as_deref(),
            Some("test.kube")
        );
    }
}
