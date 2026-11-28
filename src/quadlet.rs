//! Dependency model derived from Quadlet `.container` files.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::unitfile::UnitFile;

pub const SUFFIX: &str = ".container";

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

    const fn pulls(self) -> bool {
        matches!(self, Self::Requires | Self::Wants | Self::BindsTo)
    }

    const fn orders(self) -> bool {
        matches!(self, Self::After | Self::Before)
    }
}

#[derive(Debug, Serialize)]
pub struct Unit {
    pub file: String,
    pub service: String,
    pub description: Option<String>,
    pub image: Option<String>,
    pub container_name: Option<String>,
    pub pod: Option<String>,
    pub networks: Vec<String>,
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

#[derive(Debug)]
pub struct Analysis {
    pub units: Vec<Unit>,
    /// One `After=`/`Before=` cycle, each unit waiting for the next; empty when ordering is consistent.
    pub cycle: Vec<String>,
}

/// Analyses `(file name, content)` pairs as one set of units.
pub fn analyze(sources: impl IntoIterator<Item = (String, String)>) -> Analysis {
    let mut units: Vec<Unit> = sources
        .into_iter()
        .map(|(file, text)| Unit::parse(file, &text))
        .collect();
    units.sort_by(|a, b| a.file.cmp(&b.file));
    let files: Vec<String> = units.iter().map(|unit| unit.file.clone()).collect();

    let targets: Vec<Vec<Option<usize>>> = {
        let index: HashMap<&str, usize> = units
            .iter()
            .enumerate()
            .flat_map(|(i, unit)| [(unit.file.as_str(), i), (unit.service.as_str(), i)])
            .collect();
        units
            .iter()
            .enumerate()
            .map(|(i, unit)| {
                unit.links
                    .iter()
                    .map(|link| index.get(link.target.as_str()).copied().filter(|&j| j != i))
                    .collect()
            })
            .collect()
    };

    let mut predecessors = vec![Vec::new(); units.len()];
    let mut pulled = vec![Vec::new(); units.len()];
    for (i, unit) in units.iter().enumerate() {
        for (link, target) in unit.links.iter().zip(&targets[i]) {
            let Some(j) = *target else { continue };
            if link.directives.contains(&Directive::After) {
                predecessors[i].push(j);
            }
            if link.directives.contains(&Directive::Before) {
                predecessors[j].push(i);
            }
            if link.directives.iter().any(|directive| directive.pulls()) {
                pulled[i].push(j);
            }
        }
    }

    let batches = layer(&predecessors);
    let cycle = find_cycle(&predecessors, &batches);

    let mut autostart = vec![Autostart::Manual; units.len()];
    let mut pending: Vec<usize> = (0..units.len())
        .filter(|&i| !units[i].install.is_empty())
        .collect();
    for &i in &pending {
        autostart[i] = Autostart::Enabled;
    }
    while let Some(i) = pending.pop() {
        for &j in &pulled[i] {
            if autostart[j] == Autostart::Manual {
                autostart[j] = Autostart::Pulled;
                pending.push(j);
            }
        }
    }

    for (i, unit) in units.iter_mut().enumerate() {
        unit.batch = batches[i];
        unit.autostart = autostart[i];
        for (link, target) in unit.links.iter_mut().zip(&targets[i]) {
            link.unit = target.map(|j| files[j].clone());
            link.ordered = link.directives.iter().any(|directive| directive.orders())
                || target
                    .is_some_and(|j| predecessors[i].contains(&j) || predecessors[j].contains(&i));
        }
    }

    Analysis {
        units,
        cycle: cycle.into_iter().map(|i| files[i].clone()).collect(),
    }
}

impl Unit {
    fn parse(file: String, text: &str) -> Self {
        let parsed = UnitFile::parse(text);
        let last = |section, key| {
            parsed
                .values(section, key)
                .filter(|value| !value.is_empty())
                .last()
                .map(str::to_owned)
        };

        let stem = file.strip_suffix(SUFFIX).unwrap_or(&file);
        let service = last("Container", "ServiceName");
        let service = format!("{}.service", service.as_deref().unwrap_or(stem));

        let mut links: Vec<Link> = Vec::new();
        for directive in Directive::ALL {
            let targets = parsed
                .values("Unit", directive.key())
                .flat_map(str::split_whitespace);
            for target in targets {
                let at = links
                    .iter()
                    .position(|link| link.target == target)
                    .unwrap_or_else(|| {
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
        for value in parsed.values("Container", "Network") {
            let name = value.split(':').next().unwrap_or_default();
            if value.is_empty() {
                networks.clear();
            } else if !networks.iter().any(|network| network == name) {
                networks.push(name.to_owned());
            }
        }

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
            description: last("Unit", "Description"),
            image: last("Container", "Image"),
            container_name: last("Container", "ContainerName"),
            pod: last("Container", "Pod"),
            networks,
            install,
            links,
            batch: None,
            autostart: Autostart::Manual,
            service,
            file,
        }
    }
}

/// Layers units so each one comes after all of its predecessors; units behind a cycle stay unplaced.
fn layer(predecessors: &[Vec<usize>]) -> Vec<Option<usize>> {
    let mut batches = vec![None; predecessors.len()];
    for level in 0.. {
        let ready: Vec<usize> = (0..predecessors.len())
            .filter(|&i| batches[i].is_none())
            .filter(|&i| predecessors[i].iter().all(|&p| batches[p].is_some()))
            .collect();
        if ready.is_empty() {
            break;
        }
        for i in ready {
            batches[i] = Some(level);
        }
    }
    batches
}

fn find_cycle(predecessors: &[Vec<usize>], batches: &[Option<usize>]) -> Vec<usize> {
    let Some(mut at) = batches.iter().position(Option::is_none) else {
        return Vec::new();
    };
    let mut path = Vec::new();
    loop {
        if let Some(start) = path.iter().position(|&seen| seen == at) {
            return path.split_off(start);
        }
        path.push(at);
        // An unplaced unit always has an unplaced predecessor.
        let Some(&next) = predecessors[at].iter().find(|&&p| batches[p].is_none()) else {
            return Vec::new();
        };
        at = next;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn analyze_units(sources: &[(&str, &str)]) -> Analysis {
        analyze(
            sources
                .iter()
                .map(|(file, text)| (file.to_string(), text.to_string())),
        )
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
}
