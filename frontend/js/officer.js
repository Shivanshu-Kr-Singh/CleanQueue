(function () {
  "use strict";

  var G = window.KoodaGeo;
  var KEY_STORE = "kooda-officer-key";
  var DEMO_STORE = "cleanqueue-show-demo";   // "0" = demo data hidden; anything else (or nothing) = shown
  var DELHI_CENTER = [28.6139, 77.2090];
  // Shown in the legend so nobody mistakes demo boundaries for the official ones.
  // Update (or set to "") when you swap in a different frontend/data/wards.geojson.
  var WARD_SOURCE_NOTE = "Ward boundaries: 2017 delimitation (demo)";

  var $ = function (id) { return document.getElementById(id); };
  var loginEl = $("login"), loginForm = $("login-form"), keyInput = $("key-input");
  var loginError = $("login-error"), banner = $("banner");

  var TOP_N = 10;                  // rows in the "Clean first" panel
  var POPUP_MAX_SHARE = 0.7;       // a popup scrolls instead of growing taller than this share of the map
  var LEGEND_OPEN_MIN_MAP_HEIGHT = 760;   // below this map height the legend details start closed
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
  var lastData = null;             // the last answer from the API, so a toggle needs no refetch
  var showDemo = readShowDemo();
  var PHOTO_MAX_SIDE = 1280;       // the after photo is shrunk like a citizen photo
  var PHOTO_MAX_BYTES = 2 * 1024 * 1024 - 4096;   // the server accepts 2 MiB; stay a little under
  var NOTE_MAX = 200;
  var CLEARED_ICON = L.divIcon({
    className: "clr-icon",
    html: "<span class='clr-pin'>\u2713</span>",
    iconSize: [26, 26], iconAnchor: [13, 13], popupAnchor: [0, -12]
  });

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

  var statusLegendEl = null, wardLegendEl = null, priorityLegendEl = null, heatLegendEl = null, heatLegendLow = null, heatLegendHigh = null, legendDiv = null, legendToggle = null, legendTouched = false;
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
    // Everything below the heat bar sits behind a toggle: on a phone, or a short map, the full legend
    // would cover most of the map. It starts closed there and open on a roomy map.
    legendToggle = el("button", "legend-toggle");
    legendToggle.type = "button";
    var more = el("div", "legend-more");
    more.id = "legend-more";
    legendToggle.setAttribute("aria-controls", "legend-more");
    legendToggle.addEventListener("click", function () { legendTouched = true; setLegendOpen(legendToggle.getAttribute("aria-expanded") !== "true"); });
    div.appendChild(legendToggle);
    div.appendChild(more);
    legendDiv = div;
    L.DomEvent.disableClickPropagation(div);
    var dotLegend = el("div", "dot-legend-wrap");
    dotLegend.innerHTML =
      "<div class='dot-legend'>" +
      "<b>Dot colour: open for</b><br>" +
      "<i style='background:" + G.ageColor(0) + "'></i>under 3 days<br>" +
      "<i style='background:" + G.ageColor(5) + "'></i>3 to 14 days<br>" +
      "<i style='background:" + G.ageColor(20) + "'></i>over 14 days<br>" +
      "<i class='ring'></i>Dashed ring: waste being burned" +
      "</div>";
    more.appendChild(dotLegend);
    statusLegendEl = el("div", "status-legend");
    more.appendChild(statusLegendEl);
    updateStatusLegend();
    priorityLegendEl = document.createElement("div");
    priorityLegendEl.className = "priority-legend";
    more.appendChild(priorityLegendEl);
    wardLegendEl = document.createElement("div");
    wardLegendEl.className = "ward-legend";
    more.appendChild(wardLegendEl);
    if (WARD_SOURCE_NOTE) {
      var note = document.createElement("div");
      note.className = "fine";
      note.textContent = WARD_SOURCE_NOTE;
      more.appendChild(note);
    }
    autoLegend();
    return div;
  };
  legend.addTo(map);
  // Opens or closes the legend details and tells the Clean first panel how much room the legend takes.
  function setLegendOpen(open) {
    if (!legendDiv) return;
    legendDiv.classList.toggle("legend-collapsed", !open);
    legendToggle.setAttribute("aria-expanded", open ? "true" : "false");
    legendToggle.textContent = open ? "Hide legend details" : "Show legend details (dots, cleared, scores)";
    updateLegendReserve();
  }
  // Until the officer uses the toggle, the legend follows the map size: closed on a phone or a short map.
  function autoLegend() {
    if (!legendTouched) setLegendOpen(!matches(PHONE) && map.getSize().y >= LEGEND_OPEN_MIN_MAP_HEIGHT);
  }
  function updateLegendReserve() {
    if (!legendDiv) return;
    var more = legendDiv.querySelector(".legend-more");
    var wrap = map.getContainer().parentNode;
    // The open legend may not push into the Clean first panel's minimum height (10rem, or just its header
    // when closed): past that room the details scroll inside the legend.
    more.style.maxHeight = "";
    var panelOpen = $("cf-toggle").getAttribute("aria-expanded") === "true";
    var room = map.getSize().y - (panelOpen ? 160 : 44) - 56;
    var over = legendDiv.offsetHeight - Math.max(room, 100);
    if (over > 0 && more.offsetHeight > over + 60) more.style.maxHeight = (more.offsetHeight - over) + "px";
    if (wrap && wrap.style) wrap.style.setProperty("--legend-h", legendDiv.offsetHeight + "px");
  }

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

  if (window.ResizeObserver && legendDiv) new ResizeObserver(updateLegendReserve).observe(legendDiv);
  map.on("resize", function () {
    autoLegend();
    updateLegendReserve();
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
  function chronicText(h) {
    var n = Math.max(1, Math.round(Number(h.timesCleared) || 1));
    return "Chronic spot: came back after being cleared " + n + (n === 1 ? " time" : " times");
  }

  // Text tags: words, so the meaning never rests on colour. Used by popups; rows build the same words with el().
  function tagsHtml(h) {
    var out = "";
    if (h.status === "cleared") out += "<span class='tag tag-cleared'>\u2713 Cleared</span> ";
    if (h.demo) out += "<span class='tag tag-demo'>Demo</span> ";
    if (Number(h.timesCleared) >= 1) out += "<span class='tag tag-chronic'>" + G.escapeHtml(chronicText(h)) + "</span>";
    return out ? "<div class='tags'>" + out + "</div>" : "";
  }

  // The after photo check in plain words (clear, still_waste, unclear, unavailable), or "" when there is none.
  function afterCheckText(ac) {
    if (!ac || typeof ac !== "object") return "";
    var waste = whole(Number(ac.wasteConfidence));
    var text = ac.status === "clear" ? "After photo check: AI sees no waste"
      : ac.status === "still_waste" ? "After photo check: AI still sees waste (" + waste + "%)"
      : ac.status === "unclear" ? "After photo check: AI is not sure (" + waste + "% waste)"
      : "After photo check: not available";
    var faces = Number(ac.facesVisible);
    return faces > 0 ? text + ". Photo may show people" : text;
  }

  function clearedPopupHtml(h) {
    var photo = safeUrl(h.afterImage);
    var photoHtml = photo
      ? "<div class='photos'><a href='" + G.escapeHtml(photo) + "' target='_blank' rel='noopener'>" +
        "<img src='" + G.escapeHtml(photo) + "' alt='After photo' loading='lazy'></a></div>" : "";
    var acText = afterCheckText(h.afterCheck);
    var note = typeof h.note === "string" && h.note ? "<div class='note'>Note: " + G.escapeHtml(h.note) + "</div>" : "";
    var reporters = isFinite(Number(h.reporters)) && h.reporters !== null
      ? "<tr><td>Reporters</td><td>" + G.escapeHtml(whole(h.reporters)) + "</td></tr>" : "";
    return "<div class='popup'>" +
      "<h3>Cleared hotspot</h3>" +
      "<div class='ward'>" + G.escapeHtml(wardTextFor(h)) + "</div>" +
      tagsHtml(h) +
      "<div class='big'>Cleared after " + G.escapeHtml(G.formatDuration(h.daysToClear)) + "</div>" +
      "<table>" +
        "<tr><td>Cleared on</td><td>" + G.escapeHtml(G.formatDateTime(h.clearedAt)) + "</td></tr>" +
        "<tr><td>First reported</td><td>" + G.escapeHtml(G.formatDateTime(h.firstReportedAt)) + "</td></tr>" +
        "<tr><td>Reported as</td><td>" + G.escapeHtml(categoryText(h)) + "</td></tr>" +
        "<tr><td>Reports</td><td>" + G.escapeHtml(h.reportCount) + "</td></tr>" +
        reporters +
      "</table>" +
      note + photoHtml +
      (acText ? "<div class='ai-reason'>" + G.escapeHtml(acText) + "</div>" : "") +
      "<div class='popup-actions' data-actions></div>" +
      (h.demo ? "<div class='demo'>Demo data, not a real clearing.</div>" : "") +
      "</div>";
  }

  // The popup as a real element, so the Mark as cleared / Undo button can carry its own click handler.
  // Everything stored in the data is escaped before it goes into the HTML string.
  function popupNode(h) {
    var node = document.createElement("div");
    node.innerHTML = h.status === "cleared" ? clearedPopupHtml(h) : popupHtml(h);
    var slot = node.querySelector("[data-actions]");
    if (slot) {
      var cleared = h.status === "cleared";
      var button = el("button", cleared ? "act secondary" : "act", cleared ? "Undo" : "Mark as cleared");
      button.type = "button";
      button.addEventListener("click", function () {
        if (cleared) undoClear(h, button); else openClearDialog(h, button);
      });
      slot.appendChild(button);
    }
    return node;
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
      tagsHtml(h) +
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
      (h.handPlaced ? "<div class='hand-note'>Location placed by hand</div>" : "") +
      why +
      aiBlock +
      facesNotice +
      (photos ? "<div class='photos'>" + photos + "</div>" : "") +
      "<div class='popup-actions' data-actions></div>" +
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

      if (h.demo) main.appendChild(el("span", "tag tag-demo", "Demo"));
      if (Number(h.timesCleared) >= 1) main.appendChild(el("span", "tag tag-chronic", chronicText(h)));

      button.addEventListener("click", function () { openHotspot(h); });
      var item = el("li");
      item.appendChild(button);
      var clear = el("button", "cf-clear", "Mark as cleared");
      clear.type = "button";
      clear.setAttribute("aria-label", "Mark as cleared: " + wardTextFor(h) + ", rank " + (i + 1));
      clear.addEventListener("click", function () { openClearDialog(h, clear); });
      item.appendChild(clear);
      list.appendChild(item);
    });
  }

  // The last few clears, newest first. A row flies to the green tick and opens its popup (with Undo).
  var RECENT_N = 5;
  function renderRecentlyCleared(cleared) {
    var list = $("rc-list");
    list.textContent = "";
    var recent = cleared.slice().sort(function (a, b) {
      return String(b.clearedAt).localeCompare(String(a.clearedAt));
    }).slice(0, RECENT_N);
    $("rc-empty").classList.toggle("hidden", recent.length > 0);
    recent.forEach(function (h) {
      var button = el("button", "cf-item rc-item");
      button.type = "button";
      button.appendChild(el("span", "cf-rank", "\u2713"));
      var main = el("span", "cf-main");
      main.appendChild(el("span", "cf-ward", wardTextFor(h)));
      main.appendChild(el("span", "cf-meta", "Cleared after " + G.formatDuration(h.daysToClear) + ", " + G.formatDateTime(h.clearedAt)));
      if (h.demo) main.appendChild(el("span", "tag tag-demo", "Demo"));
      if (Number(h.timesCleared) >= 1) main.appendChild(el("span", "tag tag-chronic", chronicText(h)));
      button.appendChild(main);
      button.appendChild(el("span", "tag tag-cleared", "Cleared"));
      button.addEventListener("click", function () { openHotspot(h); });
      var item = el("li");
      item.appendChild(button);
      list.appendChild(item);
    });
  }

  // Fly to a hotspot and open its popup once the map has stopped moving.
  function openHotspot(h) {
    var marker = markers.get(h);
    if (!marker && h.status === "cleared" && !$("layer-cleared").checked) {
      $("layer-cleared").checked = true;      // a cleared tick is hidden: show them so there is something to open
      renderView();
      marker = markers.get(h);
    }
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
    updateLegendReserve();
  }

  function readShowDemo() {
    try { return window.localStorage.getItem(DEMO_STORE) !== "0"; } catch (e) { return true; }
  }

  function updateStatusLegend() {
    if (!statusLegendEl) return;
    statusLegendEl.textContent = "";
    function line(swatch, text) {
      var row = el("div");
      row.appendChild(swatch);
      row.appendChild(document.createTextNode(text));
      statusLegendEl.appendChild(row);
    }
    if ($("layer-cleared").checked) line(el("i", "clr-sw", "\u2713"), "Cleared (green square with a tick)");
    line(el("span", "tag tag-chronic", "Chronic spot"), " came back after being cleared");
    if (showDemo) line(el("span", "tag tag-demo", "Demo"), " made-up data");
  }

  function setStat(id, text, value) {
    var node = $(id);
    node.textContent = text;
    node.setAttribute("data-value", value === null || value === undefined ? "" : String(value));
  }

  // Leaflet circle markers are SVG paths with no tab stop. Give each open dot one, so a keyboard user can
  // open its popup (and reach Mark as cleared) for spots that are not among the ten Clean first rows.
  function makeDotKeyboardOperable(dot, h) {
    function setUp() {
      var el = dot.getElement && dot.getElement();
      if (!el || el.getAttribute("tabindex")) return;
      el.setAttribute("tabindex", "0");
      el.setAttribute("role", "button");
      el.setAttribute("aria-label", "Open hotspot, priority " + G.priorityOf(h) + (h.category === "burning" ? ", burning" : ""));
      el.addEventListener("keydown", function (ev) {
        if (ev.key !== "Enter" && ev.key !== " ") return;
        ev.preventDefault();
        dot.openPopup();
        var popup = dot.getPopup();
        var node = popup && popup.getElement();
        var first = node && node.querySelector("button, a[href]");
        if (first) first.focus();
      });
    }
    dot.on("add", setUp);       // again after the layer is hidden and shown
    setUp();                    // the dot is usually on the map already
  }
  // Draws everything from the last answer. Used for a new answer and for the toggles (Show cleared, Show demo data),
  // so it never moves the map. Hotspots the officer chose to hide as demo are left out of every number and list.
  function renderView() {
    var data = lastData;
    if (!data) return;
    var all = data.hotspots || [];
    var spots = showDemo ? all : all.filter(function (h) { return !h.demo; });
    var open = spots.filter(function (h) { return h.status !== "cleared"; });
    var cleared = spots.filter(function (h) { return h.status === "cleared"; });
    var stats = G.computeStats(spots, data.generatedAt);

    var reports = showDemo ? data.totalReports
      : spots.reduce(function (sum, h) { return sum + (Number(h.reportCount) || 0); }, 0);
    $("stat-reports").textContent = reports;
    $("stat-hotspots").textContent = open.length;
    $("stat-oldest").textContent = open.length ? G.formatDuration(G.longestOpenDays(open)) : "-";
    $("updated").textContent = "updated " +
      new Date(data.generatedAt).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
    setStat("st-open", String(stats.open), stats.open);
    setStat("st-cleared7", String(stats.clearedLast7Days), stats.clearedLast7Days);
    setStat("st-median", stats.medianDaysToClear === null ? "-" : G.formatDuration(stats.medianDaysToClear), stats.medianDaysToClear);
    setStat("st-chronic", String(stats.chronicSpots), stats.chronicSpots);
    $("cf-empty").textContent = showDemo ? "No hotspots yet." : "No real reports yet (demo data is hidden).";

    wardTotals = G.wardStats(wardIndex, open).byWard;      // wards are coloured by open hotspots only
    dataLoaded = true;
    repaintWards();

    spotsLayer.clearLayers();
    markers.clear();
    currentSpots = spots;
    syncHeat();

    var maxHeight = popupMaxHeight();
    var popupOptions = {
      maxWidth: 300, maxHeight: maxHeight,
      autoPanPaddingTopLeft: popupPadTopLeft,
      autoPanPaddingBottomRight: popupPadBottomRight
    };
    // Cleared ticks first, then open dots with the lowest priority first, so the most urgent dots are drawn on top.
    if ($("layer-cleared").checked) {
      cleared.forEach(function (h) {
        var tick = L.marker([h.lat, h.lng], { pane: "spots", icon: CLEARED_ICON, title: "Cleared hotspot", alt: "Cleared hotspot" })
          .bindPopup(popupNode(h), popupOptions).addTo(spotsLayer);
        markers.set(h, tick);
      });
    }
    open.slice().sort(function (a, b) { return G.priorityOf(a) - G.priorityOf(b); }).forEach(function (h) {
      var burning = h.category === "burning";
      var dot = L.circleMarker([h.lat, h.lng], {
        pane: "spots",
        radius: Math.min(16, 7 + Math.sqrt(h.reportCount) * 2),
        // Burning gets a dashed dark ring (a shape, not just a colour). The fill is still the age.
        color: burning ? "#111827" : "#ffffff", weight: burning ? 3 : 2, dashArray: burning ? "4 3" : null,
        fillColor: G.ageColor(h.daysOpen), fillOpacity: 0.92
      }).bindPopup(popupNode(h), popupOptions).addTo(spotsLayer);
      makeDotKeyboardOperable(dot, h);
      markers.set(h, dot);
    });

    renderCleanFirst(open);
    renderRecentlyCleared(cleared);
    updatePriorityLegend(data.priorityBands);
    updateStatusLegend();

    if (firstLoad && spots.length) {
      var bounds = L.latLngBounds(spots.map(function (h) { return [h.lat, h.lng]; }));
      map.fitBounds(bounds.pad(0.15), { maxZoom: 14 });
      firstLoad = false;      // later loads and toggles never move the map
    }
  }

  function render(data) {
    lastData = data;
    renderView();
  }

  function showLogin() {
    sessionStorage.removeItem(KEY_STORE);
    officerKey = "";
    loginEl.classList.remove("hidden");
    loginError.textContent = "That passcode was not accepted.";
    loginError.classList.remove("hidden");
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
      if (err.auth) { showLogin(); return; }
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

  /* ---------- mark as cleared and undo ---------- */

  var toastTimer = 0;
  // One message for everybody: the hidden live region is what a screen reader announces, the toast is the same words on screen.
  function announce(text) {
    $("live").textContent = "";
    window.setTimeout(function () { $("live").textContent = text; }, 30);   // a changed text is announced again
    var toast = $("toast");
    toast.textContent = text;
    toast.classList.remove("hidden");
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () { toast.classList.add("hidden"); }, 9000);
  }

  // POST to a hotspot action with the officer key. Resolves { status, body } for any answer the server gives.
  function postAction(hotspotId, action, payload) {
    return fetch("/api/hotspots/" + encodeURIComponent(hotspotId) + "/" + action, {
      method: "POST",
      headers: { "x-officer-key": officerKey, "content-type": "application/json" },
      body: JSON.stringify(payload || {})
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        return { status: res.status, body: body && typeof body === "object" ? body : {} };
      });
    });
  }

  function errorText(result, fallback) {
    var msg = result.body && typeof result.body.error === "string" ? result.body.error : "";
    return msg || fallback + " (error " + result.status + ").";
  }

  var cd = { hotspot: null, opener: null, busy: false, image: null, previewUrl: null, token: 0 };
  var modal = $("clear-modal");

  function dialogSummary() {
    var h = cd.hotspot;
    if (!h) return "";
    var n = Number(h.reportCount);
    return "Hotspot in " + wardTextFor(h) + ": open for " + G.formatDuration(h.daysOpen) + ", " +
      (isFinite(n) ? n : "?") + (n === 1 ? " report" : " reports") + ", priority " + whole(h.priority) + ". " +
      (cd.image ? "An after photo is attached." : "No after photo.") + " You can undo this later.";
  }
  function setDialogStatus(text, isError) {
    var node = $("cd-status");
    node.textContent = text;
    node.classList.toggle("error", !!isError);
  }
  function setBusy(busy) {
    cd.busy = busy;
    $("cd-confirm").disabled = busy;
    $("cd-note").disabled = busy;
    $("cd-photo").disabled = busy;
    $("cd-cancel").disabled = busy;
    $("cd-confirm").textContent = busy ? "Saving..." : "Confirm";
  }
  function resetPhoto() {
    cd.token++;
    cd.image = null;
    if (cd.previewUrl) { URL.revokeObjectURL(cd.previewUrl); cd.previewUrl = null; }
    $("cd-photo").value = "";
    $("cd-preview").removeAttribute("src");
    $("cd-preview").classList.add("hidden");
  }

  function openClearDialog(h, opener) {
    cd.hotspot = h;
    cd.opener = opener || null;
    resetPhoto();
    $("cd-note").value = "";
    setDialogStatus("", false);
    setBusy(false);
    $("cd-summary").textContent = dialogSummary();
    modal.classList.remove("hidden");
    $("cd-note").focus();
  }

  function closeDialog(returnFocus) {
    modal.classList.add("hidden");
    resetPhoto();
    var opener = cd.opener;
    cd.hotspot = null;
    cd.opener = null;
    if (returnFocus && opener && document.body.contains(opener)) opener.focus();
  }

  // Shrink the picked photo to a JPEG data URL under the server's size limit. Rejects if the browser cannot read it.
  function shrinkPhoto(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        if (!img.naturalWidth || !img.naturalHeight) { reject(new Error("unreadable")); return; }
        var scale = Math.min(1, PHOTO_MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
        var canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        var out = canvas.toDataURL("image/jpeg", 0.72);
        if (out.length * 0.75 > PHOTO_MAX_BYTES) out = canvas.toDataURL("image/jpeg", 0.5);
        if (out.length * 0.75 > PHOTO_MAX_BYTES) reject(new Error("too large")); else resolve(out);
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error("unreadable")); };
      img.src = url;
    });
  }

  $("cd-photo").addEventListener("change", function () {
    var file = this.files && this.files[0];
    cd.token++;
    var token = cd.token;
    cd.image = null;
    if (cd.previewUrl) { URL.revokeObjectURL(cd.previewUrl); cd.previewUrl = null; }
    $("cd-preview").classList.add("hidden");
    setDialogStatus("", false);
    $("cd-summary").textContent = dialogSummary();
    if (!file) return;
    shrinkPhoto(file).then(function (dataUrl) {
      if (token !== cd.token) return;       // a newer pick or a closed dialog
      cd.image = dataUrl;
      $("cd-preview").src = dataUrl;
      $("cd-preview").classList.remove("hidden");
      $("cd-summary").textContent = dialogSummary();
    }).catch(function (err) {
      if (token !== cd.token) return;
      $("cd-photo").value = "";
      setDialogStatus(err && err.message === "too large"
        ? "That photo is too large even after shrinking. Pick another or clear without a photo."
        : "That photo could not be read. Pick a JPEG or PNG, or clear without a photo.", true);
    });
  });

  $("cd-form").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var h = cd.hotspot;
    if (!h || cd.busy) return;
    var payload = {};
    var note = $("cd-note").value.trim();
    if (note) payload.note = note.slice(0, NOTE_MAX);
    if (cd.image) payload.image = cd.image;
    setBusy(true);
    setDialogStatus("Saving...", false);
    postAction(h.id, "clear", payload).then(function (result) {
      if (result.status === 401) { closeDialog(false); showLogin(); return; }
      if (result.status === 200) {
        var done = result.body.hotspot || {};
        var message = "Marked as cleared" +
          (isFinite(Number(done.daysToClear)) ? " after " + G.formatDuration(done.daysToClear) : "") + ".";
        var photoLine = afterCheckText(done.afterCheck);
        closeDialog(false);
        return load().then(function () {
          announce(message + (photoLine ? " " + photoLine + "." : "") + " Use Undo in the popup if this was a mistake.");
          $("cf-toggle").focus();
        });
      }
      setBusy(false);
      setDialogStatus(errorText(result, "Could not mark this hotspot as cleared"), true);
      if (result.status === 409 || result.status === 404) load();      // somebody else changed it: show the current state
    }).catch(function () {
      setBusy(false);
      setDialogStatus("Could not reach the server. Check your connection and try again.", true);
    });
  });

  $("cd-cancel").addEventListener("click", function () { closeDialog(true); });
  modal.addEventListener("click", function (ev) {
    if (ev.target === modal && !cd.busy) closeDialog(true);      // a click on the dimmed background
  });
  document.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape" && !modal.classList.contains("hidden")) {
      ev.preventDefault();
      if (!cd.busy) closeDialog(true);
    }
  });
  modal.addEventListener("keydown", function (ev) {
    if (ev.key !== "Tab") return;
    var items = Array.prototype.filter.call(
      modal.querySelectorAll("textarea, input, button, [href]"),
      function (node) { return !node.disabled && !node.classList.contains("hidden") && node.offsetParent !== null; });
    if (!items.length) { ev.preventDefault(); return; }
    var first = items[0], last = items[items.length - 1];
    if (ev.shiftKey && (document.activeElement === first || !modal.contains(document.activeElement))) {
      ev.preventDefault(); last.focus();
    } else if (!ev.shiftKey && (document.activeElement === last || !modal.contains(document.activeElement))) {
      ev.preventDefault(); first.focus();
    }
  });
  document.addEventListener("focusin", function (ev) {    // focus never leaves the open dialog
    if (!modal.classList.contains("hidden") && !modal.contains(ev.target)) $("cd-note").focus();
  });

  function undoClear(h, button) {
    button.disabled = true;
    button.textContent = "Undoing...";
    postAction(h.id, "unclear", {}).then(function (result) {
      if (result.status === 401) { showLogin(); return; }
      if (result.status === 200) {
        return load().then(function () {
          announce("Undone: the hotspot is open again and back in Clean first.");
          $("cf-toggle").focus();
        });
      }
      button.disabled = false;
      button.textContent = "Undo";
      announce(errorText(result, "Could not undo this clear"));
      if (result.status === 409 || result.status === 404) load();
    }).catch(function () {
      button.disabled = false;
      button.textContent = "Undo";
      announce("Could not reach the server. Check your connection and try again.");
    });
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
  $("layer-cleared").addEventListener("change", renderView);       // redraws from the data already loaded
  $("show-demo").checked = showDemo;
  $("show-demo").addEventListener("change", function (ev) {
    showDemo = ev.target.checked;
    try { window.localStorage.setItem(DEMO_STORE, showDemo ? "1" : "0"); } catch (e) { /* private mode: not remembered */ }
    renderView();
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
