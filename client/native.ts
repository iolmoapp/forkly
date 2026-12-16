import type { PluginClientContext } from "@getpaseo/plugin/client";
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
import {
  isSupportedProvider,
  type SelectedAgentConfig,
  type StagedProviderSwitch,
} from "../shared/contracts";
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
  hasSupportedSegment: boolean;
  preSwitchItemIds: ReadonlySet<string>;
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
  images: readonly unknown[];
  attachments: readonly unknown[];
}

export interface NativeRewindRequest {
  agentId: string;
  serverId?: string;
  workspaceId?: string;
  provider: string;
  messageId?: string;
  timestamp: number;
  rewoundText: string;
  composerAttachments: unknown[];
  selectedConfig?: SelectedAgentConfig;
  toast?: HostToastLike;
}

export interface AfterNativeRewindInfo {
  agentId: string;
  serverId?: string;
  provider: string;
  rewoundText: string;
  composerAttachments: unknown[];
  selectedConfig?: SelectedAgentConfig;
}

interface RegisteredForkHandler {
  getOwnServerId: () => string | null;
  onFork: (target: NativeForkClickTarget) => Promise<void>;
  onRewind: (request: NativeRewindRequest) => Promise<void>;
  onAfterNativeRewind?: (info: AfterNativeRewindInfo) => Promise<void>;
}

interface PatchedRuntimeState {
  origJsx: JsxFn;
  origJsxs: JsxFn;
  handlers: Set<RegisteredForkHandler>;
}

interface ComposerRestorePayload {
  text: string;
  attachments: unknown[];
  providerSwitch?: StagedProviderSwitch | null;
}

type ComposerRestoreFn = (payload: ComposerRestorePayload) => void;
type AttachmentsSetterFn = (attachments: unknown[]) => void;

const PATCH_STATE_KEY = Symbol.for("forkly.jsxRuntimePatch.v3");
const MAX_CACHED_AGENTS = 100;

const AgentCtx = createContext<AgentContextValue | null>(null);
const BoundaryCtx = createContext<BoundaryContextValue | null>(null);
const UserMsgCtx = createContext<UserMessageContextValue | null>(null);

// Live per-agent registries populated from Paseo's AgentControls and Composer props.
const liveControlsByAgent = new Map<string, SelectedAgentConfig>();
const composerRestoreByAgent = new Map<string, ComposerRestoreFn>();
const composerAttachmentsSetterByAgent = new Map<string, AttachmentsSetterFn>();

function setBoundedMap<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > MAX_CACHED_AGENTS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function getLiveSelectedConfig(agentId: string): SelectedAgentConfig | undefined {
  const entry = liveControlsByAgent.get(agentId);
  if (!entry) return undefined;
  return {
    ...entry,
    ...(entry.options ? { options: { ...entry.options } } : {}),
  };
}

/** Converts UserMessage or canonical timeline images & attachments into Paseo ComposerAttachment items. */
export function buildComposerAttachments(
  images?: readonly unknown[],
  attachments?: readonly unknown[],
): unknown[] {
  const result: unknown[] = [];
  const seenKeys = new Set<string>();

  const pushUnique = (key: string, item: unknown) => {
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    result.push(item);
  };

  if (Array.isArray(images)) {
    for (const raw of images) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const img = raw as Record<string, unknown>;
      if (
        typeof img.id === "string" &&
        typeof img.path === "string" &&
        typeof img.fileName === "string"
      ) {
        // Daemon-uploaded image -> RestoredAttachmentPill renders thumbnail + lightbox and resends cleanly.
        pushUnique(`uploaded_file:${img.id}`, {
          kind: "agent_attachment",
          attachment: {
            type: "uploaded_file",
            id: img.id,
            fileName: img.fileName,
            mimeType: typeof img.mimeType === "string" && img.mimeType ? img.mimeType : "image/png",
            size: typeof img.size === "number" && Number.isFinite(img.size) ? img.size : 0,
            path: img.path,
            role: "image",
          },
        });
      } else if (
        typeof img.id === "string" &&
        typeof img.storageType === "string" &&
        typeof img.storageKey === "string"
      ) {
        pushUnique(`image:${img.id}`, {
          kind: "image",
          metadata: {
            id: img.id,
            mimeType: typeof img.mimeType === "string" ? img.mimeType : "image/png",
            storageType: img.storageType,
            storageKey: img.storageKey,
            createdAt: typeof img.createdAt === "number" ? img.createdAt : Date.now(),
            ...(typeof img.fileName === "string" || img.fileName === null
              ? { fileName: img.fileName }
              : {}),
            ...(typeof img.byteSize === "number" || img.byteSize === null
              ? { byteSize: img.byteSize }
              : {}),
          },
        });
      }
    }
  }

  if (Array.isArray(attachments)) {
    for (let i = 0; i < attachments.length; i += 1) {
      const raw = attachments[i];
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const att = raw as Record<string, unknown>;
      if (typeof att.type !== "string" || !att.type) continue;
      const key =
        att.type === "uploaded_file" && typeof att.id === "string"
          ? `uploaded_file:${att.id}`
          : `${att.type}:${typeof att.number === "number" ? att.number : typeof att.url === "string" ? att.url : i}`;
      pushUnique(key, {
        kind: "agent_attachment",
        attachment: att,
      });
    }
  }

  return result;
}

