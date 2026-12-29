use serde_json::{Map, Number, Value};

/// Converts a plain JSON value into a Cloud Firestore REST v1 typed `Value` envelope.
pub fn json_to_fs_value(v: &Value) -> Value {
    match v {
        Value::Null => serde_json::json!({ "nullValue": null }),
        Value::Bool(b) => serde_json::json!({ "booleanValue": b }),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                serde_json::json!({ "integerValue": i.to_string() })
            } else if let Some(u) = n.as_u64() {
                serde_json::json!({ "integerValue": u.to_string() })
            } else {
                serde_json::json!({ "doubleValue": n.as_f64().unwrap_or(0.0) })
            }
        }
        Value::String(s) => serde_json::json!({ "stringValue": s }),
        Value::Array(arr) => {
            let values: Vec<Value> = arr.iter().map(json_to_fs_value).collect();
            serde_json::json!({ "arrayValue": { "values": values } })
        }
        Value::Object(obj) => {
            let fields = json_obj_to_fs_fields(obj);
            serde_json::json!({ "mapValue": { "fields": fields } })
        }
    }
}

pub fn json_obj_to_fs_fields(obj: &Map<String, Value>) -> Map<String, Value> {
    let mut fields = Map::with_capacity(obj.len());
    for (k, v) in obj {
        fields.insert(k.clone(), json_to_fs_value(v));
    }
    fields
}

/// Converts a Cloud Firestore REST v1 typed `Value` envelope back into plain JSON.
pub fn fs_value_to_json(v: &Value) -> Value {
    let Some(obj) = v.as_object() else {
        return Value::Null;
    };
    if obj.contains_key("nullValue") {
        Value::Null
    } else if let Some(b) = obj.get("booleanValue").and_then(Value::as_bool) {
        Value::Bool(b)
    } else if let Some(s) = obj.get("integerValue").and_then(Value::as_str) {
        s.parse::<i64>()
            .map(|i| Value::Number(Number::from(i)))
            .unwrap_or(Value::Null)
    } else if let Some(i) = obj.get("integerValue").and_then(Value::as_i64) {
        Value::Number(Number::from(i))
    } else if let Some(f) = obj.get("doubleValue").and_then(Value::as_f64) {
        Number::from_f64(f).map(Value::Number).unwrap_or(Value::Null)
    } else if let Some(s) = obj.get("stringValue").and_then(Value::as_str) {
        Value::String(s.to_string())
    } else if let Some(s) = obj.get("timestampValue").and_then(Value::as_str) {
        Value::String(s.to_string())
    } else if let Some(arr_obj) = obj.get("arrayValue").and_then(Value::as_object) {
        let vals = arr_obj
            .get("values")
            .and_then(Value::as_array)
            .map(|a| a.iter().map(fs_value_to_json).collect())
            .unwrap_or_default();
        Value::Array(vals)
    } else if let Some(map_obj) = obj.get("mapValue").and_then(Value::as_object) {
        let fields = map_obj
            .get("fields")
            .and_then(Value::as_object)
            .map(fs_fields_to_json_obj)
            .unwrap_or_default();
        Value::Object(fields)
    } else {
        Value::Null
    }
}

pub fn fs_fields_to_json_obj(fields: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::with_capacity(fields.len());
    for (k, v) in fields {
        out.insert(k.clone(), fs_value_to_json(v));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn firestore_value_roundtrip_preserves_types() {
        let input = serde_json::json!({
            "str": "hello",
            "int": 42,
            "float": 3.5,
            "flag": true,
            "empty": null,
            "arr": [1, "two", false],
            "nested": { "k": "v", "n": 100 }
        });
        let fs = json_to_fs_value(&input);
        assert_eq!(fs["mapValue"]["fields"]["int"]["integerValue"], "42");
        assert_eq!(fs_value_to_json(&fs), input);
    }
}
