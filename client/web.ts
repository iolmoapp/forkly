// The only module that touches the DOM. Desktop (Electron) and browser clients run react-native-web;
// on iOS and Android every export is a no-op.
import { Platform } from "react-native";
import { isSupportedProvider } from "../shared/contracts";

interface DomElementLike {
  closest?(selector: string): DomElementLike | null;
  querySelector?(selector: string): DomElementLike | null;
  querySelectorAll?(selector: string): Iterable<DomElementLike>;
  getBoundingClientRect?(): { top: number; bottom: number; height: number; width: number };
  addEventListener?(type: string, fn: () => void, options?: { passive?: boolean }): void;
  removeEventListener?(type: string, fn: () => void): void;
  scrollTop?: number;
  scrollHeight?: number;
  clientHeight?: number;
  firstElementChild?: DomElementLike | null;
  dataset: Record<string, string | undefined>;
  style: { opacity?: string; pointerEvents?: string };
  [key: string]: unknown;
}

interface DomEventLike {
  target: unknown;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  button?: number;
  key?: string;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
}

declare const document: {
  addEventListener(name: string, fn: (event: DomEventLike) => void, capture: boolean): void;
  removeEventListener(name: string, fn: (event: DomEventLike) => void, capture: boolean): void;
};

interface ReactFiberLike {
  return?: ReactFiberLike | null;
  memoizedProps?: Record<string, unknown> | null;
}

export interface HostToastLike {
  show?: (message: string, options?: { variant?: string }) => void;
  error?: (message: string) => void;
}

export interface NativeForkClickTarget {
  agentId: string;
  serverId?: string;
  workspaceId?: string;
  provider: string;
  hasSupportedSegment?: boolean;
  boundarySeq?: number;
  boundaryMessageId?: string;
  boundaryTimestamp?: string;
  toast?: HostToastLike;
}

// shortcut: relies on Paseo's internal testID and React fiber props on web/desktop; falls back cleanly to native fork if Paseo renames them.
const FORK_TRIGGER_SELECTOR = '[data-testid="assistant-fork-menu-trigger"]';

function findTriggerElement(target: unknown): DomElementLike | null {
  if (!target || typeof target !== "object") return null;
  const el = target as DomElementLike;
  if (typeof el.closest === "function") {
    return el.closest(FORK_TRIGGER_SELECTOR);
  }
  const parent = (target as { parentElement?: DomElementLike | null }).parentElement;
  if (parent && typeof parent.closest === "function") {
    return parent.closest(FORK_TRIGGER_SELECTOR);
  }
  return null;
}

function getReactFiber(el: DomElementLike): ReactFiberLike | null {
  for (const key of Object.keys(el)) {
    if (key.startsWith("__reactFiber$")) {
      const val = el[key];
      if (val && typeof val === "object") return val as ReactFiberLike;
    }
  }
  return null;
}

function unwrapAssistantReply(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  if (item.kind === "assistant_message") return item;
  if (item.kind === "plugin" && item.source && typeof item.source === "object") {
    const src = item.source as Record<string, unknown>;
    if (src.kind === "assistant_message") return src;
  }
  return null;
}

