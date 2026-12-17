use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{json, Map, Value};

use super::{SessionError, SessionEvent, Shared};

static NEXT_FORM: AtomicU64 = AtomicU64::new(1);
const MAX_BYTES: usize = 64 * 1024;

pub(super) struct Pending {
    id: Value,
    fields: Vec<Value>,
}

fn keys(value: &Value, allowed: &[&str]) -> bool {
    value.as_object().is_some_and(|obj| obj.keys().all(|key| allowed.contains(&key.as_str())))
}

fn schema_node(raw: &Value) -> Option<Value> {
    let mut obj = raw.as_object()?.clone();
    obj.retain(|key, value| key != "_meta" && !value.is_null());
    Some(Value::Object(obj))
}

fn options(value: &Value, key: &str) -> Option<Vec<Value>> {
    let values = value.as_array()?;
    if values.is_empty() || values.len() > 100 { return None; }
    let mut seen = HashSet::new();
    values.iter().map(|item| {
        let item = if key == "enum" { item.clone() } else { schema_node(item)? };
        let (value, label) = if key == "enum" {
            let text = item.as_str()?;
            (text, text)
        } else {
            if !keys(&item, &["const", "title"]) { return None; }
            let text = item["const"].as_str()?;
            (text, item.get("title").map_or(Some(text), Value::as_str)?)
        };
        if value.len() > 4096 || label.len() > 4096 || !seen.insert(value.to_string()) { return None; }
        Some(json!({"label":label,"value":value}))
    }).collect()
}

fn parse(params: &Value) -> Option<(String, Vec<Value>)> {
    if serde_json::to_vec(params).ok()?.len() > MAX_BYTES || params["mode"] != "form" { return None; }
    if params.get("requestId").is_some_and(|value| !value.is_null()) { return None; }
    let message = params["message"].as_str()?;
    let schema = &schema_node(&params["requestedSchema"])?;
    if !keys(schema, &["type", "properties", "required", "additionalProperties", "title", "description"])
        || schema["type"] != "object"
        || schema.get("additionalProperties").is_some_and(|v| v != false) { return None; }
    let properties = schema["properties"].as_object()?;
    if properties.is_empty() || properties.len() > 32 { return None; }
    let required: Vec<&str> = match schema.get("required") {
        None => vec![],
        Some(value) => value.as_array()?.iter().map(Value::as_str).collect::<Option<_>>()?,
    };
    if required.iter().any(|key| !properties.contains_key(*key))
        || required.iter().collect::<HashSet<_>>().len() != required.len() { return None; }
    let mut fields = Vec::new();
    for (id, spec) in properties {
        let spec = &schema_node(spec)?;
        if id.is_empty() || id.len() > 1024 || !keys(spec, &["type", "title", "description", "enum", "oneOf", "items", "minLength", "maxLength", "minItems", "maxItems", "minimum", "maximum", "default"]) { return None; }
        let kind = spec["type"].as_str()?;
        if !["string", "array", "boolean", "number", "integer"].contains(&kind) { return None; }
        for text in ["title", "description"] {
            if spec.get(text).is_some_and(|v| v.as_str().map_or(true, |s| s.len() > 8192)) { return None; }
        }
        let choices = if kind == "array" {
            let items = &schema_node(&spec["items"])?;
            if !keys(items, &["type", "enum", "anyOf"]) || items.get("type").is_some_and(|v| v != "string") { return None; }
            match (items.get("enum"), items.get("anyOf")) {
                (Some(v), None) => options(v, "enum")?,
                (None, Some(v)) => options(v, "anyOf")?,
                _ => return None,
            }
        } else if kind == "string" {
            match (spec.get("enum"), spec.get("oneOf")) {
                (Some(v), None) => options(v, "enum")?,
                (None, Some(v)) => options(v, "oneOf")?,
                (None, None) => vec![],
                _ => return None,
            }
        } else { vec![] };
        for key in ["enum", "oneOf", "items", "minLength", "maxLength", "minItems", "maxItems", "minimum", "maximum"] {
            if spec.get(key).is_none() { continue; }
            let valid = match key {
                "enum" | "oneOf" | "minLength" | "maxLength" => kind == "string",
                "items" | "minItems" | "maxItems" => kind == "array",
                _ => kind == "number" || kind == "integer",
            };
            if !valid { return None; }
        }
        let mut field = Map::new();
        field.insert("id".into(), json!(id));
        field.insert("question".into(), spec.get("title").cloned().unwrap_or_else(|| json!(id)));
        field.insert("type".into(), json!(kind));
        field.insert("required".into(), json!(required.contains(&id.as_str())));
        field.insert("options".into(), json!(choices));
        for key in ["description", "minLength", "maxLength", "minItems", "maxItems", "minimum", "maximum", "default"] {
            if let Some(value) = spec.get(key) {
                if ["minLength", "maxLength", "minItems", "maxItems"].contains(&key) && value.as_u64().map_or(true, |v| v > MAX_BYTES as u64) { return None; }
                if ["minimum", "maximum"].contains(&key) && value.as_f64().map_or(true, |v| !v.is_finite() || v.abs() > 9_007_199_254_740_991.0) { return None; }
                field.insert(key.into(), value.clone());
            }
        }
        for (min, max) in [("minLength", "maxLength"), ("minItems", "maxItems"), ("minimum", "maximum")] {
            if let (Some(a), Some(b)) = (field.get(min), field.get(max)) {
                if a.as_f64()? > b.as_f64()? { return None; }
            }
        }
        let field = Value::Object(field);
        if field.get("default").is_some_and(|v| !valid_value(&field, v)) { return None; }
        fields.push(field);
    }
    Some((message.to_string(), fields))
}

