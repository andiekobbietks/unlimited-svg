---
title: Unlimited SVG
emoji: 🖼️
colorFrom: yellow
colorTo: purple
sdk: docker
app_port: 7860
pinned: false
license: mit
models:
  - baidu/Unlimited-SVG
---

# Unlimited SVG

Turn any image into a structured, editable SVG.

This Space is the official demo frontend for
[`baidu/Unlimited-SVG`](https://huggingface.co/baidu/Unlimited-SVG). It serves the
image-to-SVG workbench and streams generation from a self-hosted vLLM deployment;
no model weights are loaded in this Space.

## How it works

```
browser -> this Space (static UI + thin proxy) -> vLLM deployment -> streamed SVG
```

- The UI resizes the image in the browser to a 2048 × 2048 canvas, preserving the
  aspect ratio, centers it on a gray background, and composites transparent
  pixels onto white before upload.
- Generation is streamed back token by token, so the SVG appears progressively.
- The model contract is a 2048 × 2048 global view (no tiling) with the prompt
  `<image> SVG:`.

## Configuration

Set these in **Settings → Variables and secrets** if you deploy your own copy:

- `SVG_VLLM_URLS` — base URL of a service exposing the same `/api/status`,
  `/api/prepare` and `/api/generate` routes as `web/app.py`
- `SVG_API_KEY` — optional bearer token forwarded to that service
- `SVG_MODEL_NAME` — model name reported by the UI, defaults to `Unlimited-SVG`
- `SVG_MAX_CONCURRENCY` — maximum simultaneous generations, defaults to `16`

## Notes

- Generating a complete SVG can take from tens of seconds to a few minutes,
  depending on image complexity and output length.
- This Space contains only frontend code (`web/`) plus a small FastAPI proxy;
  the model and weights live in the
  [model repository](https://huggingface.co/baidu/Unlimited-SVG).

## Links

- Model: https://huggingface.co/baidu/Unlimited-SVG
- Code: https://github.com/baidu/Unlimited-SVG
- Project page: https://Unlimited-SVG.github.io

## License

MIT
