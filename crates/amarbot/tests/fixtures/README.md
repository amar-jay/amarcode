`speech.s16le` is raw 16 kHz mono 16-bit little-endian PCM of the phrase
"Run the tests in the daemon crate.", synthesized with FFmpeg's `flite`
filter (`voice=slt`):

```sh
ffmpeg -f lavfi -i "flite=text='Run the tests in the daemon crate.':voice=slt" \
  -ar 16000 -ac 1 -f s16le speech.s16le
```

`near.s16le` is the same format: a different speaker for the user talking
over a reply in echo cancellation tests, "Can you stop and check the build
logs first?" (`voice=awb`):

```sh
ffmpeg -f lavfi -i "flite=text='Can you stop and check the build logs first?':voice=awb" \
  -ar 16000 -ac 1 -f s16le near.s16le
```