function extractForkTargetFromFiber(trigger: DomElementLike): NativeForkClickTarget | null {
  let fiber = getReactFiber(trigger);
  let boundaryFound = false;
  let boundarySeq: number | undefined;
  let boundaryMessageId: string | undefined;
  let boundaryTimestamp: string | undefined;

  let agentId: string | undefined;
  let serverId: string | undefined;
  let workspaceId: string | undefined;
  let provider: string | undefined;
  let hasSupportedSegment = false;
  let toast: HostToastLike | undefined;

  for (let depth = 0; fiber && depth < 120; depth += 1, fiber = fiber.return ?? null) {
    const props = fiber.memoizedProps;
    if (!props || typeof props !== "object") continue;

    // 1. Turn footer boundary (either completed assistant turn or in-flight turn).
    if (!boundaryFound) {
      if (Array.isArray(props.items) && typeof props.startIndex === "number") {
        boundaryFound = true;
        const reply = unwrapAssistantReply(props.items[props.startIndex]);
        if (reply) {
          const cursor = reply.timelineCursor as { seq?: unknown } | undefined;
          if (typeof cursor?.seq === "number" && Number.isFinite(cursor.seq)) {
            boundarySeq = cursor.seq;
          }
          if (typeof reply.messageId === "string" && reply.messageId) {
            boundaryMessageId = reply.messageId;
          }
          if (reply.timestamp instanceof Date) {
            boundaryTimestamp = reply.timestamp.toISOString();
          } else if (typeof reply.timestamp === "string" && reply.timestamp) {
            boundaryTimestamp = reply.timestamp;
          } else if (typeof reply.timestamp === "number" && Number.isFinite(reply.timestamp)) {
            boundaryTimestamp = new Date(reply.timestamp).toISOString();
          }
        }
      } else if (typeof props.onForkInFlightTurn === "function") {
        // In-flight turn: omit boundary so the server forks up to the latest turn.
        boundaryFound = true;
      }
    }

    // 2. AgentStreamView props carry agentId, serverId, context (agent object), streamItems, and toast.
    if (
      !agentId &&
      typeof props.agentId === "string" &&
      props.context &&
      typeof props.context === "object"
    ) {
      const ctx = props.context as Record<string, unknown>;
      agentId = props.agentId;
      if (typeof props.serverId === "string" && props.serverId) {
        serverId = props.serverId;
      } else if (typeof ctx.serverId === "string" && ctx.serverId) {
        serverId = ctx.serverId;
      }
      if (typeof ctx.workspaceId === "string" && ctx.workspaceId) {
        workspaceId = ctx.workspaceId;
      }
      if (typeof ctx.provider === "string" && ctx.provider) {
        provider = ctx.provider;
        hasSupportedSegment = isSupportedProvider(provider);
      }
      if (!hasSupportedSegment && Array.isArray(props.streamItems)) {
        for (const raw of props.streamItems) {
          const item = raw as Record<string, unknown> | null | undefined;
          if (item?.kind !== "provider_switch") continue;
          if (
            (typeof item.fromProvider === "string" && isSupportedProvider(item.fromProvider)) ||
            (typeof item.toProvider === "string" && isSupportedProvider(item.toProvider))
          ) {
            hasSupportedSegment = true;
            break;
          }
        }
      }
      if (props.toast && typeof props.toast === "object") {
        toast = props.toast as HostToastLike;
      }
      break;
    }
  }

  if (!agentId || !provider) return null;
  return {
    agentId,
    serverId,
    workspaceId,
    provider,
    hasSupportedSegment,
    boundarySeq,
    boundaryMessageId,
    boundaryTimestamp,
    toast,
  };
}

export interface NativeForkOverrideOptions {
  getOwnServerId: () => string | null;
  onFork: (target: NativeForkClickTarget) => Promise<void>;
}

/**
 * Intercepts Paseo's built-in "Fork chat from here" icon on desktop/web for supported providers
 * and runs Forkly up to that exact turn. Alt/Option+click falls through to Paseo's original menu.
 */
