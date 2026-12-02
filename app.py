"""Unlimited-SVG on ZeroGPU — a studio for turning images into editable SVGs.

Runs baidu/Unlimited-SVG locally with transformers instead of a remote vLLM
deployment. A gradio.Server app: the studio UI (index.html) is served from a
custom "/" route, image uploads go through /upload, and generation streams
from a @spaces.GPU function registered through the @app.api endpoint — the
same pattern as akhaliq/inkling-2-mini and kandinskylab/Kandinsky-ImageSR.

An earlier revision registered the streamer through a legacy gr.Interface
mounted with mount_gradio_app("/gradio") instead; on that path the first
take ran but every later take sat queued forever (the frontend chip froze
on "building…"), so the registration now follows the two proven demos.

Model loading follows the official recipe from the baidu/Unlimited-SVG model
card: snapshot_download, eager attention, bfloat16, and the single-shard
state_dict trick when the safetensors shard carries no metadata.
"""

import spaces  # must be imported before torch/transformers touch CUDA

import os

os.environ.setdefault("GRADIO_SSR_MODE", "false")
os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")

import base64
import json
import math
import queue
import sys
import tempfile
import threading
import time
import traceback
import uuid
from pathlib import Path
from typing import Iterator

import torch
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from PIL import Image, ImageOps
from safetensors import safe_open
from safetensors.torch import load_file
from transformers import AutoModel, AutoTokenizer, TextIteratorStreamer

# --- transformers 5.x compat shims for baidu/Unlimited-SVG's vendored code ---
# modeling_deepseekv2.py was written against the 4.x API; a few helpers it
# imports were removed in the 5.x line (which gradio 6.32's hub requirement
# forces). Backfill them before the dynamic module gets imported below.
# Every shim is hasattr-guarded: harmless where the symbol still exists.
import sys as _sys
import types as _types
import transformers.utils as _t_utils
import transformers.utils.import_utils as _t_imports

if not hasattr(_t_imports, "is_torch_fx_available"):
    _t_imports.is_torch_fx_available = lambda: False  # FX tracing unused at inference
if not hasattr(_t_utils, "is_torch_fx_available"):
    _t_utils.is_torch_fx_available = _t_imports.is_torch_fx_available
for _fa in ("is_flash_attn_2_available", "is_flash_attn_greater_or_equal_2_10"):
    if not hasattr(_t_utils, _fa):
        setattr(_t_utils, _fa, lambda: False)  # eager attention; flash-attn not installed
    if not hasattr(_t_imports, _fa):
        setattr(_t_imports, _fa, getattr(_t_utils, _fa))

try:
    import transformers.pytorch_utils as _t_ptu
except ImportError:
    _t_ptu = _types.ModuleType("transformers.pytorch_utils")
    _sys.modules["transformers.pytorch_utils"] = _t_ptu
if not hasattr(_t_ptu, "ALL_LAYERNORM_LAYERS"):
    _t_ptu.ALL_LAYERNORM_LAYERS = []
if not hasattr(_t_ptu, "is_torch_greater_or_equal_than_1_13"):
    _t_ptu.is_torch_greater_or_equal_than_1_13 = True  # torch 2.8 ≫ 1.13

if not hasattr(_t_utils, "add_start_docstrings"):
    def _doc_stub(*_args, **_kwargs):
        def _decorator(fn):
            return fn
        return _decorator
    _t_utils.add_start_docstrings = _doc_stub
    _t_utils.add_start_docstrings_to_model_forward = _doc_stub
    _t_utils.replace_return_docstrings = _doc_stub
# --- end shims ---

import gradio as gr
from huggingface_hub import snapshot_download

