import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Maximize2, Minimize2, X } from "lucide-react";
import { usePanel } from "../context/PanelContext";
import { useTaskChatRedesignEnabled } from "../hooks/useTaskChatRedesignEnabled";
import { cn } from "../lib/utils";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";

export function PropertiesPanel() {
  const { panelContent, panelVisible, setPanelVisible, documentPanelOpen } = usePanel();
  const { enabled: taskChatRedesignEnabled } = useTaskChatRedesignEnabled();

  if (!panelContent) return null;

  if (!taskChatRedesignEnabled) {
    return (
      <aside
        className="hidden md:flex border-l border-border bg-card flex-col shrink-0 overflow-hidden transition-(--tp-width-opacity) duration-200 ease-in-out h-full"
        style={{ width: panelVisible ? 320 : 0, opacity: panelVisible ? 1 : 0, display: documentPanelOpen ? "none" : undefined }}
      >
        <div className="w-80 flex-1 flex flex-col min-w-(--sz-320px) min-h-0">
          <div className="flex items-center justify-between px-4 py-2 border-b border-border">
            <span className="text-sm font-medium">Properties</span>
            <Button
              variant="ghost"
              size="icon-xs"
              onClick={() => setPanelVisible(false)}
              title="Close panel"
              aria-label="Close panel"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
          <ScrollArea className="flex-1">
            <div className="p-4">{panelContent}</div>
          </ScrollArea>
        </div>
      </aside>
    );
  }

  return (
    <ResizablePropertiesPanel
      panelContent={panelContent}
      panelVisible={panelVisible}
      setPanelVisible={setPanelVisible}
      hidden={documentPanelOpen}
    />
  );
}

/* ------------------------------------------------------------------------- *
 * Chat-style (default) resizable/maximizable variant. Everything below
 * renders only when the Classic Task Interface flag is OFF.
 * ------------------------------------------------------------------------- */

/**
 * Portal target in the redesigned pane's header bar: hosted content (the
 * Properties | Plan | Artifacts tab strip) renders here, left of the window
 * controls. See IssueProperties' flag-ON shell.
 */
export const PROPERTIES_PANE_HEADER_SLOT_ID = "properties-pane-header-slot";
/**
 * Portal target pinned below the pane's scroll area: hosted content (the plan
 * confirmation action bar) renders here so it stays visible while the pane
 * body scrolls.
 */
export const PROPERTIES_PANE_FOOTER_SLOT_ID = "properties-pane-footer-slot";

const WIDTH_STORAGE_KEY = "taskChatRedesign.propertiesPaneWidth";
const DEFAULT_PANE_WIDTH = 360;
const MIN_PANE_WIDTH = 300;
/** Keep the primary task workspace usable at desktop widths. */
const MIN_PRIMARY_PANE_WIDTH = 560;
/** Content cap while maximized so text doesn't span the full viewport. */
const MAXIMIZED_CONTENT_MAX_WIDTH = 840;
/**
 * Defensive fallback (in milliseconds) for the restore glide in case
 * `transitionend` never fires; slightly longer than the --motion-pane-glide
 * token in index.css.
 */
const RESTORE_FALLBACK_DELAY = 400;

const windowWidth = () => (typeof window === "undefined" ? Number.POSITIVE_INFINITY : window.innerWidth);
function rowOf(element: HTMLElement | null) {
  let row = element?.parentElement ?? null;
  for (let depth = 0; row && depth < 3 && row.getBoundingClientRect().width <= 0; depth += 1) row = row.parentElement;
  return row;
}
const rowWidth = (element: HTMLElement | null) => rowOf(element)?.getBoundingClientRect().width || windowWidth();

function clampPaneWidth(width: number, available = windowWidth()): number {
  const max = Number.isFinite(available) ? Math.max(MIN_PANE_WIDTH, Math.min(available * 0.6, available - MIN_PRIMARY_PANE_WIDTH)) : Number.POSITIVE_INFINITY;
  return Math.min(Math.max(Math.round(width), MIN_PANE_WIDTH), max);
}

