import { expect, test } from "bun:test";
import { createSpeechHold } from "../src/speech-hold";

function fakePlayback() {
  const queued: { text: string; started?: () => void; ended?: () => void }[] =
    [];
  let playing = false;
  let stops = 0;
  return {
    queued,
    spoken: () => queued.map(({ text }) => text),
    /** The engine begins the next sentence. */
    start(index: number) {
      playing = true;
      queued[index]?.started?.();
    },
    finish(index: number) {
      playing = false;
      queued[index]?.ended?.();
    },
    idle() {
      playing = false;
    },
    stops: () => stops,
    playback: {
      play(
        text: string,
        _id: string,
        started?: () => void,
        ended?: () => void,
      ) {
        queued.push({ text, started, ended });
      },
      enqueue(
        text: string,
        _id: string,
        started?: () => void,
        ended?: () => void,
      ) {
        queued.push({ text, started, ended });
      },
      stop() {
        stops++;
        playing = false;
      },
      isPlaying: () => playing,
    },
  };
}

test("barge-in resumes from the sentence it cut, without repeating finished ones", () => {
  const engine = fakePlayback();
  let holding = false;
  const hold = createSpeechHold(engine.playback, () => holding);
  hold.say("One.", "a");
  hold.say("Two.", "a");
  hold.say("Three.", "a");
  engine.start(0);
  engine.start(1); // "One." finished; "Two." is playing.

  holding = true;
  hold.suspend();
  expect(engine.stops()).toBe(1);
  hold.say("Four.", "a");
  expect(engine.spoken()).toEqual(["One.", "Two.", "Three."]);

  holding = false;
  expect(hold.apply("backchannel")).toBe(false);
  expect(engine.spoken().slice(3)).toEqual(["Two.", "Three.", "Four."]);
});

test("a sentence that finished before the barge-in is not repeated", () => {
  const engine = fakePlayback();
  const hold = createSpeechHold(engine.playback, () => false);
  hold.say("Done.", "a");
  hold.say("Pending.", "a");
  engine.start(0);
  engine.idle(); // Between sentences, as while the next one is fetched.
  hold.suspend();
  hold.flush();
  expect(engine.spoken()).toEqual(["Done.", "Pending.", "Pending."]);
});

test("wait pauses the reply until the user asks it to go on", () => {
  const engine = fakePlayback();
  let holding = true;
  const hold = createSpeechHold(engine.playback, () => holding);
  hold.say("Held.", "a");
  holding = false;
  hold.apply("pause");
  hold.flush();
  hold.say("Also held.", "a");
  expect(engine.spoken()).toEqual([]);
  expect(hold.pending()).toBe(true);
  hold.apply("resume");
  expect(engine.spoken()).toEqual(["Held.", "Also held."]);
});

test("stop requests drop held and playing speech", () => {
  for (const action of ["stop_speaking", "stop_work", "replace"] as const) {
    const engine = fakePlayback();
    let holding = true;
    const hold = createSpeechHold(engine.playback, () => holding);
    hold.say("Dropped.", "a");
    holding = false;
    expect(hold.apply(action)).toBe(true);
    hold.flush();
    expect(engine.spoken()).toEqual([]);
    expect(hold.pending()).toBe(false);
  }
});

test("playback without start reports never replays what may have been said", () => {
  const spoken: string[] = [];
  const hold = createSpeechHold(
    { play: (text) => spoken.push(text), stop() {} },
    () => false,
  );
  hold.say("Once.", "a");
  hold.suspend();
  hold.flush();
  expect(spoken).toEqual(["Once."]);
});

test("a new request after wait drops the paused reply instead of resuming it", () => {
  const engine = fakePlayback();
  let holding = true;
  const hold = createSpeechHold(engine.playback, () => holding);
  hold.say("Old answer.", "a");
  holding = false;
  hold.apply("pause");
  // Small talk and acknowledgements leave it paused.
  expect(hold.apply("status")).toBe(false);
  expect(hold.apply("backchannel")).toBe(false);
  hold.flush();
  expect(engine.spoken()).toEqual([]);
  expect(hold.pending()).toBe(true);
  // A new request means the user moved on.
  expect(hold.apply("prompt")).toBe(true);
  hold.flush();
  expect(engine.spoken()).toEqual([]);
  expect(hold.pending()).toBe(false);
});

test("Amarbot's own answer replaces a reply cut by barge-in instead of replaying it", () => {
  const engine = fakePlayback();
  let holding = false;
  const hold = createSpeechHold(engine.playback, () => holding);
  hold.say("Old one.", "a");
  hold.say("Old two.", "a");
  engine.start(0);
  holding = true;
  hold.suspend();
  holding = false;
  expect(hold.apply("status")).toBe(false);
  hold.speak("Still on the settings page.", "b");
  hold.flush();
  expect(engine.spoken().slice(2)).toEqual(["Still on the settings page."]);
  expect(hold.pending()).toBe(false);
});

test("a new request after barge-in drops the cut reply", () => {
  const engine = fakePlayback();
  let holding = false;
  const hold = createSpeechHold(engine.playback, () => holding);
  hold.say("Old answer.", "a");
  engine.start(0);
  holding = true;
  hold.suspend();
  holding = false;
  expect(hold.apply("prompt")).toBe(false);
  hold.flush();
  expect(engine.spoken()).toEqual(["Old answer."]);
  expect(hold.pending()).toBe(false);
});

test("acknowledgements and continue still resume a cut reply; status and prompt drop it", () => {
  for (const action of ["backchannel", "resume", "status", "prompt"] as const) {
    const engine = fakePlayback();
    let holding = false;
    const hold = createSpeechHold(engine.playback, () => holding);
    hold.say("Cut sentence.", "a");
    engine.start(0);
    holding = true;
    hold.suspend();
    holding = false;
    hold.apply(action);
    hold.flush();
    const resumes = action === "backchannel" || action === "resume";
    expect(engine.spoken()).toEqual(
      resumes ? ["Cut sentence.", "Cut sentence."] : ["Cut sentence."],
    );
  }
});

test("speech held for another turn during barge-in survives status", () => {
  const engine = fakePlayback();
  let holding = true;
  const hold = createSpeechHold(engine.playback, () => holding);
  hold.say("Background result.", "a");
  holding = false;
  expect(hold.apply("status")).toBe(false);
  hold.speak("Answer.", "b");
  hold.flush();
  expect(engine.spoken()).toEqual(["Answer.", "Background result."]);
});

test("reports confirmed playback separately from interrupted and queued speech", () => {
  const engine = fakePlayback();
  const hold = createSpeechHold(engine.playback, () => false);
  hold.say("First sentence.", "a");
  hold.say("Second sentence.", "a");
  hold.say("Third sentence.", "a");
  engine.start(0);
  engine.finish(0);
  engine.start(1);

  expect(hold.suspend()).toEqual({
    speaking: true,
    completed: "First sentence.",
    interrupted: "Second sentence.",
    queued: "Third sentence.",
  });
  hold.clear();
  engine.finish(1); // A stale callback cannot mark an interrupted item complete.
  expect(hold.suspend()).toMatchObject({
    speaking: false,
    completed: "First sentence.",
  });
});
