import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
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

interface UserMessageContextValue {
  injected: boolean;
  messageId?: string;
  itemId: string;
  timestamp: number;
  message: string;
}

export interface NativeRewindRequest {
  agentId: string;
  serverId?: string;
  workspaceId?: string;
  provider: string;
  messageId?: string;
  timestamp: number;
  rewoundText: string;
  toast?: HostToastLike;
}

interface RegisteredForkHandler {
  getOwnServerId: () => string | null;
  onFork: (target: NativeForkClickTarget) => Promise<void>;
  onRewind: (request: NativeRewindRequest) => Promise<void>;
}

interface PatchedRuntimeState {
  origJsx: JsxFn;
  origJsxs: JsxFn;
  handlers: Set<RegisteredForkHandler>;
}

const PATCH_STATE_KEY = Symbol.for("forkly.jsxRuntimePatch.v2");

const AgentCtx = createContext<AgentContextValue | null>(null);
const BoundaryCtx = createContext<BoundaryContextValue | null>(null);
const UserMsgCtx = createContext<UserMessageContextValue | null>(null);

// Shared reactive icon URI so local PluginTile("Forkly") renders the real icon immediately once fetched.
let forklyIconUri: string | null = null;
const iconListeners = new Set<() => void>();

export function setForklyIconUri(uri: string | null): void {
  if (forklyIconUri === uri) return;
  forklyIconUri = uri;
  for (const listener of iconListeners) listener();
}

function subscribeIcon(listener: () => void): () => void {
  iconListeners.add(listener);
  return () => iconListeners.delete(listener);
}

