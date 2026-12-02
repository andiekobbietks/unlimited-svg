---
title: Unlimited SVG
emoji: 🖼️
colorFrom: yellow
colorTo: purple
sdk: gradio
sdk_version: 6.13.0
python_version: '3.12'
app_file: app.py
startup_duration_timeout: 1h
pinned: false
license: mit
models:
  - baidu/Unlimited-SVG
---

# Unlimited SVG

Turn any image into a structured, editable SVG.

This Space runs [`baidu/Unlimited-SVG`](https://huggingface.co/baidu/Unlimited-SVG)
**locally on ZeroGPU hardware** with transformers and streams the SVG into a
custom studio UI — no vLLM deployment. The image-to-SVG workbench serves the
same model contract as the original demo: a 2048 × 2048 global view (no
tiling) generated token by token from the prompt `<image> SVG:`.

## How it works

```
browser -> studio UI (index.html) -> gr.Server app (app.py) -> @spaces.GPU -> streamed SVG
```

- A `gr.Server` app serves the studio at `/` from a custom route and registers
  the generator as a gradio API; the browser talks the plain
  `/gradio_api/call/v2` HTTP+SSE wire — no client library.
- Generation runs in chained GPU takes (80 s each): the model streams until
  its context runs out, and the frontend automatically continues the SVG
  until `</svg>` closes.
- A startup warmup triggers the first GPU allocation and kernel load; the
  first visitor after a restart pays the model-weight load.
- **Quota attribution:** custom frontends on `gr.Server` are treated as
  unauthenticated on ZeroGPU ([gradio-app/gradio#13209](https://github.com/gradio-app/gradio/issues/13209)).
  `index.html` performs the `postMessage` handshake with the HF parent iframe
  that fetches the authenticated `x-ip-token`, so logged-in users' PRO quota
  applies instead of the IP fallback (≈2 min/day).
- Full recipe: [`docs/zero-gpu-gradio-server.md`](docs/zero-gpu-gradio-server.md).
  The same implementation also runs live at
  [`akhaliq/Unlimited-SVG-ZeroGPU`](https://huggingface.co/spaces/akhaliq/Unlimited-SVG-ZeroGPU);
  `zero-gpu-demo/` holds a snapshot of it for reference.

## Hardware

Requires **ZeroGPU** hardware (Settings → Hardware). The README frontmatter
does not set hardware; switching SDKs also requires re-picking it there.

## Notes

- The previous Docker-based demo (thin proxy to a self-hosted vLLM
  deployment) remains in this repository under `web/` with its `Dockerfile`;
  it is not used by the `gradio` SDK.
- Generating a complete SVG takes from tens of seconds to a few minutes,
  depending on image complexity and output length.

## Links

- Model: https://huggingface.co/baidu/Unlimited-SVG
- Code: https://github.com/baidu/Unlimited-SVG
- Project page: https://Unlimited-SVG.github.io

## License

MIT