MODEL_ID = "baidu/Unlimited-SVG"
PROMPT = "<image> SVG:"
INPUT_RESOLUTION = 2048          # the model card trains/infers at 2048 x 2048
CONTEXT = 32768                  # vLLM deployment context; cap here too
DEFAULT_MAX_NEW_TOKENS = 8192    # matches infer()'s default
MAX_NEW_TOKENS = 30000           # the model card's generate() cap
GPU_WINDOW = 120                # @spaces.GPU duration, on the xlarge card (full A100/H200
                                # half vs the RTX PRO 6000 half-card pool we started on).
                                # size="xlarge" requests the duration AS-IS (the 1.5×
                                # duration_factor pre-multiply applies to the half-card
                                # pool only), so 120 is requested as 120s — inkling's
                                # high-effort window, well under the 300s per-call cap.
                                # Larger takes = fewer chain handoffs, and handoffs are
                                # costly here: every continuation re-prefills the whole
                                # partial SVG, which only grows. 280 was rejected on the
                                # half-card pool (ZeroGPUIllegalDuration); xlarge 120 is
                                # the proven shape.
PREFILL_MARGIN = 30.0            # prefill + streamer teardown, seconds
SAFETY = 0.85                    # shrink the take budget for rate drift
_TOK_RATE_SEED = 40.0            # seed tok/s; replaced by measured medians
_TOK_RATE_SEEN: list[float] = []

IMAGE_TOKEN_ID = 128815          # from the model card's eval code
PATCH_SIZE = 16
DOWNSAMPLE_RATIO = 4
MAX_UPLOAD_BYTES = 32 * 1024 * 1024

print(f"[startup] loading {MODEL_ID}", flush=True)
tokenizer = AutoTokenizer.from_pretrained(MODEL_ID, trust_remote_code=True)

model_path = snapshot_download(MODEL_ID)
_weights = sorted(Path(model_path).glob("model*.safetensors"))
_load_options = {"low_cpu_mem_usage": True}
if len(_weights) == 1:
    with safe_open(_weights[0], framework="pt", device="cpu") as _shard:
        _metadata = _shard.metadata()
    if _metadata is None:
        _load_options = {"low_cpu_mem_usage": False, "state_dict": load_file(_weights[0])}
print(f"[startup] load options: {sorted(_load_options)}", flush=True)

try:
    model = AutoModel.from_pretrained(
        model_path,
        trust_remote_code=True,
        use_safetensors=True,
        torch_dtype=torch.bfloat16,
        attn_implementation="eager",
        **_load_options,
    ).eval().cuda()
except Exception as _exc:  # e.g. the full state_dict trick ran out of RAM
    print(f"[startup] primary load failed ({_exc!r}); retrying low_cpu_mem_usage", flush=True)
    model = AutoModel.from_pretrained(
        model_path,
        trust_remote_code=True,
        use_safetensors=True,
        torch_dtype=torch.bfloat16,
        attn_implementation="eager",
        low_cpu_mem_usage=True,
    ).eval().cuda()

# transformers 5.x no longer lets plain PreTrainedModel subclasses generate;
# the vendored DeepseekV2ForCausalLM predates that split. Graft the mixin.
from transformers import GenerationMixin as _GenerationMixin
import transformers
_major = int(transformers.__version__.split(".")[0])
if _major >= 5 and not issubclass(type(model), _GenerationMixin):
    type(model).__bases__ = (_GenerationMixin,) + type(model).__bases__
    print("[startup] grafted GenerationMixin onto the remote model class", flush=True)

# The modeling code lives in a transformers dynamic module; the input-building
# helpers (format_messages, text_encode, load_pil_images, BasicImageTransform)
# are defined in that same module, so grab them from it.
_MODULE = sys.modules[type(model).__module__]
format_messages = _MODULE.format_messages
text_encode = _MODULE.text_encode
load_pil_images = _MODULE.load_pil_images
BasicImageTransform = _MODULE.BasicImageTransform
print("[startup] model ready", flush=True)


