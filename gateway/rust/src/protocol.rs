use crate::{json, routing, sql};
use serde::{Deserialize, Deserializer};
use serde_json::json;
use std::error::Error as _;
use worker::js_sys::{JSON, Object, Reflect};
use worker::wasm_bindgen_futures::JsFuture;
use worker::{Context, Env, Error, Method, Request, Response, Result};

const VERSION_HEADER: &str = "x-d1works-version";
const VERSION: &str = "1";
const VERSION_ERROR: &str = "Expected x-d1works-version: 1";

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Operation {
    Batch,
    All,
    Run,
    Raw,
    First,
    Exec,
}

// An explicit null or empty scope must never fall back to the global binding.
pub(crate) fn scope_string<'de, D: Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<String>, D::Error> {
    let value = String::deserialize(d)?;
    if value.trim().is_empty() {
        return Err(serde::de::Error::custom("Empty scope"));
    }
    Ok(Some(value))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Query {
    #[serde(default, deserialize_with = "scope_string")]
    tenant: Option<String>,
    #[serde(default, deserialize_with = "scope_string")]
    scope_id: Option<String>,
    #[serde(default, deserialize_with = "scope_string")]
    session: Option<String>,
    method: Operation,
    statements: Vec<sql::Statement>,
    column: Option<String>,
    column_names: Option<bool>,
}

// Only the service binding supplies a role. Query rejects extra request fields.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Binding {
    role: String,
}

impl Query {
    async fn run(mut self, env: &Env, ctx: &Context) -> Result<Response> {
        use Operation::*;
        let scope = env
            .var("D1WORKS_SCOPE")
            .map_err(|_| "Gateway scope mismatch")?
            .to_string();
        if self.statements.is_empty() || (self.method != Batch && self.statements.len() != 1) {
            return Err(Error::from("Expected one statement or a nonempty batch"));
        }
        if self
            .statements
            .iter()
            .any(|s| s.sql.len() > 100_000 || s.params.len() > 100)
        {
            return Err(Error::from("D1 statement limit exceeded"));
        }
        if (self.column.is_some() && self.method != First)
            || (self.column_names.is_some() && self.method != Raw)
        {
            return Err(Error::from("Invalid options for this method"));
        }
        if self.method == Exec
            && (self.tenant.is_some()
                || self.session.is_some()
                || !self.statements[0].params.is_empty())
        {
            return Err(Error::from(
                "exec requires unbound global SQL without a session",
            ));
        }
        let roles = env.var("D1WORKS_ROLES").ok();
        if roles.is_some() && (scope != "roles" || env.var("D1WORKS_READ_TABLES").is_ok()) {
            return Err(routing::INVALID_ROLES.into());
        }
        if self.scope_id.is_some() && scope != "roles" {
            return Err("Gateway scope mismatch".into());
        }
        let binding = match (scope.as_str(), self.tenant.as_deref()) {
            ("tenant", Some(tenant)) => routing::scope(env, tenant, &mut self.statements).await?,
            ("read-only", None) => {
                if self.method == Exec {
                    return Err(routing::DENIED.into());
                }
                let config = env
                    .var("D1WORKS_READ_TABLES")
                    .map_err(|_| routing::INVALID_READ)?;
                routing::check_reads(&config.to_string(), &mut self.statements)?;
                "DB".into()
            }
            ("roles", None) => {
                if self.method == Exec {
                    return Err(routing::DENIED.into());
                }
                let config = roles.ok_or(routing::INVALID_ROLES)?;
                let binding = ctx.props::<Binding>().map_err(|_| routing::DENIED)?;
                routing::check_role(
                    &config.to_string(),
                    &binding.role,
                    self.scope_id.as_deref(),
                    &mut self.statements,
                )?;
                "DB".into()
            }
            ("global", None) if env.var("D1WORKS_READ_TABLES").is_err() => "DB".into(),
            _ => return Err("Gateway scope mismatch".into()),
        };
        // A bookmark belongs to one physical database even if the logical tenant moves.
        let session = match (self.tenant.as_ref(), self.session.as_deref()) {
            (Some(_), Some(token)) if !matches!(token, "first-primary" | "first-unconstrained") => {
                Some(
                    token
                        .strip_prefix(&format!("{binding}:"))
                        .filter(|s| !s.is_empty())
                        .ok_or("Session bookmark belongs to a different shard")?,
                )
            }
            (_, token) => token,
        };
        let db = sql::Connection::new(env.d1(&binding)?, session)?;
        let result = match self.method {
            Batch => db.batch(&self.statements).await?,
            Exec => db.exec(&self.statements[0].sql).await?,
            method => {
                let query = db.prepare(&self.statements[0])?;
                let promise = match method {
                    All => query.all()?,
                    Run => query.run()?,
                    First => query.first(self.column.as_deref())?,
                    Raw => query
                        .raw_with_options(&sql::raw_options(self.column_names.unwrap_or(false)))?,
                    Batch | Exec => unreachable!(),
                };
                JsFuture::from(promise).await?
            }
        };
        let body = Object::new();
        Reflect::set(&body, &"result".into(), &result)?;
        if let Some(bookmark) = db.bookmark()? {
            let bookmark = if self.tenant.is_some() {
                format!("{binding}:{bookmark}")
            } else {
                bookmark
            };
            Reflect::set(&body, &"bookmark".into(), &bookmark.into())?;
        }
        json(JSON::stringify(&body)?.into())
    }
}

