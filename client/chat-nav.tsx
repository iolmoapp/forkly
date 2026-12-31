import { Icon } from "@getpaseo/plugin/client/ui";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import * as jsxRuntimeNs from "react/jsx-runtime";
import { useLivePluginTheme } from "./context-usage-card";
import {
  alignWebElementMessageCenter,
  forceWebScrollContainerToBottom,
  observeWebScrollContainer,
  readWebMountedRows,
  readWebScrollMetrics,
  scheduleWebRaf,
} from "./web";

export interface StreamViewportLike {
  focus?: () => void;
  scrollToBottom?: (reason?: string) => void;
  scrollToMessage?: (messageId: string, options?: unknown) => void;
  prepareForViewportChange?: () => void;
  holdRow?: (rowId: string, onRelease?: () => void, anchorOffset?: number) => void;
}

export interface NativeLegendListLike {
  scrollToIndex?: (params: { index: number; animated?: boolean; viewPosition?: number }) => void;
  scrollToOffset?: (params: { offset: number; animated?: boolean }) => void;
  scrollToEnd?: (params?: { animated?: boolean }) => void;
  cancelScroll?: () => void;
  getState?: () => {
    scroll?: number;
    scrollLength?: number;
    contentLength?: number;
  };
  getNativeScrollRef?: () => {
    scrollToEnd?: (params?: { animated?: boolean }) => void;
    scrollTo?: (params?: { y: number; animated?: boolean }) => void;
  } | null;
}

export interface NearBottomStoreLike {
  subscribe: (listener: () => void) => () => void;
  get?: () => boolean;
  getSnapshot?: () => boolean;
}

export interface StreamItemLike {
  id?: string;
  kind?: string;
  messageId?: string;
  text?: string;
  timelineCursor?: { seq?: number } | null;
  source?: { id?: string; messageId?: string; kind?: string } | null;
  item?: { type?: string; id?: string; messageId?: string } | null;
}

export interface UserMessageAnchor {
  id: string;
  seq: number | null;
  itemIndex: number;
}

interface ScrollSnapshot {
  scrollTop: number;
  contentHeight: number;
  viewportHeight: number;
  canScroll: boolean;
  isNearBottom: boolean;
  rev: number;
}

const INITIAL_SCROLL: ScrollSnapshot = {
  scrollTop: 0,
  contentHeight: 0,
  viewportHeight: 0,
  canScroll: false,
  isNearBottom: true,
  rev: 0,
};

function getStreamItemMessageId(item: StreamItemLike): string | null {
  if (typeof item.id === "string" && item.id.length > 0) return item.id;
  if (typeof item.messageId === "string" && item.messageId.length > 0) return item.messageId;
  if (item.item && typeof item.item.messageId === "string" && item.item.messageId.length > 0) {
    return item.item.messageId;
  }
  if (item.item && typeof item.item.id === "string" && item.item.id.length > 0) {
    return item.item.id;
  }
  if (item.source && typeof item.source.id === "string" && item.source.id.length > 0) {
    return item.source.id;
  }
  return null;
}

function isUserStreamItem(item: StreamItemLike | null | undefined): boolean {
  if (!item) return false;
  return item.kind === "user_message" || item.item?.type === "user_message" || item.source?.kind === "user_message";
}

