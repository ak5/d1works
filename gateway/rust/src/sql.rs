use serde::Deserialize;
use serde_json::Value;
use worker::js_sys::{Array, Uint8Array};
use worker::wasm_bindgen::{JsCast, JsValue};
use worker::wasm_bindgen_futures::JsFuture;
use worker::worker_sys::types::{
    D1Database, D1DatabaseSession, D1PreparedStatement, D1PreparedStatementRawOptions,
};
use worker::{Error, Result};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Statement {
    pub sql: String,
    #[serde(default)]
    pub params: Vec<Value>,
}

fn param(value: &Value) -> Result<JsValue> {
    match value {
        Value::Null => Ok(JsValue::NULL),
        Value::String(s) => Ok(JsValue::from_str(s)),
        Value::Number(n) => n
            .as_f64()
            .map(JsValue::from_f64)
            .ok_or_else(|| Error::from("Invalid number")),
        Value::Bool(b) => Ok((*b).into()),
        Value::Object(obj) if obj.len() == 1 && obj.contains_key("$bytes") => {
            let bytes = Vec::<u8>::deserialize(&obj["$bytes"])
                .map_err(|_| Error::from("Expected $bytes to be an array of bytes"))?;
            Ok(Uint8Array::from(bytes.as_slice()).into())
        }
        _ => Err(Error::from("Invalid D1 parameter")),
    }
}

// The low-level workers-rs bindings preserve D1's complete JS results and metadata.
pub struct Connection {
    db: D1Database,
    session: Option<D1DatabaseSession>,
}

impl Connection {
    pub fn new(binding: worker::D1Database, constraint: Option<&str>) -> Result<Self> {
        let db: D1Database = binding.unchecked_into();
        let session = constraint.map(|s| db.with_session(Some(s))).transpose()?;
        Ok(Self { db, session })
    }

    pub fn bookmark(&self) -> Result<Option<String>> {
        match &self.session {
            Some(s) => Ok(s.get_bookmark()?),
            None => Ok(None),
        }
    }

    pub fn prepare(&self, stmt: &Statement) -> Result<D1PreparedStatement> {
        let query = match &self.session {
            Some(s) => s.session_prepare(&stmt.sql)?,
            None => self.db.prepare(&stmt.sql)?,
        };
        if stmt.params.is_empty() {
            return Ok(query);
        }
        let params = stmt.params.iter().map(param).collect::<Result<Array>>()?;
        Ok(query.bind(params)?)
    }

    pub async fn batch(&self, statements: &[Statement]) -> Result<JsValue> {
        let batch = statements
            .iter()
            .map(|s| self.prepare(s))
            .collect::<Result<Array>>()?;
        let promise = match &self.session {
            Some(s) => s.session_batch(batch)?,
            None => self.db.batch(batch)?,
        };
        Ok(JsFuture::from(promise).await?)
    }

    pub async fn exec(&self, sql: &str) -> Result<JsValue> {
        Ok(JsFuture::from(self.db.exec(sql)?).await?)
    }
}

pub fn raw_options(column_names: bool) -> D1PreparedStatementRawOptions {
    let opts = D1PreparedStatementRawOptions::new();
    opts.set_column_names(column_names);
    opts
}

#[cfg(feature = "bench")]
pub async fn execute(db: worker::D1Database, statements: Vec<Statement>) -> Result<String> {
    let db = Connection::new(db, None)?;
    let results: JsValue = if let [single] = statements.as_slice() {
        Array::of1(&JsFuture::from(db.prepare(single)?.all()?).await?).into()
    } else {
        db.batch(&statements).await?
    };
    Ok(worker::js_sys::JSON::stringify(&results)?.into())
}