/**
 * Restores prompt text, attachments, and/or staged provider switch into an agent's composer
 * once it mounts, working across Desktop, Web, iOS, and Android.
 */
export function restoreAgentComposerState(
  client: PluginClientContext,
  agentId: string,
  payload: {
    text?: string;
    attachments?: unknown[];
    providerSwitch?: StagedProviderSwitch | null;
    initialDelayMs?: number;
  },
  pendingTimers: Set<ReturnType<typeof setTimeout>>,
): void {
  const text = payload.text ?? "";
  const attachments = payload.attachments ?? [];
  const providerSwitch = payload.providerSwitch ?? null;

  let attempts = 0;
  let fallbackTextApplied = false;
  let fallbackAttachmentsApplied = false;
  const maxAttempts = 40;

  const tryRestore = () => {
    const onRestore = composerRestoreByAgent.get(agentId);
    if (onRestore) {
      onRestore({
        text,
        attachments,
        ...(providerSwitch ? { providerSwitch } : {}),
      });
      return;
    }

    const composer = client.composers({ agentId })[0];
    const setAttachments = composerAttachmentsSetterByAgent.get(agentId);

    if (composer) {
      if (text && !fallbackTextApplied) {
        composer.setPrompt(text);
        fallbackTextApplied = true;
      }
      if (attachments.length > 0 && setAttachments && !fallbackAttachmentsApplied) {
        setAttachments(attachments);
        fallbackAttachmentsApplied = true;
      }

      const attachmentsDone = attachments.length === 0 || fallbackAttachmentsApplied;
      const switchDone = !providerSwitch;
      if (attachmentsDone && switchDone) {
        void composer
          .focus(text ? { selection: { start: text.length, end: text.length } } : undefined)
          .catch(() => undefined);
        return;
      }
    }

    attempts += 1;
    if (attempts >= maxAttempts) {
      if (composer && text) {
        void composer
          .focus({ selection: { start: text.length, end: text.length } })
          .catch(() => undefined);
      }
      return;
    }
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      tryRestore();
    }, 90);
    pendingTimers.add(timer);
  };

  const initial = setTimeout(() => {
    pendingTimers.delete(initial);
    tryRestore();
  }, payload.initialDelayMs ?? 80);
  pendingTimers.add(initial);
}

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

