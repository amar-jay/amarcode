import type { PersonaState } from "@/components/ai-elements/persona";
import "./amarbot-orb.css";

export function AmarbotOrb({ state }: { state: PersonaState }) {
  return (
    <div className="amarbot-orb" data-state={state} aria-hidden="true">
      <div className="amarbot-wave">
        {[14, 32, 55, 38, 66, 46, 25, 12].map((height, index) => (
          <span
            key={height}
            style={{
              height: `${height  }%`,
              animationDelay: `-${index * 0.23}s`,
            }}
          />
        ))}
      </div>
    </div>
  );
}
