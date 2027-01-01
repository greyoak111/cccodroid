package org.json;

import java.util.LinkedHashMap;
import java.util.Map;

public class JSONObject {
    public static final Object NULL = new Object();
    private final Map<String, Object> m = new LinkedHashMap<>();
    public JSONObject() {}
    public JSONObject(String raw) {}
    public JSONObject put(String k, Object v) { m.put(k, v); return this; }
    public JSONObject put(String k, boolean v) { m.put(k, v); return this; }
    public JSONObject put(String k, int v) { m.put(k, v); return this; }
    public JSONObject put(String k, long v) { m.put(k, v); return this; }
    public Object opt(String k) { return m.get(k); }
    public boolean has(String k) { return m.containsKey(k); }
    public String getString(String k) { Object v = m.get(k); return v == null ? "" : String.valueOf(v); }
    public String optString(String k) { return optString(k, ""); }
    public String optString(String k, String d) { Object v = m.get(k); return v == null ? d : String.valueOf(v); }
    public long getLong(String k) { return optLong(k, 0L); }
    public long optLong(String k) { return optLong(k, 0L); }
    public long optLong(String k, long d) { Object v = m.get(k); return v instanceof Number ? ((Number) v).longValue() : d; }
    public boolean optBoolean(String k) { return optBoolean(k, false); }
    public boolean optBoolean(String k, boolean d) { Object v = m.get(k); return v instanceof Boolean ? (Boolean) v : d; }
    public JSONObject optJSONObject(String k) { Object v = m.get(k); return v instanceof JSONObject ? (JSONObject) v : null; }
    public JSONArray optJSONArray(String k) { Object v = m.get(k); return v instanceof JSONArray ? (JSONArray) v : null; }
    @Override public String toString() { return m.toString(); }
}
