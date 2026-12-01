"use strict";

const byId = (id) => document.getElementById(id);
const filePicker = byId("file");
const decodingPanel = byId("decodingPanel");
const decodingForm = byId("decodingForm");
const temperatureField = decodingForm.elements.temperature;
const temperatureRange = byId("temperatureRange");
const tabs = (side) => [...document.querySelectorAll("[data-" + side + "-view]")];
let file = null;
let originalURL = "";
let preparedURL = "";
let preparedPNG = null;
let dimensions = "";
let inputFrame = null;
const resolution = 2048;
let sourceView = "original";
let resultView = "preview";
let preparing = null;
let generating = null;
let revision = 0;
let online = null;
let rawText = "";
let svgText = "";
let svgURL = "";
let previewURL = "";
let streamPreview = null;
let previewTimer = 0;
let lastPreviewAt = 0;
let outputDimensions = "";
let outputInfo = "";
let started = 0;
let firstOutput = 0;
let firstTokenCount = 0;
let completedTokens = 0;
let streamFrame = 0;
let copyTimer = 0;
let decodingCloseTimer = 0;

const prettyBytes = (n) => n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(1) + " MB";
const svgFilename = () => (file?.name.replace(/\.[^.]+$/, "") || "output") + ".svg";
const revoke = (url) => { if (url) URL.revokeObjectURL(url); };

function notice(text, state = "") {
  const line = byId("statusLine");
  line.hidden = !text;
  line.className = "status-line " + state;
  byId("statusText").textContent = text;
}
function updateDecoding() {
  const fields = decodingForm.elements;
  if (temperatureField.validity.valid) temperatureRange.value = temperatureField.value;
  for (const input of [fields.top_p, fields.repetition_penalty]) {
    input.setCustomValidity(input.value !== "" && input.valueAsNumber <= 0 ? "Enter a number greater than 0." : "");
  }
  byId("decodingSummary").textContent = temperatureField.valueAsNumber === 0
    ? "Greedy decoding" : "Temperature " + (temperatureField.value || "—");
}
function cancelDecodingClose() {
  clearTimeout(decodingCloseTimer);
  decodingPanel.classList.remove("is-closing");
}
async function closeDecodingPanel() {
  if (!decodingPanel.open) return;
  decodingPanel.classList.add("is-closing");
  await Promise.allSettled(decodingForm.getAnimations().map(transition => transition.finished));
  if (!decodingPanel.open || !decodingPanel.classList.contains("is-closing")) return;
  const focusInside = decodingForm.contains(document.activeElement);
  decodingPanel.open = false;
  cancelDecodingClose();
  if (focusInside) decodingPanel.querySelector("summary").focus({preventScroll: true});
}
function generationStats() {
  const now = performance.now();
  const parts = [];
  if (completedTokens) parts.push(completedTokens.toLocaleString("en-US") + " tokens");
  if (firstOutput && now - firstOutput > 250 && completedTokens > firstTokenCount) {
    parts.push(Math.round((completedTokens - firstTokenCount) * 1000 / (now - firstOutput)) + " tok/s");
  }
  parts.push(((now - started) / 1000).toFixed(1) + " s");
  return parts.join(" · ");
}
function controls() {
  byId("generate").disabled = !preparedPNG || Boolean(generating) || online !== true;
  byId("generate").querySelector("span").textContent = generating ? "Generating…" : "Generate SVG";
  byId("cancel").hidden = !generating;
  byId("copy").disabled = !rawText || Boolean(generating);
  byId("download").disabled = !svgURL || Boolean(generating);
}
function markTabs(side, active) {
  for (const button of tabs(side)) {
    button.setAttribute("aria-pressed", String(button.dataset[side + "View"] === active));
  }
}
function showInput() {
  markTabs("input", sourceView);
  const modelView = sourceView === "model";
  const url = modelView ? preparedURL : originalURL;
  const img = byId("inputImage");
  img.style.setProperty("--image-ratio", !modelView && inputFrame ? inputFrame.width / inputFrame.height : 1);
  img.hidden = !url;
  if (url && img.getAttribute("src") !== url) img.src = url;
  img.alt = modelView ? "Square image prepared for the model" : "Original input image";
  byId("inputName").textContent = file?.name || "No image selected";
  byId("imageSize").textContent = modelView && preparedURL ? resolution + " × " + resolution : dimensions;
  byId("inputInfo").textContent = !file ? "Drop or paste an image." : modelView ?
    (preparedPNG ? "RGB · Scaled to fit · Centered on gray" : "Preparing model input…") :
    ((file.type.split("/")[1] || "Image").toUpperCase() + " · " + prettyBytes(file.size) + " · Drop or paste to replace");
}
function showResult() {
  markTabs("output", resultView);
  const codeView = resultView === "code";
  const img = byId("resultImage");
  const code = byId("sourceCode");
  byId("resultCanvas").classList.toggle("code-view", codeView);
  const displayURL = svgURL || previewURL;
  img.hidden = codeView || !displayURL;
  if (displayURL && img.getAttribute("src") !== displayURL) img.src = displayURL;
  if (inputFrame) img.style.setProperty("--image-ratio", inputFrame.width / inputFrame.height);
  byId("placeholder").hidden = codeView || Boolean(displayURL);
  byId("emptyLabel").textContent = generating ? "Rendering SVG…" : "Your SVG will appear here.";
  const snippet = byId("liveSnippet");
  snippet.hidden = !generating || !rawText || codeView;
  if (!snippet.hidden) snippet.textContent = rawText.slice(-150).trim();
  code.hidden = !codeView;
  if (codeView) {
    const follow = code.scrollHeight - code.scrollTop - code.clientHeight < 60;
    code.textContent = svgText || rawText || (generating ? "Waiting for model output…" : "SVG source will appear here.");
    if (follow && generating) code.scrollTop = code.scrollHeight;
  }
  byId("outputSize").textContent = outputDimensions || (previewURL ? dimensions : "");
  byId("resultName").textContent = svgURL ? svgFilename() : previewURL ? (generating ? "Rendering live…" : "Partial preview") :
    generating ? "Generating…" : rawText ? "Partial source available" : "Awaiting output";
  byId("resultInfo").textContent = generating ? generationStats() :
    (outputInfo || (online === false ? "Load the example to explore a saved SVG." : "Choose an image, then select Generate SVG."));
  controls();
}
function scheduleResult() {
  if (streamFrame) return;
  streamFrame = requestAnimationFrame(() => { streamFrame = 0; showResult(); });
}
const svgBlobURL = source => URL.createObjectURL(new Blob([source], {type: "image/svg+xml"}));

