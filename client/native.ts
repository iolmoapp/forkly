import { createContext, useCallback, useContext, useMemo, useState } from "react";
import { Platform } from "react-native";
import * as jsxRuntimeNs from "react/jsx-runtime";
import { isSupportedProvider } from "../shared/contracts";
import type { HostToastLike, NativeForkClickTarget } from "./web";

type JsxFn = (type: unknown, props: Record<string, unknown>, key?: unknown) => unknown;

interface MutableJsxRuntime {
  jsx: JsxFn;
  jsxs: JsxFn;
  [key: symbol]: unknown;
}

interface AgentContextValue {
  agentId: string;
  serverId?: string;
  workspaceId?: string;
  provider: string;
  toast?: HostToastLike;
}

interface BoundaryContextValue {
  boundarySeq?: number;
  boundaryMessageId?: string;
  boundaryTimestamp?: string;
  inFlight?: boolean;
}

interface RegisteredForkHandler {
  getOwnServerId: () => string | null;
  onFork: (target: NativeForkClickTarget) => Promise<void>;
}

interface PatchedRuntimeState {
  origJsx: JsxFn;
  origJsxs: JsxFn;
  handlers: Set<RegisteredForkHandler>;
}

const PATCH_STATE_KEY = Symbol.for("forkly.jsxRuntimePatch.v1");

const AgentCtx = createContext<AgentContextValue | null>(null);
const BoundaryCtx = createContext<BoundaryContextValue | null>(null);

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

function extractBoundary(items: readonly unknown[], startIndex: number): BoundaryContextValue {
  const reply = unwrapAssistantReply(items[startIndex]);
  if (!reply) return {};
  const cursor = reply.timelineCursor as { seq?: unknown } | undefined;
  const boundarySeq =
    typeof cursor?.seq === "number" && Number.isFinite(cursor.seq) ? cursor.seq : undefined;
  const boundaryMessageId =
    typeof reply.messageId === "string" && reply.messageId ? reply.messageId : undefined;
  let boundaryTimestamp: string | undefined;
  if (reply.timestamp instanceof Date) {
    boundaryTimestamp = reply.timestamp.toISOString();
  } else if (typeof reply.timestamp === "string" && reply.timestamp) {
    boundaryTimestamp = reply.timestamp;
  } else if (typeof reply.timestamp === "number" && Number.isFinite(reply.timestamp)) {
    boundaryTimestamp = new Date(reply.timestamp).toISOString();
  }
  return { boundarySeq, boundaryMessageId, boundaryTimestamp };
}

function resolveMutableJsxRuntime(): MutableJsxRuntime | null {
  const candidates: MutableJsxRuntime[] = [];
  let cur: unknown = jsxRuntimeNs;
  for (let depth = 0; depth < 5 && cur && typeof cur === "object"; depth += 1) {
    const obj = cur as MutableJsxRuntime & { default?: unknown };
    if (typeof obj.jsx === "function" && typeof obj.jsxs === "function") {
      candidates.push(obj);
    }
    if (obj.default && obj.default !== cur) {
      cur = obj.default;
    } else {
      break;
    }
  }
  // Check deepest first so we patch the real underlying module.exports (not an __toESM/Metro wrapper).
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i]!;
    const jsxDesc = Object.getOwnPropertyDescriptor(candidate, "jsx");
    const jsxsDesc = Object.getOwnPropertyDescriptor(candidate, "jsxs");
    if (
      jsxDesc &&
      jsxsDesc &&
      (jsxDesc.writable || jsxDesc.configurable) &&
      (jsxsDesc.writable || jsxsDesc.configurable)
    ) {
      return candidate;
    }
  }
  return null;
}

function pickHandler(
  handlers: Set<RegisteredForkHandler>,
  serverId: string | undefined,
): RegisteredForkHandler | null {
  let fallback: RegisteredForkHandler | null = null;
  for (const h of handlers) {
    const own = h.getOwnServerId();
    if (own && serverId && own === serverId) return h;
    if (!own || !serverId) fallback = h;
  }
  return fallback;
}

