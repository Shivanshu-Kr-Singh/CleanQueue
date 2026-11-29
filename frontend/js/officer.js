(function () {
  "use strict";

  var G = window.KoodaGeo;
  var KEY_STORE = "kooda-officer-key";
  var DELHI_CENTER = [28.6139, 77.2090];
  // Shown in the legend so nobody mistakes demo boundaries for the official ones.
  // Update (or set to "") when you swap in a different frontend/data/wards.geojson.
  var WARD_SOURCE_NOTE = "Ward boundaries: 2017 delimitation (demo)";

  var $ = function (id) { return document.getElementById(id); };
  var loginEl = $("login"), loginForm = $("login-form"), keyInput = $("key-input");
  var loginError = $("login-error"), banner = $("banner");

  var TOP_N = 10;                  // rows in the "Clean first" panel
  var POPUP_MAX_SHARE = 0.7;       // a popup scrolls instead of growing taller than this share of the map
  var PHONE = "(max-width: 700px)";      // the list starts closed here, so it does not cover the map
  var NARROW = "(max-width: 1099px)";    // below this an open list would sit on the popup, so picking a row closes it
  // Band name -> CSS class. A whitelist: a class is never built from text the API sent.
  var BAND_CLASS = { Urgent: "band-urgent", High: "band-high", Medium: "band-medium", Low: "band-low" };

  var officerKey = sessionStorage.getItem(KEY_STORE) || "";
  var wardIndex = [];
  var firstLoad = true;
  var heatLayer = null;
  var spotsLayer = L.layerGroup();
  var wardsLayer = null;

  var markers = new Map();         // hotspot object -> its dot on the map
  var currentSpots = [];           // hotspots from the last load, so toggles need no refetch
  var heatMode = "priority";       // priority | age | reports
  var pendingOpen = null;          // waits for the map to stop moving, then opens a popup

  // Leaflet keeps a popup inside the map but knows nothing about the Clean first panel. These two
  // arrays tell it how much of the top-left and bottom-right edges to keep clear. Every popup shares
  // them, and updatePopupPadding() changes the numbers in place.
  var popupPadTopLeft = [10, 60];        // 60: the close button stays below the panel's collapsed chip
  var popupPadBottomRight = [10, 10];    // the first number grows by the panel's width while it is open

  // Ward colouring: which number paints the wards, and the totals behind it.
  var wardLayers = [];             // [{ feature, layer }] for every drawn ward
  var wardTotals = new Map();      // feature -> { reports, hotspots, longestDays, maxPriority }
  var dataLoaded = false;
  var colourMode = "off";          // off | reports | hotspots | longest | priority
  var breaks = null;

  // Heat colours, light to dark: yellow, orange, red. Used by the heat layer and the legend bar.
  var HEAT_GRADIENT_STOPS = ["#ffffb2", "#fecc5c", "#fd8d3c", "#f03b20", "#bd0026"];
  var HEAT_FLOOR = 0.08;           // the weakest open hotspot still shows a faint glow
  var HEAT_ENDS = {
    priority: ["Lower priority", "Higher priority"],
    age:      ["Opened more recently", "Open longer"],
    reports:  ["Fewer reports", "More reports"]
  };

  var METRICS = {
    reports:  { name: "Reports",      value: function (s) { return s.reports; },     show: function (v) { return String(Math.round(v)); } },
    hotspots: { name: "Hotspots",     value: function (s) { return s.hotspots; },    show: function (v) { return String(Math.round(v)); } },
    longest:  { name: "Longest open", value: function (s) { return s.longestDays; },  show: function (v) { return G.formatDuration(v); } },
    priority: { name: "Highest priority", value: function (s) { return s.maxPriority; }, show: function (v) { return String(Math.round(v)); } }
  };

  /* ---------- map ---------- */

  var map = L.map("map", { zoomControl: true }).setView(DELHI_CENTER, 11);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: "&copy; <a href='https://www.openstreetmap.org/copyright'>OpenStreetMap</a> contributors"
  }).addTo(map);

  // Stacking order: heat (overlay pane, 400) < wards (420) < hotspots (450).
  map.createPane("wards").style.zIndex = 420;
  map.createPane("spots").style.zIndex = 450;
  spotsLayer.addTo(map);

  var wardLegendEl = null, priorityLegendEl = null, heatLegendEl = null, heatLegendLow = null, heatLegendHigh = null;
  var legend = L.control({ position: "bottomright" });
  legend.onAdd = function () {
    var div = L.DomUtil.create("div", "legend");
    // Heat gradient bar. The words carry the meaning; the bar is decoration, so it is hidden from screen readers.
    heatLegendEl = el("div", "heat-legend");
    heatLegendEl.appendChild(el("b", "", "Heatmap"));
    var bar = el("div", "heat-bar");
    bar.style.background = "linear-gradient(to right," + HEAT_GRADIENT_STOPS.join(",") + ")";
    bar.setAttribute("aria-hidden", "true");
    heatLegendEl.appendChild(bar);
    var ends = el("div", "heat-ends");
    heatLegendLow = el("span");
    heatLegendHigh = el("span");
    ends.appendChild(heatLegendLow);
    ends.appendChild(heatLegendHigh);
    heatLegendEl.appendChild(ends);
    div.appendChild(heatLegendEl);
    updateHeatLegendText();
    var dotLegend = el("div", "dot-legend-wrap");
    dotLegend.innerHTML =
      "<div class='dot-legend'>" +
      "<b>Dot colour: open for</b><br>" +
      "<i style='background:" + G.ageColor(0) + "'></i>under 3 days<br>" +
      "<i style='background:" + G.ageColor(5) + "'></i>3 to 14 days<br>" +
      "<i style='background:" + G.ageColor(20) + "'></i>over 14 days<br>" +
      "<i class='ring'></i>Dashed ring: waste being burned" +
      "</div>";
    div.appendChild(dotLegend);
    priorityLegendEl = document.createElement("div");
    priorityLegendEl.className = "priority-legend";
    div.appendChild(priorityLegendEl);
    wardLegendEl = document.createElement("div");
    wardLegendEl.className = "ward-legend";
    div.appendChild(wardLegendEl);
    if (WARD_SOURCE_NOTE) {
      var note = document.createElement("div");
      note.className = "fine";
      note.textContent = WARD_SOURCE_NOTE;
      div.appendChild(note);
    }
    return div;
  };
  legend.addTo(map);

  // An open popup and the legend would sit on top of each other; the CSS hides the legend meanwhile.
  map.on("popupopen", function () { map.getContainer().classList.add("popup-open"); });
  map.on("popupclose", function () { map.getContainer().classList.remove("popup-open"); });

  // Wide screens: an open panel covers the map's right edge, so popups keep that much clear.
  // (On a phone the open panel is full width and picking a row closes it, so nothing is added.)
  function updatePopupPadding() {
    var open = $("cf-toggle").getAttribute("aria-expanded") === "true";
    popupPadBottomRight[0] = open && !matches(PHONE) ? $("clean-first").offsetWidth + 20 : 10;
  }

  // Popups scroll instead of growing past most of the map, so the cap follows the map's height (a phone's is short).
  function popupMaxHeight() {
    return Math.max(240, Math.round(map.getSize().y * POPUP_MAX_SHARE));
  }

  map.on("resize", function () {
    updatePopupPadding();
    var maxHeight = popupMaxHeight();
    markers.forEach(function (dot) { dot.getPopup().options.maxHeight = maxHeight; });
  });

  // The priority bands as plain text lines, built from what the API sends, so the
  // legend follows the settings in backend/core.py. Does nothing if it sent none.
  function updatePriorityLegend(bands) {
    if (!priorityLegendEl || !Array.isArray(bands)) return;
    var list = bands.filter(function (b) {
      return b && typeof b.name === "string" && isFinite(Number(b.min));
    }).map(function (b) {
      return { name: b.name, min: Number(b.min) };
    }).sort(function (a, b) { return b.min - a.min; });
    priorityLegendEl.textContent = "";
    if (!list.length) return;
    var heading = document.createElement("b");
    heading.textContent = "Priority score";
    priorityLegendEl.appendChild(heading);
    list.forEach(function (b, i) {
      var above = i > 0 ? list[i - 1].min : null;       // the next band up starts here
      var range = above === null ? b.min + " and up"
        : (b.min <= 0 ? "under " + above : b.min + " to " + (above - 1));
      var line = document.createElement("div");
      var swatch = document.createElement("i");
      swatch.className = "sq " + bandClass(b.name);
      line.appendChild(swatch);
      line.appendChild(document.createTextNode(b.name + " " + range));
      priorityLegendEl.appendChild(line);
    });
  }

  function setBanner(text) {
    if (text) { banner.textContent = text; banner.classList.remove("hidden"); }
    else { banner.classList.add("hidden"); }
  }

  /* ---------- ward boundaries ---------- */

  function loadWards() {
    return fetch("data/wards.geojson", { cache: "no-cache" }).then(function (res) {
      if (!res.ok) throw new Error("missing");
      return res.json();
    }).then(function (geojson) {
      wardIndex = G.buildWardIndex(geojson);
      if (!wardIndex.length) throw new Error("empty");
      wardLayers = [];
      wardsLayer = L.geoJSON(geojson, {
        pane: "wards",
        style: wardStyle,
        onEachFeature: function (feature, layer) {
          wardLayers.push({ feature: feature, layer: layer });
          layer.bindTooltip(wardTooltip(feature), { sticky: true });
          layer.on("mouseover", function () { layer.setStyle({ weight: 2.5, color: "#111827" }); });
          layer.on("mouseout", function () { layer.setStyle(wardStyle(feature)); });
        }
      });
      if ($("layer-wards").checked) wardsLayer.addTo(map);
    }).catch(function () {
      $("layer-wards").checked = false;
      $("layer-wards").disabled = true;
      $("ward-colour").disabled = true;
      setBanner("Ward boundaries are not loaded: add the file frontend/data/wards.geojson (see the README). " +
                "The heatmap works without it, but ward names will not be shown.");
    });
  }

  /* ---------- ward colouring ---------- */

  var PLAIN_WARD = { color: "#2f5d8a", weight: 1, fillColor: "#2f5d8a", fillOpacity: 0.04 };

  function metricValue(feature) {
    var totals = wardTotals.get(feature);
    return totals ? METRICS[colourMode].value(totals) : 0;
  }

  function wardStyle(feature) {
    if (colourMode === "off") return PLAIN_WARD;
    var cls = G.classIndex(metricValue(feature), breaks);
    if (cls === 0) return PLAIN_WARD;     // nothing reported: leave it uncoloured
    return { color: "#6b7280", weight: 0.8, fillColor: G.HEAT_COLORS[cls], fillOpacity: 0.62 };
  }

  function wardTooltip(feature) {
    var head = "<b>" + G.escapeHtml(G.wardLabel(feature.properties)) + "</b>";
    if (!dataLoaded) return head;
    var t = wardTotals.get(feature);
    if (!t) return head + "<br>No reports";
    return head + "<br>" + t.reports + (t.reports === 1 ? " report" : " reports") + " &middot; " +
           t.hotspots + (t.hotspots === 1 ? " hotspot" : " hotspots") +
           "<br>longest open " + G.escapeHtml(G.formatDuration(t.longestDays)) +
           (t.maxPriority > 0 ? "<br>highest priority " + Math.round(t.maxPriority) : "");
  }

  function updateWardLegend() {
    if (!wardLegendEl) return;
    if (colourMode === "off" || !breaks) {
      wardLegendEl.innerHTML = colourMode === "off" ? "" :
        "<b>Wards</b><div class='fine'>Nothing reported yet.</div>";
      return;
    }
    var m = METRICS[colourMode];
    var rows = [];
    function row(cls, text) {
      return "<i class='sq' style='background:" + G.HEAT_COLORS[cls] + "'></i>" + G.escapeHtml(text) + "<br>";
    }
    // Highest first, and skip a class if no ward falls in it.
    if (breaks.max > breaks.mid) rows.push(row(3, "over " + m.show(breaks.mid)));
    if (breaks.mid > breaks.low) rows.push(row(2, "over " + m.show(breaks.low) + " to " + m.show(breaks.mid)));
    rows.push(row(1, "up to " + m.show(breaks.low)));
    wardLegendEl.innerHTML = "<b>Wards: " + G.escapeHtml(m.name.toLowerCase()) + "</b><br>" + rows.join("") +
      "<div class='fine'>Uncoloured = no reports. That does not mean the ward is clean: people may simply not have reported.</div>";
  }

  // Recompute class limits and repaint every ward (also refreshes the tooltips).
  function repaintWards() {
    breaks = null;
    if (colourMode !== "off") {
      breaks = G.classBreaks(wardLayers.map(function (w) { return metricValue(w.feature); }));
    }
    wardLayers.forEach(function (w) {
      w.layer.setStyle(wardStyle(w.feature));
      w.layer.setTooltipContent(wardTooltip(w.feature));
    });
    updateWardLegend();
  }

  /* ---------- hotspots ---------- */

  function safeUrl(url) {
    return typeof url === "string" && /^(https:\/\/|http:\/\/|\/)/.test(url) ? url : null;
  }

  // Band name -> CSS class, from the whitelist only (anything unknown gets the plain Low look).
  function bandClass(name) {
    return Object.prototype.hasOwnProperty.call(BAND_CLASS, name) ? BAND_CLASS[name] : "band-low";
  }

  function wardTextFor(h) {
    var ward = G.findWard(wardIndex, h.lat, h.lng);
    return ward ? G.wardLabel(ward.properties)
                : (wardIndex.length ? "Outside the ward boundaries" : "Ward not available");
  }

  function categoryText(h) {
    return h.category === "burning" ? "Waste being burned" : "Garbage dump";
  }

  // A number from the API as whole-number text, or "?" if it is not a usable number.
  function whole(value) {
    var n = Number(value);
    return isFinite(n) ? String(Math.round(n)) : "?";
  }

  function reporterText(h) {
    var n = Number(h.reporters);
    return isFinite(n) ? n + (n === 1 ? " reporter" : " reporters") : "reporters unknown";
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // The AI photo check in plain words, from the hotspot's aiCheck summary.
  // Returns { lines: [...], faces: n, severity: line or "", reason: text }, or null for old reports without a check.
  // Words carry the meaning, never colour alone. Every value is shown through textContent or G.escapeHtml.
  function aiInfo(h) {
    var ai = h && h.aiCheck;
    if (!ai || typeof ai !== "object") return null;
    var lines = [];
    var waste = Number(ai.wasteConfidence), fire = Number(ai.fireConfidence);
    // Say what the AI saw. The same cut-offs as backend/core.py decide which label counts (text only, no scoring).
    var seenWaste = waste >= 50, seenFire = fire >= 50;
    if (ai.status === "verified") {
      var bits = [];
      if (waste >= 75) bits.push("waste (" + whole(waste) + "%)");
      if (fire >= 80) bits.push("fire or smoke (" + whole(fire) + "%)");
      lines.push(bits.length === 0 ? "Photo check: AI check passed"
        : bits.length === 2 ? "Photo check: AI sees " + bits[0] + " and " + bits[1]
        : waste >= 75 ? "Photo check: AI confirms " + bits[0] : "Photo check: AI sees " + bits[0]);
    } else if (ai.status === "unverified") {
      lines.push("Photo check: AI could not fully confirm");
      if (seenWaste) lines.push("AI sees some waste (" + whole(waste) + "%)");
      if (seenFire) lines.push("AI sees some fire or smoke (" + whole(fire) + "%)");
    } else if (ai.status === "unclear") {
      lines.push(seenFire ? "Photo check: AI does not see waste" : "Photo check: AI does not see waste or fire");
      if (seenFire) lines.push("AI sees fire or smoke (" + whole(fire) + "%)");
    } else {
      lines.push("Photo check: not available");
    }
    var faces = Number(ai.facesVisible);
    faces = isFinite(faces) && faces > 0 ? Math.round(faces) : 0;
    if (faces > 0) lines.push("Photo may show people (" + faces + (faces === 1 ? " face)" : " faces)"));
    var sev = Number(ai.severity);
    var severity = ai.severity !== null && ai.severity !== undefined && isFinite(sev) && sev >= 1 && sev <= 5
      ? "AI severity " + Math.round(sev) + " of 5 (experimental)" : "";
    var reason = typeof ai.reason === "string" ? ai.reason : "";
    return { lines: lines, faces: faces, severity: severity, reason: reason };
  }
  // Everything that comes from the API goes through G.escapeHtml; classes come from whitelists.
  function popupHtml(h) {
    var ai = aiInfo(h);
    var aiBlock = "";
    if (ai) {
      aiBlock = "<ul class='ai'>" + ai.lines.concat(ai.severity ? [ai.severity] : []).map(function (line) {
        return "<li>" + G.escapeHtml(line) + "</li>";
      }).join("") + "</ul>" +
        (ai.reason ? "<div class='ai-reason'>AI note: " + G.escapeHtml(ai.reason) + "</div>" : "");
    }
    var facesNotice = ai && ai.faces > 0
      ? "<div class='faces-note'>Photos here may show people. Faces are not blurred yet, so share them with care.</div>" : "";
    var photos = (h.images || []).map(safeUrl).filter(Boolean).map(function (u) {
      return "<a href='" + G.escapeHtml(u) + "' target='_blank' rel='noopener'>" +
             "<img src='" + G.escapeHtml(u) + "' alt='Report photo' loading='lazy'></a>";
    }).join("");
    var hasScore = h.priority !== undefined && h.priority !== null && isFinite(Number(h.priority));
    var score = hasScore
      ? "<div class='prio'><b>Priority " + G.escapeHtml(whole(h.priority)) + " of 100</b> &middot; " +
        "<span class='band " + bandClass(h.priorityBand) + "'>" + G.escapeHtml(String(h.priorityBand)) + "</span></div>"
      : "";
    var why = "";
    if (Array.isArray(h.priorityBreakdown) && h.priorityBreakdown.length) {
      why = "<table class='why'><caption>Why this rank</caption>" +
        h.priorityBreakdown.map(function (part) {
          part = part || {};
          return "<tr><th scope='row'>" + G.escapeHtml(String(part.label)) + "</th>" +
                 "<td>" + G.escapeHtml(whole(part.points) + " / " + whole(part.max)) + "</td></tr>";
        }).join("") + "</table>";
    }
    var reporters = isFinite(Number(h.reporters)) && h.reporters !== null
      ? "<tr><td>Reporters</td><td>" + G.escapeHtml(whole(h.reporters)) + "</td></tr>" : "";
    return "<div class='popup'>" +
      "<h3>Garbage hotspot</h3>" +
      "<div class='ward'>" + G.escapeHtml(wardTextFor(h)) + "</div>" +
      "<div class='big'>Open for " + G.escapeHtml(G.formatDuration(h.daysOpen)) + "</div>" +
      score +
      "<table>" +
        "<tr><td>Reported as</td><td>" + G.escapeHtml(categoryText(h)) + "</td></tr>" +
        "<tr><td>First reported</td><td>" + G.escapeHtml(G.formatDateTime(h.firstReportedAt)) + "</td></tr>" +
        "<tr><td>Latest report</td><td>" + G.escapeHtml(G.formatDateTime(h.lastReportedAt)) + "</td></tr>" +
        "<tr><td>First to latest</td><td>" + G.escapeHtml(G.formatDuration(h.reportedSpanDays)) + "</td></tr>" +
        "<tr><td>Reports</td><td>" + G.escapeHtml(h.reportCount) + "</td></tr>" +
        reporters +
      "</table>" +
      why +
      aiBlock +
      facesNotice +
      (photos ? "<div class='photos'>" + photos + "</div>" : "") +
      (h.demo ? "<div class='demo'>Demo data, not a real report." + (ai ? " The AI results shown here are made up." : "") + "</div>" : "") +
      "</div>";
  }

  // Heat strength per open hotspot. Cleared hotspots never glow. The raw weight is the priority (default),
  // days open (capped at 30) or the report count. It is then divided by the largest weight in this set, so the
  // top hotspot always maps to 1.0 (the red end) and the rest are relative to it. The floor keeps weak ones visible.
  function heatPoints(spots) {
    var open = spots.filter(function (h) { return h.status !== "cleared"; });
    var raw = open.map(function (h) {
      var w = heatMode === "age" ? Math.min(Math.max(Number(h.daysOpen) || 0, 0), 30) / 30
        : heatMode === "reports" ? Math.max(Number(h.reportCount) || 0, 0)
        : Math.min(Math.max(G.priorityOf(h), 0), 100) / 100;
      return isFinite(w) ? w : 0;
    });
    var top = raw.reduce(function (m, w) { return Math.max(m, w); }, 0);
    return open.map(function (h, i) {
      return [h.lat, h.lng, top > 0 ? Math.max(HEAT_FLOOR, raw[i] / top) : HEAT_FLOOR];
    });
  }

  /* ---------- clean first panel ---------- */

  // The top hotspots as a list of real buttons. Built with textContent only.
  function renderCleanFirst(spots) {
    var list = $("cf-list");
    list.textContent = "";
    var top = G.topByPriority(spots, TOP_N);
    $("cf-empty").classList.toggle("hidden", top.length > 0);
    top.forEach(function (h, i) {
      var burning = h.category === "burning";
      var button = el("button", "cf-item");
      button.type = "button";
      button.appendChild(el("span", "cf-rank", String(i + 1)));

      var main = el("span", "cf-main");
      main.appendChild(el("span", "cf-ward", wardTextFor(h)));
      main.appendChild(el("span", "cf-meta", "Open for " + G.formatDuration(h.daysOpen) + ", " + reporterText(h)));
      var ai = aiInfo(h);
      if (ai) main.appendChild(el("span", "cf-ai", ai.lines[0] + (ai.faces > 0 ? ", may show people" : "")));
      button.appendChild(main);

      var side = el("span", "cf-side");
      side.appendChild(el("span", "band " + bandClass(h.priorityBand),
        "Priority " + whole(h.priority) + (h.priorityBand ? ", " + String(h.priorityBand) : "")));
      var cat = el("span", burning ? "cf-cat burning" : "cf-cat");
      if (burning) {
        var flame = el("span", "cf-flame", "\uD83D\uDD25");   // decoration only: the word carries the meaning
        flame.setAttribute("aria-hidden", "true");
        cat.appendChild(flame);
        cat.appendChild(document.createTextNode(" Burning"));
      } else {
        cat.textContent = "Dump";
      }
      side.appendChild(cat);
      button.appendChild(side);

      button.addEventListener("click", function () { openHotspot(h); });
      var item = el("li");
      item.appendChild(button);
      list.appendChild(item);
    });
  }

  // Fly to a hotspot and open its popup once the map has stopped moving.
  function openHotspot(h) {
    var marker = markers.get(h);
    if (!marker) return;
    if (!$("layer-spots").checked) {      // the popup belongs to the dot, so make sure dots are showing
      $("layer-spots").checked = true;
      spotsLayer.addTo(map);
      updatePresetButtons();
    }
    if (matches(NARROW) && $("cf-toggle").getAttribute("aria-expanded") === "true") {
      setPanelOpen(false);        // otherwise the list would sit on top of the popup
      $("cf-toggle").focus();     // the row that had focus is hidden now, so keep keyboard users in place
    }
    if (pendingOpen) map.off("moveend", pendingOpen);
    var zoom = Math.max(map.getZoom(), 16);
    var target = L.latLng(h.lat, h.lng);
    var opener = function () {
      // Other animations (the first fit to the data, a drag) also end with moveend.
      // Only open the popup once the map has landed on this hotspot.
      if (map.getZoom() !== zoom || map.getCenter().distanceTo(target) > 5) return;
      map.off("moveend", opener);
      if (pendingOpen === opener) pendingOpen = null;
      marker.openPopup();
    };
    pendingOpen = opener;
    map.on("moveend", opener);            // registered before moving, so the end of the move is never missed
    setTimeout(function () {              // give up if the officer took over the map meanwhile
      if (pendingOpen === opener) { map.off("moveend", opener); pendingOpen = null; }
    }, 5000);
    if (matches("(prefers-reduced-motion: reduce)")) {
      map.setView([h.lat, h.lng], zoom, { animate: false });
    } else {
      map.flyTo([h.lat, h.lng], zoom, { duration: 0.8 });
    }
  }

  function matches(query) {
    return !!(window.matchMedia && window.matchMedia(query).matches);
  }

  function setPanelOpen(open) {
    $("cf-toggle").setAttribute("aria-expanded", open ? "true" : "false");
    $("cf-body").classList.toggle("hidden", !open);
    $("clean-first").classList.toggle("cf-collapsed", !open);
    updatePopupPadding();
  }

  function render(data) {
    var spots = data.hotspots || [];
    $("stat-reports").textContent = data.totalReports;
    $("stat-hotspots").textContent = spots.length;
    $("stat-oldest").textContent = spots.length ? G.formatDuration(G.longestOpenDays(spots)) : "-";
    $("updated").textContent = "updated " +
      new Date(data.generatedAt).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });

    wardTotals = G.wardStats(wardIndex, spots).byWard;
    dataLoaded = true;
    repaintWards();

    spotsLayer.clearLayers();
    markers.clear();
    currentSpots = spots;
    syncHeat();

    var maxHeight = popupMaxHeight();
    // Lowest priority first, so the most urgent dots are drawn on top.
    spots.slice().sort(function (a, b) { return G.priorityOf(a) - G.priorityOf(b); }).forEach(function (h) {
      var burning = h.category === "burning";
      var dot = L.circleMarker([h.lat, h.lng], {
        pane: "spots",
        radius: Math.min(16, 7 + Math.sqrt(h.reportCount) * 2),
        // Burning gets a dashed dark ring (a shape, not just a colour). The fill is still the age.
        color: burning ? "#111827" : "#ffffff", weight: burning ? 3 : 2, dashArray: burning ? "4 3" : null,
        fillColor: G.ageColor(h.daysOpen), fillOpacity: 0.92
      }).bindPopup(popupHtml(h), {
        maxWidth: 300, maxHeight: maxHeight,
        autoPanPaddingTopLeft: popupPadTopLeft,
        autoPanPaddingBottomRight: popupPadBottomRight
      }).addTo(spotsLayer);
      markers.set(h, dot);
    });

    renderCleanFirst(spots);
    updatePriorityLegend(data.priorityBands);

    if (firstLoad && spots.length) {
      var bounds = L.latLngBounds(spots.map(function (h) { return [h.lat, h.lng]; }));
      map.fitBounds(bounds.pad(0.15), { maxZoom: 14 });
    }
    firstLoad = false;
  }

  function load() {
    return fetch("/api/hotspots", { headers: { "x-officer-key": officerKey } }).then(function (res) {
      if (res.status === 401) { var e = new Error("auth"); e.auth = true; throw e; }
      if (!res.ok) throw new Error("Could not load reports (error " + res.status + ").");
      return res.json();
    }).then(function (data) {
      loginEl.classList.add("hidden");
      sessionStorage.setItem(KEY_STORE, officerKey);
      render(data);
    }).catch(function (err) {
      if (err.auth) {
        sessionStorage.removeItem(KEY_STORE);
        officerKey = "";
        loginEl.classList.remove("hidden");
        loginError.textContent = "That passcode was not accepted.";
        loginError.classList.remove("hidden");
        return;
      }
      setBanner(err.message === "Failed to fetch"
        ? "Could not reach the server. Check your connection and press Refresh."
        : err.message);
    });
  }

  // The heat plugin draws on a canvas the size of the map and throws if that size is 0
  // (map hidden or squeezed out by the layout). So the layer only sits on the map while the
  // map has a real size. Every heat change goes through syncHeat, which rebuilds it from
  // currentSpots and heatMode, or takes it off until the next size change.
  function mapHasSize() {
    var el = map.getContainer();
    return el.clientWidth > 0 && el.clientHeight > 0;
  }
  function dropHeat() {
    if (!heatLayer) return;
    if (heatLayer._frame) { L.Util.cancelAnimFrame(heatLayer._frame); heatLayer._frame = null; }
    if (map.hasLayer(heatLayer)) map.removeLayer(heatLayer);
    heatLayer = null;
  }
  // Blobs grow with the zoom so they never shrink to dots when zooming in (pixels, not metres).
  // At city zoom (about 10 to 11) 28 to 32 px blobs overlap into one surface instead of separate specks.
  function heatRadius() {
    return Math.max(28, Math.min(64, 28 + 4 * (map.getZoom() - 10)));
  }
  function updateHeatLegendText() {
    var ends = HEAT_ENDS[heatMode] || HEAT_ENDS.priority;
    heatLegendLow.textContent = ends[0];
    heatLegendHigh.textContent = ends[1];
  }
  function syncHeat() {
    dropHeat();
    var on = $("layer-heat").checked;
    if (heatLegendEl) heatLegendEl.classList.toggle("hidden", !on);
    if (!dataLoaded || !on || !mapHasSize()) return;
    try {
      map.invalidateSize();
      var radius = heatRadius();
      // maxZoom 0: leaflet.heat thins every point by 2^(maxZoom - zoom). That makes all blobs the same flat
      // minimum opacity at city zoom, so the weights would not show. The radius already follows the zoom.
      heatLayer = L.heatLayer(heatPoints(currentSpots), {
        radius: radius, blur: Math.round(radius * 0.8), maxZoom: 0, max: 1, minOpacity: 0.25,
        gradient: { 0.0: HEAT_GRADIENT_STOPS[0], 0.25: HEAT_GRADIENT_STOPS[1], 0.5: HEAT_GRADIENT_STOPS[2],
                    0.75: HEAT_GRADIENT_STOPS[3], 1.0: HEAT_GRADIENT_STOPS[4] }
      });
      heatLayer.addTo(map);
    } catch (err) {
      if (!/getImageData|source (height|width)/i.test(String(err && err.message))) throw err;
      console.warn("Heatmap skipped: the map has no size yet. It will draw when it does.");
      dropHeat();
    }
  }
  // Resize, zoom and size changes arrive in bursts: redraw once per frame.
  var heatFrame = 0;
  function scheduleHeat() {
    if (heatFrame) return;
    heatFrame = window.requestAnimationFrame(function () { heatFrame = 0; syncHeat(); });
  }
  window.addEventListener("resize", scheduleHeat);
  map.on("zoomend", scheduleHeat);
  if (window.ResizeObserver) new ResizeObserver(scheduleHeat).observe(map.getContainer());

  /* ---------- view presets ---------- */

  // Each preset is the state of four controls. The buttons read from those controls too, so a preset shows as
  // pressed only while the controls still match it, and moving a toggle by hand un-presses it.
  var PRESETS = {
    "priority-heat": { heat: true,  mode: "priority", spots: true, colour: "off" },
    "ward-heat":     { heat: false, mode: null,       spots: true, colour: "priority" },
    "dots-only":     { heat: false, mode: null,       spots: true, colour: "off" }
  };
  function presetMatches(p) {
    return $("layer-heat").checked === p.heat && $("layer-spots").checked === p.spots &&
      $("ward-colour").value === p.colour && (p.mode === null || heatMode === p.mode) &&
      (p.colour === "off" || $("layer-wards").checked);
  }
  function updatePresetButtons() {
    Object.keys(PRESETS).forEach(function (name) {
      var btn = $("preset-" + name);
      if (btn) btn.setAttribute("aria-pressed", presetMatches(PRESETS[name]) ? "true" : "false");
    });
  }
  function setControl(id, prop, value) {
    var node = $(id);
    if (node[prop] === value) return;
    node[prop] = value;
    node.dispatchEvent(new Event("change"));
  }
  function applyPreset(name) {
    var p = PRESETS[name];
    if (!p) return;
    setControl("layer-spots", "checked", p.spots);
    if (p.mode !== null) setControl("heat-mode", "value", p.mode);
    if (p.colour !== "off" && !$("layer-wards").disabled) setControl("layer-wards", "checked", true);
    setControl("ward-colour", "value", p.colour);
    setControl("layer-heat", "checked", p.heat);
    updatePresetButtons();
  }

  /* ---------- controls ---------- */

  loginForm.addEventListener("submit", function (ev) {
    ev.preventDefault();
    officerKey = keyInput.value.trim();
    loginError.classList.add("hidden");
    keyInput.value = "";
    load();
  });

  $("refresh-btn").addEventListener("click", load);

  $("layer-heat").addEventListener("change", function () { syncHeat(); updatePresetButtons(); });
  $("heat-mode").addEventListener("change", function (ev) {
    heatMode = ev.target.value === "reports" || ev.target.value === "age" ? ev.target.value : "priority";
    updateHeatLegendText();
    syncHeat();    // same data, new weights: no refetch
    updatePresetButtons();
  });
  Object.keys(PRESETS).forEach(function (name) {
    $("preset-" + name).addEventListener("click", function () { applyPreset(name); });
  });
  $("cf-toggle").addEventListener("click", function () {
    setPanelOpen($("cf-toggle").getAttribute("aria-expanded") !== "true");
  });
  $("layer-spots").addEventListener("change", function (ev) {
    if (ev.target.checked) spotsLayer.addTo(map); else map.removeLayer(spotsLayer);
    updatePresetButtons();
  });
  $("layer-wards").addEventListener("change", function (ev) {
    if (!wardsLayer) return;
    if (ev.target.checked) wardsLayer.addTo(map); else map.removeLayer(wardsLayer);
    updatePresetButtons();
  });
  $("ward-colour").addEventListener("change", function (ev) {
    colourMode = ev.target.value;
    // Colouring lives on the ward layer, so make sure that layer is showing.
    if (colourMode !== "off" && wardsLayer && !$("layer-wards").checked) {
      $("layer-wards").checked = true;
      wardsLayer.addTo(map);
    }
    repaintWards();
    updatePresetButtons();
  });

  /* ---------- start ---------- */

  // On a phone the Clean first list would cover the map, so it starts closed there.
  setPanelOpen(!matches(PHONE));
  updatePresetButtons();

  // Wards first, so the popups can name the ward as soon as hotspots arrive.
  loadWards().then(function () {
    if (officerKey) load(); else loginEl.classList.remove("hidden");
  });
})();
