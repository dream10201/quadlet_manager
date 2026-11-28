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

use crate::quadlet::{self, Directive, Unit};
use crate::store::{Skipped, Store, UnitName};
use crate::unitfile::{self, EditError, UnitFile};

const ASSETS: [(&str, &str, &str); 5] = [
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
        .route("/api/units/{unit}/file", get(read_file).put(write_file))
        .route("/api/units/{unit}/deps", post(edit_dependency))
        .layer(DefaultBodyLimit::max(1 << 20))
        .layer(middleware::map_response(harden))
        .with_state(store)
}

#[derive(Serialize)]
struct Graph {
    dir: String,
    units: Vec<Unit>,
    cycle: Vec<String>,
    skipped: Vec<Skipped>,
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
    Invalid(String),
    Internal(String),
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, error) = match self {
            Self::NotFound => (StatusCode::NOT_FOUND, "单元不存在".to_owned()),
            Self::Conflict => (
                StatusCode::CONFLICT,
                "文件已在磁盘上被修改，请重新加载后再保存".to_owned(),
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
        Self::Invalid(rejection.body_text())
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

async fn graph(State(store): State<Arc<Store>>) -> Result<Json<Graph>, ApiError> {
    blocking(move || {
        let dir = store.dir().display().to_string();
        let scan = store
            .scan()
            .map_err(|error| ApiError::Internal(format!("无法读取目录 {dir}：{error}")))?;
        let analysis = quadlet::analyze(scan.sources);
        Ok(Json(Graph {
            dir,
            units: analysis.units,
            cycle: analysis.cycle,
            skipped: scan.skipped,
        }))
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

async fn write_file(
    State(store): State<Arc<Store>>,
    Path(unit): Path<String>,
    body: Result<Json<FileBody>, JsonRejection>,
) -> Result<Json<Saved>, ApiError> {
    let name = UnitName::parse(&unit).ok_or(ApiError::NotFound)?;
    let Json(body) = body?;
    if !UnitFile::parse(&body.content).has_section("Container") {
        return Err(ApiError::Invalid("缺少 [Container] 段，未保存".to_owned()));
    }
    blocking(move || {
        let saved = store.update(&name, |current| {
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
    let key = edit.directive.key();
    blocking(move || {
        store.update(&name, |current| {
            let edited = match edit.op {
                Op::Add => unitfile::add_dependency(current, key, &edit.target),
                Op::Remove => unitfile::remove_dependency(current, key, &edit.target),
            };
            edited.map_err(ApiError::from)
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

fn version(content: &str) -> String {
    let mut hasher = DefaultHasher::new();
    content.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

/// Whether `target` can be written into a dependency list without changing the file's structure.
fn is_unit_name(target: &str) -> bool {
    !target.is_empty()
        && target
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"@._-".contains(&byte))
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
}