function readStoredPaneWidth(storageKey = WIDTH_STORAGE_KEY, fallback = DEFAULT_PANE_WIDTH): number {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(storageKey);
    const parsed = raw === null ? Number.NaN : Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function persistPaneWidth(width: number, storageKey = WIDTH_STORAGE_KEY) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(storageKey, String(width));
  } catch {
    // Ignore storage failures.
  }
}

function clearStoredPaneWidth(storageKey = WIDTH_STORAGE_KEY) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(storageKey);
  } catch {
    // Ignore storage failures.
  }
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Fixed-position geometry while the panel is maximized (or gliding). */
interface FixedPane {
  top: number;
  /** Animated by the .tc-pane-glide transition. */
  left: number;
  /** Distance from the viewport's right edge to the panel's right edge. */
  rightInset: number;
  /** Glide target: the layout row's left edge (flush with the sidebar). */
  parentLeft: number;
}

export interface ResizablePropertiesPanelProps {
  panelContent?: ReactNode; children?: ReactNode; panelVisible: boolean; setPanelVisible: (visible: boolean) => void;
  header?: ReactNode; onKeyDown?: React.KeyboardEventHandler<HTMLElement>; ariaLabel?: string; panelTestId?: string;
  mobileFullScreen?: boolean; hidden?: boolean; storageKey?: string; defaultWidth?: number;
}