export function installNativeForkOverride({
  getOwnServerId,
  onFork,
}: NativeForkOverrideOptions): () => void {
  if (Platform.OS !== "web") return () => undefined;

  const resolveInterceptTarget = (
    event: DomEventLike,
  ): { trigger: DomElementLike; info: NativeForkClickTarget } | null => {
    // Allow Alt/Option+click to open Paseo's original fork menu as an escape hatch.
    if (event.altKey) return null;
    if (typeof event.button === "number" && event.button !== 0) return null;
    const trigger = findTriggerElement(event.target);
    if (!trigger) return null;
    const info = extractForkTargetFromFiber(trigger);
    if (!info || (!isSupportedProvider(info.provider) && !info.hasSupportedSegment)) return null;
    const ownServerId = getOwnServerId();
    if (ownServerId && info.serverId && info.serverId !== ownServerId) return null;
    return { trigger, info };
  };

  const swallowPointerEvent = (event: DomEventLike) => {
    const match = resolveInterceptTarget(event);
    if (!match) return;
    // Stop React Native Web's Pressable from seeing pointerdown/up while still letting click fire.
    event.stopPropagation();
    event.stopImmediatePropagation();
  };

  const runFork = (trigger: DomElementLike, info: NativeForkClickTarget) => {
    if (trigger.dataset.forklyBusy === "1") return;
    trigger.dataset.forklyBusy = "1";
    const prevOpacity = trigger.style.opacity;
    const prevPointerEvents = trigger.style.pointerEvents;
    trigger.style.opacity = "0.4";
    trigger.style.pointerEvents = "none";

    void onFork(info).finally(() => {
      delete trigger.dataset.forklyBusy;
      trigger.style.opacity = prevOpacity ?? "";
      trigger.style.pointerEvents = prevPointerEvents ?? "";
    });
  };

  const handleClick = (event: DomEventLike) => {
    const match = resolveInterceptTarget(event);
    if (!match) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    runFork(match.trigger, match.info);
  };

  const handleKeyDown = (event: DomEventLike) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const match = resolveInterceptTarget(event);
    if (!match) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    runFork(match.trigger, match.info);
  };

  document.addEventListener("pointerdown", swallowPointerEvent, true);
  document.addEventListener("mousedown", swallowPointerEvent, true);
  document.addEventListener("pointerup", swallowPointerEvent, true);
  document.addEventListener("mouseup", swallowPointerEvent, true);
  document.addEventListener("click", handleClick, true);
  document.addEventListener("keydown", handleKeyDown, true);

  return () => {
    document.removeEventListener("pointerdown", swallowPointerEvent, true);
    document.removeEventListener("mousedown", swallowPointerEvent, true);
    document.removeEventListener("pointerup", swallowPointerEvent, true);
    document.removeEventListener("mouseup", swallowPointerEvent, true);
    document.removeEventListener("click", handleClick, true);
    document.removeEventListener("keydown", handleKeyDown, true);
  };
}

// ---------- Chat timeline scroll helpers (Web / Electron only; safe no-ops on native) ----------

export interface WebScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  canScroll: boolean;
  isNearBottom: boolean;
}

export interface WebMountedRowInfo {
  messageId: string;
  relTop: number;
  height: number;
}

interface GlobalWebScrollApi {
  ResizeObserver?: new (cb: () => void) => {
    observe(target: unknown): void;
    disconnect(): void;
  };
  requestAnimationFrame?: (cb: () => void) => number;
  cancelAnimationFrame?: (id: number) => void;
  CSS?: { escape?: (s: string) => string };
}

