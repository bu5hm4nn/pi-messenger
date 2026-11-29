# Crew progress demo

Run these commands from the pi-messenger root in a separate terminal tab. The widget uses Pi’s native **Ctrl+O** to expand all observed rows. In fullscreen, click the header to toggle it locally.

## Offline replay

```sh
node --experimental-strip-types demo/crew-progress/launch.mjs --scenario all
```

The real widget renders deterministic observations. No Crew backend, provider credentials, or model calls are needed. Each step lasts four seconds. An inactive run stays visible for ten seconds, then the widget clears, just as in a live run. Pick `review-retry`, `review-blocked`, `dispatcher-failed`, `dispatcher-stopped`, or `observation-lost` to play only that case.

The tests in `tests/e2e/` drive both the replay and a real disposable Crew board in fullscreen Pi. The board test uses an offline stub dispatcher and reviewer to exercise the production launch receipt, review lease, and persisted verdict; it makes no model calls. Use Pi 1.7 (or a compatible version) and `tmux`. The test driver uses a private tmux server without touching your existing sessions. Set `PI_BIN` to the Pi executable explicitly so npm does not select an incompatible repo-local CLI:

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

## Observed-launch host contract

An integrating host can opt in with `spawnObservedDispatcher` from `crew/progress/dispatcher.ts`. Supply the Crew project cwd, the existing board directory (an absolute path or a path such as `.pi/messenger/crew` relative to that project cwd, not the caller’s cwd), matching `sprint_id` and `generation` from the board's `config.json`, and the backend executable, arguments and environment. The launcher starts a detached observer, appends backend output to `backend.log`, and passes board/launch identity to the backend. Use the normal Crew worker and review paths to publish task leases; load `crew/progress/crew-dispatcher-observer.ts` in the backend Pi if you also want its resolved model, thinking level, and turn/wait state. The watching Pi does not need to load the Messenger tool. These files are local display evidence, not authorization or completion gates.

The host owns dispatch and cancellation and must ensure the board is quiescent before starting a new backend. A fresh starting/active receipt prevents a second observed launch on the same board. An expired, missing (for a recorded launch), or unreadable receipt does **not** prove the backend is dead. For such receipts, only pass `replaceUnconfirmedDispatcher: true` after independently confirming the old observer, backend, and all prior board writers are quiescent. The option replaces the observation; it cannot stop an older backend. A terminal receipt describes the immediate backend, not any descendants. Closing the watching Pi does not signal the backend. The detached observer forwards `SIGTERM`, `SIGINT`, and `SIGHUP` to the immediate backend, not recursively to its descendants. Killing the observer (e.g. with `SIGKILL`) does **not** prove that the backend or any of its descendants stopped.

Without this opt-in, a separate watcher has no process or task lease evidence from a detached backend. It can still show the persisted task states and attributed verdicts, but `in_progress` is unknown, live reviews cannot be shown, and dispatcher exit, stop, or failure cannot be inferred. Same-session Crew can instead use its local worker and reviewer evidence. No Scrumble dependency is required.
