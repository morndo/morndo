//! From a person's answer to the frame Claude Code expects.

use serde_json::{Value, json};
use session_api::{ActionKind, Answer, AnswerValue, PendingAction, Resolution};

use crate::projection::ITEM_TEXT_LIMIT;

/// An answer turned into the line to write to Claude Code and how the action then counts as resolved.
#[derive(Debug, Clone, PartialEq)]
pub struct Mapped {
    /// The `control_response` line, newline included.
    pub line: String,
    /// The resolution to report.
    pub resolution: Resolution,
}

/// Why an answer was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AnswerError {
    /// The answer is of a kind the action does not take, or asks for something the action forbids.
    DoesNotFit(String),
    /// The answer is of the right kind but incomplete or malformed.
    Invalid(String),
    /// An allow or plan approval of a request that is cut in some view, without the fingerprint of the whole
    /// request: nobody may approve what they were not shown.
    NotShown(String),
}

fn response(action: &PendingAction, body: Value) -> String {
    let frame = json!({"type": "control_response", "response": {"subtype": "success", "request_id": action.action_id, "response": body}});
    format!("{frame}\n")
}

/// Maps `answer` to `action`'s reply.
///
/// permission takes allow and deny; question takes answers (every question answered) and deny; plan takes
/// approvePlan and rejectPlan.
pub fn map_answer(action: &PendingAction, answer: &Answer) -> Result<Mapped, AnswerError> {
    let mapped = map_kind(action, answer)?;
    if let Answer::Allow { input_sha256, .. } | Answer::ApprovePlan { input_sha256 } = answer {
        if is_cut_somewhere(action) && input_sha256.as_deref() != Some(action.input_sha256.as_str())
        {
            return Err(AnswerError::NotShown(
                "this request is too big for a client's view: fetch the whole request (session.action) and show it before approving, then send its inputSha256".into(),
            ));
        }
    }
    Ok(mapped)
}

/// Whether a client's view of this action is cut: its input or plan is over [`ITEM_TEXT_LIMIT`].
pub fn is_cut_somewhere(action: &PendingAction) -> bool {
    action.input.to_string().len() > ITEM_TEXT_LIMIT
        || action
            .plan
            .as_ref()
            .is_some_and(|p| p.len() > ITEM_TEXT_LIMIT)
}

fn map_kind(action: &PendingAction, answer: &Answer) -> Result<Mapped, AnswerError> {
    let misfit = |what: &str| {
        AnswerError::DoesNotFit(format!(
            "a {} action does not take {what}",
            kind_name(action.kind)
        ))
    };
    match (action.kind, answer) {
        (
            ActionKind::Permission,
            Answer::Allow {
                updated_input,
                remember,
                ..
            },
        ) => {
            let mut body = json!({"behavior": "allow", "updatedInput": updated_input.clone().unwrap_or_else(|| action.input.clone())});
            if remember == &Some(true) {
                if action.suppress_always_allow == Some(true) {
                    return Err(AnswerError::DoesNotFit(
                        "remembering is not offered for this action".into(),
                    ));
                }
                if let Some(suggestions) = action.suggestions.as_ref().filter(|s| !s.is_empty()) {
                    body["updatedPermissions"] = Value::Array(suggestions.clone());
                }
            }
            Ok(Mapped {
                line: response(action, body),
                resolution: Resolution::Allowed,
            })
        }
        (ActionKind::Permission | ActionKind::Question, Answer::Deny { message }) => Ok(Mapped {
            line: response(action, json!({"behavior": "deny", "message": message})),
            resolution: Resolution::Denied,
        }),
        (ActionKind::Question, Answer::Answers { answers }) => {
            let questions = action.questions.as_deref().unwrap_or(&[]);
            for question in questions {
                let Some(value) = answers.get(&question.question) else {
                    return Err(AnswerError::Invalid(format!(
                        "no answer to \"{}\"",
                        question.question
                    )));
                };
                match value {
                    AnswerValue::One(text) if text.trim().is_empty() => {
                        return Err(AnswerError::Invalid(format!(
                            "the answer to \"{}\" is empty",
                            question.question
                        )));
                    }
                    AnswerValue::Many(list)
                        if list.is_empty() || list.iter().any(|t| t.trim().is_empty()) =>
                    {
                        return Err(AnswerError::Invalid(format!(
                            "the answer to \"{}\" is empty",
                            question.question
                        )));
                    }
                    AnswerValue::Many(list) if list.len() > 1 && !question.multi_select => {
                        return Err(AnswerError::Invalid(format!(
                            "\"{}\" takes one answer",
                            question.question
                        )));
                    }
                    _ => {}
                }
            }
            if let Some(extra) = answers
                .keys()
                .find(|key| !questions.iter().any(|q| &q.question == *key))
            {
                return Err(AnswerError::Invalid(format!(
                    "\"{extra}\" is not one of the questions"
                )));
            }
            let mut input = action.input.clone();
            input["answers"] =
                serde_json::to_value(answers).map_err(|e| AnswerError::Invalid(e.to_string()))?;
            Ok(Mapped {
                line: response(action, json!({"behavior": "allow", "updatedInput": input})),
                resolution: Resolution::Answered,
            })
        }
        (ActionKind::Plan, Answer::ApprovePlan { .. }) => Ok(Mapped {
            line: response(
                action,
                json!({"behavior": "allow", "updatedInput": action.input}),
            ),
            resolution: Resolution::Approved,
        }),
        (ActionKind::Plan, Answer::RejectPlan { feedback }) => Ok(Mapped {
            line: response(action, json!({"behavior": "deny", "message": feedback})),
            resolution: Resolution::Rejected,
        }),
        (_, Answer::Allow { .. }) => Err(misfit("allow")),
        (_, Answer::Deny { .. }) => Err(misfit("deny")),
        (_, Answer::Answers { .. }) => Err(misfit("answers")),
        (_, Answer::ApprovePlan { .. }) => Err(misfit("a plan approval")),
        (_, Answer::RejectPlan { .. }) => Err(misfit("a plan rejection")),
    }
}

fn kind_name(kind: ActionKind) -> &'static str {
    match kind {
        ActionKind::Permission => "permission",
        ActionKind::Question => "question",
        ActionKind::Plan => "plan",
    }
}