function escapeAttrValue(value: string): string {
  const esc = (globalThis as unknown as GlobalWebScrollApi).CSS?.escape;
  if (typeof esc === "function") return esc(value);
  return value.replace(/["\\]/g, "\\$&");
}

export function readWebScrollMetrics(el: unknown): WebScrollMetrics | null {
  if (Platform.OS !== "web" || !el || typeof el !== "object") return null;
  const dom = el as DomElementLike;
  const scrollTop = typeof dom.scrollTop === "number" ? dom.scrollTop : 0;
  const scrollHeight = typeof dom.scrollHeight === "number" ? dom.scrollHeight : 0;
  const clientHeight = typeof dom.clientHeight === "number" ? dom.clientHeight : 0;
  const canScroll = scrollHeight > clientHeight + 24;
  const distanceFromBottom = Math.max(0, scrollHeight - (scrollTop + clientHeight));
  return {
    scrollTop,
    scrollHeight,
    clientHeight,
    canScroll,
    isNearBottom: distanceFromBottom <= 40,
  };
}

export function observeWebScrollContainer(
  el: unknown,
  onChange: (metrics: WebScrollMetrics) => void,
): () => void {
  if (Platform.OS !== "web" || !el || typeof el !== "object") return () => undefined;
  const dom = el as DomElementLike;
  const notify = () => {
    const m = readWebScrollMetrics(dom);
    if (m) onChange(m);
  };
  notify();
  dom.addEventListener?.("scroll", notify, { passive: true });
  const RO = (globalThis as unknown as GlobalWebScrollApi).ResizeObserver;
  const observer = typeof RO === "function" ? new RO(notify) : null;
  if (observer) {
    observer.observe(dom);
    if (dom.firstElementChild) observer.observe(dom.firstElementChild);
  }
  return () => {
    dom.removeEventListener?.("scroll", notify);
    observer?.disconnect();
  };
}

export function readWebMountedRows(el: unknown): WebMountedRowInfo[] {
  if (Platform.OS !== "web" || !el || typeof el !== "object") return [];
  const dom = el as DomElementLike;
  const containerRect = dom.getBoundingClientRect?.();
  if (!containerRect || containerRect.height <= 0) return [];
  const nodes = dom.querySelectorAll?.("[data-message-id]");
  if (!nodes) return [];
  const out: WebMountedRowInfo[] = [];
  for (const node of nodes) {
    const id = node.dataset?.messageId;
    if (!id) continue;
    const rect = node.getBoundingClientRect?.();
    if (!rect || rect.height <= 0) continue;
    out.push({
      messageId: id,
      relTop: rect.top - containerRect.top,
      height: rect.height,
    });
  }
  return out;
}

export function alignWebElementMessageCenter(el: unknown, messageId: string): boolean {
  if (Platform.OS !== "web" || !el || typeof el !== "object") return false;
  const dom = el as DomElementLike;
  const containerRect = dom.getBoundingClientRect?.();
  if (!containerRect || containerRect.height <= 0) return false;
  const target = dom.querySelector?.(`[data-message-id="${escapeAttrValue(messageId)}"]`);
  if (!target) return false;
  const rect = target.getBoundingClientRect?.();
  if (!rect || rect.height <= 0) return false;
  // Center normal messages in the middle of the viewport; keep tall messages starting near middle-upper.
  const desiredTop =
    rect.height > containerRect.height * 0.6
      ? containerRect.top + containerRect.height * 0.25
      : containerRect.top + (containerRect.height - rect.height) / 2;
  const delta = rect.top - desiredTop;
  if (Math.abs(delta) > 2 && typeof dom.scrollTop === "number") {
    const maxTop = Math.max(0, (dom.scrollHeight ?? 0) - (dom.clientHeight ?? 0));
    dom.scrollTop = Math.max(0, Math.min(maxTop, dom.scrollTop + delta));
  }
  return true;
}

export function forceWebScrollContainerToBottom(el: unknown): boolean {
  if (Platform.OS !== "web" || !el || typeof el !== "object") return false;
  const dom = el as DomElementLike;
  if (typeof dom.scrollTop !== "number" || typeof dom.scrollHeight !== "number") return false;
  const jump = () => {
    const maxTop = Math.max(0, (dom.scrollHeight ?? 0) - (dom.clientHeight ?? 0));
    dom.scrollTop = maxTop;
  };
  jump();
  const raf = (globalThis as unknown as GlobalWebScrollApi).requestAnimationFrame;
  if (typeof raf === "function") {
    raf(() => {
      jump();
      raf(jump);
    });
  }
  return true;
}

export function scheduleWebRaf(cb: () => void): () => void {
  if (Platform.OS !== "web") return () => undefined;
  const api = globalThis as unknown as GlobalWebScrollApi;
  if (typeof api.requestAnimationFrame !== "function") {
    const t = setTimeout(cb, 16);
    return () => clearTimeout(t);
  }
  const id = api.requestAnimationFrame(cb);
  return () => api.cancelAnimationFrame?.(id);
}