// Only classify the gateway's own validation failures. Native D1 errors keep their messages.
fn code(err: &Error) -> &'static str {
    let Error::RustError(message) = err else {
        return "D1_ERROR";
    };
    match message.as_str() {
        VERSION_ERROR => "VERSION_MISMATCH",
        routing::DENIED => "PERMISSION_DENIED",
        routing::INVALID_READ | routing::INVALID_ROLES => "INVALID_CONFIG",
        "Gateway scope mismatch" | "Session bookmark belongs to a different shard" => {
            "SCOPE_MISMATCH"
        }
        "Unknown or inactive tenant" => "UNKNOWN_TENANT",
        "Invalid tenant schema" | "Tenant schema mismatch" => "SCHEMA_MISMATCH",
        "D1 statement limit exceeded"
        | "Scope requires one free D1 parameter"
        | "Scoped SQL exceeds the D1 statement limit" => "LIMIT_EXCEEDED",
        "Missing tenant routes"
        | "Invalid tenant routes"
        | "Invalid shard"
        | "Expected either a route map or a registry version" => "INVALID_CONFIG",
        "Invalid D1 request"
        | "Invalid scope ID"
        | "Invalid tenant"
        | "Expected one statement or a nonempty batch"
        | "Invalid options for this method"
        | "exec requires unbound global SQL without a session"
        | "Invalid D1 parameter"
        | "Expected $bytes to be an array of bytes"
        | "Tenant SQL parameter count mismatch"
        | "Invalid number" => "INVALID_REQUEST",
        _ => "UNSUPPORTED_SQL",
    }
}

async fn dispatch(mut req: Request, env: &Env, ctx: &Context) -> Result<Response> {
    if req.headers().get(VERSION_HEADER)?.as_deref() != Some(VERSION) {
        return Err(Error::from(VERSION_ERROR));
    }
    if req.method() != Method::Post {
        return Ok(Response::from_json(
            &json!({"code": "INVALID_REQUEST", "error": "Expected POST"}),
        )?
        .with_status(405));
    }
    // Deserialize the wire bytes so deny_unknown_fields sees every request field.
    let query: Query =
        serde_json::from_slice(&req.bytes().await?).map_err(|_| "Invalid D1 request")?;
    query.run(env, ctx).await
}

pub async fn handle(req: Request, env: &Env, ctx: &Context) -> Result<Response> {
    let mut response = match dispatch(req, env, ctx).await {
        Ok(response) => response,
        Err(err) => {
            let code = code(&err);
            let mut body = json!({
                "code": code, "error": err.to_string().trim_start_matches("Error: ")
            });
            if let Some(cause) = err.source() {
                body["cause"] = json!(cause.to_string().trim_start_matches("Error: "));
            }
            Response::from_json(&body)?.with_status(if code == "PERMISSION_DENIED" {
                403
            } else {
                400
            })
        }
    };
    response.headers_mut().set(VERSION_HEADER, VERSION)?;
    Ok(response)
}
