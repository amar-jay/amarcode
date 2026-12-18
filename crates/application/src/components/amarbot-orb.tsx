import { useEffect, useId, useRef, useState } from "react";
import { Rive } from "@rive-app/webgl2";
import { sources, type PersonaState } from "./ai-elements/persona";
import "./amarbot-orb.css";

export type OrbTurn =
  | PersonaState
  | "ready"
  | "connecting"
  | "transcribing"
  | "waiting"
  | "agent_queued"
  | "agent_queue_paused"
  | "replying"
  | "approval_required"
  | "input_required"
  | "reconnecting"
  | "muted";

export const orbMotion: Record<OrbTurn, PersonaState> = {
  idle: "idle",
  ready: "idle",
  listening: "listening",
  thinking: "thinking",
  speaking: "speaking",
  asleep: "asleep",
  muted: "idle",
  transcribing: "thinking",
  waiting: "thinking",
  replying: "thinking",
  connecting: "thinking",
  reconnecting: "thinking",
  agent_queued: "thinking",
  agent_queue_paused: "idle",
  approval_required: "idle",
  input_required: "idle",
};

export function AmarbotOrb({ state }: { state: OrbTurn }) {
  const paletteId = useId();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [player, setPlayer] = useState<Rive>();
  useEffect(() => {
    const element = canvas.current!;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    let active: Rive | undefined;
    const resize = () => active?.resizeDrawingSurfaceToCanvas();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    const update = () => {
      active?.cleanup();
      active = undefined;
      setPlayer(undefined);
      if (query.matches) return;
      const instance = new Rive({
        canvas: element,
        src: sources.opal.source,
        stateMachines: "default",
        autoplay: true,
        onLoad: () => {
          if (active !== instance) return;
          resize();
          setPlayer(instance);
        },
      });
      active = instance;
    };
    const frame = requestAnimationFrame(update);
    query.addEventListener("change", update);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      query.removeEventListener("change", update);
      active?.cleanup();
      active = undefined;
    };
  }, []);
  useEffect(() => {
    for (const input of player?.stateMachineInputs("default") ?? []) {
      input.value = input.name === orbMotion[state];
    }
  }, [player, state]);
  return (
    <div
      className="amarbot-orb"
      data-state={state}
      data-motion={orbMotion[state]}
      data-loaded={Boolean(player)}
      aria-hidden="true"
    >
      <svg className="absolute size-0" focusable="false">
        <defs>
          {/* Keep deep red shadows distinct from coral and gold highlights. */}
          <filter id={paletteId} colorInterpolationFilters="sRGB">
            <feColorMatrix type="saturate" values="0" />
            <feComponentTransfer>
              <feFuncR type="table" tableValues=".14 .32 .54 .74 .89 1 1 1 1" />
              <feFuncG
                type="table"
                tableValues=".02 .035 .055 .095 .26 .46 .69 .86 .98"
              />
              <feFuncB
                type="table"
                tableValues=".015 .025 .04 .065 .12 .14 .18 .44 .82"
              />
            </feComponentTransfer>
            <feColorMatrix type="saturate" values="0.92" />
          </filter>
        </defs>
      </svg>
      <canvas
        ref={canvas}
        className="size-full"
        style={
          { "--ember-palette": `url("#${paletteId}")` } as React.CSSProperties
        }
      />
    </div>
  );
}
