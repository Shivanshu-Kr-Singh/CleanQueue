(function () {
  "use strict";

  var MAX_SIDE = 1280;        // longest photo side after shrinking, in pixels
  var JPEG_QUALITY = 0.72;
  var GPS_TIMEOUT_MS = 20000;
  var WEAK_GPS_METERS = 100;

  var DEVICE_KEY = "kooda-device-id";
  var DEVICE_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;   // what the server accepts

  var $ = function (id) { return document.getElementById(id); };
  var photoInput = $("photo-input"), photoBtn = $("photo-btn"), preview = $("preview");
  var gpsBtn = $("gps-btn"), gpsNote = $("gps-note");
  var categoryInputs = document.querySelectorAll("input[name='category']");
  var burnNote = $("burn-note"), sendHint = $("send-hint");
  var submitBtn = $("submit-btn"), result = $("result"), whenEl = $("when");

  var state = { image: null, capturedAt: null, position: null, category: null, busy: false };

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
    if (!state.position) missing.push("your location");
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
      if (!state.position) getLocation();   // ask for GPS right after the photo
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
      return;
    }
    gpsBtn.disabled = true;
    gpsBtn.textContent = "Finding your location...";
    gpsNote.className = "notice hidden";

    navigator.geolocation.getCurrentPosition(function (pos) {
      state.position = {
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
        accuracy: pos.coords.accuracy
      };
      $("coords").textContent = state.position.lat.toFixed(5) + ", " + state.position.lng.toFixed(5);
      $("accuracy").textContent = "within " + Math.round(state.position.accuracy) + " m";
      $("location-facts").classList.remove("hidden");
      gpsBtn.disabled = false;
      gpsBtn.textContent = "Refresh my location";
      if (state.position.accuracy > WEAK_GPS_METERS) {
        show(gpsNote, "warn", "GPS is weak here. Step into the open and tap \"Refresh my location\" for a better fix.");
      }
      refresh();
    }, function (err) {
      gpsBtn.disabled = false;
      gpsBtn.textContent = "Use my current location";
      var message = err.code === 1
        ? "Location permission was denied. Allow location for this site in your browser settings, then try again."
        : "Could not find your location. Check that GPS is on and try again.";
      show(gpsNote, "error", message);
    }, { enableHighAccuracy: true, timeout: GPS_TIMEOUT_MS, maximumAge: 0 });
  }

  /* ---------- send ---------- */

  submitBtn.addEventListener("click", function () {
    if (!state.image || !state.position || !state.category) return;
    state.busy = true;
    var sentCategory = state.category;     // state.category is cleared once the report is saved
    submitBtn.textContent = "Sending...";
    refresh();

    fetch("/api/reports", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        image: state.image,
        lat: state.position.lat,
        lng: state.position.lng,
        accuracy: state.position.accuracy,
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
