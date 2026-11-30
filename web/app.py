"""Image-to-SVG web frontend for Unlimited-SVG vLLM replicas."""
import base64
import io
import json
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated

import httpx
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image, ImageOps, UnidentifiedImageError

STATIC = Path(__file__).resolve().parent / "static"
MODEL = os.environ.get("SVG_MODEL_NAME", "Unlimited-SVG")
# Optional bearer token forwarded to vLLM when it is started with --api-key.
API_KEY = os.environ.get("SVG_API_KEY")
# Comma-separated vLLM base URLs, one per replica.
BACKENDS = [u.strip().rstrip("/") for u in os.environ.get("SVG_VLLM_URLS", "http://127.0.0.1:10000").split(",")
            if u.strip()]
PROMPT = "<image> SVG:"
INPUT_RESOLUTION = 2048
CONTEXT = 32768
MAX_BYTES = 32 * 1024 * 1024


@asynccontextmanager
async def lifespan(app):
    timeout = httpx.Timeout(connect=5, read=240, write=60, pool=30)
    headers = {"Authorization": f"Bearer {API_KEY}"} if API_KEY else None
    async with httpx.AsyncClient(trust_env=False, timeout=timeout, headers=headers,
                                 limits=httpx.Limits(max_connections=512, max_keepalive_connections=64)) as client:
        app.state.vllm = client
        app.state.inflight = dict.fromkeys(BACKENDS, 0)
        yield


app = FastAPI(title="Image-to-SVG workbench", lifespan=lifespan)
app.mount("/assets", StaticFiles(directory=STATIC), name="assets")


@app.get("/")
async def index():
    return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-cache"})


@app.get("/api/status")
async def status(request: Request):
    online = False
    context = CONTEXT
    for url in BACKENDS:
        try:
            response = await request.app.state.vllm.get(url + "/v1/models", timeout=4)
            response.raise_for_status()
            match = next((m for m in response.json()["data"] if m["id"] == MODEL), None)
        except (httpx.HTTPError, ValueError, KeyError):
            continue
        if match:
            online = True
            context = match.get("max_model_len") or CONTEXT
            break
    return {"online": online, "model": MODEL, "context": context, "prompt": PROMPT}


def flatten_alpha(image: Image.Image) -> Image.Image:
    """Composite transparent pixels onto white so they do not turn black."""
    if image.mode not in ("RGBA", "LA", "PA") and "transparency" not in image.info:
        return image.convert("RGB")
    rgba = image.convert("RGBA")
    white = Image.new("RGB", rgba.size, (255, 255, 255))
    white.paste(rgba, mask=rgba.getchannel("A"))
    return white


def prepare_image(data: bytes, resolution: int, accept_prepared: bool = False):
    try:
        with Image.open(io.BytesIO(data)) as image:
            if Image.MAX_IMAGE_PIXELS and image.width * image.height > Image.MAX_IMAGE_PIXELS:
                raise HTTPException(413, "This image has too many pixels. Reduce its dimensions and upload it again.")
            # The browser posts the RGB PNG returned by /api/prepare. Validate it
            # and reuse its bytes when it already matches the model input.
            if (accept_prepared and image.format == "PNG" and image.mode == "RGB"
                    and image.size == (resolution, resolution) and not image.info
                    and not image.is_animated):
                image.verify()
                return data, image.size, (0, 0, resolution, resolution)
            image = flatten_alpha(ImageOps.exif_transpose(image))
            size = image.size
            # Mirror ImageOps.pad and report the exact rectangle pasted into the training canvas.
            fitted = ImageOps.contain(image, (resolution, resolution))
            if min(fitted.size) == 0:
                fitted = image.resize(tuple(max(1, side) for side in fitted.size), Image.Resampling.BICUBIC)
            left = round((resolution - fitted.width) / 2)
            top = round((resolution - fitted.height) / 2)
            square = fitted
            if fitted.size != (resolution, resolution):
                square = Image.new("RGB", (resolution, resolution), (127, 127, 127))
                square.paste(fitted, (left, top))
            output = io.BytesIO()
            square.save(output, format="PNG", compress_level=3)
            return output.getvalue(), size, (left, top, fitted.width, fitted.height)
    except Image.DecompressionBombError as exc:
        raise HTTPException(413, "This image has too many pixels. Reduce its dimensions and upload it again.") from exc
    except (UnidentifiedImageError, OSError, ValueError, SyntaxError) as exc:
        raise HTTPException(422, "This image could not be read. Upload a valid raster image such as PNG, JPEG or WebP.") from exc