function inspectStreamMultiHarness(
  streamItems: unknown,
  activeProvider: string,
): { hasSupportedSegment: boolean; preSwitchItemIds: ReadonlySet<string> } {
  let hasSupportedSegment = isSupportedProvider(activeProvider);
  const preSwitchItemIds = new Set<string>();
  if (!Array.isArray(streamItems) || streamItems.length === 0) {
    return { hasSupportedSegment, preSwitchItemIds };
  }

  let lastSwitchIdx = -1;
  for (let i = 0; i < streamItems.length; i += 1) {
    const item = streamItems[i] as Record<string, unknown> | null | undefined;
    if (!item || typeof item !== "object") continue;
    if (item.kind === "provider_switch") {
      lastSwitchIdx = i;
      if (typeof item.fromProvider === "string" && isSupportedProvider(item.fromProvider)) {
        hasSupportedSegment = true;
      }
      if (typeof item.toProvider === "string" && isSupportedProvider(item.toProvider)) {
        hasSupportedSegment = true;
      }
    }
  }

  if (lastSwitchIdx > 0) {
    for (let i = 0; i < lastSwitchIdx; i += 1) {
      const item = streamItems[i] as Record<string, unknown> | null | undefined;
      if (!item || typeof item !== "object") continue;
      if (typeof item.id === "string" && item.id) preSwitchItemIds.add(item.id);
      if (typeof item.itemId === "string" && item.itemId) preSwitchItemIds.add(item.itemId);
      if (typeof item.messageId === "string" && item.messageId) preSwitchItemIds.add(item.messageId);
    }
  }

  return { hasSupportedSegment, preSwitchItemIds };
}

