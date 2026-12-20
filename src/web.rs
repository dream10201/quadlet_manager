//! HTTP API and embedded web UI.

use std::hash::{DefaultHasher, Hash, Hasher};
use std::io;
use std::sync::{Arc, LazyLock};

use axum::extract::rejection::JsonRejection;
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router, middleware};
use serde::{Deserialize, Serialize};

use crate::quadlet::{Directive, Unit, version};
use crate::store::{MAX_SIZE, Store, UnitName};
use crate::unitfile::{self, EditError, UnitFile};

const ASSETS: [(&str, &str, &str); 12] = [
    (
        "index.html",
        "text/html; charset=utf-8",
        include_str!("../static/index.html"),
    ),
    (
        "style.css",
        "text/css; charset=utf-8",
        include_str!("../static/style.css"),
    ),
    (
        "app.js",
        "text/javascript; charset=utf-8",
        include_str!("../static/app.js"),
    ),
    (
        "editor.js",
        "text/javascript; charset=utf-8",
        include_str!("../static/editor.js"),
    ),
    (
        "quadlet.js",
        "text/javascript; charset=utf-8",
        include_str!("../static/quadlet.js"),
    ),
    (
        "reference.js",
        "text/javascript; charset=utf-8",
        include_str!("../static/reference.js"),
    ),
    (
        "analysis.js",
        "text/javascript; charset=utf-8",
        include_str!("../static/analysis.js"),
    ),
    (
        "systemd.js",
        "text/javascript; charset=utf-8",
        include_str!("../static/systemd.js"),
    ),
    (
        "catalog.js",
        "text/javascript; charset=utf-8",
        include_str!("../static/catalog.js"),
    ),
    (
        "library.js",
        "text/javascript; charset=utf-8",
        include_str!("../static/library.js"),
    ),
    (
        "layout.js",
        "text/javascript; charset=utf-8",
        include_str!("../static/layout.js"),
    ),
    (
        "favicon.svg",
        "image/svg+xml",
        include_str!("../static/favicon.svg"),
    ),
];

static ETAG: LazyLock<HeaderValue> = LazyLock::new(|| {
    let mut hasher = DefaultHasher::new();
    ASSETS.hash(&mut hasher);
    HeaderValue::from_str(&format!("\"{:016x}\"", hasher.finish())).expect("hex is a valid header")
});

pub fn router(store: Arc<Store>) -> Router {
    Router::new()
        .route("/", get(index))
        .route("/static/{name}", get(asset))
        .route("/api/graph", get(graph))
        .route(
            "/api/units/{unit}/file",
            get(read_file).put(write_file).post(create_file),
        )
        .route("/api/units/{unit}/deps", post(edit_dependency))
        .layer(DefaultBodyLimit::max(6 * MAX_SIZE + 1024))
        .layer(middleware::map_response(harden))
        .with_state(store)
}

#[derive(Deserialize)]
struct NewFile {
    content: String,
}

#[derive(Serialize, Deserialize)]
struct FileBody {
    content: String,
    /// Fingerprint of the content the client last saw; a save is refused when the file has moved on.
    version: String,
}

#[derive(Serialize)]
struct Saved {
    version: String,
}

#[derive(Deserialize)]
struct DependencyEdit {
    op: Op,
    directive: Directive,
    target: String,
    version: Option<String>,
    #[serde(default)]
    with_after: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Op {
    Add,
    Remove,
}

enum ApiError {
    NotFound,
    Conflict,
    Exists,
    TooLarge,
    Invalid(String),
    Internal(String),
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, error) = match self {
            Self::NotFound => (StatusCode::NOT_FOUND, "单元不存在".to_owned()),
            Self::Exists => (StatusCode::CONFLICT, "同名文件已存在".to_owned()),
            Self::TooLarge => (StatusCode::PAYLOAD_TOO_LARGE, "文件超过 1 MiB".to_owned()),
            Self::Conflict => (
                StatusCode::CONFLICT,
                "磁盘文件已变化，未覆盖。请保留草稿并重新打开文件核对".to_owned(),
            ),
            Self::Invalid(message) => (StatusCode::BAD_REQUEST, message),
            Self::Internal(message) => (StatusCode::INTERNAL_SERVER_ERROR, message),
        };
        (status, Json(ErrorBody { error })).into_response()
    }
}

#[derive(Serialize)]
struct ErrorBody {
    error: String,
}

