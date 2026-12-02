# ZeroGPU demo — Unlimited-SVG on local GPU hardware

Reference implementation of the pattern documented in
[`docs/zero-gpu-gradio-server.md`](../docs/zero-gpu-gradio-server.md): a
`gr.Server` app that runs `baidu/Unlimited-SVG` **locally** on ZeroGPU with
transformers (no vLLM deployment) and streams the SVG token by token into a
custom HTML studio.

Live instance: [`akhaliq/Unlimited-SVG-ZeroGPU`](https://huggingface.co/spaces/akhaliq/Unlimited-SVG-ZeroGPU)
— that Space is the maintained, working version; treat these files as the
snapshot that accompanies the docs.

## Files

- `app.py` — the `gr.Server` app: custom `/` route, `/upload`, `/api/status`,
  `/api/whoami`, and the `@spaces.GPU` generator registered as the `generate`
  API (xlarge-card 120 s takes, chained continuations, warmup at startup).
- `index.html` — the studio frontend: plain `fetch` + `EventSource` on the
  `/gradio_api/call/v2` wire, auto-chaining, incremental SVG preview, replay
  timelapse with WebM export, and the **ZeroGPU attribution handshake**
  (gradio-app/gradio#13209) that makes logged-in PRO quota apply.
- `requirements.txt` — the validated stack
  (torch 2.8.0, transformers 4.46.3, huggingface-hub 0.36.0; gradio is pinned
  by `sdk_version: 6.13.0` in the Space README).

## Running

Deploy as a `gradio` SDK Space with `hardware: zerogpu` and
`sdk_version: 6.13.0`; copy these three files to the Space root (`app.py` at
root, not nested). No secrets required.