function captureAgentControlsSnapshot(props: Record<string, unknown>): void {
  const sourceId = props.sourceId;
  const controls = props.controls as Record<string, unknown> | null | undefined;
  if (typeof sourceId !== "string" || !sourceId.startsWith("agent:") || !controls || typeof controls !== "object") {
    return;
  }
  const ownerKey =
    typeof controls.ownerKey === "string" && controls.ownerKey
      ? controls.ownerKey
      : sourceId.slice(sourceId.indexOf(":", 6) + 1);
  if (!ownerKey) return;

  const provider =
    typeof controls.provider === "string" && controls.provider.trim()
      ? controls.provider.trim()
      : undefined;
  const models = controls.models as { selectedModelId?: unknown } | undefined;
  const thinking = controls.thinking as { selectedId?: unknown } | undefined;
  const modes = controls.modes as { selectedId?: unknown } | undefined;
  const optionControls = controls.optionControls as { options?: unknown } | null | undefined;

  const model =
    typeof models?.selectedModelId === "string"
      ? models.selectedModelId
      : models?.selectedModelId === null
        ? null
        : undefined;
  const thinkingOptionId =
    typeof thinking?.selectedId === "string"
      ? thinking.selectedId
      : thinking?.selectedId === null
        ? null
        : undefined;
  const modeId =
    typeof modes?.selectedId === "string"
      ? modes.selectedId
      : modes?.selectedId === null
        ? null
        : undefined;
  const options =
    optionControls?.options &&
    typeof optionControls.options === "object" &&
    !Array.isArray(optionControls.options)
      ? { ...(optionControls.options as Record<string, unknown>) }
      : undefined;

  setBoundedMap(liveControlsByAgent, ownerKey, {
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(modeId !== undefined ? { modeId } : {}),
    ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
    ...(options !== undefined ? { options } : {}),
  });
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
    hasSupportedSegment: boolean;
    preSwitchItemIds: ReadonlySet<string>;
    toast?: HostToastLike;
    children: unknown;
  }) {
    const {
      agentId,
      serverId,
      workspaceId,
      provider,
      hasSupportedSegment,
      preSwitchItemIds,
      toast,
      children,
    } = props;
    const value = useMemo<AgentContextValue>(
      () => ({
        agentId,
        serverId,
        workspaceId,
        provider,
        hasSupportedSegment,
        preSwitchItemIds,
        toast,
      }),
      [agentId, serverId, workspaceId, provider, hasSupportedSegment, preSwitchItemIds, toast],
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
      agent && agent.hasSupportedSegment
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
    const rawMessageId =
      typeof props.messageId === "string" && props.messageId ? props.messageId : undefined;
    const itemId = String(props.itemId ?? "");
    const timestamp = typeof props.timestamp === "number" ? props.timestamp : Date.now();
    const message = typeof props.message === "string" ? props.message : "";
    const images = Array.isArray(props.images) ? props.images : [];
    const attachments = Array.isArray(props.attachments) ? props.attachments : [];
    const hasContent = message.trim().length > 0 || images.length > 0 || attachments.length > 0;

    // Pre-switch messages in multi-harness chats cannot be rewound natively by the active provider.
    const isPreSwitch = Boolean(
      agent &&
        (agent.preSwitchItemIds.has(itemId) ||
          (rawMessageId !== undefined && agent.preSwitchItemIds.has(rawMessageId))),
    );
    const hasNativeRewind =
      !isPreSwitch && Boolean(origCaps?.supportsRewindConversation) && Boolean(rawMessageId);

    const handler =
      agent && agent.hasSupportedSegment && props.isPending !== true && hasContent
        ? pickHandler(state.handlers, agent.serverId)
        : null;

    const shouldInject = Boolean(handler && !hasNativeRewind);
    const injectedCapabilities = useMemo(
      () => (shouldInject ? { ...(origCaps ?? {}), supportsRewindConversation: true } : origCaps),
      [shouldInject, origCaps],
    );

    const userMsgValue = useMemo<UserMessageContextValue | null>(
      () =>
        handler
          ? {
              injected: shouldInject,
              messageId: rawMessageId,
              itemId,
              timestamp,
              message,
              images,
              attachments,
            }
          : null,
      [handler, shouldInject, rawMessageId, itemId, timestamp, message, images, attachments],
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
      userMsg && agent && agent.hasSupportedSegment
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

        const selectedConfig = getLiveSelectedConfig(agent.agentId);
        const composerAttachments = buildComposerAttachments(userMsg.images, userMsg.attachments);
        const rewoundText =
          typeof input.rewoundText === "string" ? input.rewoundText : userMsg.message;

        const runForklyRewind = () =>
          handler.onRewind({
            agentId: agent.agentId,
            serverId: agent.serverId,
            workspaceId: agent.workspaceId,
            provider: agent.provider,
            messageId: userMsg.messageId,
            timestamp: userMsg.timestamp,
            rewoundText,
            composerAttachments,
            selectedConfig,
            toast: agent.toast,
          });

        if (userMsg.injected || typeof origOnRewind !== "function") {
          await runForklyRewind();
          return;
        }

        // Active Pi / OpenCode v2 chats use native in-place rewind first, preserving attachments
        // and live settings afterward, and automatically falling back to Forkly on failure.
        try {
          await (origOnRewind as (arg: unknown) => Promise<unknown>)(input);
        } catch {
          await runForklyRewind();
          return;
        }

        await handler.onAfterNativeRewind?.({
          agentId: agent.agentId,
          serverId: agent.serverId,
          provider: agent.provider,
          rewoundText,
          composerAttachments,
          selectedConfig,
        });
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
 * - Enable Paseo's native RewindMenu across all supported providers & multi-harness chats, preserving
 *   rewound attachments and currently selected harness/model/thinking/permissions on all platforms.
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

          // 0a. Observe live AgentControls snapshot (captures live + staged provider/model/mode/thinking/options).
          if (
            typeof props.sourceId === "string" &&
            props.sourceId.startsWith("agent:") &&
            props.controls &&
            typeof props.controls === "object"
          ) {
            captureAgentControlsSnapshot(props);
          }

          // 0b. Observe ComposerQueueTrack onRestore (sets text + attachments + staged provider switch atomically).
          if (
            typeof props.onRestore === "function" &&
            typeof props.agentId === "string" &&
            typeof props.serverId === "string" &&
            typeof props.onAlreadySending === "function"
          ) {
            setBoundedMap(
              composerRestoreByAgent,
              props.agentId,
              props.onRestore as ComposerRestoreFn,
            );
          }

          // 0c. Observe Composer onChangeAttachments as fallback attachment restorer.
          if (
            typeof props.agentId === "string" &&
            typeof props.onChangeAttachments === "function" &&
            Array.isArray(props.attachments) &&
            typeof props.onChangeText === "function"
          ) {
            setBoundedMap(
              composerAttachmentsSetterByAgent,
              props.agentId,
              props.onChangeAttachments as AttachmentsSetterFn,
            );
          }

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

          // 6. AgentStreamView root carries agentId, serverId, context (Agent), streamItems, and toast.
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
              const { hasSupportedSegment, preSwitchItemIds } = inspectStreamMultiHarness(
                props.streamItems,
                ctx.provider,
              );
              const inner = orig(type, props);
              return origJsx(
                ForklyAgentProvider,
                {
                  agentId: props.agentId,
                  serverId,
                  workspaceId,
                  provider: ctx.provider,
                  hasSupportedSegment,
                  preSwitchItemIds,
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