async def upload_image(file: UploadFile, resolution: int, *, accept_prepared: bool = False):
    if resolution != INPUT_RESOLUTION:
        raise HTTPException(422, "The model requires an input size of 2048 × 2048.")
    content = await file.read(MAX_BYTES + 1)
    await file.close()
    if len(content) > MAX_BYTES:
        raise HTTPException(413, "The file exceeds 32 MB. Upload a smaller image.")
    return await run_in_threadpool(prepare_image, content, resolution, accept_prepared)


@app.post("/api/prepare")
async def prepare(image: Annotated[UploadFile, File()], resolution: Annotated[int, Form()] = INPUT_RESOLUTION):
    png, (width, height), content_box = await upload_image(image, resolution)
    return Response(png, media_type="image/png", headers={
        "X-Source-Width": str(width), "X-Source-Height": str(height), "Cache-Control": "no-store",
        "X-Content-Box": " ".join(map(str, content_box)),
    })


def event(**data):
    return json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n"


@app.post("/api/generate")
async def generate(
    request: Request,
    image: Annotated[UploadFile, File()],
    resolution: Annotated[int, Form()] = INPUT_RESOLUTION,
    temperature: Annotated[float, Form(ge=0, le=2, allow_inf_nan=False)] = 0,
    top_p: Annotated[float, Form(gt=0, le=1, allow_inf_nan=False)] = 1,
    top_k: Annotated[int, Form(ge=-1)] = 0,
    repetition_penalty: Annotated[float, Form(gt=0, allow_inf_nan=False)] = 1,
    seed: Annotated[int | None, Form(ge=-(2**63), lt=2**63)] = None,
    max_tokens: Annotated[int | None, Form(ge=1, le=CONTEXT)] = None,
):
    png, _, _ = await upload_image(image, resolution, accept_prepared=True)
    url = "data:image/png;base64," + base64.b64encode(png).decode("ascii")
    content = [{"type": "image_url", "image_url": {"url": url}}, {"type": "text", "text": PROMPT}]
    payload = {
        "model": MODEL, "messages": [{"role": "user", "content": content}],
        "temperature": temperature, "top_p": top_p, "top_k": top_k,
        "repetition_penalty": repetition_penalty, "stream": True,
        "stream_options": {"include_usage": True, "continuous_usage_stats": True},
    }
    if seed is not None:
        payload["seed"] = seed
    if max_tokens is not None:
        payload["max_completion_tokens"] = max_tokens
    client = request.app.state.vllm
    inflight = request.app.state.inflight

    async def stream():
        finish = None
        usage = {}
        reported_prompt = False
        # Send each request to the replica with the fewest active streams.
        base_url = min(inflight, key=inflight.get)
        inflight[base_url] += 1
        try:
            async with client.stream("POST", base_url + "/v1/chat/completions", json=payload) as upstream:
                if upstream.is_error:
                    await upstream.aread()
                upstream.raise_for_status()
                async for line in upstream.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        break
                    if not data:
                        continue
                    chunk = json.loads(data)
                    if chunk.get("error"):
                        error = chunk["error"]
                        yield event(error=error.get("message", "Generation failed.") if isinstance(error, dict) else str(error))
                        return
                    usage = chunk.get("usage") or usage
                    if not reported_prompt and usage.get("prompt_tokens"):
                        prompt_tokens = usage["prompt_tokens"]
                        yield event(prompt_tokens=prompt_tokens,
                                    max_tokens=min(max_tokens or CONTEXT, CONTEXT - prompt_tokens))
                        reported_prompt = True
                    for choice in chunk.get("choices", []):
                        text = choice.get("delta", {}).get("content")
                        if text:
                            yield event(text=text, completion_tokens=usage.get("completion_tokens"))
                        finish = choice.get("finish_reason") or finish
            if finish:
                yield event(finish=finish, usage=usage)
            else:
                yield event(error="The model disconnected. The source received so far is available.")
        except httpx.HTTPStatusError as exc:
            body = await exc.response.aread()
            try:
                msg = json.loads(body).get("error", {}).get("message", "")
            except (ValueError, AttributeError):
                msg = ""
            yield event(error=f"Model request failed (HTTP {exc.response.status_code}). {str(msg)[:300]}")
        except httpx.TimeoutException:
            yield event(error="The model response timed out. Please try again.")
        except (httpx.HTTPError, ValueError, KeyError):
            yield event(error="The model response could not be read. Check the model status and try again.")
        finally:
            inflight[base_url] -= 1

    return StreamingResponse(stream(), media_type="application/x-ndjson", headers={
        "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no",
    })