function createForklyRuntimeComponents(state: PatchedRuntimeState) {
  const { origJsx } = state;

  function ForklyAgentProvider(props: {
    agentId: string;
    serverId?: string;
    workspaceId?: string;
    provider: string;
    toast?: HostToastLike;
    children: unknown;
  }) {
    const { agentId, serverId, workspaceId, provider, toast, children } = props;
    const value = useMemo<AgentContextValue>(
      () => ({ agentId, serverId, workspaceId, provider, toast }),
      [agentId, serverId, workspaceId, provider, toast],
    );
    return origJsx(AgentCtx.Provider, { value, children });
  }

  function ForklyBoundaryProvider(props: {
    boundarySeq?: number;
    boundaryMessageId?: string;
    boundaryTimestamp?: string;
    inFlight?: boolean;
    children: unknown;
  }) {
    const { boundarySeq, boundaryMessageId, boundaryTimestamp, inFlight, children } = props;
    const value = useMemo<BoundaryContextValue>(
      () => ({ boundarySeq, boundaryMessageId, boundaryTimestamp, inFlight }),
      [boundarySeq, boundaryMessageId, boundaryTimestamp, inFlight],
    );
    return origJsx(BoundaryCtx.Provider, { value, children });
  }

  function ForklyNativeTrigger(rawProps: Record<string, unknown>) {
    const {
      __forklyOrigType: OrigType,
      onPress,
      onLongPress,
      disabled,
      style,
      ...rest
    } = rawProps;
    const agent = useContext(AgentCtx);
    const boundary = useContext(BoundaryCtx);
    const [busy, setBusy] = useState(false);

    const handler =
      agent && isSupportedProvider(agent.provider)
        ? pickHandler(state.handlers, agent.serverId)
        : null;

    const handlePress = useCallback(
      (event: unknown) => {
        if (!handler || !agent) {
          if (typeof onPress === "function") (onPress as (ev: unknown) => void)(event);
          return;
        }
        if (busy) return;
        setBusy(true);
        const target: NativeForkClickTarget = {
          agentId: agent.agentId,
          serverId: agent.serverId,
          workspaceId: agent.workspaceId,
          provider: agent.provider,
          ...(boundary && !boundary.inFlight
            ? {
                boundarySeq: boundary.boundarySeq,
                boundaryMessageId: boundary.boundaryMessageId,
                boundaryTimestamp: boundary.boundaryTimestamp,
              }
            : {}),
          toast: agent.toast,
        };
        void handler.onFork(target).finally(() => setBusy(false));
      },
      [handler, agent, boundary, busy, onPress],
    );

    // Long-press acts as the mobile escape hatch to open Paseo's original fork sheet.
    const handleLongPress = useCallback(
      (event: unknown) => {
        if (handler && typeof onPress === "function") {
          (onPress as (ev: unknown) => void)(event);
          return;
        }
        if (typeof onLongPress === "function") {
          (onLongPress as (ev: unknown) => void)(event);
        }
      },
      [handler, onPress, onLongPress],
    );

    const mergedStyle = useCallback(
      (pressState: unknown) => {
        const base =
          typeof style === "function"
            ? (style as (s: unknown) => unknown)(pressState)
            : style;
        return busy ? [base, { opacity: 0.4 }] : base;
      },
      [style, busy],
    );

    return origJsx(OrigType, {
      ...rest,
      disabled: Boolean(disabled) || busy,
      style: mergedStyle,
      onPress: handlePress,
      onLongPress: handleLongPress,
    });
  }

  return { ForklyAgentProvider, ForklyBoundaryProvider, ForklyNativeTrigger };
}

/**
 * Intercepts Paseo's built-in "Fork chat from here" icon on React Native (iOS/Android) by wrapping
 * the shared react/jsx-runtime exports to inject context around AgentStreamView and turn footers
 * and override Pressable[testID="assistant-fork-menu-trigger"].
 *
 * Returns a cleanup function on success, or null if jsx-runtime is frozen/unpatchable.
 */
