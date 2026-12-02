# Running Unlimited-SVG on ZeroGPU with a `gr.Server` app

This documents the pattern used by the live reference implementation,
[`akhaliq/Unlimited-SVG-ZeroGPU`](https://huggingface.co/spaces/akhaliq/Unlimited-SVG-ZeroGPU),
which runs `baidu/Unlimited-SVG` **locally** on ZeroGPU hardware with transformers —
no vLLM deployment — behind a custom HTML studio served by a `gr.Server` app.
Everything below was learned the hard way and is verified against a working,
public Space.

`zero-gpu-demo/` in this repository holds the same implementation files
(`app.py`, `index.html`, `requirements.txt`); the live Space may be ahead.

---

## 1. The app shape

A single `gradio.Server` instance serves everything:

- a custom `@app.get("/", response_class=HTMLResponse)` route that returns the
  studio's `index.html` (gradio itself is never visible),
- plain FastAPI routes for app-specific endpoints (`/upload`, `/api/status`,
  `/api/whoami`),
- the GPU entrypoint registered through gradio's API decorator, which gradio
  exposes under its standard `/gradio_api/call/v2/...` HTTP+SSE wire.

```python
import spaces  # must be imported before torch/transformers touch CUDA
import os
os.environ.setdefault("GRADIO_SSR_MODE", "false")   # plain FastAPI routes

app = gr.Server(title="Unlimited-SVG Studio")

@app.api(name="generate")
def generate(image: str, request: gr.Request) -> AsyncGenerator[str, None]:
    ...  # a generator; each yielded value becomes an SSE event
```

Set `GRADIO_SSR_MODE=false` early (before `import gradio`) when the app also
defines plain FastAPI routes; with SSR on, the SSR machinery can intercept `/`.

## 2. The browser wire (no `@gradio/client` needed)

The frontend talks the plain HTTP+SSE protocol that gradio already serves —
no client library:

```
POST /gradio_api/call/v2/generate        {"data": [...]}        -> {"event_id": ...}
GET  /gradio_api/call/v2/generate/<id>   (EventSource)          -> SSE stream
```

Events seen on the stream: `generating` (each yielded chunk, `data` is a
JSON-encoded payload), `heartbeat`, `complete`, and `error` (both real
generation errors with `data`, and transport drops without `data`).

## 3. GPU budgeting: the duration window

The model streams until its context runs out, so a complete SVG is produced by
**chained GPU takes**, not one long reservation:

- The generator function is decorated `@spaces.GPU(duration=...)` and *itself*
  re-enters `@spaces.GPU` for continuation takes (a function registered as a
  GPU function may call another GPU function; a single take runs ~80 s of
  compute).
- Duration budget: the scheduler caps requested durations at 300 s, and the
  `spaces` SDK pre-multiplies the decorator's duration for queueing on the
  default half card (observed ×1.5). A window of 280 s becomes a 420 s
  request and fails with `ZeroGPUIllegalDuration`. Keep
  `window × factor ≤ 300` — e.g. a 80 s window.
- `size="xlarge"` is the faster configuration and the one the live studio
  now runs: the full-card pool decodes roughly twice as fast as the default
  half card, the duration is requested as-is (no pre-multiply, so a 120 s
  window fits the cap), and bigger takes mean fewer chained continuations —
  each continuation re-prefills the whole partial SVG, which only grows.
  Inkling's studio runs the same shape (xlarge, 90–120 s windows).
- The streamer must stop cleanly when the take's budget is exhausted
  (bounded first-output wait + stopping the pump when the consumer goes
  away), and the frontend auto-chains the continuation: it re-posts with the
  partial SVG in the prompt (`Continue exactly:`), guarded against
  continuations that restart from scratch.
- Shorter requests queue faster. Reserve what the take needs, not the max.

## 4. Warmup

Run a `_warmup()` at startup (`@spaces.GPU(duration=...)`, wrapped in
`try/except` — the demo still works if it fails, the first visitor just pays
the warmup). It loads kernels and triggers the first GPU allocation, but note
the model weights still load into each new GPU worker process on the first
real take — the first user after a restart pays that, so keep the take's
first-output wait generous (minutes) while the chip shows a warm-up state.

## 5. Attribution — the bug that silently breaks PRO quota

**Custom frontends on `gr.Server` are treated as unauthenticated on ZeroGPU**
([gradio-app/gradio#13209](https://github.com/gradio-app/gradio/issues/13209)).
Gradio's own Svelte frontend performs a `postMessage` handshake with the HF
parent iframe; a custom HTML frontend replaces it, so the browser never
obtains the authenticated `x-ip-token` and every GPU take is billed against
the **IP fallback quota (≈2 min/day)** — even for logged-in PRO users. The
error surfaces as `ZeroGPUQuotaExceeded: You have exceeded your ZeroGPU runs
limit. Authenticate with a Hugging Face token...`.

The fix, ported from Gradio's SPA (see also
[victor/z-image-studio commit 23c9373](https://huggingface.co/spaces/victor/z-image-studio/commit/23c937304f13bfc70b57a2b8f76e9dbeaca6e5ef)):

```js
// 1) announce, at page load, from inside the Space's iframe:
const MSG = "supports-zerogpu-headers";
const ORIGIN = location.hostname.endsWith(".hf.space") ? "https://huggingface.co" : null;
window.addEventListener("message", (e) => { if (e.data === MSG) window.supports_zerogpu_headers = true; });
if (ORIGIN && window.parent !== window) window.parent.postMessage(MSG, ORIGIN);

// 2) per request, fetch the authenticated headers over a MessageChannel
//    (the exchange @gradio/client performs) and merge them into the POST:
function zeroGpuHeaders() {
  if (!window.supports_zerogpu_headers || !ORIGIN || window.parent === window) return {};
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    const timer = setTimeout(() => resolve({}), 2000);
    ch.port1.onmessage = ({ data }) => { clearTimeout(timer); resolve(data || {}); };
    window.parent.postMessage("zerogpu-headers", ORIGIN, [ch.port2]);
  });
}
const extra = await zeroGpuHeaders();
fetch("/gradio_api/call/v2/generate",
      { method: "POST", headers: { "Content-Type": "application/json", ...extra }, body });
```

Without step 1 the parent ignores step 2's request; without step 2 the token
never reaches the request. `EventSource` calls need no header — the quota
check happens at POST time.

Symptom worth knowing: the proxy's injected `x-ip-token` for a degraded
session decodes (base64, middle JWT segment) to claims like
`{error, user, uuid}` — a user identity *plus* an `error` claim. That token
still bills the IP fallback. A clean token has no `error` claim.

## 6. Model serving details (transformers, per the model card)

- `snapshot_download("baidu/Unlimited-SVG")`, eager attention, bfloat16; the
  safetensors shard may carry no metadata, in which case load it as a single
  `state_dict` via `safe_open` instead of `load_file`'s sharded path.
- The vendored remote code (`modeling_*.py`) was written against
  transformers 4.x; run it under 5.x with small `hasattr`-guarded backfills
  (`is_torch_fx_available`, flash-attn availability probes) — see `zero-gpu-demo/app.py`.
- `transformers==4.46.3 + huggingface-hub==0.36.0` is the validated stack.
  Gradio 6.13.0 is the newest line that accepts hub 0.36 and streams
  `/call/v2` identically to 6.20 (6.17+ require hub ≥ 1.2).

## 7. Image handling

Same contract as the official Space: the browser resizes to a 2048 × 2048
canvas, centers on a gray background, composites transparent pixels onto
white, and uploads as base64 to a plain `/upload` route; the generation
prompt is `<image> SVG:` with a global (no tiling) view.
