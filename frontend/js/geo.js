/* Small helpers shared by the pages. Works in the browser (window.KoodaGeo)
   and in Node (module.exports) so the logic can be unit-tested. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.KoodaGeo = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /* ---------- ward lookup (point in polygon) ---------- */

  // GeoJSON coordinates are [lng, lat]; x = lng, y = lat.
  function ringContains(ring, lng, lat) {
    var inside = false;
    for (var i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      var xi = ring[i][0], yi = ring[i][1];
      var xj = ring[j][0], yj = ring[j][1];
      if ((yi > lat) !== (yj > lat) &&
          lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) {
        inside = !inside;
      }
    }
    return inside;
  }

  // rings[0] is the outer boundary, the rest are holes.
  function polygonContains(rings, lng, lat) {
    if (!rings.length || !ringContains(rings[0], lng, lat)) return false;
    for (var h = 1; h < rings.length; h++) {
      if (ringContains(rings[h], lng, lat)) return false;
    }
    return true;
  }

  function polygonsOf(geometry) {
    if (!geometry) return [];
    if (geometry.type === "Polygon") return [geometry.coordinates];
    if (geometry.type === "MultiPolygon") return geometry.coordinates;
    return [];
  }

  function bboxOf(polygons) {
    var b = [Infinity, Infinity, -Infinity, -Infinity];
    polygons.forEach(function (rings) {
      rings[0].forEach(function (pt) {
        if (pt[0] < b[0]) b[0] = pt[0];
        if (pt[1] < b[1]) b[1] = pt[1];
        if (pt[0] > b[2]) b[2] = pt[0];
        if (pt[1] > b[3]) b[3] = pt[1];
      });
    });
    return b;
  }

  function buildWardIndex(featureCollection) {
    var features = (featureCollection && featureCollection.features) || [];
    return features.map(function (feature) {
      var polygons = polygonsOf(feature.geometry);
      return { feature: feature, polygons: polygons, bbox: polygons.length ? bboxOf(polygons) : null };
    }).filter(function (entry) { return entry.bbox; });
  }

  function findWard(index, lat, lng) {
    for (var i = 0; i < index.length; i++) {
      var e = index[i], b = e.bbox;
      if (lng < b[0] || lat < b[1] || lng > b[2] || lat > b[3]) continue;
      for (var p = 0; p < e.polygons.length; p++) {
        if (polygonContains(e.polygons[p], lng, lat)) return e.feature;
      }
    }
    return null;
  }

  // Ward files name their fields differently, so match loosely.
  function wardLabel(properties) {
    var props = properties || {};
    var nameKeys = ["wardname", "name", "wname"];
    var numberKeys = ["wardno", "wardnumber", "wardnum", "wno", "ward"];
    var byKey = {};
    Object.keys(props).forEach(function (k) {
      byKey[k.toLowerCase().replace(/[^a-z0-9]/g, "")] = props[k];
    });
    function pick(keys) {
      for (var i = 0; i < keys.length; i++) {
        var v = byKey[keys[i]];
        if (v !== undefined && v !== null && String(v).trim() !== "") return String(v).trim();
      }
      return null;
    }
    var name = pick(nameKeys), number = pick(numberKeys);
    if (name && number && name !== number) return "Ward " + number + " \u00b7 " + name;
    if (name) return name;
    if (number) return "Ward " + number;
    var keys = Object.keys(props);
    for (var i = 0; i < keys.length; i++) {
      if (typeof props[keys[i]] === "string" && props[keys[i]].trim()) return props[keys[i]].trim();
    }
    return "Unnamed area (no ward name in the boundary file)";
  }

  /* ---------- display helpers ---------- */

  function formatDuration(days) {
    if (!(days >= 0)) return "unknown";
    var totalHours = Math.round(days * 24);
    if (totalHours < 1) return "less than 1 hour";
    if (totalHours < 24) return totalHours + (totalHours === 1 ? " hour" : " hours");
    var d = Math.floor(totalHours / 24), h = totalHours % 24;
    return d + (d === 1 ? " day" : " days") + (h ? " " + h + " h" : "");
  }

  function formatDateTime(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "unknown";
    return d.toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric",
      hour: "numeric", minute: "2-digit"
    });
  }

  // Green under 3 days, amber under 14, red after that.
  function ageColor(days) {
    if (days < 3) return "#2e9e4f";
    if (days < 14) return "#f0a202";
    return "#d62828";
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  /* ---------- priority helpers ---------- */

  // The score of a hotspot as a plain number; 0 if the API did not send a usable one.
  function priorityOf(h) {
    var p = h ? Number(h.priority) : NaN;
    return isFinite(p) ? p : 0;
  }

  function daysOf(h) {
    var d = h ? Number(h.daysOpen) : NaN;
    return isFinite(d) ? d : 0;
  }

  // The n hotspots to clean first: highest priority, then open the longest.
  // Returns a new list and leaves the one it was given as it was.
  function topByPriority(hotspots, n) {
    return (hotspots || []).slice().sort(function (a, b) {
      return (priorityOf(b) - priorityOf(a)) || (daysOf(b) - daysOf(a));
    }).slice(0, n);
  }

  // Days the longest-open hotspot has been open (0 if there are none).
  function longestOpenDays(hotspots) {
    return (hotspots || []).reduce(function (m, h) { return Math.max(m, daysOf(h)); }, 0);
  }

  /* ---------- clearing statistics ---------- */

  // The header numbers, worked out in the browser from a hotspot list with the same rules as GET /api/hotspots
  // (backend/core.py compute_stats), so they follow the "Show demo data" choice. A hotspot is cleared when its
  // status says so; only clears from the last 30 days count. `nowIso` is the server's generatedAt.
  var DAY_MS = 86400000;
  function computeStats(hotspots, nowIso) {
    var now = Date.parse(nowIso);
    if (!isFinite(now)) now = Date.now();
    var open = 0, week = 0, month = 0, chronic = 0, days = [];
    (hotspots || []).forEach(function (h) {
      if (!h) return;
      if (h.status === "cleared") {
        var at = Date.parse(h.clearedAt), d = Number(h.daysToClear);
        if (!isFinite(at) || !isFinite(d) || at < now - 30 * DAY_MS) return;
        month++;
        if (at >= now - 7 * DAY_MS) week++;
        days.push(d);
      } else {
        open++;
        if (Number(h.timesCleared) >= 1) chronic++;
      }
    });
    days.sort(function (a, b) { return a - b; });
    var median = null;
    if (days.length) {
      var mid = Math.floor(days.length / 2);
      median = days.length % 2 ? days[mid] : Math.round((days[mid - 1] + days[mid]) / 2 * 100) / 100;
    }
    return { open: open, clearedLast7Days: week, clearedLast30Days: month, medianDaysToClear: median, chronicSpots: chronic };
  }

  /* ---------- per-ward totals and colour classes ---------- */

  // Adds up the hotspots inside each ward. A hotspot counts for the ward that
  // contains its centre. Returns a Map keyed by the ward's GeoJSON feature object.
  function wardStats(index, hotspots) {
    var byWard = new Map(), unmatched = 0;
    (hotspots || []).forEach(function (h) {
      var feature = findWard(index, h.lat, h.lng);
      if (!feature) { unmatched++; return; }
      var s = byWard.get(feature);
      if (!s) { s = { reports: 0, hotspots: 0, longestDays: 0, maxPriority: 0 }; byWard.set(feature, s); }
      s.reports += h.reportCount;
      s.hotspots += 1;
      if (h.daysOpen > s.longestDays) s.longestDays = h.daysOpen;
      if (priorityOf(h) > s.maxPriority) s.maxPriority = priorityOf(h);
    });
    return { byWard: byWard, unmatched: unmatched };
  }

  // Three classes with roughly equal numbers of wards (low / mid / high),
  // worked out from the wards that have a value above zero. Returns null if none.
  function classBreaks(values) {
    var v = (values || []).filter(function (x) { return isFinite(x) && x > 0; })
                          .sort(function (a, b) { return a - b; });
    if (!v.length) return null;
    var n = v.length;
    return {
      low: v[Math.floor((n - 1) / 3)],
      mid: v[Math.floor((2 * (n - 1)) / 3)],
      max: v[n - 1]
    };
  }

  // 0 = nothing reported, 1 = low, 2 = mid, 3 = high.
  function classIndex(value, breaks) {
    if (!breaks || !(value > 0)) return 0;
    if (value <= breaks.low) return 1;
    if (value <= breaks.mid) return 2;
    return 3;
  }

  // Index 1..3 matches classIndex. Yellow, orange, red as in a classic heat map.
  var HEAT_COLORS = [null, "#fde047", "#fb923c", "#dc2626"];

  return {
    wardStats: wardStats,
    computeStats: computeStats,
    priorityOf: priorityOf,
    topByPriority: topByPriority,
    longestOpenDays: longestOpenDays,
    classBreaks: classBreaks,
    classIndex: classIndex,
    HEAT_COLORS: HEAT_COLORS,
    buildWardIndex: buildWardIndex,
    findWard: findWard,
    wardLabel: wardLabel,
    formatDuration: formatDuration,
    formatDateTime: formatDateTime,
    ageColor: ageColor,
    escapeHtml: escapeHtml
  };
});