fn valid_value(field: &Value, value: &Value) -> bool {
    let min = |key: &str, n: f64| field.get(key).and_then(Value::as_f64).map_or(true, |v| n >= v);
    let max = |key: &str, n: f64| field.get(key).and_then(Value::as_f64).map_or(true, |v| n <= v);
    let allowed = |s: &str| field["options"].as_array().is_some_and(|opts|
        opts.is_empty() || opts.iter().any(|opt| opt["value"] == s));
    match field["type"].as_str() {
        Some("string") => value.as_str().is_some_and(|s| allowed(s) && min("minLength", s.chars().count() as f64) && max("maxLength", s.chars().count() as f64)),
        Some("array") => value.as_array().is_some_and(|items| {
            let values: Option<Vec<_>> = items.iter().map(Value::as_str).collect();
            values.is_some_and(|v| v.iter().all(|s| allowed(s)) && v.iter().collect::<HashSet<_>>().len() == v.len()
                && min("minItems", v.len() as f64) && max("maxItems", v.len() as f64))
        }),
        Some("boolean") => value.is_boolean(),
        Some(kind @ ("number" | "integer")) => value.as_f64().is_some_and(|n| n.is_finite()
            && (kind != "integer" || (n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)) && min("minimum", n) && max("maximum", n)),
        _ => false,
    }
}

fn valid_response(fields: &[Value], response: &Value) -> bool {
    if serde_json::to_vec(response).map_or(true, |v| v.len() > MAX_BYTES) { return false; }
    match response["action"].as_str() {
        Some("decline" | "cancel") => keys(response, &["action"]),
        Some("accept") => {
            if !keys(response, &["action", "content"]) { return false; }
            let Some(content) = response["content"].as_object() else { return false };
            content.keys().all(|key| fields.iter().any(|field| field["id"] == *key))
                && fields.iter().all(|field| match content.get(field["id"].as_str().unwrap_or("")) {
                    Some(value) => valid_value(field, value),
                    None => field["required"] != true,
                })
        }
        _ => false,
    }
}

async fn reject(shared: &Shared, id: &Value) {
    let _ = shared.write(&json!({"jsonrpc":"2.0","id":id,"error":{"code":-32602,"message":"Invalid form request"}})).await;
}