function extractUserMessages(items: readonly unknown[]): UserMessageAnchor[] {
  const out: UserMessageAnchor[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const raw = items[i] as StreamItemLike | null | undefined;
    if (!isUserStreamItem(raw) || !raw) continue;
    const id = getStreamItemMessageId(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const seq =
      typeof raw.timelineCursor?.seq === "number" && Number.isFinite(raw.timelineCursor.seq)
        ? raw.timelineCursor.seq
        : null;
    out.push({ id, seq, itemIndex: i });
  }
  return out;
}

export interface ForklyStreamNavController {
  subscribe: (listener: () => void) => () => void;
  getScrollSnapshot: () => ScrollSnapshot;
  updateFromChatFind: (input: {
    agentId: string;
    items: readonly unknown[];
    viewportRef: { current: StreamViewportLike | null };
    revealLoadedMessage?: (id: string) => boolean;
    visibleMessageIds?: { has?: (id: string) => boolean } | null;
  }) => void;
  setWebScrollEl: (el: unknown) => void;
  setNativeListRef: (ref: NativeLegendListLike | null) => void;
  setNativeListData: (data: readonly unknown[]) => void;
  setNativeDisengageFollow: (fn: (() => void) | null) => void;
  setHistoryLoader: (loader: { hasOlderHistory: boolean; canLoadEarlier: boolean; onLoadEarlier: () => void } | null) => void;
  noteNativeScroll: (offsetY: number, contentHeight: number, viewportHeight: number) => void;
  getNavAvailability: (
    isNearBottomExternal: boolean,
    isTimelineDetached: boolean,
  ) => { visible: boolean; canGoUp: boolean; canGoDown: boolean };
  jumpToPreviousUserMessage: () => void;
  jumpToNextUserMessage: (fallbackScrollToBottom: () => void, isTimelineDetached: boolean) => void;
  dispose: () => void;
}

/** Hermes-safe factory (no ES6 class) controlling PC + Mobile user-message navigation. */
export function createForklyStreamNavController(): ForklyStreamNavController {
  let agentId = "";
  let items: readonly unknown[] = [];
  let viewportRef: { current: StreamViewportLike | null } = { current: null };
  let revealLoadedMessage: ((id: string) => boolean) | null = null;
  let visibleMessageIds: { has?: (id: string) => boolean } | null = null;
  let webScrollEl: unknown = null;
  let nativeListRef: NativeLegendListLike | null = null;
  let nativeListData: readonly unknown[] = [];
  let nativeDisengageFollow: (() => void) | null = null;
  let historyLoader: { hasOlderHistory: boolean; canLoadEarlier: boolean; onLoadEarlier: () => void } | null = null;
  let pendingPrevLoad: {
    beforeFirstUserId: string | null;
    pagesRequested: number;
    lastRequestAt: number;
  } | null = null;
  let pendingLoadRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let activeScrollAbort: AbortController | null = null;
  let pendingSettleTimers: Array<ReturnType<typeof setTimeout>> = [];

  let scroll: ScrollSnapshot = INITIAL_SCROLL;
  const listeners = new Set<() => void>();
  let stopWebObserver: (() => void) | null = null;
  let lastJumpUserId: string | null = null;
  let lastJumpAtMs = 0;
  let lastJumpScrollTop: number | null = null;
  let pendingRafCancel: (() => void) | null = null;

  const clearPendingLoad = () => {
    pendingPrevLoad = null;
    if (pendingLoadRetryTimer !== null) {
      clearTimeout(pendingLoadRetryTimer);
      pendingLoadRetryTimer = null;
    }
  };

  const cancelActiveScroll = () => {
    pendingRafCancel?.();
    pendingRafCancel = null;
    if (activeScrollAbort) {
      try {
        activeScrollAbort.abort();
      } catch {
        // Ignore abort error.
      }
      activeScrollAbort = null;
    }
    for (const t of pendingSettleTimers) clearTimeout(t);
    pendingSettleTimers = [];
  };

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const applyScrollMetrics = (
    scrollTop: number,
    contentHeight: number,
    viewportHeight: number,
    canScroll: boolean,
    isNearBottom: boolean,
  ) => {
    if (
      lastJumpUserId !== null &&
      lastJumpScrollTop !== null &&
      Date.now() - lastJumpAtMs > 650 &&
      Math.abs(scrollTop - lastJumpScrollTop) > 36
    ) {
      lastJumpUserId = null;
      lastJumpScrollTop = null;
    }

    const prev = scroll;
    const changed =
      Math.abs(prev.scrollTop - scrollTop) > 8 ||
      Math.abs(prev.contentHeight - contentHeight) > 12 ||
      Math.abs(prev.viewportHeight - viewportHeight) > 4 ||
      prev.canScroll !== canScroll ||
      prev.isNearBottom !== isNearBottom;
    if (!changed) return;

    scroll = {
      scrollTop,
      contentHeight,
      viewportHeight,
      canScroll,
      isNearBottom,
      rev: prev.rev + 1,
    };
    emit();
  };

  const getUserMessages = (): UserMessageAnchor[] => {
    if (Platform.OS !== "web" && nativeListData.length > 0) {
      return extractUserMessages(nativeListData);
    }
    return extractUserMessages(items);
  };

  const resolveCurrentWebPosition = (
    users: readonly UserMessageAnchor[],
  ): { prevIdx: number | null; nextIdx: number | null } => {
    if (users.length === 0) return { prevIdx: null, nextIdx: null };

    const mounted = readWebMountedRows(webScrollEl);
    const mountedById = new Map(mounted.map((r) => [r.messageId, r]));

    const lastIdx = lastJumpUserId ? users.findIndex((u) => u.id === lastJumpUserId) : -1;
    const freshClickChain =
      lastIdx >= 0 &&
      (Date.now() - lastJumpAtMs <= 1200 ||
        (lastJumpScrollTop !== null && Math.abs(scroll.scrollTop - lastJumpScrollTop) <= 36));
    if (freshClickChain && lastIdx >= 0) {
      return {
        prevIdx: lastIdx > 0 ? lastIdx - 1 : null,
        nextIdx: lastIdx + 1 < users.length ? lastIdx + 1 : null,
      };
    }

    const itemIndexById = new Map<string, number>();
    for (let i = 0; i < items.length; i += 1) {
      const id = getStreamItemMessageId(items[i] as StreamItemLike);
      if (id) itemIndexById.set(id, i);
    }

    let firstMountedItemIdx = Number.POSITIVE_INFINITY;
    let lastMountedItemIdx = -1;
    for (const row of mounted) {
      const idx = itemIndexById.get(row.messageId);
      if (idx !== undefined) {
        if (idx < firstMountedItemIdx) firstMountedItemIdx = idx;
        if (idx > lastMountedItemIdx) lastMountedItemIdx = idx;
      }
    }

    let prevIdx: number | null = null;
    let nextIdx: number | null = null;
    const viewportMid = (scroll.viewportHeight > 0 ? scroll.viewportHeight : 600) * 0.5;

    for (let i = 0; i < users.length; i += 1) {
      const u = users[i]!;
      const domRow = mountedById.get(u.id);
      if (domRow) {
        const rowAnchor =
          domRow.height > viewportMid * 1.2
            ? domRow.relTop + viewportMid * 0.5
            : domRow.relTop + domRow.height * 0.5;
        if (rowAnchor < viewportMid - 32) {
          prevIdx = i;
        } else if (rowAnchor > viewportMid + 32 && nextIdx === null) {
          nextIdx = i;
        }
      } else if (Number.isFinite(firstMountedItemIdx)) {
        if (u.itemIndex < firstMountedItemIdx) {
          prevIdx = i;
        } else if (u.itemIndex > lastMountedItemIdx && nextIdx === null) {
          nextIdx = i;
        }
      }
    }

    return { prevIdx, nextIdx };
  };

  const resolveCurrentNativePosition = (
    users: readonly UserMessageAnchor[],
  ): { prevIdx: number | null; nextIdx: number | null } => {
    if (users.length === 0) return { prevIdx: null, nextIdx: null };

    const lastIdx = lastJumpUserId ? users.findIndex((u) => u.id === lastJumpUserId) : -1;
    if (lastIdx >= 0) {
      return {
        prevIdx: lastIdx > 0 ? lastIdx - 1 : null,
        nextIdx: lastIdx + 1 < users.length ? lastIdx + 1 : null,
      };
    }

    const state = nativeListRef?.getState?.();
    const scrollTop = typeof state?.scroll === "number" ? state.scroll : scroll.scrollTop;
    const contentLen =
      typeof state?.contentLength === "number" && state.contentLength > 0
        ? state.contentLength
        : scroll.contentHeight;
    const viewportLen =
      typeof state?.scrollLength === "number" && state.scrollLength > 0
        ? state.scrollLength
        : scroll.viewportHeight;
    const maxScroll = Math.max(1, contentLen - viewportLen);
    const totalRows = Math.max(1, nativeListData.length);

    if (scroll.isNearBottom || contentLen - (scrollTop + viewportLen) <= 44) {
      return { prevIdx: users.length - 1, nextIdx: null };
    }

    const approxRow = (scrollTop / maxScroll) * (totalRows - 1);
    let prevIdx: number | null = null;
    let nextIdx: number | null = null;
    for (let i = 0; i < users.length; i += 1) {
      const rowIdx = users[i]!.itemIndex;
      if (rowIdx < approxRow - 0.5) {
        prevIdx = i;
      } else if (rowIdx > approxRow + 0.5 && nextIdx === null) {
        nextIdx = i;
      }
    }
    if (prevIdx === null && scrollTop > 40) {
      prevIdx = 0;
    }
    return { prevIdx, nextIdx };
  };

  const scrollToUserAnchor = (users: readonly UserMessageAnchor[], targetIdx: number) => {
    const target = users[targetIdx];
    if (!target) return;

    clearPendingLoad();
    lastJumpUserId = target.id;
    lastJumpAtMs = Date.now();
    cancelActiveScroll();

    if (Platform.OS === "web") {
      try {
        revealLoadedMessage?.(target.id);
      } catch {
        // Ignore reveal error.
      }
      // Keep the AbortController alive while Paseo's virtualizer scrolls to mount off-screen rows;
      // abort it the exact frame the row mounts so Paseo's top-inset settle loop never overrides centering.
      const vp = viewportRef.current;
      let ac: AbortController | null = null;
      if (typeof vp?.scrollToMessage === "function") {
        try {
          if (typeof AbortController === "function") {
            ac = new AbortController();
            activeScrollAbort = ac;
            vp.scrollToMessage(target.id, {
              signal: ac.signal,
              targetTop: () => null,
            });
          } else {
            vp.scrollToMessage(target.id);
          }
        } catch {
          // Fall through to DOM alignment.
        }
      }
      const syncCenter = (): boolean => {
        const ok = alignWebElementMessageCenter(webScrollEl, target.id);
        if (ok) {
          if (ac && !ac.signal.aborted) {
            ac.abort();
            if (activeScrollAbort === ac) activeScrollAbort = null;
          }
          const m = readWebScrollMetrics(webScrollEl);
          if (m) {
            lastJumpScrollTop = m.scrollTop;
            applyScrollMetrics(m.scrollTop, m.scrollHeight, m.clientHeight, m.canScroll, m.isNearBottom);
          }
        }
        return ok;
      };
      if (syncCenter()) {
        pendingSettleTimers.push(setTimeout(() => { syncCenter(); }, 140));
        emit();
        return;
      }
      let attempts = 0;
      const tryCenterFrame = () => {
        attempts += 1;
        const centered = syncCenter();
        if (centered) {
          // One settling pass after dynamic markdown/images finish layout.
          pendingSettleTimers.push(setTimeout(() => { syncCenter(); }, 140));
          return;
        }
        if (attempts < 45) {
          pendingRafCancel = scheduleWebRaf(tryCenterFrame);
        } else if (ac && !ac.signal.aborted) {
          ac.abort();
          if (activeScrollAbort === ac) activeScrollAbort = null;
        }
      };
      pendingRafCancel = scheduleWebRaf(tryCenterFrame);
      emit();
      return;
    }

    // Native (iOS / Android): disengage Paseo's followOutput/stick-to-bottom first,
    // then scroll LegendList to the target row and re-settle once virtualized heights measure.
    try {
      nativeDisengageFollow?.();
    } catch {
      // Ignore disengage error.
    }
    try {
      viewportRef.current?.holdRow?.(target.id, () => {}, 0);
    } catch {
      // Ignore holdRow error.
    }
    try {
      revealLoadedMessage?.(target.id);
    } catch {
      // Ignore reveal error.
    }
    const list = nativeListRef;
    const resolveLiveRowIndex = (): number => {
      for (let i = 0; i < nativeListData.length; i += 1) {
        if (getStreamItemMessageId(nativeListData[i] as StreamItemLike) === target.id) {
          return i;
        }
      }
      return Math.max(0, Math.min(Math.max(0, nativeListData.length - 1), target.itemIndex));
    };
    const scrollNativeOnce = (animated: boolean) => {
      if (!list) return;
      const liveIdx = resolveLiveRowIndex();
      try {
        list.cancelScroll?.();
      } catch {
        // Ignore cancel error.
      }
      try {
        list.scrollToIndex?.({ index: liveIdx, animated, viewPosition: 0.5 });
      } catch {
        const total = Math.max(1, nativeListData.length);
        const approxOffset = Math.max(
          0,
          (liveIdx / total) * Math.max(0, scroll.contentHeight - scroll.viewportHeight),
        );
        list.scrollToOffset?.({ offset: approxOffset, animated });
      }
    };
    scrollNativeOnce(false);
    if (list) {
      pendingSettleTimers.push(setTimeout(() => { scrollNativeOnce(false); }, 140));
      pendingSettleTimers.push(
        setTimeout(() => {
          scrollNativeOnce(false);
          const st = list.getState?.();
          if (typeof st?.scroll === "number") {
            lastJumpScrollTop = st.scroll;
          }
        }, 340),
      );
    }
    emit();
  };

  /**
   * Advances a pending back-in-time history load until a user message strictly older than
   * `beforeFirstUserId` arrives in `items` / `nativeListData` (handles multi-page tool-only spans).
   */
  const advancePendingPrevLoad = () => {
    const pending = pendingPrevLoad;
    if (!pending) return;

    const loadedUsers = getUserMessages();
    if (pending.beforeFirstUserId === null) {
      if (loadedUsers.length > 0) {
        scrollToUserAnchor(loadedUsers, loadedUsers.length - 1);
        return;
      }
    } else {
      const anchorIdx = loadedUsers.findIndex((u) => u.id === pending.beforeFirstUserId);
      if (anchorIdx > 0) {
        scrollToUserAnchor(loadedUsers, anchorIdx - 1);
        return;
      }
      // If the older page replaced or prepended completely different user IDs, jump to the latest newly prepended one.
      if (anchorIdx === -1 && loadedUsers.length > 0 && pending.pagesRequested > 0) {
        scrollToUserAnchor(loadedUsers, 0);
        return;
      }
    }

    // No older user message loaded yet: either request another page or stop if we reached the very beginning.
    if (!historyLoader || !historyLoader.hasOlderHistory || pending.pagesRequested >= 40) {
      clearPendingLoad();
      if (Platform.OS === "web" && webScrollEl && typeof (webScrollEl as { scrollTop?: number }).scrollTop === "number") {
        (webScrollEl as { scrollTop: number }).scrollTop = 0;
      } else {
        nativeListRef?.scrollToOffset?.({ offset: 0, animated: false });
      }
      emit();
      return;
    }

    if (historyLoader.canLoadEarlier) {
      const now = Date.now();
      if (now - pending.lastRequestAt < 180) {
        if (pendingLoadRetryTimer === null) {
          pendingLoadRetryTimer = setTimeout(() => {
            pendingLoadRetryTimer = null;
            advancePendingPrevLoad();
          }, 200);
        }
        return;
      }
      pending.pagesRequested += 1;
      pending.lastRequestAt = now;
      try {
        historyLoader.onLoadEarlier();
      } catch {
        clearPendingLoad();
        emit();
      }
    }
  };

  const scrollReliablyToBottom = (fallback: () => void, isTimelineDetached: boolean) => {
    clearPendingLoad();
    lastJumpUserId = null;
    lastJumpScrollTop = null;
    lastJumpAtMs = Date.now();
    cancelActiveScroll();

    if (isTimelineDetached) {
      try {
        fallback();
      } catch {
        // Continue with direct scroll below.
      }
    }

    if (Platform.OS === "web") {
      try {
        viewportRef.current?.scrollToBottom?.("jump-to-bottom");
      } catch {
        // Ignore and force DOM scroll directly.
      }
      forceWebScrollContainerToBottom(webScrollEl);
      pendingRafCancel = scheduleWebRaf(() => {
        const m = readWebScrollMetrics(webScrollEl);
        if (m) {
          applyScrollMetrics(m.scrollTop, m.scrollHeight, m.clientHeight, m.canScroll, m.isNearBottom);
        }
      });
      emit();
      return;
    }

    const list = nativeListRef;
    const scrollBottomNative = () => {
      if (!list) return;
      try {
        list.cancelScroll?.();
      } catch {
        // Ignore.
      }
      if (nativeListData.length > 0) {
        try {
          list.scrollToIndex?.({
            index: nativeListData.length - 1,
            animated: false,
            viewPosition: 1,
          });
        } catch {
          // Ignore.
        }
      }
      try {
        list.scrollToEnd?.({ animated: false });
      } catch {
        // Fall through to native scroll ref.
      }
      try {
        list.getNativeScrollRef?.()?.scrollToEnd?.({ animated: false });
      } catch {
        // Ignore.
      }
    };
    scrollBottomNative();
    if (list) {
      setTimeout(scrollBottomNative, 150);
    }
    try {
      viewportRef.current?.scrollToBottom?.("jump-to-bottom");
    } catch {
      // Ignore.
    }
    if (!isTimelineDetached) {
      try {
        fallback();
      } catch {
        // Ignore.
      }
    }
    emit();
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getScrollSnapshot() {
      return scroll;
    },
    updateFromChatFind(input) {
      const agentChanged = agentId !== input.agentId;
      agentId = input.agentId;
      items = input.items;
      viewportRef = input.viewportRef;
      revealLoadedMessage = input.revealLoadedMessage ?? null;
      visibleMessageIds = input.visibleMessageIds ?? null;
      if (agentChanged) {
        lastJumpUserId = null;
        lastJumpAtMs = 0;
        lastJumpScrollTop = null;
        clearPendingLoad();
        cancelActiveScroll();
      }
      if (pendingPrevLoad) {
        setTimeout(() => advancePendingPrevLoad(), 0);
      }
      if (Platform.OS === "web" && webScrollEl) {
        const m = readWebScrollMetrics(webScrollEl);
        if (m) applyScrollMetrics(m.scrollTop, m.scrollHeight, m.clientHeight, m.canScroll, m.isNearBottom);
      } else if (agentChanged) {
        emit();
      }
    },
    setHistoryLoader(loader) {
      const prevHas = Boolean(historyLoader?.hasOlderHistory);
      const prevCan = Boolean(historyLoader?.canLoadEarlier);
      const nextHas = Boolean(loader?.hasOlderHistory);
      const nextCan = Boolean(loader?.canLoadEarlier);
      historyLoader = loader;
      if (pendingPrevLoad && (!nextHas || (nextCan && !prevCan))) {
        setTimeout(() => advancePendingPrevLoad(), 0);
      }
      if (prevHas !== nextHas) emit();
    },
    setWebScrollEl(el) {
      if (webScrollEl === el) return;
      stopWebObserver?.();
      stopWebObserver = null;
      webScrollEl = el;
      if (el && Platform.OS === "web") {
        stopWebObserver = observeWebScrollContainer(el, (m) => {
          applyScrollMetrics(m.scrollTop, m.scrollHeight, m.clientHeight, m.canScroll, m.isNearBottom);
        });
      }
    },
    setNativeListRef(ref) {
      nativeListRef = ref;
    },
    setNativeListData(data) {
      if (nativeListData !== data) {
        nativeListData = data;
        if (pendingPrevLoad) {
          setTimeout(() => advancePendingPrevLoad(), 0);
        }
        emit();
      }
    },
    setNativeDisengageFollow(fn) {
      nativeDisengageFollow = fn;
    },
    noteNativeScroll(offsetY, contentHeight, viewportHeight) {
      const canScroll = contentHeight > viewportHeight + 24;
      const distanceFromBottom = Math.max(0, contentHeight - (offsetY + viewportHeight));
      applyScrollMetrics(offsetY, contentHeight, viewportHeight, canScroll, distanceFromBottom <= 40);
    },
    getNavAvailability(isNearBottomExternal, isTimelineDetached) {
      const users = getUserMessages();
      const hasOlder = Boolean(historyLoader?.hasOlderHistory);
      const isNearBottom = scroll.canScroll
        ? scroll.isNearBottom && !isTimelineDetached
        : isNearBottomExternal && !isTimelineDetached;

      const unmeasuredNativeWithUsers =
        Platform.OS !== "web" && scroll.contentHeight === 0 && users.length > 0;
      if (!scroll.canScroll && isNearBottom && !isTimelineDetached && !hasOlder && !unmeasuredNativeWithUsers) {
        return { visible: false, canGoUp: false, canGoDown: false };
      }

      const pos =
        Platform.OS === "web"
          ? resolveCurrentWebPosition(users)
          : resolveCurrentNativePosition(users);

      const canGoUp = pos.prevIdx !== null || scroll.scrollTop > 32 || hasOlder;
      const canGoDown = pos.nextIdx !== null || !isNearBottom || isTimelineDetached;
      const visible = canGoUp || canGoDown;
      return { visible, canGoUp, canGoDown };
    },
    jumpToPreviousUserMessage() {
      const users = getUserMessages();
      if (users.length === 0) {
        if (historyLoader?.hasOlderHistory) {
          pendingPrevLoad = { beforeFirstUserId: null, pagesRequested: 0, lastRequestAt: 0 };
          advancePendingPrevLoad();
          return;
        }
        if (Platform.OS === "web" && webScrollEl && typeof (webScrollEl as { scrollTop?: number }).scrollTop === "number") {
          (webScrollEl as { scrollTop: number }).scrollTop = 0;
        } else {
          nativeListRef?.scrollToOffset?.({ offset: 0, animated: true });
        }
        return;
      }
      const { prevIdx } =
        Platform.OS === "web"
          ? resolveCurrentWebPosition(users)
          : resolveCurrentNativePosition(users);
      if (prevIdx !== null) {
        scrollToUserAnchor(users, prevIdx);
      } else if (historyLoader?.hasOlderHistory) {
        if (!pendingPrevLoad) {
          pendingPrevLoad = {
            beforeFirstUserId: users[0]?.id ?? null,
            pagesRequested: 0,
            lastRequestAt: 0,
          };
        }
        advancePendingPrevLoad();
      } else if (scroll.scrollTop > 24) {
        scrollToUserAnchor(users, 0);
      }
    },
    jumpToNextUserMessage(fallbackScrollToBottom, isTimelineDetached) {
      clearPendingLoad();
      const users = getUserMessages();
      if (users.length === 0) {
        scrollReliablyToBottom(fallbackScrollToBottom, isTimelineDetached);
        return;
      }
      const { nextIdx } =
        Platform.OS === "web"
          ? resolveCurrentWebPosition(users)
          : resolveCurrentNativePosition(users);
      if (nextIdx !== null) {
        scrollToUserAnchor(users, nextIdx);
        return;
      }
      scrollReliablyToBottom(fallbackScrollToBottom, isTimelineDetached);
    },
    dispose() {
      stopWebObserver?.();
      stopWebObserver = null;
      clearPendingLoad();
      cancelActiveScroll();
      listeners.clear();
    },
  };
}

export const ForklyStreamNavCtx = createContext<ForklyStreamNavController | null>(null);

export function ForklyStreamNavProvider(props: {
  agentId: string;
  items: readonly unknown[];
  viewportRef: { current: StreamViewportLike | null };
  revealLoadedMessage?: (id: string) => boolean;
  visibleMessageIds?: { has?: (id: string) => boolean } | null;
  children: ReactNode;
}) {
  const controllerRef = useRef<ForklyStreamNavController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createForklyStreamNavController();
  }
  const controller = controllerRef.current;

  controller.updateFromChatFind({
    agentId: props.agentId,
    items: props.items,
    viewportRef: props.viewportRef,
    revealLoadedMessage: props.revealLoadedMessage,
    visibleMessageIds: props.visibleMessageIds,
  });

  useEffect(() => () => controller.dispose(), [controller]);

  return (
    <ForklyStreamNavCtx.Provider value={controller}>
      {props.children}
    </ForklyStreamNavCtx.Provider>
  );
}

