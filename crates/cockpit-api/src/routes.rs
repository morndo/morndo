//! HTTP operations shared by the schema exporter and stand-in.
use serde_json::{Value, json};

/// Description of one cockpit HTTP operation.
pub struct Route {
    /// HTTP method.
    pub method: &'static str,
    /// Path relative to the cockpit API prefix.
    pub path: &'static str,
    /// Cockpit definition for the successful response, if it uses a cockpit wire type.
    pub response: Option<&'static str>,
    /// Error statuses the operation may return.
    pub errors: &'static [u16],
    /// Path, query, and header parameters.
    pub parameters: fn() -> Vec<Value>,
}

/// Common prefix for every cockpit operation.
pub const BASE: &str = "/api/cockpit";
const READ: &[u16] = &[400, 403, 404, 405, 500];
const OWNER_READ: &[u16] = &[400, 401, 403, 404, 405, 500];
const WRITE: &[u16] = &[400, 403, 404, 405, 409, 413, 415, 422, 429, 500, 503];
const TOKEN: &[u16] = &[400, 409, 429, 500, 503];
const LINK: &[u16] = &[400, 404, 409, 429, 500, 503];
const STEP: &[u16] = &[400, 401, 429, 500];
const SIGN_OUT: &[u16] = &[400, 401, 403, 500];
const IDENTITY: &[u16] = &[400, 429, 500];
const SHEET: &[u16] = &[400, 403, 409, 429, 500, 503];
const OVERVIEW_READ: &[u16] = &[400, 401, 403, 405, 429, 500];
const OVERVIEW_WRITE: &[u16] = &[400, 401, 403, 405, 409, 413, 415, 422, 429, 500, 503];
const AGENT_OVERVIEW: &str = "/api/agent/overview";

fn parameter(name: &str, location: &str, schema: Value) -> Value {
    json!({"name": name, "in": location, "required": location == "path", "schema": schema})
}

fn query(name: &str, schema: Value) -> Value {
    parameter(name, "query", schema)
}

fn reference(name: &str) -> Value {
    json!({"$ref": format!("#/components/schemas/{name}")})
}

fn id(kind: &str) -> Value {
    parameter("id", "path", reference(kind))
}

fn device_id() -> Value {
    query(
        "deviceId",
        json!({"type": "string", "minLength": 1, "maxLength": 200}),
    )
}

fn overview_cache_tag() -> Value {
    parameter("If-None-Match", "header", json!({"type": "string"}))
}

fn page() -> Vec<Value> {
    vec![
        query(
            "limit",
            json!({"type": "integer", "minimum": 1, "maximum": 100}),
        ),
        query("cursor", json!({"type": "string", "maxLength": 400})),
    ]
}

macro_rules! read {
    ($path:literal, $response:ident $(, $parameters:expr)*) => {
        Route { method: "get", path: $path, response: Some(stringify!($response)), errors: READ, parameters: || vec![$($parameters),*] }
    }
}

