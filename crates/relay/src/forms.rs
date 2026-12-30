use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use unicode_general_category::{GeneralCategory, get_general_category};

use crate::Error;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    Report,
    Question,
    Answer,
}

impl Kind {
    pub fn parse(value: &str) -> Result<Self, Error> {
        match value {
            "report" => Ok(Self::Report),
            "question" => Ok(Self::Question),
            "answer" => Ok(Self::Answer),
            _ => Err(Error::InvalidForm),
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Report {
    summary: String,
    posts: Vec<Post>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Post {
    url: String,
    words: String,
}

#[derive(Deserialize)]
#[serde(tag = "class", rename_all = "lowercase", deny_unknown_fields)]
enum QuestionForm {
    List { table: u8, item: u8, post: u8 },
    Free { post: u8, text: String },
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Answer {
    text: String,
}

pub(crate) struct Question {
    pub class: &'static str,
    pub table: u8,
    pub item: u8,
    pub post: u8,
    pub text: String,
}

pub(crate) struct Message {
    pub canonical: String,
    pub body: String,
    pub posts: usize,
    pub question: Option<Question>,
}

pub(crate) fn prepare(kind: Kind, body: Value) -> Result<Message, Error> {
    let simple = |canonical: String, posts| Message {
        body: canonical.clone(),
        canonical,
        posts,
        question: None,
    };
    match kind {
        Kind::Report => {
            let report: Report = form(body)?;
            if !words(&report.summary, 1000)
                || !(1..=10).contains(&report.posts.len())
                || report
                    .posts
                    .iter()
                    .any(|post| !url(&post.url) || !words(&post.words, 600))
            {
                return Err(Error::InvalidForm);
            }
            let canonical = serde_json::to_string(&report)?;
            if canonical.len() > 8000 {
                return Err(Error::InvalidForm);
            }
            Ok(simple(canonical, report.posts.len()))
        }
        Kind::Answer => {
            let answer: Answer = form(body)?;
            if !words(&answer.text, 8000) {
                return Err(Error::InvalidForm);
            }
            Ok(simple(serde_json::to_string(&answer)?, 0))
        }
        Kind::Question => {
            let question = match form(body)? {
                QuestionForm::List {
                    table: 1,
                    item,
                    post,
                } => Question {
                    class: "list",
                    table: 1,
                    item,
                    post,
                    text: list_text(item, post)?,
                },
                QuestionForm::Free { post, text } if post <= 10 && free_text(&text) => Question {
                    class: "free",
                    table: 0,
                    item: 0,
                    post,
                    text,
                },
                _ => return Err(Error::InvalidForm),
            };
            let canonical = if question.class == "list" {
                format!(
                    r#"{{"class":"list","table":1,"item":{},"post":{}}}"#,
                    question.item, question.post
                )
            } else {
                format!(
                    r#"{{"class":"free","post":{},"text":{}}}"#,
                    question.post,
                    serde_json::to_string(&question.text)?
                )
            };
            Ok(Message {
                canonical,
                body: serde_json::to_string(&if question.class == "list" {
                    json!({"class":"list","table":1,"item":question.item,"post":question.post,"text":question.text})
                } else {
                    json!({"class":"free","post":question.post,"text":question.text})
                })?,
                posts: 0,
                question: Some(question),
            })
        }
    }
}

fn form<T: DeserializeOwned>(body: Value) -> Result<T, Error> {
    serde_json::from_value(body).map_err(|_| Error::InvalidForm)
}

fn words(text: &str, max: usize) -> bool {
    (1..=max).contains(&text.len())
        && text
            .chars()
            .all(|c| !c.is_control() || matches!(c, '\t' | '\n'))
}

fn free_text(text: &str) -> bool {
    (1..=300).contains(&text.chars().count())
        && !text.contains("://")
        && !text.to_ascii_lowercase().contains("www.")
        && !text.chars().any(|c| {
            c.is_control()
                || matches!(
                    get_general_category(c),
                    GeneralCategory::Format
                        | GeneralCategory::LineSeparator
                        | GeneralCategory::ParagraphSeparator
                )
        })
}

fn url(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("https://") else {
        return false;
    };
    if value.len() > 500
        || value.contains(['#', '\\'])
        || value.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return false;
    }
    if let Some(status) = rest.strip_prefix("x.com/i/status/") {
        return (1..=25).contains(&status.len()) && status.bytes().all(|c| c.is_ascii_digit());
    }
    let host = rest.split(['/', '?']).next().unwrap_or_default();
    let host = host.strip_suffix('.').unwrap_or(host);
    let Some((_, top)) = host.rsplit_once('.') else {
        return false;
    };
    host.len() <= 253
        && (top.bytes().all(|c| c.is_ascii_alphabetic())
            || top.to_ascii_lowercase().starts_with("xn--"))
        && host.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
}

pub fn list_text(item: u8, post: u8) -> Result<String, Error> {
    const TABLE: [&str; 10] = [
        "how many people agree in the replies?",
        "which product do they name?",
        "did the maker answer in public?",
        "what did you see yourself, and what do you conclude?",
        "when was it posted?",
        "is it one person, or several with the same wish?",
        "what do they say they use today?",
        "is there a second public source?",
        "is it still there, and unchanged?",
        "what do they say they tried before?",
    ];
    if !(1..=10).contains(&post) {
        return Err(Error::InvalidForm);
    }
    let suffix = TABLE
        .get(usize::from(item).wrapping_sub(1))
        .ok_or(Error::InvalidForm)?;
    Ok(format!("Post {post}: {suffix}"))
}