impl From<io::Error> for ApiError {
    fn from(error: io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::NotFound => Self::NotFound,
            io::ErrorKind::AlreadyExists => Self::Exists,
            io::ErrorKind::ResourceBusy => Self::Conflict,
            io::ErrorKind::FileTooLarge => Self::TooLarge,
            io::ErrorKind::InvalidInput => Self::Invalid(error.to_string()),
            io::ErrorKind::InvalidData => Self::Invalid("文件不是有效的 UTF-8 文本".to_owned()),
            _ => Self::Internal(error.to_string()),
        }
    }
}

impl From<EditError> for ApiError {
    fn from(error: EditError) -> Self {
        Self::Invalid(match error {
            EditError::AlreadyPresent => "该依赖已存在".to_owned(),
            EditError::NotFound => "未找到该依赖".to_owned(),
        })
    }
}

impl From<JsonRejection> for ApiError {
    fn from(rejection: JsonRejection) -> Self {
        if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE {
            Self::TooLarge
        } else {
            Self::Invalid(rejection.body_text())
        }
    }
}

async fn index(headers: HeaderMap) -> Response {
    serve("index.html", &headers)
}

async fn asset(Path(name): Path<String>, headers: HeaderMap) -> Response {
    serve(&name, &headers)
}

fn serve(name: &str, request: &HeaderMap) -> Response {
    let Some((_, content_type, body)) = ASSETS.iter().find(|(asset, ..)| *asset == name) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let caching = [
        (header::ETAG, ETAG.clone()),
        (header::CACHE_CONTROL, HeaderValue::from_static("no-cache")),
    ];
    if request.get(header::IF_NONE_MATCH) == Some(&*ETAG) {
        (StatusCode::NOT_MODIFIED, caching).into_response()
    } else {
        (caching, [(header::CONTENT_TYPE, *content_type)], *body).into_response()
    }
}

async fn graph(State(store): State<Arc<Store>>, headers: HeaderMap) -> Result<Response, ApiError> {
    blocking(move || {
        let snapshot = store.scan().map_err(|error| {
            ApiError::Internal(format!("无法读取目录 {}：{error}", store.dir().display()))
        })?;
        let tag = [(header::ETAG, &snapshot.etag)];
        if headers
            .get(header::IF_NONE_MATCH)
            .is_some_and(|v| v == snapshot.etag.as_str())
        {
            Ok((StatusCode::NOT_MODIFIED, tag).into_response())
        } else {
            Ok((
                tag,
                [(header::CONTENT_TYPE, "application/json")],
                snapshot.body,
            )
                .into_response())
        }
    })
    .await
}

async fn read_file(
    State(store): State<Arc<Store>>,
    Path(unit): Path<String>,
) -> Result<Json<FileBody>, ApiError> {
    let name = UnitName::parse(&unit).ok_or(ApiError::NotFound)?;
    blocking(move || {
        let content = store.read(&name)?;
        Ok(Json(FileBody {
            version: version(&content),
            content,
        }))
    })
    .await
}

fn validate(name: &UnitName, content: &str) -> Result<(), ApiError> {
    if content.len() > MAX_SIZE {
        return Err(ApiError::TooLarge);
    }
    UnitFile::parse(content)
        .validate(name.group())
        .map_err(ApiError::Invalid)
}

async fn create_file(
    State(store): State<Arc<Store>>,
    Path(unit): Path<String>,
    body: Result<Json<NewFile>, JsonRejection>,
) -> Result<(StatusCode, Json<Saved>), ApiError> {
    let name =
        UnitName::parse(&unit).ok_or_else(|| ApiError::Invalid("文件名或扩展名无效".into()))?;
    let Json(body) = body?;
    blocking(move || {
        validate(&name, &body.content)?;
        store.create(&name, &body.content)?;
        Ok((
            StatusCode::CREATED,
            Json(Saved {
                version: version(&body.content),
            }),
        ))
    })
    .await
}

async fn write_file(
    State(store): State<Arc<Store>>,
    Path(unit): Path<String>,
    body: Result<Json<FileBody>, JsonRejection>,
) -> Result<Json<Saved>, ApiError> {
    let name = UnitName::parse(&unit).ok_or(ApiError::NotFound)?;
    let Json(body) = body?;
    blocking(move || {
        validate(&name, &body.content)?;
        let saved = store.update(&name, None, |current| {
            if version(current) == body.version {
                Ok(body.content)
            } else {
                Err(ApiError::Conflict)
            }
        })?;
        Ok(Json(Saved {
            version: version(&saved),
        }))
    })
    .await
}

