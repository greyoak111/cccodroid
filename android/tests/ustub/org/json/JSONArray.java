package org.json;

import java.util.ArrayList;
import java.util.Collection;
import java.util.List;

public class JSONArray {
    private final List<Object> list = new ArrayList<>();
    public JSONArray() {}
    public JSONArray(String raw) {}
    public JSONArray(Collection<?> c) { if (c != null) list.addAll(c); }
    public JSONArray put(Object v) { list.add(v); return this; }
    public int length() { return list.size(); }
    public String getString(int i) { return String.valueOf(list.get(i)); }
    public JSONObject optJSONObject(int i) {
        Object v = (i >= 0 && i < list.size()) ? list.get(i) : null;
        return v instanceof JSONObject ? (JSONObject) v : null;
    }
    @Override public String toString() { return list.toString(); }
}