pub(super) async fn receive(shared: &Shared, id: &Value, params: &Value) {
    if !(id.as_str().is_some_and(|s| s.len() <= 1024) || id.is_i64() || id.is_u64()) || !shared.forms_enabled
        || !shared.in_flight.load(Ordering::SeqCst) || !shared.alive.load(Ordering::SeqCst)
        || shared.stopped.load(Ordering::SeqCst) || shared.suppress_replay.load(Ordering::SeqCst)
        || !shared.session_id.lock().unwrap().as_deref().is_some_and(|s| params["sessionId"] == s) {
        reject(shared, id).await;
        return;
    }
    let Some((message, fields)) = parse(params) else { reject(shared, id).await; return };
    let requests = shared.agy_prompts.lock().await;
    if requests.pending == 0 || requests.cancelling || !shared.in_flight.load(Ordering::SeqCst) {
        reject(shared, id).await;
        return;
    }
    let request_id = format!("acp-form-{}", NEXT_FORM.fetch_add(1, Ordering::Relaxed));
    let inserted = {
        let mut forms = shared.forms.lock().unwrap();
        if forms.len() >= 8 || forms.values().any(|form| form.id == *id) { false }
        else { forms.insert(request_id.clone(), Pending { id: id.clone(), fields: fields.clone() }); true }
    };
    if !inserted { reject(shared, id).await; return; }
    shared.emit(SessionEvent::AcpQuestion { request_id, message, questions: json!(fields) });
}

pub(super) async fn answer(shared: &Shared, request_id: &str, response: Value) -> Result<(), SessionError> {
    let requests = shared.agy_prompts.lock().await;
    if requests.pending == 0 || requests.cancelling || !shared.in_flight.load(Ordering::SeqCst) || !shared.alive.load(Ordering::SeqCst) || shared.stopped.load(Ordering::SeqCst) {
        return Err(SessionError::UnknownRequest(request_id.to_string()));
    }
    let id = {
        let mut forms = shared.forms.lock().unwrap();
        let form = forms.get(request_id).ok_or_else(|| SessionError::UnknownRequest(request_id.to_string()))?;
        if !valid_response(&form.fields, &response) { return Err(SessionError::Refused("无效的表单回答".into())); }
        forms.remove(request_id).unwrap().id
    };
    shared.write(&json!({"jsonrpc":"2.0","id":id,"result":response})).await
}

pub(super) async fn cancel_request(shared: &Shared, id: &Value) {
    if !shared.in_flight.load(Ordering::SeqCst) { return; }
    let _requests = shared.agy_prompts.lock().await;
    let form = {
        let mut forms = shared.forms.lock().unwrap();
        let key = forms.iter().find(|(_, form)| form.id == *id).map(|(key, _)| key.clone());
        key.and_then(|key| forms.remove(&key).map(|form| (key, form)))
    };
    if let Some((request_id, form)) = form {
        let _ = shared.write(&json!({"jsonrpc":"2.0","id":form.id,"result":{"action":"cancel"}})).await;
        shared.emit(SessionEvent::PermissionCancelled { request_id });
    }
}