function drawPreview() {
  clearTimeout(previewTimer);
  previewTimer = 0;
  if (!streamPreview || !inputFrame || svgURL) return;
  lastPreviewAt = performance.now();
  const root = streamPreview.snapshot(rawText);
  if (!root) return;
  attachPen(root);
  const previous = previewURL;
  previewURL = svgBlobURL(originalCanvas(root, inputFrame));
  showResult();
  revoke(previous);
}
function schedulePreview() {
  if (previewTimer || !streamPreview || resultView !== "preview") return;
  previewTimer = setTimeout(drawPreview, Math.max(0, 100 - (performance.now() - lastPreviewAt)));
}
function stopPreview() {
  clearTimeout(previewTimer);
  previewTimer = 0;
  streamPreview = null;
}
function clearResult() {
  stopPreview();
  revoke(previewURL); previewURL = "";
  lastPreviewAt = 0;
  revoke(svgURL);
  svgURL = ""; svgText = ""; rawText = ""; outputDimensions = ""; outputInfo = "";
  byId("resultImage").removeAttribute("src");
  showResult();
}
function installSVG(raw) {
  const start = raw.search(/<svg\b/i);
  const end = raw.toLowerCase().lastIndexOf("</svg>");
  if (start < 0) throw new Error("The output contains no SVG. The raw output is available in Source.");
  const source = end >= start ? raw.slice(start, end + 6) : raw.slice(start).trim();
  const root = parseSVG(source);
  if (!root) {
    throw new Error("The SVG is incomplete or contains invalid XML. See Source for the raw output.");
  }
  svgText = originalCanvas(root, inputFrame);
  outputDimensions = dimensions;
  stopPreview();
  revoke(svgURL);
  svgURL = svgBlobURL(svgText);
  showResult();
  revoke(previewURL); previewURL = "";
}
async function responseError(response) {
  try {
    const data = await response.json();
    if (typeof data.detail === "string") return data.detail;
  } catch {}
  return "Request failed (HTTP " + response.status + ").";
}
function decodeImage(source) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(source);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("The image could not be read.")); };
    img.src = url;
  });
}