/// Public routes and their wire representations.
pub const ROUTES: &[Route] = &[
    read!("/workspace", WorkspaceView, device_id()),
    read!("/sidebar", SidebarView),
    read!("/accounts", AccountsView),
    read!("/api-keys", ApiKeyRules),
    read!("/usage", UsageView),
    read!("/brief", BriefView),
    Route {
        errors: OVERVIEW_READ,
        ..read!("/overview", OverviewView, overview_cache_tag())
    },
    Route {
        method: "put",
        path: "/overview",
        response: Some("OverviewVersion"),
        errors: OVERVIEW_WRITE,
        parameters: || vec![query("dry", json!({"type": "string", "const": "1"}))],
    },
    Route {
        method: "get",
        path: AGENT_OVERVIEW,
        response: Some("OverviewView"),
        errors: OVERVIEW_READ,
        parameters: || vec![overview_cache_tag()],
    },
    read!("/briefs", BriefArchive),
    read!(
        "/briefs/{slot}",
        WrittenBrief,
        parameter("slot", "path", json!({"type": "string"}))
    ),
    read!(
        "/comments",
        CommentsView,
        json!({
            "name": "kind", "in": "query", "required": true,
            "schema": { "enum": ["brief", "manager", "drafts", "pulls", "decisions", "topic", "lane", "decision"] }
        }),
        query(
            "id",
            json!({"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,199}$"})
        )
    ),
    Route {
        errors: OWNER_READ,
        ..read!("/pages", PagesView)
    },
    Route {
        errors: OWNER_READ,
        ..read!(
            "/pages/{slug}",
            PageView,
            parameter("slug", "path", reference("PageSlug"))
        )
    },
    read!("/comments/{id}", CommentView, id("CommentId")),
    read!(
        "/brief/artwork",
        Artwork,
        query("index", json!({"type": "integer", "minimum": 1}))
    ),
    read!(
        "/brief/artwork/{index}/{variant}",
        Artwork,
        parameter("index", "path", json!({"type": "integer", "minimum": 1})),
        parameter(
            "variant",
            "path",
            json!({"type": "string", "enum": ["image", "glass"]})
        )
    ),
    read!("/topics/{id}/status", TopicStatusView, id("TopicId")),
    read!("/decisions", DecisionQueueView),
    read!("/decisions/{id}", DecisionView, id("DecisionId")),
    read!(
        "/decisions/{id}/pictures/{picture}",
        DecisionView,
        id("DecisionId"),
        parameter("picture", "path", json!({"type": "string"}))
    ),
    read!("/topics/{id}", TopicView, id("TopicId")),
    read!("/topics/{id}/access", AccessView, id("TopicId")),
    Route {
        parameters: || {
            [
                vec![id("TopicId"), query("laneId", reference("LaneId"))],
                page(),
            ]
            .concat()
        },
        ..read!("/topics/{id}/history", HistoryPage)
    },
    read!("/lanes/{id}", LaneView, id("LaneId")),
    read!("/signins/{id}", SignInState, id("SignInId")),
    Route {
        method: "get",
        path: "/sessions",
        response: None,
        errors: READ,
        parameters: Vec::new,
    },
    read!("/manager", ManagerView),
    read!("/drafts", DraftsView),
    read!("/skills", SkillsView),
    read!("/settings", SettingsView, device_id()),
    read!("/pulls", PullsView),
    Route {
        parameters: || {
            [
                vec![parameter("threadId", "path", reference("ThreadId"))],
                page(),
            ]
            .concat()
        },
        ..read!("/threads/{threadId}", ThreadView)
    },
    Route {
        parameters: || {
            [
                vec![
                    query("q", json!({"type": "string", "maxLength": 4000})),
                    query("scope", reference("TopicId")),
                ],
                page(),
            ]
            .concat()
        },
        ..read!("/search", SearchView)
    },
    read!(
        "/route-preview",
        RoutePreview,
        query("text", json!({"type": "string", "maxLength": 4000})),
        query("topic", reference("TopicId"))
    ),
    read!("/models", ModelsView),
    read!("/recent", RecentView),
    read!("/records/{id}", MadeRecordView, id("RecordId")),
    read!("/reports/{id}", ReportView, id("ReportId")),
    read!("/checks/{id}", CheckView, id("CheckId")),
    read!("/members", MembersView),
    Route {
        method: "post",
        path: "/uploads",
        response: Some("Attachment"),
        errors: WRITE,
        parameters: Vec::new,
    },
    read!(
        "/uploads/{id}",
        Attachment,
        parameter("id", "path", json!({"type": "string"}))
    ),
    Route {
        method: "post",
        path: "/actions",
        response: Some("CommandResult"),
        errors: &[400, 403, 404, 405, 409, 413, 415, 422, 429, 500, 503],
        parameters: || {
            vec![parameter(
                "Idempotency-Key",
                "header",
                json!({"type": "string", "maxLength": 200}),
            )]
        },
    },
    read!(
        "/feed",
        FeedFrame,
        query(
            "after",
            json!({"type": "integer", "minimum": 0, "maximum": 9007199254740991_u64})
        )
    ),
    Route {
        method: "get",
        path: "/identity",
        response: Some("HubIdentityProof"),
        errors: IDENTITY,
        parameters: || {
            vec![json!({
                "name": "nonce", "in": "query", "required": true,
                "description": "16 to 64 random bytes, base64url without padding, fresh for each check.",
                "schema": {"type": "string", "pattern": "^[A-Za-z0-9_-]{22,86}$"}
            })]
        },
    },
    Route {
        method: "post",
        path: "/auth/sheet",
        response: Some("AppSheet"),
        errors: SHEET,
        parameters: Vec::new,
    },
    Route {
        method: "post",
        path: "/auth/token",
        response: Some("AppToken"),
        errors: TOKEN,
        parameters: Vec::new,
    },
    Route {
        method: "post",
        path: "/auth/link",
        response: Some("AppLink"),
        errors: LINK,
        parameters: Vec::new,
    },
    Route {
        method: "post",
        path: "/auth/link/{id}/collect",
        response: Some("AppLinkState"),
        errors: LINK,
        parameters: || vec![parameter("id", "path", json!({"type": "string"}))],
    },
    Route {
        method: "post",
        path: "/auth/link/{id}/cancel",
        response: Some("AppLinkState"),
        errors: LINK,
        parameters: || vec![parameter("id", "path", json!({"type": "string"}))],
    },
    Route {
        method: "post",
        path: "/auth/step-up",
        response: Some("AppStepUp"),
        errors: STEP,
        parameters: Vec::new,
    },
    Route {
        method: "post",
        path: "/auth/sign-out",
        response: Some("AppSignOut"),
        errors: SIGN_OUT,
        parameters: Vec::new,
    },
];

