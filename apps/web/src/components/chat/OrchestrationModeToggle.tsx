import type { OrchestrationMode } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { NetworkIcon, UserIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/**
 * Hysteresis thresholds against the composer footer width so the toggle collapses cleanly
 * to icon-only in narrow windows or narrow split panes and expands back without jitter.
 */
export const ORCHESTRATION_TOGGLE_COLLAPSE_WIDTH_PX = 470;
export const ORCHESTRATION_TOGGLE_EXPAND_WIDTH_PX = 490;

const LABEL_TRANSITION_TRACK_MS = 240;

export function resolveOrchestrationToggleCompact(
  containerWidth: number | null,
  currentlyCompact: boolean,
): boolean {
  if (containerWidth === null || !Number.isFinite(containerWidth) || containerWidth <= 0) {
    return currentlyCompact;
  }
  if (currentlyCompact) {
    return containerWidth < ORCHESTRATION_TOGGLE_EXPAND_WIDTH_PX;
  }
  return containerWidth < ORCHESTRATION_TOGGLE_COLLAPSE_WIDTH_PX;
}

interface ThumbRect {
  readonly left: number;
  readonly width: number;
}

export interface OrchestrationModeToggleProps {
  readonly mode: OrchestrationMode;
  readonly onModeChange: (mode: OrchestrationMode) => void;
  readonly disabled?: boolean;
  readonly forceCompact?: boolean;
  readonly orchestrateBlockedByUltracode?: boolean;
  readonly orchestrateDisabledReason?: string | undefined;
}

export function OrchestrationModeToggle({
  mode,
  onModeChange,
  disabled = false,
  forceCompact = false,
  orchestrateBlockedByUltracode = false,
  orchestrateDisabledReason,
}: OrchestrationModeToggleProps) {
  const gt = useGT();
  const trackRef = useRef<HTMLDivElement | null>(null);
  const soloButtonRef = useRef<HTMLButtonElement | null>(null);
  const orchestrateButtonRef = useRef<HTMLButtonElement | null>(null);

  const [narrowCompact, setNarrowCompact] = useState(false);
  const iconOnly = forceCompact || narrowCompact;

  const [thumb, setThumb] = useState<ThumbRect | null>(null);
  const [animateSlide, setAnimateSlide] = useState(false);
  const previousModeRef = useRef<OrchestrationMode>(mode);
  const previousIconOnlyRef = useRef<boolean>(iconOnly);
  const hasMeasuredRef = useRef(false);

  const measureActiveThumb = useStableCallback(() => {
    const activeButton = mode === "solo" ? soloButtonRef.current : orchestrateButtonRef.current;
    if (!activeButton) return;
    const nextLeft = activeButton.offsetLeft;
    const nextWidth = activeButton.offsetWidth;
    if (nextWidth <= 0) return;
    hasMeasuredRef.current = true;
    setThumb((prev) =>
      prev !== null && prev.left === nextLeft && prev.width === nextWidth
        ? prev
        : { left: nextLeft, width: nextWidth },
    );
  });

  // Observe composer footer width so labels fold smoothly in narrow windows and split panes.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to ResizeObserver on the enclosing composer footer container
  useEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const container =
      track.closest<HTMLElement>(
        '[data-chat-composer-footer="true"], [data-chat-composer-resting-controls="true"]',
      ) ?? track.parentElement;
    if (!container) return;

    const updateCompact = () => {
      const width = container.getBoundingClientRect().width;
      if (width <= 0) return;
      setNarrowCompact((current) => resolveOrchestrationToggleCompact(width, current));
    };
    updateCompact();
    return observeResize(container, updateCompact);
  }, []);

  // Keep the sliding thumb geometry synced on mode switches, compact transitions, and resizes.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes DOM-measured sliding thumb offset/width with active button geometry
  useLayoutEffect(() => {
    const modeChanged = previousModeRef.current !== mode;
    const iconOnlyChanged = previousIconOnlyRef.current !== iconOnly;
    previousModeRef.current = mode;
    previousIconOnlyRef.current = iconOnly;

    if (iconOnlyChanged) {
      // Lock thumb directly to the active button while labels fold/unfold so it never lags behind.
      setAnimateSlide(false);
    } else if (modeChanged && hasMeasuredRef.current) {
      setAnimateSlide(true);
    }

    measureActiveThumb();

    if (!iconOnlyChanged) return;
    let rafId = 0;
    const startTime = performance.now();
    const tick = (now: number) => {
      measureActiveThumb();
      if (now - startTime < LABEL_TRANSITION_TRACK_MS) {
        rafId = requestAnimationFrame(tick);
      }
    };
    rafId = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafId);
    };
  }, [iconOnly, measureActiveThumb, mode]);

  // Re-measure when buttons/track resize (font load, zoom, layout shift) without triggering slide animation.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes button & track size changes to keep active thumb aligned
  useEffect(() => {
    const targets = [trackRef.current, soloButtonRef.current, orchestrateButtonRef.current].filter(
      (node): node is HTMLDivElement | HTMLButtonElement => node !== null,
    );
    if (targets.length === 0) return;
    const handleResize = () => {
      setAnimateSlide(false);
      measureActiveThumb();
    };
    const stop = observeResize(targets, handleResize);
    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    fonts?.addEventListener("loadingdone", handleResize);
    return () => {
      stop();
      fonts?.removeEventListener("loadingdone", handleResize);
    };
  }, [measureActiveThumb]);

  const soloLabel = gt`Solo`;
  const orchestrateLabel = gt`Orchestrate`;

  const thumbStyle: CSSProperties | undefined = thumb
    ? {
        transform: `translate3d(${thumb.left}px, 0, 0)`,
        width: `${thumb.width}px`,
      }
    : undefined;

  const labelMotionClass = cn(
    "n1-orchestration-label inline-block overflow-hidden whitespace-nowrap",
    iconOnly ? "ms-0 max-w-0 opacity-0" : "ms-1 max-w-24 opacity-100",
  );

  const soloButtonProps = {
    ref: soloButtonRef,
    type: "button" as const,
    "aria-label": soloLabel,
    "aria-pressed": mode === "solo",
    disabled,
    onClick: () => {
      if (mode !== "solo") onModeChange("solo");
    },
    className: cn(
      "n1-orchestration-segment relative z-10 inline-flex h-full cursor-pointer items-center justify-center rounded-sm font-medium active:scale-95",
      iconOnly ? "px-1.5" : "px-2",
      mode === "solo" ? "text-foreground" : "text-muted-foreground hover:text-foreground",
    ),
  };

  const soloContent = (
    <>
      <UserIcon className="size-3.5 shrink-0" />
      <span
        data-n1-orchestration-label="solo"
        aria-hidden={iconOnly || undefined}
        className={labelMotionClass}
      >
        {soloLabel}
      </span>
    </>
  );

  const orchestrateButtonProps = {
    ref: orchestrateButtonRef,
    type: "button" as const,
    "aria-label": orchestrateLabel,
    "aria-pressed": mode === "orchestrate",
    disabled,
    "aria-disabled": orchestrateBlockedByUltracode || undefined,
    onClick: () => {
      if (orchestrateBlockedByUltracode || mode === "orchestrate") return;
      onModeChange("orchestrate");
    },
    className: cn(
      "n1-orchestration-segment relative z-10 inline-flex h-full items-center justify-center rounded-sm font-medium",
      iconOnly ? "px-1.5" : "px-2",
      mode === "orchestrate"
        ? "cursor-pointer text-primary active:scale-95"
        : orchestrateBlockedByUltracode
          ? "cursor-not-allowed text-muted-foreground opacity-45"
          : "cursor-pointer text-muted-foreground hover:text-foreground active:scale-95",
    ),
  };

  const orchestrateContent = (
    <>
      <NetworkIcon className="size-3.5 shrink-0" />
      <span
        data-n1-orchestration-label="orchestrate"
        aria-hidden={iconOnly || undefined}
        className={labelMotionClass}
      >
        {orchestrateLabel}
      </span>
    </>
  );

  const orchestrateTooltipLabel =
    orchestrateBlockedByUltracode && orchestrateDisabledReason
      ? orchestrateDisabledReason
      : iconOnly
        ? orchestrateLabel
        : null;

  return (
    <div
      ref={trackRef}
      role="group"
      aria-label={gt`Orchestration mode`}
      data-n1-orchestration-mode={mode}
      data-n1-orchestration-compact={iconOnly ? "true" : "false"}
      className="relative inline-flex h-7 shrink-0 items-center rounded-md border border-border/60 bg-input/40 p-0.5 text-xs select-none"
    >
      {thumbStyle ? (
        <span
          aria-hidden="true"
          data-n1-orchestration-thumb={mode}
          data-animate-slide={animateSlide ? "true" : "false"}
          style={thumbStyle}
          className={cn(
            "n1-orchestration-thumb pointer-events-none absolute top-0.5 bottom-0.5 left-0 rounded-sm shadow-xs ring-1 will-change-[transform,width]",
            mode === "orchestrate"
              ? "bg-primary/14 ring-primary/25"
              : "bg-background ring-border/45",
          )}
        />
      ) : null}

      {iconOnly ? (
        <SharedTooltipTrigger
          render={<button {...soloButtonProps} />}
          label={soloLabel}
          side="top"
        >
          {soloContent}
        </SharedTooltipTrigger>
      ) : (
        <button {...soloButtonProps}>{soloContent}</button>
      )}

      {orchestrateTooltipLabel ? (
        <SharedTooltipTrigger
          render={<button {...orchestrateButtonProps} />}
          label={orchestrateTooltipLabel}
          side="top"
        >
          {orchestrateContent}
        </SharedTooltipTrigger>
      ) : (
        <button {...orchestrateButtonProps}>{orchestrateContent}</button>
      )}
    </div>
  );
}
