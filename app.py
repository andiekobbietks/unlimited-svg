"""Hugging Face Space for Unlimited-SVG.

Serves the image-to-SVG workbench and forwards generation to a remote vLLM
deployment that exposes the same ``/api`` routes as ``web/app.py`` (the demo
aggregator). No model weights are loaded in this Space.
"""
import asyncio
import os
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated

import httpx
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

from web.app import CONTEXT, INPUT_RESOLUTION, MAX_BYTES, PROMPT, event, prepare_image

UPSTREAM = os.environ.get("SVG_VLLM_URLS", "").strip().rstrip("/")
API_KEY = os.environ.get("SVG_API_KEY")
MODEL = os.environ.get("SVG_MODEL_NAME", "Unlimited-SVG")
MAX_CONCURRENCY = max(1, int(os.environ.get("SVG_MAX_CONCURRENCY", "16")))
FLUSH_BYTES = 16 * 1024
FLUSH_SECONDS = 0.2

STATIC = Path(__file__).resolve().parent / "web" / "static"

_inflight = 0
_inflight_lock = asyncio.Lock()


def _headers() -> dict:
    return {"Authorization": f"Bearer {API_KEY}"} if API_KEY else {}


async def _check_upstream() -> None:
    if not UPSTREAM:
        print("SVG_VLLM_URLS is not set", flush=True)
        return
    try:
        async with httpx.AsyncClient(timeout=8, trust_env=False) as client:
            response = await client.get(UPSTREAM + "/api/status", headers=_headers())
        print(f"upstream status: HTTP {response.status_code} {response.text[:200]}", flush=True)
    except Exception as exc:  # surfacing the failure in the Space logs is enough
        print(f"upstream check failed: {type(exc).__name__}: {exc}", flush=True)


@asynccontextmanager
async def lifespan(_: FastAPI):
    await _check_upstream()
    yield


app = FastAPI(title="Unlimited-SVG", lifespan=lifespan)
app.mount("/assets", StaticFiles(directory=STATIC), name="assets")


async def _acquire_slot() -> bool:
    global _inflight
    async with _inflight_lock:
        if _inflight >= MAX_CONCURRENCY:
            return False
        _inflight += 1
        return True


async def _release_slot() -> None:
    global _inflight
    async with _inflight_lock:
        _inflight -= 1


@app.get("/")
async def index():
    return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-cache"})


@app.get("/api/status")
async def status():
    base = {"model": MODEL, "context": CONTEXT, "prompt": PROMPT}
    if not UPSTREAM:
        return {**base, "online": False}
    try:
        async with httpx.AsyncClient(timeout=5, trust_env=False) as client:
            response = await client.get(UPSTREAM + "/api/status", headers=_headers())
            response.raise_for_status()
            data = response.json()
        return {**base, "online": bool(data.get("online"))}
    except Exception:
        return {**base, "online": False}


@app.post("/api/prepare")
async def prepare(
    image: Annotated[UploadFile, File()],
    resolution: Annotated[int, Form()] = INPUT_RESOLUTION,
):
    content = await image.read(MAX_BYTES + 1)
    await image.close()
    if len(content) > MAX_BYTES:
        raise HTTPException(413, "The image exceeds 32 MB.")
    if resolution != INPUT_RESOLUTION:
        raise HTTPException(422, "The model requires an input size of 2048 x 2048.")
    png, (width, height), box = await run_in_threadpool(prepare_image, content, resolution)
    return Response(png, media_type="image/png", headers={
        "X-Source-Width": str(width),
        "X-Source-Height": str(height),
        "X-Content-Box": " ".join(map(str, box)),
        "Cache-Control": "no-store",
    })


@app.post("/api/generate")
async def generate(
    image: Annotated[UploadFile, File()],
    resolution: Annotated[int, Form()] = INPUT_RESOLUTION,
    temperature: Annotated[float, Form(ge=0, le=2, allow_inf_nan=False)] = 0,
    top_p: Annotated[float, Form(gt=0, le=1, allow_inf_nan=False)] = 1,
    top_k: Annotated[int, Form(ge=-1)] = 0,
    repetition_penalty: Annotated[float, Form(gt=0, allow_inf_nan=False)] = 1,
    seed: Annotated[int | None, Form(ge=-(2**63), lt=2**63)] = None,
    max_tokens: Annotated[int | None, Form(ge=1, le=CONTEXT)] = None,
):
    if resolution != INPUT_RESOLUTION:
        raise HTTPException(422, "The model requires an input size of 2048 x 2048.")
    content = await image.read(MAX_BYTES + 1)
    await image.close()
    if len(content) > MAX_BYTES:
        raise HTTPException(413, "The image exceeds 32 MB.")
    if not UPSTREAM:
        raise HTTPException(503, "The demo backend is not configured.")
    if not await _acquire_slot():
        raise HTTPException(429, "The demo is at capacity. Please try again shortly.")

    filename = image.filename or "model-input.jpg"
    content_type = image.content_type or "application/octet-stream"
    data = {"resolution": str(INPUT_RESOLUTION)}
    for key, value in (
        ("temperature", temperature),
        ("top_p", top_p),
        ("top_k", top_k),
        ("repetition_penalty", repetition_penalty),
        ("seed", seed),
        ("max_tokens", max_tokens),
    ):
        if value is not None:
            data[key] = str(value)

    async def stream():
        started = time.monotonic()
        first = True
        try:
            timeout = httpx.Timeout(connect=10, read=1800, write=60, pool=30)
            async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
                async with client.stream(
                    "POST", UPSTREAM + "/api/generate",
                    files={"image": (filename, content, content_type)},
                    data=data, headers=_headers(),
                ) as upstream:
                    print(f"upstream response after {time.monotonic()-started:.2f}s", flush=True)
                    if upstream.is_error:
                        body = await upstream.aread()
                        yield event(error=f"Upstream HTTP {upstream.status_code}: {body[:300]!r}")
                        return
                    buffer = bytearray()
                    last_flush = time.monotonic()
                    async for chunk in upstream.aiter_raw():
                        if not chunk:
                            continue
                        if first:
                            print(f"upstream first chunk after {time.monotonic()-started:.2f}s", flush=True)
                            first = False
                        buffer.extend(chunk)
                        now = time.monotonic()
                        if len(buffer) >= FLUSH_BYTES or now - last_flush >= FLUSH_SECONDS:
                            yield bytes(buffer)
                            buffer.clear()
                            last_flush = now
                    if buffer:
                        yield bytes(buffer)
            print(f"upstream finished after {time.monotonic()-started:.2f}s", flush=True)
        except httpx.TimeoutException:
            yield event(error="The model timed out. Please try again.")
        except (httpx.HTTPError, ValueError) as exc:
            yield event(error=f"Upstream error: {type(exc).__name__}: {exc}")
        finally:
            await _release_slot()

    return StreamingResponse(stream(), media_type="application/x-ndjson", headers={
        "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no",
    })