export function ResizablePropertiesPanel({
  panelContent, children, panelVisible, setPanelVisible, header, onKeyDown, ariaLabel, panelTestId, mobileFullScreen = false, hidden = false, storageKey = WIDTH_STORAGE_KEY, defaultWidth = DEFAULT_PANE_WIDTH,
}: ResizablePropertiesPanelProps) {
  const [width, setWidth] = useState(() => clampPaneWidth(readStoredPaneWidth(storageKey, defaultWidth)));
  const [dragging, setDragging] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [fixedPane, setFixedPane] = useState<FixedPane | null>(null);

  const asideRef = useRef<HTMLElement | null>(null);
  const widthRef = useRef(width);
  widthRef.current = width;
  const dragStateRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(
    null,
  );
  const previousBodyUserSelectRef = useRef("");
  const restoreTimerRef = useRef<number | null>(null);

  const clearRestoreTimer = useCallback(() => {
    if (restoreTimerRef.current !== null) {
      window.clearTimeout(restoreTimerRef.current);
      restoreTimerRef.current = null;
    }
  }, []);

  const finishRestore = useCallback(() => {
    clearRestoreTimer();
    setFixedPane(null);
  }, [clearRestoreTimer]);

  // Hiding the panel keeps today's collapse-to-0 behavior; if it was
  // maximized (or mid-glide), just unmaximize instantly first.
  useEffect(() => {
    if (!panelVisible) {
      setMaximized(false);
      finishRestore();
    }
  }, [panelVisible, finishRestore]);

  useEffect(
    () => () => {
      if (restoreTimerRef.current !== null) window.clearTimeout(restoreTimerRef.current);
      if (dragStateRef.current !== null) {
        document.body.style.userSelect = previousBodyUserSelectRef.current;
      }
    },
    [],
  );

  useEffect(() => {
    const row = rowOf(asideRef.current); if (!row) return;
    const reflow = () => setWidth((current) => clampPaneWidth(current, rowWidth(asideRef.current))); reflow();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reflow); observer.observe(row); return () => observer.disconnect();
  }, []);

  const endDrag = useCallback((persist: boolean) => {
    if (dragStateRef.current === null) return;
    dragStateRef.current = null;
    setDragging(false);
    document.body.style.userSelect = previousBodyUserSelectRef.current;
    if (persist) persistPaneWidth(widthRef.current, storageKey);
  }, [storageKey]);

  const handleGripPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    // Primary button only (touch/pen report button 0 or -1 for down events).
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStateRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: widthRef.current,
    };
    previousBodyUserSelectRef.current = document.body.style.userSelect;
    document.body.style.userSelect = "none";
    setDragging(true);
  }, []);

  const handleGripPointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    // The grip sits on the panel's LEFT border: moving left widens the panel.
    setWidth(clampPaneWidth(drag.startWidth + (drag.startX - event.clientX), rowWidth(asideRef.current)));
  }, []);

  const handleGripPointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragStateRef.current;
      if (drag === null || drag.pointerId !== event.pointerId) return;
      endDrag(true);
    },
    [endDrag],
  );

  const handleGripLostPointerCapture = useCallback(() => {
    endDrag(true);
  }, [endDrag]);

  const handleGripDoubleClick = useCallback(() => {
    setWidth(clampPaneWidth(defaultWidth, rowWidth(asideRef.current)));
    clearStoredPaneWidth(storageKey);
  }, [defaultWidth, storageKey]);

  const handleGripKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    const available = rowWidth(asideRef.current);
    let nextWidth: number | null = null;
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowDown":
        nextWidth = widthRef.current - 20;
        break;
      case "ArrowRight":
      case "ArrowUp":
        nextWidth = widthRef.current + 20;
        break;
      case "Home":
        nextWidth = MIN_PANE_WIDTH;
        break;
      case "End":
        nextWidth = clampPaneWidth(Number.MAX_SAFE_INTEGER, available);
        break;
      default:
        return;
    }
    event.preventDefault();
    const clampedWidth = clampPaneWidth(nextWidth, available);
    setWidth(clampedWidth);
    persistPaneWidth(clampedWidth, storageKey);
  }, [storageKey]);

  const handleMaximize = useCallback(() => {
    const aside = asideRef.current;
    const row = aside?.parentElement;
    if (!aside || !row) return;
    clearRestoreTimer();
    setMaximized(true);
    const rowRect = row.getBoundingClientRect();
    setFixedPane((pane) => {
      // Re-maximizing mid-restore: keep the current geometry, glide back left.
      if (pane) return { ...pane, left: pane.parentLeft };
      const rect = aside.getBoundingClientRect();
      const seeded: FixedPane = {
        top: rect.top,
        left: rect.left,
        rightInset: Math.max(0, window.innerWidth - rect.right),
        parentLeft: rowRect.left,
      };
      if (prefersReducedMotion()) return { ...seeded, left: seeded.parentLeft };
      // Seed at the current left, then glide to the row's left edge once the
      // fixed position has been committed (double rAF).
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          setFixedPane((current) => (current ? { ...current, left: current.parentLeft } : current));
        });
      });
      return seeded;
    });
  }, [clearRestoreTimer]);

  const handleRestore = useCallback(() => {
    const row = asideRef.current?.parentElement;
    setMaximized(false);
    if (prefersReducedMotion()) {
      finishRestore();
      return;
    }
    setFixedPane((pane) => {
      if (!pane) return pane;
      const rowRight = row
        ? row.getBoundingClientRect().right
        : window.innerWidth - pane.rightInset;
      return { ...pane, left: rowRight - widthRef.current };
    });
    clearRestoreTimer();
    restoreTimerRef.current = window.setTimeout(finishRestore, RESTORE_FALLBACK_DELAY);
  }, [clearRestoreTimer, finishRestore]);

  const handleTransitionEnd = useCallback(
    (event: React.TransitionEvent<HTMLElement>) => {
      if (event.target !== asideRef.current || event.propertyName !== "left") return;
      // Only the restore glide needs to unfix on arrival.
      if (!maximized) finishRestore();
    },
    [maximized, finishRestore],
  );

  const isFixed = fixedPane !== null;

  return (
    <>
      {isFixed ? (
        // Holds the panel's slot in the layout flex row while the panel is
        // position:fixed, so the main column never reflows.
        <div
          aria-hidden
          className="hidden md:block shrink-0"
          style={{ width: panelVisible ? width : 0 }}
        />
      ) : null}
      <aside
        ref={asideRef}
        data-testid={panelTestId}
        aria-label={ariaLabel}
        onKeyDown={onKeyDown}
        className={
          mobileFullScreen
            ? cn("fixed inset-0 z-50 flex w-full flex-col overflow-hidden bg-card md:relative md:inset-auto md:z-auto md:h-full md:w-(--panel-width) md:shrink-0 md:overflow-visible md:border-l md:border-border", !dragging && "transition-(--tp-width-opacity) duration-200 ease-in-out")
            : cn(
          "hidden md:flex border-l border-border bg-card flex-col",
          isFixed
            ? "tc-pane-glide fixed z-40 overflow-hidden"
            : cn(
                "relative h-full shrink-0",
                panelVisible ? "overflow-visible" : "overflow-hidden",
                // The width/opacity transition would fight pointer-driven
                // resizing, so it is suspended while dragging.
                !dragging && "transition-(--tp-width-opacity) duration-200 ease-in-out",
              ),
        )}
        style={
          hidden ? { display: "none" } :
          isFixed
            ? {
                top: fixedPane.top,
                bottom: 0,
                left: fixedPane.left,
                right: fixedPane.rightInset,
              }
            : mobileFullScreen
              ? ({ "--panel-width": `${width}px`, opacity: panelVisible ? 1 : 0 } as CSSProperties)
              : { width: panelVisible ? width : 0, opacity: panelVisible ? 1 : 0 }
        }
        onTransitionEnd={handleTransitionEnd}
      >
        {!isFixed && panelVisible ? (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize panel"
            aria-valuemin={MIN_PANE_WIDTH}
            aria-valuemax={clampPaneWidth(Number.MAX_SAFE_INTEGER, rowWidth(asideRef.current))}
            aria-valuenow={width}
            aria-valuetext={`${width} pixels`}
            tabIndex={0}
            data-dragging={dragging ? "" : undefined}
            className="group absolute inset-y-0 z-10 cursor-col-resize touch-none max-md:hidden"
            style={{ left: -4, width: 8 }}
            onPointerDown={handleGripPointerDown}
            onPointerMove={handleGripPointerMove}
            onPointerUp={handleGripPointerUp}
            onPointerCancel={handleGripPointerUp}
            onLostPointerCapture={handleGripLostPointerCapture}
            onDoubleClick={handleGripDoubleClick}
            onKeyDown={handleGripKeyDown}
          >
            <div
              className={cn(
                "mx-auto h-full w-0.5 transition-colors",
                dragging ? "bg-ring" : "bg-transparent group-hover:bg-ring",
              )}
            />
          </div>
        ) : null}
        <div
          className={cn("flex-1 flex flex-col min-h-0", (isFixed || mobileFullScreen) && "w-full min-w-0")}
          style={isFixed || mobileFullScreen ? undefined : { width, minWidth: width }}
        >
          {header ?? (<>
          {/* The slot hosts whatever IssueProperties portals in — the tab strip
              when Plan/Artifacts have content, else a plain "Properties" title;
              window controls sit right. Vertical padding lives on the controls
              cluster, not the bar, so the tab strip can stretch to the border
              and its active underline hugs the header's bottom line. */}
          <div className="flex items-center justify-between gap-2 px-4 border-b border-border">
            <div
              id={PROPERTIES_PANE_HEADER_SLOT_ID}
              className="flex min-w-0 flex-1 items-center self-stretch"
            />
            <div className="flex items-center gap-1 py-2">
              <Button
                variant="ghost"
                size="icon-xs"
                className="size-7"
                title={maximized ? "Restore panel" : "Maximize panel"}
                aria-label={maximized ? "Restore panel" : "Maximize panel"}
                onClick={maximized ? handleRestore : handleMaximize}
              >
                {maximized ? (
                  <Minimize2 className="h-3.5 w-3.5" />
                ) : (
                  <Maximize2 className="h-3.5 w-3.5" />
                )}
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                onClick={() => setPanelVisible(false)}
                title="Close panel"
                aria-label="Close panel"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          </div>
          <ScrollArea className="flex-1">
            <div
              className={cn("p-4", maximized && "mx-auto w-full px-9")}
              style={maximized ? { maxWidth: MAXIMIZED_CONTENT_MAX_WIDTH } : undefined}
            >
              {panelContent}
            </div>
          </ScrollArea>
          <div id={PROPERTIES_PANE_FOOTER_SLOT_ID} className="shrink-0" />
          </>)}
          {children}
        </div>
      </aside>
    </>
  );
}