/// Produce OpenAPI operations from the route table.
pub fn openapi_paths() -> Value {
    let mut paths = json!({});
    for route in ROUTES {
        let mut parameters = (route.parameters)();
        if route.path != AGENT_OVERVIEW && route.method != "put" {
            parameters.push(query("as", reference("PersonId")));
        }
        let feed = route.path == "/feed";
        let relay = route.path == "/sessions";
        let mut responses = json!({});
        if feed {
            responses["101"] = json!({
                "description": "Upgraded to a WebSocket carrying sequenced cockpit events.",
                "headers": response_headers(false)
            });
        } else if relay {
            responses["101"] = json!({
                "description": "Upgraded to the WebSocket session relay.",
                "headers": response_headers(false)
            });
        } else if route.path == "/uploads/{id}" {
            responses["200"] = json!({
                "description": "Downloaded file",
                "content": {"application/octet-stream": {}},
                "headers": response_headers(false)
            });
        } else if route.path == "/decisions/{id}/pictures/{picture}" {
            responses["200"] = json!({
                "description": "Decision picture",
                "content": {"image/png": {}, "image/jpeg": {}},
                "headers": response_headers(false)
            });
        } else if route.path == "/brief/artwork/{index}/{variant}" {
            responses["200"] = json!({
                "description": "Brief artwork image",
                "content": {"image/webp": {}},
                "headers": response_headers(false)
            });
        } else {
            responses["200"] = json!({
                "description": "Successful cockpit response",
                "content": {"application/json": {"schema": reference(route.response.expect("cockpit response definition"))}},
                "headers": response_headers(false)
            });
        }
        for status in route.errors {
            responses[status.to_string()] = json!({
                "description": "Request failed",
                "content": {"application/problem+json": {"schema": reference("ApiError")}},
                "headers": response_headers(*status == 405)
            });
        }
        if route.response == Some("OverviewView") {
            responses["200"]["headers"]["ETag"] = json!({"schema": {"type": "string"}});
            responses["304"] = json!({
                "description": "This representation is current.",
                "headers": responses["200"]["headers"]
            });
        }
        let mut operation = json!({"parameters": parameters, "responses": responses});
        if feed {
            operation["x-websocket-message"] = reference("FeedFrame");
        } else if relay {
            operation["description"] = json!(
                "Each WebSocket text frame carries one JSON-RPC 2.0 session protocol message. The hub checks access on every call and event. The workspace owner and people with full topic access or access to the lane's stage may read the session, answer and otherwise work it. Status-only viewers cannot read session contents. Session lifecycle changes go through cockpit commands. JSON-RPC error -32050 (forbidden) means the person may not do this or may not know the session. Error -32051 means no session host is connected. -32052: the call needs a fresh passkey (`data.code` step_up_required). -32053: the hub is updating; send it again in a second (`data.code` unavailable). A write frame refused with -32053 was not forwarded; reads and events go on."
            );
        }
        if route.path == "/auth/link/{id}/cancel" {
            operation["description"] = json!(
                "The Mac ends its own link sign-in with the secret it holds: the answer is `cancelled` with no token. 404 when no link has that id and secret; 409 when the link sign-in has already ended."
            );
        }
        if route.path == "/identity" {
            operation["description"] = json!(
                "The hub proves its identity key for the caller's nonce, with no cookie, bearer or Origin, and answers the newest statement of the TLS keys that key signs. The Mac runs it before anything carries its token, a registration or a code, and before each feed or relay reconnect. Served while the hub is updating."
            );
        } else if route.path == "/auth/sheet" {
            operation["description"] = json!(
                "The Mac registers its sign-in without a token and without an Origin (403 with one: a page's script cannot register a challenge). The answer's page carries only the flow; its options, and the code the person's passkey approves there, are bound to this challenge, name and install id. 409 `limitReached` when no seat is free; it lives five minutes, and its first code spends it."
            );
        }
        if route.path == AGENT_OVERVIEW {
            operation["description"] =
                json!("Read the whole sheet using the Manager's agent bearer token.");
        } else if route.path == "/overview" && route.method == "put" {
            operation["description"] = json!(
                "Replace the sheet using an unscoped Manager agent bearer token. A stale expectedVersion returns 409. Invalid fields return 422 with JSON Pointers. An upload exceeds the limit at more than 256 KiB. With dry=1, validate without saving or publishing."
            );
            operation["requestBody"] = json!({
                "required": true,
                "content": {"application/json": {"schema": reference("OverviewPut")}}
            });
        } else if route.path == "/auth/sign-out" {
            // The bearer names the session to end; there is no body.
            operation["description"] = json!(
                "Ends the calling Mac's own device session (the bearer; a cookie is refused) as a revocation: the hub journals it, closes the session's sockets with 4401 and stops listing the Mac as an active device. A session that already ended answers the same."
            );
        } else if route.method == "post" {
            let schema = match route.path {
                "/uploads" => "UploadInput",
                "/auth/token" => "AppTokenRequest",
                "/auth/sheet" => "AppSheetRequest",
                "/auth/link" => "AppLinkRequest",
                "/auth/link/{id}/collect" | "/auth/link/{id}/cancel" => "AppLinkCollect",
                "/auth/step-up" => "AppStepUpRequest",
                _ => "Command",
            };
            operation["requestBody"] = json!({
                "required": true,
                "content": {"application/json": {"schema": reference(schema)}}
            });
        }
        let path = if route.path == AGENT_OVERVIEW {
            route.path.to_owned()
        } else {
            format!("{BASE}{}", route.path)
        };
        paths[&path][route.method] = operation;
        if route.path == "/decisions/{id}/pictures/{picture}" {
            paths[&path]["head"] = paths[&path]["get"].clone();
            for response in paths[&path]["head"]["responses"]
                .as_object_mut()
                .unwrap()
                .values_mut()
            {
                response.as_object_mut().unwrap().remove("content");
            }
        }
    }
    paths
}

fn response_headers(allow: bool) -> Value {
    let mut headers = json!({
        "cockpit-contract": {
            "required": true,
            "schema": {"type": "string", "pattern": "^1\\.[0-9]+\\.[0-9]+$"}
        },
        "Date": {
            "required": true,
            "description": "The hub's clock, as an HTTP date.",
            "schema": {"type": "string"}
        }
    });
    if allow {
        headers["Allow"] = json!({"required": true, "schema": {"type": "string"}});
    }
    headers
}