export function installNativeReactForkOverride(
  options: RegisteredForkHandler,
): (() => void) | null {
  // Desktop and web use the DOM capture interceptor in client/web.ts.
  if (Platform.OS === "web") return null;

  const runtime = resolveMutableJsxRuntime();
  if (!runtime) return null;

  let state = runtime[PATCH_STATE_KEY] as PatchedRuntimeState | undefined;
  if (!state) {
    const origJsx = runtime.jsx;
    const origJsxs = runtime.jsxs;
    state = {
      origJsx,
      origJsxs,
      handlers: new Set(),
    };
    const { ForklyAgentProvider, ForklyBoundaryProvider, ForklyNativeTrigger } =
      createForklyRuntimeComponents(state);

    const wrapCall = (orig: JsxFn): JsxFn =>
      function forklyJsx(type: unknown, props: Record<string, unknown>, key?: unknown): unknown {
        if (props && typeof props === "object" && state!.handlers.size > 0) {
          const resolvedKey = key !== undefined ? key : props.key;

          // 1. Built-in fork icon Pressable rendered by MenuTrigger.
          if (
            props.testID === "assistant-fork-menu-trigger" &&
            typeof props.onPress === "function" &&
            type !== ForklyNativeTrigger
          ) {
            return origJsx(ForklyNativeTrigger, { ...props, __forklyOrigType: type }, resolvedKey);
          }

          // 2. Completed turn footer (CompletedTurnFooterRow).
          if (
            typeof props.onForkAssistantTurn === "function" &&
            Array.isArray(props.items) &&
            typeof props.startIndex === "number"
          ) {
            const boundary = extractBoundary(props.items, props.startIndex);
            const inner = orig(type, props);
            return origJsx(
              ForklyBoundaryProvider,
              {
                boundarySeq: boundary.boundarySeq,
                boundaryMessageId: boundary.boundaryMessageId,
                boundaryTimestamp: boundary.boundaryTimestamp,
                children: inner,
              },
              resolvedKey,
            );
          }

          // 3. In-flight turn footer (TurnFooter while running).
          if (
            typeof props.onForkInFlightTurn === "function" &&
            (props.isRunning === true || ("inFlightTurnStartedAt" in props && !("host" in props)))
          ) {
            const inner = orig(type, props);
            return origJsx(
              ForklyBoundaryProvider,
              { inFlight: true, children: inner },
              resolvedKey,
            );
          }

          // 4. AgentStreamView root carries agentId, serverId, context (Agent), and toast.
          if (
            props.streamItems !== undefined &&
            typeof props.agentId === "string" &&
            props.context &&
            typeof props.context === "object"
          ) {
            const ctx = props.context as Record<string, unknown>;
            if (typeof ctx.provider === "string" && ctx.provider) {
              const serverId =
                typeof props.serverId === "string" && props.serverId
                  ? props.serverId
                  : typeof ctx.serverId === "string" && ctx.serverId
                    ? ctx.serverId
                    : undefined;
              const workspaceId =
                typeof ctx.workspaceId === "string" && ctx.workspaceId
                  ? ctx.workspaceId
                  : undefined;
              const toast =
                props.toast && typeof props.toast === "object"
                  ? (props.toast as HostToastLike)
                  : undefined;
              const inner = orig(type, props);
              return origJsx(
                ForklyAgentProvider,
                {
                  agentId: props.agentId,
                  serverId,
                  workspaceId,
                  provider: ctx.provider,
                  toast,
                  children: inner,
                },
                resolvedKey,
              );
            }
          }
        }
        return orig(type, props, key);
      };

    try {
      runtime.jsx = wrapCall(origJsx);
      runtime.jsxs = wrapCall(origJsxs);
      runtime[PATCH_STATE_KEY] = state;
    } catch {
      runtime.jsx = origJsx;
      runtime.jsxs = origJsxs;
      return null;
    }
  }

  state.handlers.add(options);
  return () => {
    state!.handlers.delete(options);
    if (state!.handlers.size === 0 && runtime[PATCH_STATE_KEY] === state) {
      runtime.jsx = state!.origJsx;
      runtime.jsxs = state!.origJsxs;
      delete runtime[PATCH_STATE_KEY];
    }
  };
}
