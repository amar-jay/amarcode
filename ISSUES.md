# Issues

## 1. Stream remote voice over WebRTC

Today, Amarcode uses WebRTC for local desktop voice. When connected to a remote daemon, the client records the whole utterance and starts uploading it only after the user stops speaking. That puts the audio transfer on the response path after every turn.

Use a WebRTC client on the user's device to stream microphone audio to a WebRTC peer on the remote daemon host as the user speaks. Keep recorded uploads as a fallback when WebRTC is unavailable.

This issue is about audio transport. It is complete when the remote peer receives audio before the user finishes speaking. Streaming transcription is separate.