function readNearBottomSnapshot(store: NearBottomStoreLike | null | undefined): boolean {
  if (!store) return true;
  try {
    if (typeof store.get === "function") return Boolean(store.get());
    if (typeof store.getSnapshot === "function") return Boolean(store.getSnapshot());
  } catch {
    // Ignore store read error.
  }
  return true;
}

export function ForklyUserMessageNav(props: {
  nearBottom: NearBottomStoreLike;
  isTimelineDetached: boolean;
  bottomOffset: number;
  fallbackScrollToBottom: () => void;
}) {
  const { nearBottom, isTimelineDetached, bottomOffset, fallbackScrollToBottom } = props;
  const controller = useContext(ForklyStreamNavCtx);
  const theme = useLivePluginTheme();
  const [hoveredBtn, setHoveredBtn] = useState<"up" | "down" | null>(null);

  const isNearBottomStore = useSyncExternalStore(
    useCallback((listener) => nearBottom?.subscribe?.(listener) ?? (() => {}), [nearBottom]),
    () => readNearBottomSnapshot(nearBottom),
    () => true,
  );

  useSyncExternalStore(
    useCallback((listener) => controller?.subscribe(listener) ?? (() => {}), [controller]),
    () => controller?.getScrollSnapshot() ?? INITIAL_SCROLL,
    () => INITIAL_SCROLL,
  );

  const availability = controller
    ? controller.getNavAvailability(isNearBottomStore, isTimelineDetached)
    : { visible: !isNearBottomStore || isTimelineDetached, canGoUp: false, canGoDown: true };

  const isTouch = Platform.OS !== "web";
  const btnSize = isTouch ? 42 : 38;
  const iconSize = isTouch ? 20 : 18;
  const colors = theme.colors;

  const containerStyle = useMemo(
    () => [styles.container, { bottom: bottomOffset }],
    [bottomOffset],
  );

  if (!availability.visible) return null;

  const handleUp = () => {
    if (!availability.canGoUp) return;
    controller?.jumpToPreviousUserMessage();
  };

  const handleDown = () => {
    if (!availability.canGoDown) return;
    if (controller) {
      controller.jumpToNextUserMessage(fallbackScrollToBottom, isTimelineDetached);
    } else {
      fallbackScrollToBottom();
    }
  };

  return (
    <View
      style={containerStyle}
      {...(Platform.OS === "web" ? ({ dataSet: { chatRailLane: "true" } } as object) : {})}
      pointerEvents="box-none"
    >
      <View style={styles.pillRow} testID="forkly-user-message-nav" pointerEvents="box-none">
        <Pressable
          onPress={handleUp}
          onHoverIn={() => setHoveredBtn("up")}
          onHoverOut={() => setHoveredBtn((cur) => (cur === "up" ? null : cur))}
          disabled={!availability.canGoUp}
          accessibilityRole="button"
          accessibilityLabel="Previous user message"
          accessibilityState={{ disabled: !availability.canGoUp }}
          testID="forkly-prev-user-message-button"
          {...(Platform.OS === "web" ? ({ title: "Previous user message" } as object) : {})}
          style={({ pressed }) => [
            styles.circleButton,
            {
              width: btnSize,
              height: btnSize,
              borderRadius: btnSize / 2,
              backgroundColor:
                hoveredBtn === "up" && availability.canGoUp ? colors.surface1 : colors.surface2,
              borderColor: colors.border,
              opacity: !availability.canGoUp ? 0.35 : pressed ? 0.72 : 1,
            },
          ]}
        >
          <Icon
            name="ChevronUp"
            size={iconSize}
            color={availability.canGoUp ? colors.foreground : colors.foregroundMuted}
          />
        </Pressable>

        <Pressable
          onPress={handleDown}
          onHoverIn={() => setHoveredBtn("down")}
          onHoverOut={() => setHoveredBtn((cur) => (cur === "down" ? null : cur))}
          disabled={!availability.canGoDown}
          accessibilityRole="button"
          accessibilityLabel="Next user message"
          accessibilityState={{ disabled: !availability.canGoDown }}
          testID="forkly-next-user-message-button"
          {...(Platform.OS === "web" ? ({ title: "Next user message" } as object) : {})}
          style={({ pressed }) => [
            styles.circleButton,
            {
              width: btnSize,
              height: btnSize,
              borderRadius: btnSize / 2,
              backgroundColor:
                hoveredBtn === "down" && availability.canGoDown ? colors.surface1 : colors.surface2,
              borderColor: colors.border,
              opacity: !availability.canGoDown ? 0.35 : pressed ? 0.72 : 1,
            },
          ]}
        >
          <Icon
            name="ChevronDown"
            size={iconSize}
            color={availability.canGoDown ? colors.foreground : colors.foregroundMuted}
          />
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: "absolute",
    left: 0,
    right: 0,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 15,
  },
  pillRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  circleButton: {
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#000000",
    shadowOpacity: 0.2,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
});