pub(super) async fn drain(shared: &Shared) {
    let forms: Vec<_> = shared.forms.lock().unwrap().drain().collect();
    for (request_id, form) in forms {
        let _ = shared.write(&json!({"jsonrpc":"2.0","id":form.id,"result":{"action":"cancel"}})).await;
        shared.emit(SessionEvent::PermissionCancelled { request_id });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn form() -> Value {
        json!({"mode":"form","message":"Choose","requestedSchema":{"type":"object","required":["choice","values","flag","count"],"properties":{
            "choice":{"type":"string","oneOf":[{"const":"wire","title":"Label"}]},
            "values":{"type":"array","items":{"anyOf":[{"const":"a,b","title":"Comma"},{"const":"c"}]},"minItems":1},
            "flag":{"type":"boolean","default":false},
            "count":{"type":"integer","minimum":0,"default":0},
            "optional":{"type":"string","maxLength":2}
        }}})
    }

    #[test]
    fn typed_answers_and_bounds() {
        let (_, fields) = parse(&form()).unwrap();
        assert!(valid_response(&fields, &json!({"action":"accept","content":{"choice":"wire","values":["a,b","c"],"flag":false,"count":0}})));
        for response in [
            json!({"action":"accept","content":{"choice":"Label","values":["a,b"],"flag":false,"count":0}}),
            json!({"action":"accept","content":{"choice":"wire","values":["a,b","a,b"],"flag":false,"count":0}}),
            json!({"action":"accept","content":{"choice":"wire","values":["c"],"flag":false,"count":9007199254740992_i64}}),
            json!({"action":"accept","content":{"choice":"wire","values":["c"],"flag":false,"count":0,"unknown":1}}),
            json!({"action":"decline","content":{}}),
        ] { assert!(!valid_response(&fields, &response), "{response}"); }
    }

    #[test]
    fn accepts_optional_nulls_and_metadata_without_removing_property_names() {
        let mut value = form();
        value["requestId"] = Value::Null;
        value["requestedSchema"]["required"] = Value::Null;
        value["requestedSchema"]["_meta"] = json!({"hint":"ignored"});
        value["requestedSchema"]["properties"]["choice"]["description"] = Value::Null;
        value["requestedSchema"]["properties"]["choice"]["_meta"] = json!({});
        value["requestedSchema"]["properties"]["choice"]["oneOf"][0]["_meta"] = json!({});
        value["requestedSchema"]["properties"]["values"]["items"]["_meta"] = json!({});
        value["requestedSchema"]["properties"]["values"]["items"]["anyOf"][0]["_meta"] = json!({});
        value["requestedSchema"]["properties"]["values"]["items"]["anyOf"][1]["title"] = Value::Null;
        value["requestedSchema"]["properties"]["_meta"] = json!({"type":"string"});
        value["requestedSchema"]["properties"]["required"] = json!({"type":"boolean"});
        let (_, fields) = parse(&value).unwrap();
        assert!(fields.iter().all(|field| field["required"] == false));
        assert!(fields.iter().any(|field| field["id"] == "_meta"));
        assert!(fields.iter().any(|field| field["id"] == "required"));
        let choice = fields.iter().find(|field| field["id"] == "choice").unwrap();
        assert_eq!(choice["options"][0], json!({"value":"wire","label":"Label"}));
        assert!(choice.get("description").is_none());
        let values = fields.iter().find(|field| field["id"] == "values").unwrap();
        assert_eq!(values["options"][0], json!({"value":"a,b","label":"Comma"}));
        assert_eq!(values["options"][1], json!({"value":"c","label":"c"}));
    }

    #[test]
    fn malformed_and_unsupported_forms_are_rejected() {
        let mut invalid = form();
        invalid["mode"] = json!("url");
        assert!(parse(&invalid).is_none());
        invalid = form();
        invalid["requestedSchema"]["properties"]["choice"]["pattern"] = json!(".*");
        assert!(parse(&invalid).is_none());
        invalid = form();
        invalid["requestedSchema"]["properties"]["flag"]["default"] = json!(0);
        assert!(parse(&invalid).is_none());
        invalid = form();
        invalid["message"] = json!("x".repeat(MAX_BYTES));
        assert!(parse(&invalid).is_none());
        invalid = form();
        invalid["requestId"] = json!("other-scope");
        assert!(parse(&invalid).is_none());
        invalid["requestId"] = json!(0);
        assert!(parse(&invalid).is_none());
        invalid = form();
        invalid["requestedSchema"]["properties"]["_meta"] = Value::Null;
        assert!(parse(&invalid).is_none());
        invalid = form();
        invalid["requestedSchema"]["properties"]["choice"]["type"] = Value::Null;
        assert!(parse(&invalid).is_none());
        invalid = form();
        invalid["requestedSchema"]["properties"]["choice"]["oneOf"][0]["const"] = Value::Null;
        assert!(parse(&invalid).is_none());
        invalid = form();
        invalid["requestedSchema"]["properties"]["values"]["items"]["anyOf"][0]["pattern"] = json!(".*");
        assert!(parse(&invalid).is_none());
        invalid = form();
        invalid["requestedSchema"]["required"] = json!([null]);
        assert!(parse(&invalid).is_none());
    }
}
