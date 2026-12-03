//! The JSON Schema of the protocol.

use schemars::SchemaGenerator;
use schemars::generate::SchemaSettings;
use serde_json::{Value, json};

use crate::*;

/// The schema document: every protocol type under `$defs`, and `x-protocol-version`.
pub fn document() -> Value {
    let mut generator = SchemaGenerator::new(SchemaSettings::draft2020_12().for_deserialize());
    macro_rules! roots {
        ($($type:ty),+ $(,)?) => { $(let _ = generator.subschema_for::<$type>();)+ };
    }
    roots!(
        EventEnvelope,
        Event,
        Item,
        SessionInfo,
        SessionSnapshot,
        PendingAction,
        CreateParams,
        AnswerParams,
        Answer,
        SubscribeResult,
        Request,
        Response,
        ErrorObject,
        InitializeParams,
        InitializeResult,
        EngineStatusParams,
        EngineStatusResult,
        ListResult,
        SessionParams,
        SessionResult,
        SubscribeParams,
        SendParams,
        InterruptParams,
        InterruptResult,
        SetModelParams,
        SetPermissionModeParams,
        InputParams,
        ResizeParams,
        StopParams,
        RestartParams,
        HistoryParams,
        HistoryResult,
        ItemParams,
        ItemResult,
        ResyncNotice,
        ActionParams,
        ActionResult,
    );
    let defs = generator.take_definitions(true);
    json!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "$id": "https://morndo.com/schema/session.schema.json",
        "x-protocol-version": PROTOCOL_VERSION,
        "$defs": defs
    })
}