async fn edit_dependency(
    State(store): State<Arc<Store>>,
    Path(unit): Path<String>,
    body: Result<Json<DependencyEdit>, JsonRejection>,
) -> Result<StatusCode, ApiError> {
    let name = UnitName::parse(&unit).ok_or(ApiError::NotFound)?;
    let Json(edit) = body?;
    if matches!(edit.op, Op::Add) && !is_unit_name(&edit.target) {
        return Err(ApiError::Invalid("目标单元名不合法".to_owned()));
    }
    if edit.with_after && !(matches!(edit.op, Op::Add) && edit.directive.pulls()) {
        return Err(ApiError::Invalid("仅拉起依赖可同时添加 After".into()));
    }
    let key = edit.directive.key();
    blocking(move || {
        let order = match edit.op {
            Op::Add if edit.with_after => Some((edit.target.as_str(), Directive::After)),
            Op::Add if edit.directive.orders() => Some((edit.target.as_str(), edit.directive)),
            _ => None,
        };
        store.update(&name, order, |current| {
            if edit.version.is_some_and(|v| v != version(current)) {
                return Err(ApiError::Conflict);
            }
            match edit.op {
                Op::Remove => Ok(unitfile::remove_dependency(current, key, &edit.target)?),
                Op::Add => {
                    let source = Unit::parse(unit, current);
                    if source.file == edit.target || source.service == edit.target {
                        return Err(ApiError::Invalid("不能依赖自身".into()));
                    }
                    let mut next = unitfile::add_dependency(current, key, &edit.target)?;
                    if edit.with_after
                        && !source.links.iter().any(|link| {
                            link.target == edit.target
                                && link.directives.contains(&Directive::After)
                        })
                    {
                        next = unitfile::add_dependency(&next, "After", &edit.target)?;
                    }
                    Ok(next)
                }
            }
        })?;
        Ok(StatusCode::NO_CONTENT)
    })
    .await
}

/// Runs filesystem work off the async executor.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, ApiError> + Send + 'static,
) -> Result<T, ApiError> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| ApiError::Internal(error.to_string()))?
}

async fn harden(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'self'; frame-ancestors 'none'"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers
        .entry(header::CACHE_CONTROL)
        .or_insert(HeaderValue::from_static("no-store"));
    response
}

/// Whether `target` can be written into a dependency list without changing the file's structure.
fn is_unit_name(target: &str) -> bool {
    !target.is_empty()
        && target.len() <= 255
        && target.split('\\').enumerate().all(|(i, part)| {
            let simple = |b: u8| b.is_ascii_alphanumeric() || b"@.:_-".contains(&b);
            part.bytes().all(simple)
                && (i == 0
                    || part.starts_with('x')
                        && part.len() >= 3
                        && part.as_bytes()[1..3].iter().all(u8::is_ascii_hexdigit))
        })
}

#[cfg(test)]
mod tests {
    use axum::body::{Body, to_bytes};
    use axum::http::{Method, Request};
    use serde_json::{Value, json};
    use tower::ServiceExt;

    use super::*;
    use crate::store::testing::TempDir;

    const APP: &str = "[Unit]\nDescription=App\nAfter=db.service\n\n[Container]\nImage=app\n";
    const DB: &str = "[Container]\nImage=db\n";

    struct Fixture {
        dir: TempDir,
        router: Router,
    }

    impl Fixture {
        fn new() -> Self {
            let dir = TempDir::new();
            dir.write("app.container", APP);
            dir.write("db.container", DB);
            let router = router(Arc::new(Store::new(dir.path().to_owned())));
            Self { dir, router }
        }

        async fn send(&self, request: Request<Body>) -> (StatusCode, HeaderMap, Vec<u8>) {
            let response = self.router.clone().oneshot(request).await.unwrap();
            let (parts, body) = response.into_parts();
            let body = to_bytes(body, usize::MAX).await.unwrap().to_vec();
            (parts.status, parts.headers, body)
        }