function getIconSnapshot(): string | null {
  return forklyIconUri;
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

function isForklyLocalPluginTileProps(props: Record<string, unknown>): boolean {
  if (props.name !== "Forkly" || props.icon) return false;
  if (props.size !== undefined && props.size !== "lg" && props.size !== "md") return false;
  for (const key of Object.keys(props)) {
    if (key !== "name" && key !== "size" && key !== "icon" && key !== "key") return false;
  }
  return true;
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

  function ForklyUserMessageWrapper(rawProps: Record<string, unknown>) {
    const { __forklyOrigType: OrigType, ...props } = rawProps;
    const agent = useContext(AgentCtx);

    const origCaps =
      props.capabilities && typeof props.capabilities === "object"
        ? (props.capabilities as Record<string, unknown>)
        : undefined;
    const rawMessageId = typeof props.messageId === "string" && props.messageId ? props.messageId : undefined;
    const hasNativeRewind = Boolean(origCaps?.supportsRewindConversation) && Boolean(rawMessageId);
    const handler =
      agent &&
      isSupportedProvider(agent.provider) &&
      props.isPending !== true &&
      typeof props.message === "string" &&
      props.message.trim().length > 0
        ? pickHandler(state.handlers, agent.serverId)
        : null;

    const shouldInject = Boolean(handler && !hasNativeRewind);
    const injectedCapabilities = useMemo(
      () => (shouldInject ? { ...(origCaps ?? {}), supportsRewindConversation: true } : origCaps),
      [shouldInject, origCaps],
    );

    const itemId = String(props.itemId ?? "");
    const timestamp = typeof props.timestamp === "number" ? props.timestamp : Date.now();
    const message = typeof props.message === "string" ? props.message : "";

    const userMsgValue = useMemo<UserMessageContextValue | null>(
      () =>
        handler
          ? {
              injected: shouldInject,
              messageId: rawMessageId,
              itemId,
              timestamp,
              message,
            }
          : null,
      [handler, shouldInject, rawMessageId, itemId, timestamp, message],
    );

    if (!handler || !userMsgValue) {
      return origJsx(OrigType, props);
    }

    const child = origJsx(
      OrigType,
      shouldInject
        ? {
            ...props,
            messageId: rawMessageId ?? itemId,
            capabilities: injectedCapabilities,
          }
        : props,
    );
    return origJsx(UserMsgCtx.Provider, { value: userMsgValue, children: child });
  }

  function ForklyRewindMenuWrapper(rawProps: Record<string, unknown>) {
    const { __forklyOrigType: OrigType, onRewind: origOnRewind, ...props } = rawProps;
    const agent = useContext(AgentCtx);
    const userMsg = useContext(UserMsgCtx);
    const handler =
      userMsg && agent && isSupportedProvider(agent.provider)
        ? pickHandler(state.handlers, agent.serverId)
        : null;

    const handleRewind = useCallback(
      async (input: { mode?: string; rewoundText?: string }) => {
        if (!handler || !agent || !userMsg || input?.mode !== "conversation") {
          if (typeof origOnRewind === "function") {
            return (origOnRewind as (arg: unknown) => Promise<unknown>)(input);
          }
          return;
        }
        const runForklyRewind = () =>
          handler.onRewind({
            agentId: agent.agentId,
            serverId: agent.serverId,
            workspaceId: agent.workspaceId,
            provider: agent.provider,
            messageId: userMsg.messageId,
            timestamp: userMsg.timestamp,
            rewoundText:
              typeof input.rewoundText === "string" ? input.rewoundText : userMsg.message,
            toast: agent.toast,
          });

        if (userMsg.injected || typeof origOnRewind !== "function") {
          await runForklyRewind();
          return;
        }

        // Active Pi / OpenCode v2 chats use native in-place rewind first and fall back to Forkly on failure.
        try {
          await (origOnRewind as (arg: unknown) => Promise<unknown>)(input);
        } catch {
          await runForklyRewind();
        }
      },
      [handler, agent, userMsg, origOnRewind],
    );

    return origJsx(OrigType, {
      ...props,
      onRewind: handler ? handleRewind : origOnRewind,
    });
  }

  function ForklyPluginTileWrapper(rawProps: Record<string, unknown>) {
    const { __forklyOrigType: OrigType, ...props } = rawProps;
    const iconUri = useSyncExternalStore(subscribeIcon, getIconSnapshot, getIconSnapshot);
    return origJsx(OrigType, iconUri ? { ...props, icon: iconUri } : props);
  }

  return {
    ForklyAgentProvider,
    ForklyBoundaryProvider,
    ForklyNativeTrigger,
    ForklyUserMessageWrapper,
    ForklyRewindMenuWrapper,
    ForklyPluginTileWrapper,
  };
}

/**
 * Wraps the shared react/jsx-runtime exports to:
 * - Enable Paseo's native RewindMenu on Antigravity, Codex, and Claude Code, plus automatic Forkly fallback for Pi and OpenCode (hibernated/v1 chats, messages without IDs, or native rewind failures) across Desktop, Web, iOS, and Android.
 * - Override Paseo's built-in fork icon natively on iOS and Android (Desktop/Web uses client/web.ts DOM capture).
 * - Display Forkly's icon on local PluginTile instances in Settings -> Plugins.
 *
 * Returns a cleanup function on success, or null if jsx-runtime is frozen/unpatchable.
 */
export function installNativeReactOverrides(
  options: RegisteredForkHandler,
): (() => void) | null {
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
    const {
      ForklyAgentProvider,
      ForklyBoundaryProvider,
      ForklyNativeTrigger,
      ForklyUserMessageWrapper,
      ForklyRewindMenuWrapper,
      ForklyPluginTileWrapper,
    } = createForklyRuntimeComponents(state);

    const isNativeMobile = Platform.OS !== "web";

    const wrapCall = (orig: JsxFn): JsxFn =>
      function forklyJsx(type: unknown, props: Record<string, unknown>, key?: unknown): unknown {
        if (props && typeof props === "object" && state!.handlers.size > 0) {
          const resolvedKey = key !== undefined ? key : props.key;

          // 1. Mobile fork icon Pressable rendered by MenuTrigger (Desktop/Web uses client/web.ts DOM capture).
          if (
            isNativeMobile &&
            props.testID === "assistant-fork-menu-trigger" &&
            typeof props.onPress === "function" &&
            type !== ForklyNativeTrigger
          ) {
            return origJsx(ForklyNativeTrigger, { ...props, __forklyOrigType: type }, resolvedKey);
          }

          // 2. RewindMenu rendered inside UserMessage (all platforms).
          if (
            typeof props.onRewind === "function" &&
            typeof props.rewoundText === "string" &&
            props.capabilities !== null &&
            typeof props.capabilities === "object" &&
            type !== ForklyRewindMenuWrapper
          ) {
            return origJsx(
              ForklyRewindMenuWrapper,
              { ...props, __forklyOrigType: type },
              resolvedKey,
            );
          }

          // 3. UserMessage rendered inside AgentStreamView (all platforms).
          if (
            typeof props.itemId === "string" &&
            typeof props.agentId === "string" &&
            typeof props.message === "string" &&
            typeof props.timestamp === "number" &&
            typeof props.isFirstInGroup === "boolean" &&
            typeof props.isLastInGroup === "boolean" &&
            type !== ForklyUserMessageWrapper
          ) {
            return origJsx(
              ForklyUserMessageWrapper,
              { ...props, __forklyOrigType: type },
              resolvedKey,
            );
          }

          // 4. Completed turn footer (CompletedTurnFooterRow).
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

          // 5. In-flight turn footer (TurnFooter while running).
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

          // 6. AgentStreamView root carries agentId, serverId, context (Agent), and toast.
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

          // 7. Local PluginTile for Forkly in Settings -> Plugins (replaces placeholder "F" with icon.png).
          if (
            type !== ForklyPluginTileWrapper &&
            typeof type === "function" &&
            isForklyLocalPluginTileProps(props)
          ) {
            return origJsx(
              ForklyPluginTileWrapper,
              { ...props, __forklyOrigType: type },
              resolvedKey,
            );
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