// ---------------------------------------------------------------------------
// Standalone, version-isolated jsx-runtime patch for User Message Navigation.
// Kept separate from Forkly's v13 core patch so multi-host setups running
// mixed Forkly versions (e.g. MacBook + POCO F7) never collide on core wrappers.
// ---------------------------------------------------------------------------

type NavJsxFn = (type: unknown, props: Record<string, unknown>, key?: unknown) => unknown;

interface MutableNavJsxRuntime {
  jsx: NavJsxFn;
  jsxs: NavJsxFn;
  [key: symbol]: unknown;
}

const NAV_PATCH_KEY = Symbol.for("forkly.chatNavPatch.v3");
const PREV_NAV_PATCH_KEYS = [Symbol.for("forkly.chatNavPatch.v2")] as const;

type NavPatchHandler = (
  orig: NavJsxFn,
  origJsx: NavJsxFn,
  type: unknown,
  props: Record<string, unknown>,
  key?: unknown,
) => unknown;

interface NavPatchState {
  active: boolean;
  nextId: number;
  handlers: Array<{ id: number; fn: NavPatchHandler }>;
}

function resolveMutableNavJsxRuntime(): MutableNavJsxRuntime | null {
  const candidates: MutableNavJsxRuntime[] = [];
  let cur: unknown = jsxRuntimeNs;
  for (let depth = 0; depth < 5 && cur && typeof cur === "object"; depth += 1) {
    const obj = cur as MutableNavJsxRuntime & { default?: unknown };
    if (typeof obj.jsx === "function" && typeof obj.jsxs === "function") {
      candidates.push(obj);
    }
    if (obj.default && obj.default !== cur) {
      cur = obj.default;
    } else {
      break;
    }
  }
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

function ForklyChatNavScrollCapture(props: {
  readonly __forklyNavOrigType: unknown;
  readonly __forklyNavOrigProps: Record<string, unknown>;
  readonly __forklyNavOrigFn: NavJsxFn;
  readonly __forklyNavIsWebDiv: boolean;
}) {
  const {
    __forklyNavOrigType: origType,
    __forklyNavOrigProps: origProps,
    __forklyNavOrigFn: origFn,
    __forklyNavIsWebDiv: isWebDiv,
  } = props;
  const controller = useContext(ForklyStreamNavCtx);
  const origRefLatest = useRef<unknown>(origProps.ref);
  origRefLatest.current = origProps.ref;
  const origOnScrollLatest = useRef<((event: unknown) => void) | undefined>(
    typeof origProps.onScroll === "function"
      ? (origProps.onScroll as (event: unknown) => void)
      : undefined,
  );
  origOnScrollLatest.current =
    typeof origProps.onScroll === "function"
      ? (origProps.onScroll as (event: unknown) => void)
      : undefined;
  const controllerLatest = useRef(controller);
  controllerLatest.current = controller;

  const origOnScrollBeginDragLatest = useRef<((event: unknown) => void) | undefined>(
    typeof origProps.onScrollBeginDrag === "function"
      ? (origProps.onScrollBeginDrag as (event: unknown) => void)
      : undefined,
  );
  origOnScrollBeginDragLatest.current =
    typeof origProps.onScrollBeginDrag === "function"
      ? (origProps.onScrollBeginDrag as (event: unknown) => void)
      : undefined;

  if (!isWebDiv && controller && Array.isArray(origProps.data)) {
    controller.setNativeListData(origProps.data);
  }
  useEffect(() => {
    if (isWebDiv || !controller) return;
    controller.setNativeDisengageFollow(() => {
      origOnScrollBeginDragLatest.current?.({ nativeEvent: { contentOffset: { y: 0 } } });
    });
    return () => {
      controller.setNativeDisengageFollow(null);
    };
  }, [isWebDiv, controller]);

  const mergedRef = useCallback(
    (node: unknown) => {
      const refVal = origRefLatest.current;
      if (typeof refVal === "function") {
        (refVal as (v: unknown) => void)(node);
      } else if (refVal && typeof refVal === "object" && "current" in refVal) {
        (refVal as { current: unknown }).current = node;
      }
      const ctrl = controllerLatest.current;
      if (!ctrl) return;
      if (isWebDiv) {
        ctrl.setWebScrollEl(node);
      } else {
        ctrl.setNativeListRef((node as NativeLegendListLike | null) ?? null);
      }
    },
    [isWebDiv],
  );

  const wrappedOnScroll = useCallback(
    (event: unknown) => {
      origOnScrollLatest.current?.(event);
      if (isWebDiv) return;
      const ctrl = controllerLatest.current;
      if (!ctrl) return;
      const ne = (
        event as {
          nativeEvent?: {
            contentOffset?: { y?: number };
            contentSize?: { height?: number };
            layoutMeasurement?: { height?: number };
          };
        } | null
      )?.nativeEvent;
      if (ne) {
        ctrl.noteNativeScroll(
          ne.contentOffset?.y ?? 0,
          ne.contentSize?.height ?? 0,
          ne.layoutMeasurement?.height ?? 0,
        );
      }
    },
    [isWebDiv],
  );

  const shouldWrapOnScroll =
    !isWebDiv &&
    (typeof origProps.onScroll === "function" ||
      Array.isArray(origProps.data) ||
      "scrollEventThrottle" in origProps);
  const nextProps: Record<string, unknown> = {
    ...origProps,
    ref: mergedRef,
    ...(shouldWrapOnScroll ? { onScroll: wrappedOnScroll } : {}),
  };
  return origFn(origType, nextProps) as ReactNode;
}

function ForklyHistorySlotCapture(props: {
  readonly __forklyHasOlder: boolean;
  readonly __forklyCanLoad: boolean;
  readonly __forklyOnLoad: () => void;
  readonly children: ReactNode;
}) {
  const controller = useContext(ForklyStreamNavCtx);
  useEffect(() => {
    controller?.setHistoryLoader({
      hasOlderHistory: props.__forklyHasOlder,
      canLoadEarlier: props.__forklyCanLoad,
      onLoadEarlier: props.__forklyOnLoad,
    });
    return () => {
      controller?.setHistoryLoader(null);
    };
  }, [controller, props.__forklyHasOlder, props.__forklyCanLoad, props.__forklyOnLoad]);
  return props.children;
}

export function installForklyChatNav(): () => void {
  const rt = resolveMutableNavJsxRuntime();
  if (!rt) return () => {};

  const handler: NavPatchHandler = (orig, origJsx, type, props, key) => {
    const resolvedKey = key !== undefined ? key : props.key;

    // 1. Wrap ChatFind to capture timeline items + viewportRef for User Message Nav.
    if (
      typeof type === "function" &&
      type !== ForklyStreamNavProvider &&
      type !== ForklyChatNavScrollCapture &&
      type !== ForklyUserMessageNav &&
      typeof props.agentId === "string" &&
      typeof props.serverId === "string" &&
      Array.isArray(props.items) &&
      props.viewportRef &&
      typeof props.viewportRef === "object" &&
      "current" in (props.viewportRef as object) &&
      typeof props.revealLoadedMessage === "function" &&
      "visibleMessageIds" in props
    ) {
      const inner = orig(type, props, key);
      return origJsx(
        ForklyStreamNavProvider,
        {
          agentId: props.agentId,
          items: props.items,
          viewportRef: props.viewportRef as { current: StreamViewportLike | null },
          revealLoadedMessage: props.revealLoadedMessage as (id: string) => boolean,
          visibleMessageIds:
            (props.visibleMessageIds as { has?: (id: string) => boolean } | null) ?? null,
          children: inner,
        },
        resolvedKey,
      );
    }

    // 2. Capture Paseo's chat scroll container (web div + native scroll/LegendList) cleanly.
    const isWebDiv =
      Platform.OS === "web" && type === "div" && props["data-testid"] === "agent-chat-scroll";
    const isNativeList =
      Platform.OS !== "web" &&
      type !== ForklyChatNavScrollCapture &&
      props.testID === "agent-chat-scroll";
    if (isWebDiv || isNativeList) {
      return origJsx(
        ForklyChatNavScrollCapture,
        {
          __forklyNavOrigType: type,
          __forklyNavOrigProps: props,
          __forklyNavOrigFn: orig,
          __forklyNavIsWebDiv: isWebDiv,
        },
        resolvedKey,
      );
    }

    // 2b. Observe HistoryStartSlot so jumping Up past loaded page loads earlier history seamlessly.
    if (
      type !== ForklyHistorySlotCapture &&
      typeof props.onLoadEarlier === "function" &&
      typeof props.hasOlderHistory === "boolean" &&
      typeof props.canLoadEarlier === "boolean" &&
      "paginationState" in props
    ) {
      const inner = orig(type, props, key);
      return origJsx(
        ForklyHistorySlotCapture,
        {
          __forklyHasOlder: props.hasOlderHistory,
          __forklyCanLoad: props.canLoadEarlier,
          __forklyOnLoad: props.onLoadEarlier as () => void,
          children: inner,
        },
        resolvedKey,
      );
    }

    // 3. Replace Paseo's floating Scroll-to-Bottom arrow with centered [Up] [Down] user-message nav.
    if (
      type !== ForklyUserMessageNav &&
      typeof type === "function" &&
      props.nearBottom &&
      typeof props.nearBottom === "object" &&
      typeof (props.nearBottom as { subscribe?: unknown }).subscribe === "function" &&
      typeof props.isTimelineDetached === "boolean" &&
      typeof props.bottomOffset === "number" &&
      typeof props.onPress === "function" &&
      Object.keys(props).every(
        (k) =>
          k === "nearBottom" ||
          k === "isTimelineDetached" ||
          k === "bottomOffset" ||
          k === "onPress" ||
          k === "key",
      )
    ) {
      return origJsx(
        ForklyUserMessageNav,
        {
          nearBottom: props.nearBottom as NearBottomStoreLike,
          isTimelineDetached: props.isTimelineDetached,
          bottomOffset: props.bottomOffset,
          fallbackScrollToBottom: props.onPress as () => void,
        },
        resolvedKey,
      );
    }

    return orig(type, props, key);
  };

  const existing = rt[NAV_PATCH_KEY] as NavPatchState | undefined;
  if (existing && Array.isArray(existing.handlers)) {
    const id = existing.nextId++;
    existing.handlers.push({ id, fn: handler });
    existing.active = true;
    return () => {
      existing.handlers = existing.handlers.filter((h) => h.id !== id);
      existing.active = existing.handlers.length > 0;
    };
  }

  const state: NavPatchState = {
    active: true,
    nextId: 2,
    handlers: [{ id: 1, fn: handler }],
  };
  // Deactivate older chatNavPatch wrappers without rewinding jsx-runtime so sibling plugins stay intact.
  for (const prevKey of PREV_NAV_PATCH_KEYS) {
    const prev = rt[prevKey] as NavPatchState | undefined;
    if (prev && Array.isArray(prev.handlers)) {
      prev.active = false;
    }
  }
  const origJsx = rt.jsx;
  const origJsxs = rt.jsxs;

  const wrap = (orig: NavJsxFn): NavJsxFn =>
    function forklyChatNavJsx(type: unknown, props: Record<string, unknown>, key?: unknown): unknown {
      if (!state.active || state.handlers.length === 0 || !props || typeof props !== "object") {
        return orig(type, props, key);
      }
      const activeHandler = state.handlers[state.handlers.length - 1]!.fn;
      return activeHandler(orig, origJsx, type, props, key);
    };

  try {
    rt.jsx = wrap(origJsx);
    rt.jsxs = wrap(origJsxs);
    rt[NAV_PATCH_KEY] = state;
  } catch {
    // Ignore non-writable jsx-runtime.
  }

  return () => {
    state.handlers = state.handlers.filter((h) => h.id !== 1);
    state.active = state.handlers.length > 0;
  };
}
