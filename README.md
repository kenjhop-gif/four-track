# Four-Track

A personal four-track recorder for the browser. This is stage 1, the timing test: it measures the
phone's round-trip delay and checks that recordings line up with a click.

    npm install
    npm run dev        # try it on this computer
    npm test           # timing tests with a simulated delay
    npm run test:e2e   # production build in Chrome (one test takes 3 minutes)

Set `CHROME_PATH` to use an installed Chrome for the last one.

The microphone only works over https or on localhost. Recordings and results stay on the device.

- `src/audio/tape-core.ts` is the tape: playhead, loop, speed, delay correction and click.
- `src/audio/calibration.ts` finds the delay. `src/audio/timing-check.ts` measures a recording.
- `src/timing-log.ts` decides whether each phone check has passed.