def build_inputs(image_path: str, partial_svg: str = ""):
    """Replicates infer()'s input building for crop_mode=False, base_size=2048.

    With partial_svg set, builds a continuation: the assistant turn already
    contains the partial SVG (open, no eos), so generation resumes from it and
    long SVGs finish across several ZeroGPU takes."""
    conversation = [
        {"role": "<|User|>", "content": PROMPT, "images": [image_path]},
        {"role": "<|Assistant|>", "content": partial_svg},
    ]
    prompt = format_messages(conversations=conversation, sft_format="plain", system_prompt="")
    images = load_pil_images(conversation)
    transform = BasicImageTransform(mean=(0.5, 0.5, 0.5), std=(0.5, 0.5, 0.5), normalize=True)
    num_queries = math.ceil((INPUT_RESOLUTION // PATCH_SIZE) / DOWNSAMPLE_RATIO)  # 32 -> 1057 image tokens
    text_splits = prompt.split("<image>")

    tokenized_str: list[int] = []
    seq_mask: list[bool] = []
    image_tensors = []
    spatial: list[list[int]] = []
    for text_sep, image in zip(text_splits, images):
        sep_tokens = text_encode(tokenizer, text_sep, bos=False, eos=False)
        tokenized_str += sep_tokens
        seq_mask += [False] * len(sep_tokens)
        global_view = ImageOps.pad(
            image, (INPUT_RESOLUTION, INPUT_RESOLUTION),
            color=tuple(int(x * 255) for x in transform.mean),
        )
        image_tensors.append(transform(global_view).to(torch.bfloat16))
        spatial.append([1, 1])
        image_tokens = ([IMAGE_TOKEN_ID] * num_queries + [IMAGE_TOKEN_ID]) * num_queries
        image_tokens += [IMAGE_TOKEN_ID]
        tokenized_str += image_tokens
        seq_mask += [True] * len(image_tokens)
    sep_tokens = text_encode(tokenizer, text_splits[-1], bos=False, eos=False)
    while len(sep_tokens) > 1 and sep_tokens[-1] == tokenizer.eos_token_id:
        sep_tokens.pop()  # a continuation prefix must end inside the open assistant turn
    tokenized_str += sep_tokens
    seq_mask += [False] * len(sep_tokens)

    tokenized_str = [0] + tokenized_str   # bos, per text_encode's default
    seq_mask = [False] + seq_mask
    return (
        torch.LongTensor(tokenized_str),
        torch.tensor(seq_mask, dtype=torch.bool),
        torch.stack(image_tensors, dim=0),
        torch.tensor(spatial, dtype=torch.long),
        len(tokenized_str),
    )


def current_rate() -> float:
    """Median measured decode rate of recent generations, tok/s."""
    if _TOK_RATE_SEEN:
        recent = sorted(_TOK_RATE_SEEN[-5:])
        rate = recent[len(recent) // 2]
        return max(5.0, min(rate, 150.0))
    return _TOK_RATE_SEED


def gpu_duration(image_path: str, temperature: float, max_tokens: int, partial_svg: str = "") -> int:
    """ZeroGPU duration: sized to the requested tokens at the current rate."""
    requested = max_tokens if max_tokens and max_tokens > 0 else DEFAULT_MAX_NEW_TOKENS
    seconds = PREFILL_MARGIN + min(requested, MAX_NEW_TOKENS) / max(current_rate(), 1.0) / SAFETY
    return int(max(50, min(seconds, GPU_WINDOW)))


@spaces.GPU(size="xlarge", duration=gpu_duration)
def _generate(image_path: str, temperature: float, max_tokens: int, partial_svg: str = "") -> Iterator[dict]:
    """Stream the SVG generation, yielding {"add": delta, "tokens": n} dicts.

    With partial_svg set this is a continuation take: the input ends inside
    the open assistant turn with the partial SVG, so the model resumes it."""
    try:
        input_ids, images_seq_mask, images_ori, images_spatial_crop, prompt_tokens = build_inputs(image_path, partial_svg)
    except Exception:
        traceback.print_exc()
        print(f"[gen] build_inputs failed for image_path={image_path!r} partial_len={len(partial_svg)}", flush=True)
        raise

    try:
        input_ids = input_ids.cuda()
        images_ori = images_ori.cuda()
        images_spatial_crop = images_spatial_crop
    except Exception:
        traceback.print_exc()
        print("[gen] cuda transfer failed", flush=True)
        raise

    limit = max_tokens if max_tokens and max_tokens > 0 else DEFAULT_MAX_NEW_TOKENS
    limit = max(1, min(limit, MAX_NEW_TOKENS, CONTEXT - prompt_tokens))
    budget = max(1, min(limit, int((GPU_WINDOW - PREFILL_MARGIN) * current_rate() * SAFETY)))
    print(f"[gen] prompt_tokens={prompt_tokens} requested={max_tokens} budget={budget} "
          f"temperature={temperature} rate={current_rate():.1f}", flush=True)

    images_crop = torch.zeros((1, 3, INPUT_RESOLUTION, INPUT_RESOLUTION))
    streamer = TextIteratorStreamer(
        tokenizer, skip_prompt=True, skip_special_tokens=False, timeout=GPU_WINDOW + 120.0,
    )
    gen_kwargs = dict(
        input_ids=input_ids.unsqueeze(0).cuda(),
        images=[(images_crop.cuda(), images_ori.cuda())],
        images_seq_mask=images_seq_mask.unsqueeze(0).cuda(),
        images_spatial_crop=images_spatial_crop,   # stays on CPU, as in infer()
        eos_token_id=tokenizer.eos_token_id,
        streamer=streamer,
        max_new_tokens=budget,
        use_cache=True,
    )
    if temperature and temperature > 0:
        gen_kwargs.update(do_sample=True, temperature=temperature, top_p=1.0, top_k=0, repetition_penalty=1.0)
    else:
        gen_kwargs.update(do_sample=False, no_repeat_ngram_size=0, repetition_penalty=1.0)

    def _worker():
        try:
            with torch.autocast("cuda", dtype=torch.bfloat16), torch.no_grad():
                model.generate(**gen_kwargs)
        except Exception:
            traceback.print_exc()
            print("[gen] model.generate raised — see traceback above", flush=True)
            raise

    thread = threading.Thread(target=_worker, daemon=True)
    thread.start()

    eos_text = tokenizer.decode([tokenizer.eos_token_id], skip_special_tokens=False)
    produced = 0
    started = time.perf_counter()
    try:
        for chunk in streamer:
            chunk = chunk.replace(eos_text, "")
            if chunk:
                produced += 1
                yield {"add": chunk, "tokens": produced}
    finally:
        thread.join(timeout=60.0)
        elapsed = max(time.perf_counter() - started, 1e-6)
        if produced:
            _TOK_RATE_SEEN.append(produced / elapsed)
        print(f"[perf] prompt_tokens={prompt_tokens} generated={produced} tokens "
              f"in {elapsed:.1f}s (≈{produced / elapsed:.1f} tok/s)", flush=True)

    yield {"done": True, "tokens": produced, "limit": budget, "prompt_tokens": prompt_tokens}


app = gr.Server(title="Unlimited SVG · ZeroGPU Studio")

UPLOAD_DIR = Path(__file__).resolve().parent / "uploads"
UPLOAD_DIR.mkdir(exist_ok=True)


@app.api(name="generate", stream_every=0, concurrency_limit=None)
def generate(
    image_path: str = "",
    temperature: float = 0.0,
    max_tokens: int = 0,
    partial_svg: str = "",
    data: dict | list | None = None,
) -> Iterator[str]:
    """Streams the generation over the gradio call API.

    Wire-format shim, as in inkling-2-mini: gradio's /call/v2 handler rejects
    any body key that is not an endpoint parameter, and a caller in the
    request chain (queue machinery / ZeroGPU middleware) POSTs the arguments
    wrapped in a top-level "data" key. Declaring `data` here lets both wire
    formats through; unwrap before use.

    Every yield is one JSON payload: {"add": delta, "tokens": n} while
    streaming, a final {"done": True, ...} when the generation ends, or
    {"error": ...} on failure. Registration follows the Server-mode docs:
    the generator is registered directly via @app.api, with stream_every=0 —
    every yield is emitted the moment it is produced (the inkling studio's
    registration, which renders in true real time; gradio's 0.5 default
    coalesces the SSE stream into 2 Hz bursts instead) — and drives the
    @spaces.GPU generator inline, inside
    the request context — so ZeroGPU attributes the task to the caller's
    account, and gradio's own SSE keepalives hold the connection open.
    """
    if data is not None:
        if isinstance(data, dict):
            image_path = data.get("image_path", image_path)
            if "temperature" in data:
                temperature = data["temperature"]
            if "max_tokens" in data:
                max_tokens = data["max_tokens"]
            if "partial_svg" in data:
                partial_svg = data["partial_svg"]
        elif isinstance(data, list) and data:
            if data[0] is not None:
                image_path = str(data[0])
            if len(data) > 1 and data[1] is not None:
                temperature = float(data[1])
            if len(data) > 2 and data[2]:
                max_tokens = int(data[2])
            if len(data) > 3 and data[3]:
                partial_svg = str(data[3])

    def _as_path(value):
        """Coerce whatever arrived into a local path string: a plain str passes;
        a gradio file-dict ({"path": ...}) unwraps; anything else is dropped
        and logged, so a wire-shape surprise shows in the log as a line, not a
        TypeError traceback."""
        if isinstance(value, dict):
            value = value.get("path") or ""
        if not isinstance(value, str):
            print(f"[wire] dropped non-str image_path: {type(value).__name__} {value!r}", flush=True)
            return ""
        return value

    image_path = _as_path(image_path)
    path = Path(image_path)
    if not path.is_file():
        yield json.dumps({"error": "No uploaded image found — drop an image first."})
        return
    # Normalize the upload on the CPU before any GPU time is spent: a corrupt
    # or bomb-sized file dies here with a clean message instead of an OSError
    # raised inside the GPU worker (which burns a slot to say "OSError").
    normalized = UPLOAD_DIR / f"norm-{uuid.uuid4().hex}.jpg"
    try:
        with Image.open(path) as img:
            ImageOps.exif_transpose(img).convert("RGB").save(normalized, "JPEG", quality=95)
    except Exception as exc:
        yield json.dumps({
            "error": f"The image could not be read — upload it again. "
                     f"({type(exc).__name__}: {str(exc)[:200]})",
        })
        return
    path = normalized
    try:
        for item in _generate(str(path), float(temperature or 0.0), int(max_tokens or 0), partial_svg or ""):
            yield json.dumps(item)
    except Exception as exc:
        aborted = type(exc).__name__ == "ZeroGPUTaskAborted"
        if aborted:
            yield json.dumps({"error": "Generation was interrupted — the partial SVG received is kept."})
        else:
            detail_tb = ""
            detail = getattr(exc, "detail", None)
            if isinstance(detail, dict):
                detail_tb = detail.get("traceback") or ""
            yield json.dumps({
                "error": f"Generation failed: {type(exc).__name__}: {str(exc)[:300]}",
                "traceback": detail_tb or traceback.format_exc()[-4000:],
            })


@app.post("/upload")
async def upload(request: Request):
    """Accept the browser-prepared 2048 image as a raw body (the studio
    posts the JPEG blob directly); the local path feeds the generate endpoint."""
    content = await request.body()
    if len(content) == 0:
        raise HTTPException(400, "Empty upload.")
    if len(content) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, "The image exceeds 32 MB.")
    name = f"{uuid.uuid4().hex}.jpg"
    (UPLOAD_DIR / name).write_bytes(content)
    return JSONResponse({"url": f"/uploads/{name}", "path": str(UPLOAD_DIR / name)})


@app.get("/uploads/{name}")
async def serve_upload(name: str):
    safe = (UPLOAD_DIR / name).resolve()
    if not str(safe).startswith(str(UPLOAD_DIR.resolve())) or not safe.is_file():
        raise HTTPException(404, "Not found.")
    return FileResponse(safe)


@app.get("/api/status")
async def status():
    return JSONResponse({
        "online": True,
        "model": MODEL_ID,
        "prompt": PROMPT,
        "context": CONTEXT,
        "input_resolution": INPUT_RESOLUTION,
        "default_max_new_tokens": DEFAULT_MAX_NEW_TOKENS,
        "gpu_window_seconds": GPU_WINDOW,
    })


@app.get("/api/whoami")
async def whoami(request: Request):
    """Identity debugging: what the HF proxy injected into this request.

    Returns only whether an X-IP-Token arrived and its JWT claim KEYS — never
    the token or the values. ZeroGPU quota attribution rides entirely on this
    header: a token whose claims are empty/IP-only means the browser session
    carried no HF login, and PRO quota cannot apply. The same keys are printed
    to the container log so a support paste is enough to diagnose."""
    raw = request.headers.get("x-ip-token")
    claims: list[str] = []
    token_error = None
    token_user = None
    if raw:
        try:
            mid = raw.split(".")[1]
            mid += "=" * (-len(mid) % 4)
            payload = json.loads(base64.urlsafe_b64decode(mid))
            claims = sorted(payload.keys())
            # 'error' marks a degraded token (the proxy could not certify the
            # session; the SDK then falls back to IP-based quotas). 'user' is
            # the account the proxy resolved — safe to show truncated.
            token_error = payload.get("error")
            token_user = str(payload.get("user"))[:48] if payload.get("user") else None
        except Exception:
            claims = ["<undecodable>"]
    print(f"[whoami] x-ip-token present={bool(raw)} claim_keys={claims} error={token_error!r} user={token_user!r}", flush=True)
    return JSONResponse({"has_x_ip_token": bool(raw), "claim_keys": claims,
                         "error": token_error, "user": token_user})


@app.get("/", response_class=HTMLResponse)
async def index():
    html_path = Path(__file__).resolve().parent / "index.html"
    return HTMLResponse(html_path.read_text(encoding="utf-8"))


@spaces.GPU(size="xlarge", duration=60)
def _warmup():
    """Fire the ZeroGPU hook at startup so the first visitor skips model init.
    Same size pool as real takes — the warmup must exercise the card they use."""
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "warmup.png"
        Image.new("RGB", (256, 256), (127, 127, 127)).save(path)
        input_ids, images_seq_mask, images_ori, images_spatial_crop, _ = build_inputs(str(path))
        images_crop = torch.zeros((1, 3, INPUT_RESOLUTION, INPUT_RESOLUTION))
        with torch.autocast("cuda", dtype=torch.bfloat16), torch.no_grad():
            model.generate(
                input_ids=input_ids.unsqueeze(0).cuda(),
                images=[(images_crop.cuda(), images_ori.cuda())],
                images_seq_mask=images_seq_mask.unsqueeze(0).cuda(),
                images_spatial_crop=images_spatial_crop,
                eos_token_id=tokenizer.eos_token_id,
                max_new_tokens=8,
                do_sample=False,
                use_cache=True,
            )


def _warmup_async():
    """Warm up in the background: a startup warmup that waits on a busy GPU
    pool must never delay app.launch() — visitors can take while it retries."""
    for _attempt in range(1, 4):
        try:
            _warmup()
            print(f"[startup] warmup done on attempt {_attempt}", flush=True)
            return
        except Exception as exc:
            print(f"[startup] warmup attempt {_attempt} failed ({exc!r})", flush=True)
            time.sleep(8)
    print("[startup] warmup gave up — the first visitor pays the init", flush=True)

threading.Thread(target=_warmup_async, daemon=True).start()


if __name__ == "__main__":
    app.launch(show_error=True)