        async fn get(&self, uri: &str) -> (StatusCode, Value) {
            let request = Request::get(uri).body(Body::empty()).unwrap();
            let (status, _, body) = self.send(request).await;
            (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
        }

        async fn json(&self, method: Method, uri: &str, body: Value) -> (StatusCode, Value) {
            let request = Request::builder()
                .method(method)
                .uri(uri)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body.to_string()))
                .unwrap();
            let (status, _, body) = self.send(request).await;
            (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
        }

        fn file(&self, name: &str) -> String {
            std::fs::read_to_string(self.dir.path().join(name)).unwrap()
        }
    }

    #[tokio::test]
    async fn graph_describes_units_and_their_links() {
        let fixture = Fixture::new();
        fixture.dir.write("broken.container", [0xff]);
        let (status, graph) = fixture.get("/api/graph").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(graph["dir"], fixture.dir.path().display().to_string());
        assert_eq!(graph["units"][0]["file"], "app.container");
        assert_eq!(graph["units"][0]["description"], "App");
        assert_eq!(graph["units"][0]["batch"], 1);
        assert_eq!(graph["units"][0]["autostart"], "manual");
        assert_eq!(
            graph["units"][0]["links"],
            json!([{"target": "db.service", "unit": "db.container", "directives": ["After"], "ordered": true}])
        );
        assert_eq!(graph["units"][1]["service"], "db.service");
        assert_eq!(graph["cycle"], json!([]));
        assert_eq!(graph["skipped"][0]["file"], "broken.container");
    }

    #[tokio::test]
    async fn graph_reports_an_unreadable_directory() {
        let dir = TempDir::new();
        let router = router(Arc::new(Store::new(dir.path().join("missing"))));
        let request = Request::get("/api/graph").body(Body::empty()).unwrap();
        let response = router.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    }

