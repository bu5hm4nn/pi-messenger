# Crew progress demo

Run these commands from the pi-messenger root in a separate terminal tab. The widget uses Pi’s native **Ctrl+O** to expand all observed rows. In fullscreen, click the header to toggle it locally.

## Offline replay

```sh
node --experimental-strip-types demo/crew-progress/launch.mjs --scenario all
```

The real widget renders deterministic observations. No Crew backend, provider credentials, or model calls are needed. Each step lasts four seconds. An inactive run stays visible for ten seconds, then the widget clears, just as in a live run. Pick `review-retry`, `review-blocked`, `dispatcher-failed`, `dispatcher-stopped`, or `observation-lost` to play only that case.

The scenario and board-to-widget tests live in `tests/e2e/`. To include the real fullscreen check, use Pi 1.7 (or a compatible version) and `tmux`. The TypeScript test driver uses a private tmux server to provide a terminal without touching your existing sessions. Set `PI_BIN` to the Pi executable explicitly so npm does not select an older repo-local CLI:

```sh
PI_BIN="$(command -v pi)" PI_MESSENGER_E2E=1 npm test -- tests/e2e
```

The [Tests workflow](../../.github/workflows/test.yml) runs the full suite, including this offline fullscreen check, on pushes and pull requests. No provider credentials are needed.

## Live run (opt-in)

```sh
node --experimental-strip-types demo/crew-progress/launch.mjs --launch \
  '<provider/worker-model>' '<provider/reviewer-model>'
```

Use model IDs from `pi --list-models` and credentials already configured in Pi. This makes real, potentially billable calls for dispatch, implementations, and reviews. It creates a disposable Git/Crew board with two small sequential tasks. The observer loads only the widget, independently of the detached Messenger process. Nothing reads or changes a Scrumble store. `/quit` closes the observer; it does not cancel the backend. Inspect the printed scratch path and `backend.log` if a task does not start.
