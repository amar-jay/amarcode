import { useEffect, useRef } from "react";
import { useAtomValue } from "jotai";
import idle from "@/assets/amarbot-face/idle.svg?raw";
import listening from "@/assets/amarbot-face/listening.svg?raw";
import thinking from "@/assets/amarbot-face/thinking.svg?raw";
import speaking from "@/assets/amarbot-face/speaking.svg?raw";
import asleep from "@/assets/amarbot-face/asleep.svg?raw";
import { amarbotFaceAtom } from "@/state/preferences";
import { AmarbotOrb, orbMotion, type OrbTurn } from "./amarbot-orb";
import "./amarbot-face.css";

/* Bundled, script-free SMIL loops; colours come from the theme via CSS. */
const faces = { idle, listening, thinking, speaking, asleep };

/** The animated face, an alternative to the orb with the same states. */
export function AmarbotFace({
  state,
  className,
}: {
  state: OrbTurn;
  className?: string;
}) {
  const host = useRef<HTMLSpanElement>(null);
  const motion = orbMotion[state];
  useEffect(() => {
    const svg = host.current?.querySelector("svg");
    if (!svg) return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => {
      if (query.matches) {
        svg.pauseAnimations();
        svg.setCurrentTime(0);
      } else svg.unpauseAnimations();
    };
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [motion]);
  return (
    <span
      ref={host}
      // Remount per state so each loop starts from its first frame.
      key={motion}
      className={className ? `amarbot-face ${className}` : "amarbot-face"}
      data-state={state}
      data-motion={motion}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: faces[motion] }}
    />
  );
}

/** AmarBot's presence: the orb, or the face when chosen in settings. */
export function AmarbotAvatar({ state }: { state: OrbTurn }) {
  return useAtomValue(amarbotFaceAtom) ? (
    <AmarbotFace state={state} />
  ) : (
    <AmarbotOrb state={state} />
  );
}