    #[tokio::test]
    async fn file_round_trips_and_detects_concurrent_changes() {
        let fixture = Fixture::new();
        let uri = "/api/units/app.container/file";
        let (status, file) = fixture.get(uri).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(file["content"], APP);

        let edited = format!("{APP}Network=host\n");
        let (status, saved) = fixture
            .json(
                Method::PUT,
                uri,
                json!({"content": edited, "version": file["version"]}),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(fixture.file("app.container"), edited);
        assert_eq!(fixture.get(uri).await.1["version"], saved["version"]);

        let (status, error) = fixture
            .json(
                Method::PUT,
                uri,
                json!({"content": APP, "version": file["version"]}),
            )
            .await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert!(error["error"].is_string());
        assert_eq!(fixture.file("app.container"), edited);
    }

    #[tokio::test]
    async fn file_save_requires_a_container_section() {
        let fixture = Fixture::new();
        let uri = "/api/units/app.container/file";
        let version = fixture.get(uri).await.1["version"].clone();
        for content in ["", "[Unit]\nDescription=x\n", "# [Container]\n"] {
            let (status, _) = fixture
                .json(
                    Method::PUT,
                    uri,
                    json!({"content": content, "version": version}),
                )
                .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{content:?}");
        }
        assert_eq!(fixture.file("app.container"), APP);
    }

    #[tokio::test]
    async fn dependencies_are_added_and_removed_in_place() {
        let fixture = Fixture::new();
        let uri = "/api/units/app.container/deps";
        let edit = |op: &str, directive: &str, target: &str| {
            fixture.json(
                Method::POST,
                uri,
                json!({"op": op, "directive": directive, "target": target}),
            )
        };

        assert_eq!(
            edit("add", "Requires", "db.service").await.0,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            fixture.file("app.container"),
            APP.replace(
                "After=db.service\n",
                "After=db.service\nRequires=db.service\n"
            )
        );
        assert_eq!(
            edit("add", "Requires", "db.service").await.0,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            edit("remove", "Requires", "db.service").await.0,
            StatusCode::NO_CONTENT
        );
        assert_eq!(fixture.file("app.container"), APP);
        assert_eq!(
            edit("remove", "Requires", "db.service").await.0,
            StatusCode::BAD_REQUEST
        );
    }

    #[tokio::test]
    async fn dependency_edits_reject_malformed_input() {
        let fixture = Fixture::new();
        let uri = "/api/units/app.container/deps";
        for body in [
            json!({"op": "add", "directive": "After", "target": "a.service\nExecStart=/bin/sh"}),
            json!({"op": "add", "directive": "After", "target": "a.service b.service"}),
            json!({"op": "add", "directive": "After", "target": "a.service\\"}),
            json!({"op": "add", "directive": "After", "target": ""}),
            json!({"op": "add", "directive": "ExecStart", "target": "a.service"}),
            json!({"op": "restart", "directive": "After", "target": "a.service"}),
            json!({"op": "add", "directive": "After"}),
        ] {
            let (status, error) = fixture.json(Method::POST, uri, body.clone()).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
            assert!(error["error"].is_string(), "{body}");
        }
        assert_eq!(fixture.file("app.container"), APP);
    }

    #[tokio::test]
    async fn writes_require_a_json_content_type() {
        let fixture = Fixture::new();
        let request = Request::post("/api/units/app.container/deps")
            .header(header::CONTENT_TYPE, "text/plain")
            .body(Body::from(
                json!({"op": "add", "directive": "After", "target": "x.service"}).to_string(),
            ))
            .unwrap();
        let (status, _, _) = fixture.send(request).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(fixture.file("app.container"), APP);
    }

    #[tokio::test]
    async fn unknown_and_unsafe_unit_names_are_not_found() {
        let fixture = Fixture::new();
        std::fs::write(fixture.dir.path().join("secret.txt"), "secret").unwrap();
        for unit in [
            "missing.container",
            "secret.txt",
            "..%2Fapp.container",
            "%2E%2E%2F%2E%2E%2Fetc%2Fpasswd",
            "app.container%00",
        ] {
            let uri = format!("/api/units/{unit}/file");
            assert_eq!(fixture.get(&uri).await.0, StatusCode::NOT_FOUND, "{unit}");
            let (status, _) = fixture
                .json(Method::PUT, &uri, json!({"content": DB, "version": ""}))
                .await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{unit}");
        }
    }

    #[tokio::test]
    async fn assets_are_served_with_revalidation() {
        let fixture = Fixture::new();
        let request = Request::get("/").body(Body::empty()).unwrap();
        let (status, headers, body) = fixture.send(request).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(headers[header::CONTENT_TYPE], "text/html; charset=utf-8");
        assert_eq!(headers[header::CACHE_CONTROL], "no-cache");
        assert!(headers.contains_key(header::CONTENT_SECURITY_POLICY));
        assert!(String::from_utf8(body).unwrap().contains("static/app.js"));

        let request = Request::get("/static/app.js")
            .header(header::IF_NONE_MATCH, &headers[header::ETAG])
            .body(Body::empty())
            .unwrap();
        let (status, _, body) = fixture.send(request).await;
        assert_eq!(status, StatusCode::NOT_MODIFIED);
        assert!(body.is_empty());

        let request = Request::get("/static/missing.js")
            .body(Body::empty())
            .unwrap();
        assert_eq!(fixture.send(request).await.0, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn api_responses_are_not_cached() {
        let fixture = Fixture::new();
        let request = Request::get("/api/graph").body(Body::empty()).unwrap();
        let (_, headers, _) = fixture.send(request).await;
        assert_eq!(headers[header::CACHE_CONTROL], "no-store");
        assert_eq!(headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    }

    #[tokio::test]
    async fn graph_revalidates_and_tracks_external_changes() {
        let fixture = Fixture::new();
        let request = |tag: &str| {
            Request::get("/api/graph")
                .header(header::IF_NONE_MATCH, tag)
                .body(Body::empty())
                .unwrap()
        };
        let (_, headers, body) = fixture.send(request("")).await;
        let tag = headers[header::ETAG].to_str().unwrap();
        let graph: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            graph["units"][0]["version"],
            fixture.get("/api/units/app.container/file").await.1["version"]
        );
        let (status, _, body) = fixture.send(request(tag)).await;
        assert_eq!(status, StatusCode::NOT_MODIFIED);
        assert!(body.is_empty());

        let replacement = fixture.dir.write("tmp", DB.replace("=db", "=pg"));
        std::fs::rename(replacement, fixture.dir.path().join("db.container")).unwrap();
        let (status, headers, body) = fixture.send(request(tag)).await;
        assert_eq!(status, StatusCode::OK);
        assert_ne!(headers[header::ETAG], tag);
        let graph: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(graph["units"][1]["image"], "pg");
        fixture.dir.write("db.container", DB.replace("=db", "=sql"));
        assert_eq!(
            fixture.get("/api/graph").await.1["units"][1]["image"],
            "sql"
        );
        std::fs::remove_file(fixture.dir.path().join("db.container")).unwrap();
        let graph = fixture.get("/api/graph").await.1;
        assert_eq!(graph["units"].as_array().unwrap().len(), 1);
        assert!(graph["units"][0]["links"][0]["unit"].is_null());
        assert_eq!(graph["units"][0]["batch"], 0);
        fixture.dir.write("db.container", DB);
        assert_eq!(fixture.get("/api/graph").await.1["units"][0]["batch"], 1);
    }

    #[tokio::test]
    async fn create_checks_type_and_never_overwrites() {
        let fixture = Fixture::new();
        let uri = "/api/units/site.network/file";
        for text in [
            APP,
            "[Network]\nBroken",
            "[Network]\nDriver=x\0",
            "Driver=x\n[Network]",
        ] {
            assert_eq!(
                fixture
                    .json(Method::POST, uri, json!({"content":text}))
                    .await
                    .0,
                StatusCode::BAD_REQUEST
            );
        }
        let body = json!({"content":"[Network]\nDriver=bridge\n"});
        let (status, saved) = fixture.json(Method::POST, uri, body).await;
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(fixture.get(uri).await.1["version"], saved["version"]);
        assert_eq!(
            fixture
                .json(Method::POST, uri, json!({"content":"[Network]"}))
                .await
                .0,
            StatusCode::CONFLICT
        );
        assert_eq!(fixture.file("site.network"), "[Network]\nDriver=bridge\n");
        for invalid in [
            "site.conf",
            "..%2Fa.network",
            "hidden.service",
            ".local.network",
        ] {
            assert_eq!(
                fixture
                    .json(
                        Method::POST,
                        &format!("/api/units/{invalid}/file"),
                        json!({"content":"[Network]"})
                    )
                    .await
                    .0,
                StatusCode::BAD_REQUEST
            );
        }
    }

    #[tokio::test]
    async fn paired_edit_checks_versions_and_cycles_before_writing() {
        let fixture = Fixture::new();
        let uri = "/api/units/db.container/deps";
        let mut body = json!({"op":"add","directive":"Wants","target":"app.service","with_after":true,"version":"old"});
        assert_eq!(
            fixture.json(Method::POST, uri, body.clone()).await.0,
            StatusCode::CONFLICT
        );
        body["version"] = json!(version(DB));
        assert_eq!(
            fixture.json(Method::POST, uri, body.clone()).await.0,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(fixture.file("db.container"), DB);
        fixture.dir.write(
            "cache.container",
            "[Unit]\nAfter=app.service\n[Container]\nImage=cache\n",
        );
        body["target"] = json!("cache.container");
        assert_eq!(
            fixture.json(Method::POST, uri, body.clone()).await.0,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(fixture.file("db.container"), DB);
        body["target"] = json!("network-online.target");
        assert_eq!(
            fixture.json(Method::POST, uri, body.clone()).await.0,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            fixture.file("db.container"),
            format!("[Unit]\nWants=network-online.target\nAfter=network-online.target\n\n{DB}")
        );
        body["op"] = json!("remove");
        body["with_after"] = json!(false);
        assert_eq!(
            fixture.json(Method::POST, uri, body).await.0,
            StatusCode::CONFLICT
        );
    }

    #[tokio::test]
    async fn graph_exposes_conflict_inputs_without_environment_or_credentials() {
        let fixture = Fixture::new();
        fixture.dir.write("app.container", "[Unit]\nConflicts=db.service cache.service\n[Container]\nImage=demo\nEnvironment=PASSWORD=private-value\nPublishPort=444:443\nPublishPort=\nPublishPort=127.0.0.1:9090:90\n");
        fixture
            .dir
            .write("site.pod", "[Pod]\nPodName=site\nPublishPort=9090:80\n");
        fixture.dir.write(
            "source.image",
            "[Image]\nImage=example.org/source\nCreds=test:private-value\n",
        );
        let (status, graph) = fixture.get("/api/graph").await;
        assert_eq!(status, StatusCode::OK);
        let units = &graph["units"];
        assert_eq!(units[0]["ports"], json!(["127.0.0.1:9090:90"]));
        assert_eq!(
            units[0]["conflicts"],
            json!(["db.service", "cache.service"])
        );
        assert_eq!(units[2]["resource_name"], "site");
        assert_eq!(units[2]["ports"], json!(["9090:80"]));
        assert!(!graph.to_string().contains("private-value"));
    }
}
