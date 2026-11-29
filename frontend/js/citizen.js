(function () {
  "use strict";

  var MAX_SIDE = 1280;        // longest photo side after shrinking, in pixels
  var JPEG_QUALITY = 0.72;
  var GPS_TIMEOUT_MS = 20000;
  var WEAK_GPS_METERS = 100;

  var MAX_PIN_OFFSET_M = 500;   // the server refuses a pin further than this from the GPS fix
  var NUDGE_M = 10;
  var DELHI_CENTER = [28.6139, 77.2090];
  var NCR_BOX = [28.0, 29.0, 76.6, 77.8];   // lat min, lat max, lng min, lng max: the same box the server uses for hand-placed pins
  var DEVICE_KEY = "kooda-device-id";
  var DEVICE_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;   // what the server accepts

  var $ = function (id) { return document.getElementById(id); };
  var photoInput = $("photo-input"), photoBtn = $("photo-btn"), preview = $("preview");
  var gpsBtn = $("gps-btn"), gpsNote = $("gps-note");
  var categoryInputs = document.querySelectorAll("input[name='category']");
  var burnNote = $("burn-note"), sendHint = $("send-hint");
  var submitBtn = $("submit-btn"), result = $("result"), whenEl = $("when");

  var pinBlock = $("pin-block"), pinStatus = $("pin-status"), pinHelp = $("pin-help");
  var resetBtn = $("reset-btn"), adjustBtn = $("adjust-btn");
  // gps: the phone's fix (or null). pin: where the report will be placed. moved: the pin was moved off the fix.
  var state = { image: null, capturedAt: null, gps: null, pin: null, moved: false, category: null, busy: false };

  function show(el, kind, text) {
    el.className = "notice " + kind;
    el.textContent = text;
  }
  // What the citizen is told after a report is saved, by the AI check status the API returned.
  var AI_MESSAGES = {
    verified: "Thanks, your report is on the map.",
    unverified: "Thanks. We could not clearly confirm the waste in the photo, so this report counts for less until someone else reports the same spot.",
    unclear: "Thanks. The photo does not clearly show waste, so it counts for less. A closer, clearer photo helps; you can send another.",
    unavailable: "Thank you! Your report has been sent to the municipal team."
  };
  // For a burning report the check looks for fire first, so the message talks about fire.
  var AI_MESSAGES_BURNING = {
    unverified: "Thanks. We could not clearly confirm the fire in the photo, so this report counts for less until someone else reports the same spot.",
    unclear: "Thanks. The photo does not clearly show fire or waste, so it counts for less. A closer, clearer photo helps; you can send another."
  };
  var PHOTO_REFUSED = "This photo cannot be accepted. Please photograph the waste only.";
  function thanksFor(data, category) {
    var status = data && data.aiCheck && data.aiCheck.status;
    if (category === "burning" && Object.prototype.hasOwnProperty.call(AI_MESSAGES_BURNING, status)) {
      return AI_MESSAGES_BURNING[status];
    }
    return Object.prototype.hasOwnProperty.call(AI_MESSAGES, status) ? AI_MESSAGES[status] : AI_MESSAGES.unavailable;
  }

  // Send needs a photo, a location and a category. Say which ones are still missing.
  function refresh() {
    var missing = [];
    if (!state.image) missing.push("a photo");
    if (!state.pin) missing.push("your location");
    if (!state.category) missing.push("what you saw");
    submitBtn.disabled = state.busy || missing.length > 0;
    sendHint.textContent = !missing.length ? "" : "Still needed: " +
      (missing.length < 2 ? missing[0] : missing.slice(0, -1).join(", ") + " and " + missing[missing.length - 1]) + ".";
  }

  /* ---------- anonymous device id ---------- */

  // A random id kept in this browser, so several reports from one phone count as one reporter.
  // It says nothing about who you are. Without storage you get a new one on every page load.
  function randomHex(byteCount) {
    var bytes = new Uint8Array(byteCount), out = "", i;
    if (window.crypto && typeof window.crypto.getRandomValues === "function") {
      window.crypto.getRandomValues(bytes);
    } else {
      for (i = 0; i < byteCount; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    for (i = 0; i < byteCount; i++) out += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
    return out;
  }

  function newDeviceId() {
    // randomUUID only exists on secure (HTTPS or localhost) pages.
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      try { return window.crypto.randomUUID(); } catch (e) { /* use the fallback */ }
    }
    return randomHex(16);
  }

  function getDeviceId() {
    var id = null;
    try { id = window.localStorage.getItem(DEVICE_KEY); } catch (e) { /* storage blocked */ }
    if (typeof id === "string" && DEVICE_ID_PATTERN.test(id)) return id;
    id = newDeviceId();
    try { window.localStorage.setItem(DEVICE_KEY, id); } catch (e) { /* blocked: this page load only */ }
    return id;
  }

  var deviceId = getDeviceId();

  /* ---------- what did you see ---------- */

  function eachCategoryInput(fn) { Array.prototype.forEach.call(categoryInputs, fn); }

  function renderCategory() {
    eachCategoryInput(function (input) {
      input.checked = input.value === state.category;
      input.parentNode.classList.toggle("selected", input.checked);
    });
    burnNote.textContent = "";
    if (state.category === "burning") {
      var note = document.createElement("div");
      note.className = "notice warn";
      note.textContent = "Stay at a safe distance. Do not go near the fire or smoke.";
      burnNote.appendChild(note);
    }
  }

  eachCategoryInput(function (input) {
    input.addEventListener("change", function () {
      if (!input.checked) return;
      state.category = input.value === "burning" ? "burning" : "dump";   // only the two known values
      renderCategory();
      refresh();
    });
  });

  /* ---------- photo ---------- */

  photoBtn.addEventListener("click", function () { photoInput.click(); });

  photoInput.addEventListener("change", function () {
    var file = photoInput.files && photoInput.files[0];
    if (!file) return;
    shrink(file).then(function (dataUrl) {
      state.image = dataUrl.split(",")[1];
      state.capturedAt = new Date();
      preview.src = dataUrl;
      preview.classList.remove("hidden");
      photoBtn.textContent = "Retake photo";
      whenEl.textContent = state.capturedAt.toLocaleString("en-IN", {
        day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit"
      });
      result.className = "notice hidden";
      refresh();
      if (!state.pin) getLocation();   // ask for GPS right after the photo
    }).catch(function () {
      show(result, "error", "That photo could not be read. Please try again.");
    });
  });

  // Shrink on the phone so uploads stay small on slow mobile data.
  function shrink(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        var scale = Math.min(1, MAX_SIDE / Math.max(img.width, img.height));
        var canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(url);
        resolve(canvas.toDataURL("image/jpeg", JPEG_QUALITY));
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error("bad image")); };
      img.src = url;
    });
  }

  /* ---------- location ---------- */
  gpsBtn.addEventListener("click", getLocation);
  function getLocation() {
    if (!navigator.geolocation) {
      show(gpsNote, "error", "This browser cannot share a location.");
      startManual();
      return;
    }
    gpsBtn.disabled = true;
    gpsBtn.textContent = "Finding your location...";
    gpsNote.className = "notice hidden";
    navigator.geolocation.getCurrentPosition(function (pos) {
      state.gps = {
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
        accuracy: pos.coords.accuracy
      };
      state.pin = { lat: state.gps.lat, lng: state.gps.lng };   // a new fix puts the pin back on it
      state.moved = false;
      gpsBtn.disabled = false;
      gpsBtn.textContent = "Refresh my location";
      if (state.gps.accuracy > WEAK_GPS_METERS) {
        show(gpsNote, "warn", "GPS is weak here. Step into the open and tap \"Refresh my location\" for a better fix.");
      }
      showPinMap(true);
      refresh();
    }, function (err) {
      gpsBtn.disabled = false;
      gpsBtn.textContent = "Use my current location";
      var message = err.code === 1
        ? "Location permission was denied. Allow location for this site in your browser settings, then try again."
        : "Could not find your location. Check that GPS is on and try again.";
      show(gpsNote, "error", message);
      startManual();
    }, { enableHighAccuracy: true, timeout: GPS_TIMEOUT_MS, maximumAge: 0 });
  }
  /* ---------- the pin map ---------- */
  var map = null, marker = null, accuracyCircle = null, adjusting = false;
  function haversineM(a, b) {
    var rad = Math.PI / 180, dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function locationSource() { return !state.gps ? "manual" : state.moved ? "pin" : "gps"; }
  function say(text) { pinStatus.textContent = text; }
  function coordsText() { return state.pin.lat.toFixed(5) + ", " + state.pin.lng.toFixed(5); }
  function renderFacts() {
    var has = !!state.pin;
    $("location-facts").classList.toggle("hidden", !has);
    Array.prototype.forEach.call(document.querySelectorAll(".nudge-btn"), function (b) { b.disabled = !has; });
    resetBtn.disabled = !state.gps;
    if (!has) return;
    $("coords").textContent = coordsText();
    $("accuracy").textContent = state.gps ? "within " + Math.round(state.gps.accuracy) + " m" : "No GPS fix, placed by hand";
  }
  function pinIcon() {
    return L.divIcon({
      className: "pin-icon",
      html: "<span class=\"pin-dot\"></span>",
      iconSize: [44, 44],     // a thumb-sized hit area around the 26 px dot
      iconAnchor: [22, 22]
    });
  }
  // Leaflet comes from a CDN. Without it there is no map: a GPS fix still places the pin.
  function ensureMap() {
    if (map) return true;
    if (typeof L === "undefined") return false;
    pinBlock.classList.remove("hidden");
    // Page scrolling stays free: the map does not pan or zoom on touch until "Adjust map" is on.
    map = L.map("pin-map", {
      dragging: false, touchZoom: false, scrollWheelZoom: false, doubleClickZoom: false, boxZoom: false
    }).setView(DELHI_CENTER, 11);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: "&copy; <a href='https://www.openstreetmap.org/copyright'>OpenStreetMap</a> contributors"
    }).addTo(map);
    map.on("click", function (e) { movePin(e.latlng.lat, e.latlng.lng, "tap"); });
    return true;
  }
  function placeMarker() {
    var at = [state.pin.lat, state.pin.lng];
    if (marker) { marker.setLatLng(at); return; }
    marker = L.marker(at, { draggable: true, autoPan: true, keyboard: false, icon: pinIcon(), title: "Drag to move the pin" }).addTo(map);
    marker.on("dragend", function () {
      var p = marker.getLatLng();
      movePin(p.lat, p.lng, "drag");
    });
  }
  // fromGps: the pin was just set from a fresh fix, so frame the fix and its accuracy circle.
  function showPinMap(fromGps) {
    if (!ensureMap()) { renderFacts(); return; }
    pinBlock.classList.remove("hidden");
    map.invalidateSize();
    if (accuracyCircle) { map.removeLayer(accuracyCircle); accuracyCircle = null; }
    if (state.gps) {
      accuracyCircle = L.circle([state.gps.lat, state.gps.lng], {
        radius: state.gps.accuracy, color: "#1565c0", weight: 1, fillColor: "#1565c0", fillOpacity: 0.12, interactive: false
      }).addTo(map);
    }
    if (state.pin) placeMarker();
    if (fromGps && state.gps) {
      map.fitBounds(accuracyCircle.getBounds(), { maxZoom: 18, padding: [10, 10] });
      pinHelp.textContent = "Drag the pin to the exact spot of the waste.";
      say("Pin placed at your GPS location, " + coordsText() + ".");
    }
    renderFacts();
  }
  // No GPS: start from the Delhi centre and wait for a tap, unless a pin is already placed.
  function startManual() {
    if (state.pin) { renderFacts(); return; }
    if (!ensureMap()) {
      show(gpsNote, "error", "The map could not load, so the pin cannot be placed. Check your network and reload the page.");
      return;
    }
    state.gps = null;
    pinHelp.textContent = "Tap the map to place the pin.";
    say("Tap the map to place the pin.");
    showPinMap(false);
    map.setView(DELHI_CENTER, 11);
    renderFacts();
  }
  // how: "tap", "drag" or a nudge description such as "10 metres north".
  function movePin(lat, lng, how) {
    var next = { lat: lat, lng: lng };
    if (!state.gps && !(lat >= NCR_BOX[0] && lat <= NCR_BOX[1] && lng >= NCR_BOX[2] && lng <= NCR_BOX[3])) {
      if (marker && state.pin) marker.setLatLng([state.pin.lat, state.pin.lng]);   // put a dragged pin back
      say("That spot is outside Delhi NCR. Place the pin inside the city.");
      return;
    }
    if (state.gps && haversineM(state.gps, next) > MAX_PIN_OFFSET_M) {
      if (marker && state.pin) marker.setLatLng([state.pin.lat, state.pin.lng]);   // put a dragged pin back
      say("The pin can be at most " + MAX_PIN_OFFSET_M + " m from where your phone located you. Move it closer or reset to your GPS.");
      return;
    }
    state.pin = next;
    if (state.gps) state.moved = true;
    pinHelp.textContent = state.gps ? "Drag the pin to the exact spot of the waste." : "Drag the pin to adjust the spot.";
    placeMarker();
    if (how !== "tap" && how !== "drag" && !map.getBounds().contains([lat, lng])) map.panTo([lat, lng]);
    say((how === "tap" || how === "drag" ? "Pin moved." : "Pin moved " + how + ".") + " Now at " + coordsText() + ".");
    renderFacts();
    refresh();
  }
  var NUDGES = { n: [1, 0, "north"], s: [-1, 0, "south"], e: [0, 1, "east"], w: [0, -1, "west"] };
  Array.prototype.forEach.call(document.querySelectorAll(".nudge-btn"), function (btn) {
    btn.addEventListener("click", function () {
      var d = NUDGES[btn.getAttribute("data-dir")];
      if (!d || !state.pin) return;
      var dLat = NUDGE_M / 111320;
      var dLng = NUDGE_M / (111320 * Math.cos(state.pin.lat * Math.PI / 180));
      movePin(state.pin.lat + d[0] * dLat, state.pin.lng + d[1] * dLng, NUDGE_M + " metres " + d[2]);
    });
  });
  resetBtn.addEventListener("click", function () {
    if (!state.gps) return;
    state.pin = { lat: state.gps.lat, lng: state.gps.lng };
    state.moved = false;
    placeMarker();
    map.setView([state.pin.lat, state.pin.lng], map.getZoom());
    say("Pin reset to your GPS location, " + coordsText() + ".");
    renderFacts();
    refresh();
  });
  adjustBtn.addEventListener("click", function () {
    if (!map) return;
    adjusting = !adjusting;
    adjustBtn.setAttribute("aria-pressed", adjusting ? "true" : "false");
    adjustBtn.classList.toggle("on", adjusting);
    if (adjusting) { map.dragging.enable(); map.touchZoom.enable(); } else { map.dragging.disable(); map.touchZoom.disable(); }
    say(adjusting ? "Adjust map is on. One finger moves the map. Turn it off to scroll the page." : "Adjust map is off. You can scroll the page over the map.");
  });
  /* ---------- send ---------- */

  submitBtn.addEventListener("click", function () {
    if (!state.image || !state.pin || !state.category) return;
    state.busy = true;
    var sentCategory = state.category;     // state.category is cleared once the report is saved
    submitBtn.textContent = "Sending...";
    refresh();

    fetch("/api/reports", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        image: state.image,
        lat: state.pin.lat,
        lng: state.pin.lng,
        gpsLat: state.gps ? state.gps.lat : undefined,
        gpsLng: state.gps ? state.gps.lng : undefined,
        accuracy: state.gps ? state.gps.accuracy : undefined,
        locationSource: locationSource(),
        capturedAt: state.capturedAt.toISOString(),
        category: state.category,
        deviceId: deviceId
      })
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 422) throw new Error(PHOTO_REFUSED);
        if (!res.ok) throw new Error(data.error || "Could not send the report.");
        return data;
      });
    }).then(function (data) {
      var status = data && data.aiCheck && data.aiCheck.status;
      show(result, status === "unverified" || status === "unclear" ? "warn" : "ok", thanksFor(data, sentCategory));
      state.image = null;
      state.capturedAt = null;
      state.category = null;      // the next report needs its own answer
      renderCategory();
      preview.classList.add("hidden");
      photoInput.value = "";
      photoBtn.textContent = "Take another photo";
      whenEl.textContent = "Set when you take the photo";
    }).catch(function (err) {
      show(result, "error", err.message === "Failed to fetch"
        ? "No connection. Check your network and tap Send again."
        : err.message);
    }).then(function () {
      state.busy = false;
      submitBtn.textContent = "Send report";
      refresh();
      result.focus();     // moves focus to the outcome; the box is not in the tab order
    });
  });

  refresh();   // shows what is still needed before the first tap
})();
