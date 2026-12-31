# Four-Track

A personal four-track recorder for the browser. This is stage 5: four tracks, songs, automatic
saving, undo, crash recovery, loop, punch-in, metronome, merge, effects, tape speed, WAV export,
song files, colours and offline use.

    npm install
    npm run dev        # try it on this computer
    npm test           # timing, song and colour tests
    npm run test:e2e   # production build in Chrome (one test takes 3 minutes)

Set `CHROME_PATH` to use an installed Chrome for the last one, and `LIVE_URL` to test a published copy.

The microphone only works over https or on localhost. Recordings stay on the device.

- `src/audio/` is the sound. `tape-core.ts` is the tape: playhead, tracks, delay correction and click.
  `mixer-core.ts` is tone, compression, distortion, echo, reverb and the limiter, live and for merging.
  `calibration.ts` finds the round-trip delay.
- `src/storage/` keeps songs in the browser's private file storage, through a worker.
  `bundle.ts` and `zip.ts` read and write song files. Everything in an imported file is checked first.
- `src/sync/` copies songs to and from the owner's Google Drive. `plan.ts` decides, `sync.ts` carries it out.
  The Google client ID in `.env` is public by design. There is no secret. Leave it empty to hide syncing.
- `src/recorder.ts` is what the recorder does. `src/ui/` is how it looks.
- `src/theme/` works out readable colours for any background.
- `timing.html` is the stage 1 timing test, linked from Settings.
