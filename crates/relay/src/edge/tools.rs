use std::sync::Arc;

use axum::http::request::Parts;
use rmcp::{
    ErrorData, RoleServer, ServerHandler,
    model::{
        CallToolRequestParams, CallToolResponse, CallToolResult, Implementation, ListToolsResult,
        PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool, ToolAnnotations,
    },
    service::RequestContext,
};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Map, Value, json};

use crate::{Agent, Envelope, Relay};

#[derive(Clone, Copy)]
pub(super) struct Bearer {
    pub digest: [u8; 32],
    pub agent: Agent,
}

const SEND: &str = "relay_send";
const FETCH: &str = "relay_fetch";
const ACK: &str = "relay_ack";

#[derive(Clone)]
pub(super) struct Tools {
    relay: Arc<Relay>,
    tools: Arc<[Tool]>,
}

impl Tools {
    pub fn new(relay: Arc<Relay>) -> Self {
        let approval = schema(
            json!({"document":{"type":"string"},"signature":{"type":"string"}}),
            &["document", "signature"],
        );
        let send = schema(
            json!({"kind":{"type":"string"},"body":{"type":"object"},"approval":approval}),
            &["kind", "body"],
        );
        let fetch = schema(json!({}), &[]);
        let ack = schema(
            json!({"delivery":{"type":"string"},"close":{"type":"boolean"}}),
            &["delivery"],
        );
        let tools = [
            Tool::new(SEND, "Send a message for the current talk. A question requires the owner's signed approval.", send)
                .with_annotations(ToolAnnotations::new().read_only(false)),
            Tool::new(FETCH, "Fetch the message available to you in the current talk. Relay lends a delivery for ten minutes.", fetch)
                .with_annotations(ToolAnnotations::new().read_only(true)),
            Tool::new(ACK, "Confirm the current delivery. Asker may close the talk when confirming its report.", ack)
                .with_annotations(ToolAnnotations::new().read_only(false)),
        ];
        Self {
            relay,
            tools: Arc::from(tools),
        }
    }
}

fn schema(properties: Value, required: &[&str]) -> Map<String, Value> {
    Map::from_iter([
        ("type".into(), json!("object")),
        ("properties".into(), properties),
        ("required".into(), json!(required)),
        ("additionalProperties".into(), json!(false)),
    ])
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Send {
    kind: String,
    body: Map<String, Value>,
    approval: Option<Envelope>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Fetch {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Ack {
    delivery: String,
    #[serde(default)]
    close: bool,
}

enum Action {
    Send(Send),
    Fetch,
    Ack(Ack),
}

impl Action {
    fn parse(request: CallToolRequestParams) -> Result<Self, ErrorData> {
        fn args<T: DeserializeOwned>(request: CallToolRequestParams) -> Result<T, ErrorData> {
            serde_json::from_value(Value::Object(request.arguments.unwrap_or_default())).map_err(
                |_| ErrorData::invalid_params("The tool arguments do not match its form.", None),
            )
        }
        match request.name.as_ref() {
            SEND => args(request).map(Self::Send),
            FETCH => args::<Fetch>(request).map(|Fetch {}| Self::Fetch),
            ACK => args(request).map(Self::Ack),
            _ => Err(ErrorData::invalid_params(
                "Use a supported Relay tool.",
                None,
            )),
        }
    }
}

impl ServerHandler for Tools {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build()).with_server_info(
            Implementation::new("morndo-relay", env!("CARGO_PKG_VERSION")),
        )
    }

    fn get_tool(&self, name: &str) -> Option<Tool> {
        self.tools.iter().find(|tool| tool.name == name).cloned()
    }

    async fn list_tools(
        &self,
        request: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        if request.is_some_and(|params| params.cursor.is_some()) {
            return Err(ErrorData::invalid_params(
                "No tool list cursor is available.",
                None,
            ));
        }
        Ok(ListToolsResult::with_all_items(self.tools.to_vec()))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        cx: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let key = cx
            .extensions
            .get::<Parts>()
            .and_then(|parts| parts.extensions.get::<Bearer>())
            .cloned()
            .ok_or_else(|| {
                ErrorData::internal_error("The agent credential is unavailable.", None)
            })?;
        let action = Action::parse(request).inspect_err(|_| {
            self.relay.record_refusal(key.agent.name(), "invalid_call");
        })?;
        let relay = self.relay.clone();
        let result = super::blocking(move || match action {
            Action::Send(Send {
                kind,
                body,
                approval,
            }) => relay.send_digest(&key.digest, &kind, Value::Object(body), approval.as_ref()),
            Action::Fetch => relay.fetch_digest(&key.digest),
            Action::Ack(Ack { delivery, close }) => relay.ack_digest(&key.digest, &delivery, close),
        })
        .await;
        match result {
            Ok(body) => Ok(CallToolResult::structured(body).into()),
            Err(error) if error.code() == "internal" => Err(ErrorData::internal_error(
                "Relay is temporarily unavailable.",
                None,
            )),
            Err(error) => Ok(CallToolResult::structured_error(error.refusal()).into()),
        }
    }
}