async function prepareLocally(source, size) {
  const img = await decodeImage(source);
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  if (!width || !height) throw new Error("The image could not be read.");
  const scale = Math.min(1, size / Math.max(width, height));
  const fitWidth = Math.max(1, Math.round(width * scale));
  const fitHeight = Math.max(1, Math.round(height * scale));
  const left = Math.round((size - fitWidth) / 2);
  const top = Math.round((size - fitHeight) / 2);
  const canvas = document.createElement("canvas");
  canvas.width = size; canvas.height = size;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas is unavailable.");
  context.fillStyle = "rgb(127, 127, 127)";
  context.fillRect(0, 0, size, size);
  context.save();
  context.beginPath();
  context.rect(left, top, fitWidth, fitHeight);
  context.clip();
  context.fillStyle = "#ffffff";
  context.fillRect(left, top, fitWidth, fitHeight);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(img, left, top, fitWidth, fitHeight);
  context.restore();
  const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.95));
  if (!blob) throw new Error("The image could not be encoded.");
  return {blob, frame: {width, height, resolution: size, left, top, fitWidth, fitHeight}};
}

async function prepare(cachedSVG = "") {
  const ticket = ++revision;
  preparing?.abort();
  generating?.abort();
  generating = null;
  const controller = new AbortController();
  preparing = controller;
  revoke(preparedURL); preparedURL = ""; preparedPNG = null; inputFrame = null;
  clearResult(); showInput();
  if (!file) { controls(); return; }
  notice(cachedSVG ? "" : "Preparing model input…", "busy");
  try {
    // Scale, pad and flatten alpha in the browser so the slow upload/download
    // round trip to /api/prepare is skipped. Fall back to the server when the
    // browser cannot decode or encode the image.
    let local = null;
    try { local = await prepareLocally(file, resolution); } catch (err) { local = null; }
    if (local) {
      if (ticket !== revision) return;
      inputFrame = local.frame;
      preparedPNG = local.blob; preparedURL = URL.createObjectURL(local.blob);
      dimensions = local.frame.width + " × " + local.frame.height;
      if (cachedSVG) {
        rawText = cachedSVG; installSVG(cachedSVG);
        outputInfo = "Sample output · " + prettyBytes(new Blob([svgText]).size);
      } else { notice("Model input ready.", "ok"); }
      return;
    }
    const data = new FormData();
    data.append("image", file); data.append("resolution", resolution);
    const resp = await fetch("/api/prepare", {method: "POST", body: data, signal: controller.signal});
    if (!resp.ok) throw new Error(await responseError(resp));
    const blob = await resp.blob();
    if (ticket !== revision) return;
    const width = Number(resp.headers.get("x-source-width")), height = Number(resp.headers.get("x-source-height"));
    const [left, top, fitWidth, fitHeight] = (resp.headers.get("x-content-box") || "").split(" ").map(Number);
    if (![width, height, fitWidth, fitHeight].every(n => Number.isInteger(n) && n > 0) ||
        ![left, top].every(n => Number.isInteger(n) && n >= 0) || left + fitWidth > resolution || top + fitHeight > resolution) {
      throw new Error("The image dimensions or crop area are invalid. Please reload the image.");
    }
    inputFrame = {width, height, resolution, left, top, fitWidth, fitHeight};
    preparedPNG = blob; preparedURL = URL.createObjectURL(blob);
    dimensions = width + " × " + height;
    if (cachedSVG) {
      rawText = cachedSVG; installSVG(cachedSVG);
      outputInfo = "Sample output · " + prettyBytes(new Blob([svgText]).size);
    } else { notice("Model input ready.", "ok"); }
  } catch (err) {
    if (ticket === revision && !controller.signal.aborted) notice(err.message, "error");
  } finally {
    if (ticket === revision) { preparing = null; showInput(); showResult(); }
  }
}
async function chooseFile(next, cachedSVG = "") {
  if (!next) return;
  if (next.size > 32 * 1024 * 1024) { notice("The file exceeds 32 MB. Upload a smaller image.", "error"); return; }
  revoke(originalURL);
  file = next; originalURL = URL.createObjectURL(next); dimensions = ""; sourceView = "original"; resultView = "preview";
  await prepare(cachedSVG);
}
async function useExample() {
  const ticket = revision;
  try {
    const [png, svg] = await Promise.all([fetch("/assets/sample.png"), fetch("/assets/sample.svg")]);
    if (!png.ok) throw new Error("The example image could not be loaded.");
    const blob = await png.blob();
    const text = svg.ok ? await svg.text() : "";
    if (revision !== ticket) return;
    await chooseFile(new File([blob], "mountain-badge.png", {type: "image/png"}), text);
  } catch (err) {
    if (revision === ticket) notice(err.message, "error");
  }
}
async function generate() {
  if (!preparedPNG || generating || online !== true) return;
  updateDecoding();
  if (!decodingForm.checkValidity()) {
    cancelDecodingClose();
    decodingPanel.open = true;
    decodingForm.reportValidity();
    return;
  }
  const controller = new AbortController();
  generating = controller; started = performance.now();
  firstOutput = 0; firstTokenCount = 0; completedTokens = 0;
  clearResult();
  streamPreview = new StreamingSVG();
  const queuedAt = performance.now();
  const queueTick = setInterval(() => {
    if (generating !== controller) return;
    notice("Queued · waiting for a model replica · " + Math.round((performance.now() - queuedAt) / 1000) + "s", "busy");
  }, 1000);
  notice("Queued · waiting for a model replica…", "busy");
  const data = new FormData(decodingForm);
  data.append("image", preparedPNG, preparedPNG.type === "image/png" ? "model-input.png" : "model-input.jpg");
  data.append("resolution", resolution);
  const clock = setInterval(scheduleResult, 700);
  try {
    const resp = await fetch("/api/generate", {method: "POST", body: data, signal: controller.signal});
    if (!resp.ok) throw new Error(await responseError(resp));
    let finished = false;
    let outputLimit;
    for await (const item of records(resp.body)) {
      if (generating !== controller) return;
      if (item.error) throw new Error(item.error);
      if (item.prompt_tokens) {
        outputLimit = item.max_tokens;
        notice("Prefilling · " + item.prompt_tokens.toLocaleString("en-US") + " input tokens", "busy");
      }
      if (item.text) {
        completedTokens = item.completion_tokens ?? completedTokens;
        if (!firstOutput) { clearInterval(queueTick); firstOutput = performance.now(); firstTokenCount = completedTokens; notice("Generating SVG · streaming…", "busy"); }
        rawText += item.text; schedulePreview(); scheduleResult();
      }
      if (item.finish) {
        finished = true;
        completedTokens = item.usage?.completion_tokens ?? completedTokens;
        if (item.finish === "length" && !rawText.includes("</svg>")) {
          throw new Error("Output limit reached (" + (outputLimit ?? completedTokens).toLocaleString("en-US") + " tokens). Partial source is available.");
        }
        installSVG(rawText);
        outputInfo = generationStats() + " · " + prettyBytes(new Blob([svgText]).size);
        notice("SVG ready to preview, copy or download.", "ok");
      }
    }
    if (!finished) throw new Error("The connection closed during generation. The source received so far is available.");
  } catch (err) {
    if (generating !== controller) return;
    if (rawText && !svgURL) {
      drawPreview();
      if (!previewURL) resultView = "code";
    }
    outputInfo = (controller.signal.aborted ? "Generation stopped" : "Generation incomplete") + " · " + generationStats();
    if (controller.signal.aborted) notice("Generation stopped.");
    else notice(err.message, "error");
  } finally {
    clearInterval(clock); clearInterval(queueTick);
    if (generating === controller) { stopPreview(); generating = null; showResult(); }
  }
}
async function copySource() {
  const text = svgText || rawText;
  if (!text) return;
  try {
    if (window.isSecureContext && navigator.clipboard) await navigator.clipboard.writeText(text);
    else {
      const field = document.createElement("textarea");
      field.value = text; field.style.cssText = "position:fixed;left:-9999px;top:0";
      document.body.append(field); field.select();
      const ok = document.execCommand("copy"); field.remove();
      if (!ok) throw new Error("Select the source text to copy it.");
    }
    const label = byId("copy").querySelector("span");
    label.textContent = "Copied"; clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { label.textContent = "Copy source"; }, 1600);
  } catch { resultView = "code"; showResult(); notice("Select the text in Source and copy it."); }
}
async function health() {
  try {
    const resp = await fetch("/api/status", {cache: "no-store"});
    if (!resp.ok) throw new Error();
    online = (await resp.json()).online === true;
  } catch { online = false; }
  byId("health").className = "service-state " + (online ? "online" : "offline");
  byId("health").querySelector("span").textContent = online ? "Model online" : "Model offline";
  controls();
}
byId("upload").onclick = () => filePicker.click();
filePicker.onchange = () => { const next = filePicker.files[0]; filePicker.value = ""; chooseFile(next); };
byId("example").onclick = useExample;
byId("generate").onclick = generate;
temperatureRange.oninput = () => { temperatureField.value = temperatureRange.value; };
temperatureField.onkeydown = (event) => {
  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
  event.preventDefault();
  // Use native decimal stepping for the arrows and allow finer values when typing.
  temperatureField.step = temperatureRange.step;
  if (event.key === "ArrowUp") temperatureField.stepUp();
  else temperatureField.stepDown();
  temperatureField.step = "any";
  temperatureField.dispatchEvent(new Event("input", {bubbles: true}));
};
decodingForm.oninput = updateDecoding;
decodingForm.onreset = () => requestAnimationFrame(updateDecoding);
decodingForm.onsubmit = (event) => { event.preventDefault(); generate(); };
decodingPanel.addEventListener("pointerenter", cancelDecodingClose);
decodingPanel.addEventListener("focusin", cancelDecodingClose);
decodingPanel.addEventListener("pointerleave", (event) => {
  if (event.pointerType !== "mouse" || !decodingPanel.open) return;
  clearTimeout(decodingCloseTimer);
  decodingCloseTimer = setTimeout(closeDecodingPanel, 350);
});
decodingPanel.addEventListener("toggle", () => {
  if (!decodingPanel.open) cancelDecodingClose();
});
window.addEventListener("pageshow", () => {
  cancelDecodingClose();
  decodingPanel.open = false;
  updateDecoding();
});
byId("cancel").onclick = () => generating?.abort();
byId("copy").onclick = copySource;
byId("download").onclick = () => {
  if (!svgURL) return;
  const a = document.createElement("a"); a.href = svgURL; a.download = svgFilename();
  document.body.append(a); a.click(); a.remove();
};
const gifDialog = byId("gifDialog");
const gifMount = byId("gifMount");
function closeGifDialog() {
  gifMount.replaceChildren();
  gifMount.style.removeProperty("height");
  gifDialog.close();
}
byId("gifExport").onclick = () => {
  if (gifDialog.open) return;
  const imageFile = svgURL && !generating ? file : null;
  const svgFile = imageFile ? new File([svgText], svgFilename(), {type: "image/svg+xml"}) : null;
  const frame = document.createElement("iframe");
  frame.title = "GIF replay and export settings";
  frame.setAttribute("sandbox", "allow-scripts allow-downloads");
  frame.src = "/assets/gif-export/index.html";
  frame.addEventListener("load", () => {
    // An isolated frame has an opaque origin. Send the snapshot only to this newly loaded frame.
    frame.contentWindow?.postMessage({type: "demo-gif-input", imageFile, svgFile}, "*");
  }, {once: true});
  gifDialog.showModal();
  gifMount.replaceChildren(frame);
};
byId("gifClose").onclick = closeGifDialog;
gifDialog.addEventListener("cancel", event => { event.preventDefault(); closeGifDialog(); });
window.addEventListener("message", event => {
  if (!gifDialog.open || event.source !== gifMount.firstElementChild?.contentWindow || event.origin !== "null") return;
  if (event.data?.type === "demo-gif-close") closeGifDialog();
  if (event.data?.type === "demo-gif-size" && Number.isFinite(event.data.height)) {
    gifMount.style.height = event.data.height + "px";
  }
});
for (const button of tabs("input")) button.onclick = () => { sourceView = button.dataset.inputView; showInput(); };
for (const button of tabs("output")) button.onclick = () => { resultView = button.dataset.outputView; schedulePreview(); showResult(); };
const drop = byId("dropZone");
document.addEventListener("dragover", (event) => {
  if (!event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault(); drop.classList.add("dragging");
});
document.addEventListener("dragleave", (event) => { if (!event.relatedTarget) drop.classList.remove("dragging"); });
document.addEventListener("drop", (event) => {
  if (!event.dataTransfer?.files.length) return;
  event.preventDefault(); drop.classList.remove("dragging"); chooseFile(event.dataTransfer.files[0]);
});
document.addEventListener("paste", (event) => {
  const item = [...(event.clipboardData?.items || [])].find((i) => i.kind === "file" && i.type.startsWith("image/"));
  if (item) { event.preventDefault(); chooseFile(item.getAsFile()); }
});
health(); useExample();
setInterval(() => { if (!document.hidden) health(); }, 30000);
