import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowDown,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Copy,
  Ghost,
  LoaderCircle,
  Phone,
  Video,
} from "../../icons/lucide.js";
import { getAvatarStyle } from "../../utils/avatarColor.js";
import { hasPersian } from "../../utils/fontUtils.js";
import { getAvatarInitials } from "../../utils/avatarInitials.js";
import { formatCompactCount, formatDayLabel, parseServerDate } from "../../utils/chatFormat.js";
import Avatar from "../common/Avatar.jsx";
import UserRoleBadge from "../common/UserRoleBadge.jsx";
import VerifiedBadge from "../common/VerifiedBadge.jsx";
import ChannelBadge from "../common/ChannelBadge.jsx";
import { setTicketStatus, fetchReferCandidates, referTicket, escalateTicketToHuman } from "../../api/chatApi.js";
import { hasPermission } from "../../utils/permissions.js";
import Tooltip from "../common/Tooltip.jsx";
import {
  FocusedMediaModal,
  MessageComposer,
  MessageItem,
  MessageTimeline,
  useFocusedMedia,
  useFloatingDayChip,
} from "./index.js";
import ContextMenuSurface from "../context-menu/ContextMenuSurface.jsx";
import { CACHE_STORES } from "../../utils/cacheDb.js";
import {
  MEDIA_POSTER_CACHE_KEY,
  MEDIA_THUMB_CACHE_KEY,
  canUseIdb,
  deleteIdbCache,
  readIdbCache,
} from "../../utils/chatCache.js";
import { isCallSupported } from "../../utils/callCapabilities.js";
import { useI18n } from "../../i18n/index.js";

export default function ChatWindowPanel({
  mobileTab,
  activeChatId,
  activeChat = null,
  closeChat,
  activeHeaderPeer,
  activeFallbackTitle,
  peerStatusLabel,
  typingIndicator = null,
  isGroupChat = false,
  isChannelChat = false,
  isSavedChat = false,
  groupAvatarColor = null,
  groupAvatarUrl = "",
  channelSeenCounts = null,
  chatScrollRef,
  composerInputRef,
  smoothScrollLockRef,
  isAtBottomRef,
  onChatScroll,
  onStartReached,
  messages,
  user,
  formatTime,
  unreadMarkerId,
  loadingMessages,
  loadingOlderMessages,
  hasOlderMessages,
  handleSend,
  userScrolledUp,
  isAtBottom = false,
  unreadInChat,
  onJumpToLatest,
  isConnected,
  isOffline = false,
  sseConnected = true,
  isDark,
  pendingUploadFiles,
  pendingUploadType,
  pendingVoiceMessage,
  onVoiceRecorded,
  onClearPendingVoiceMessage,
  uploadError,
  activeUploadProgress,
  messageMaxChars = null,
  onMessageInput,
  onMessageMediaLoaded,
  onUploadFilesSelected,
  onRemovePendingUpload,
  onClearPendingUploads,
  replyTarget,
  onClearReply,
  editTarget,
  onClearEdit,
  onReplyToMessage,
  onOpenHeaderProfile,
  onOpenMessageSenderProfile,
  onOpenMention,
  onOpenForwardOrigin,
  forwardedChatsById = null,
  forwardedChatStatusById = null,
  forwardedUsersById = null,
  forwardedUserStatusByKey = null,
  onForwardMessage,
  onOpenContextMenu,
  mentionRefreshToken = 0,
  onUserScrollIntent,
  onFloatingDayNavigate,
  canSwipeReply = true,
  fileUploadEnabled = true,
  fileUploadInProgress = false,
  showComposer = true,
  isChannelMuted = false,
  onToggleChannelMute,
  headerClickable = true,
  showStatus = true,
  headerAvatarIcon = null,
  headerAvatarColor = null,
  microphonePermissionStatus = "unknown",
  onRequestMicrophonePermission = null,
  onTicketStatusChanged = null,
  copyToastVisible = false,
  registerMessageRef = null,
  onStartVoiceCall,
  onStartVideoCall,
  callsDisabled = false,
  videoCallsDisabled = false,
  isInCall = false,
  isDmChat = false,
  showFloatingLabel = false,
}) {
  const { t } = useI18n();
  const MEDIA_CACHE_VERSION = 1;
  const MEDIA_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  const VIDEO_POSTER_CACHE_KEY = MEDIA_POSTER_CACHE_KEY;
  const [isDesktop, setIsDesktop] = useState(
    typeof window !== "undefined"
      ? window.matchMedia("(min-width: 768px)").matches
      : false,
  );
  const [isMobileTouchDevice, setIsMobileTouchDevice] = useState(
    typeof window !== "undefined"
      ? window.matchMedia("(max-width: 767px) and (pointer: coarse)").matches
      : false,
  );
  const activePeerColor =
    activeHeaderPeer?.color ||
    headerAvatarColor ||
    groupAvatarColor ||
    "#10b981";
  const activePeerInitials = getAvatarInitials(activeFallbackTitle || "S");
  const isDeletedPeer = Boolean(activeHeaderPeer?.isDeleted || !activeHeaderPeer?.username);
  const callSupported = isCallSupported();
  const isCallDisabled = isDeletedPeer || !callSupported || isInCall;
  const isVoiceCallDisabled = isCallDisabled || callsDisabled;
  const isVideoCallDisabled = isCallDisabled || callsDisabled || videoCallsDisabled;
  const showChannelMuteFooter = Boolean(
    activeChatId &&
      isChannelChat &&
      !showComposer &&
      typeof onToggleChannelMute === "function",
  );
  const canOpenHeaderProfile =
    headerClickable && typeof onOpenHeaderProfile === "function";
  const canOpenHeaderChatMenu = Boolean(
    onOpenContextMenu &&
      activeChat &&
      (isGroupChat || isChannelChat || isSavedChat),
  );
  const canOpenHeaderUserMenu = Boolean(
    onOpenContextMenu &&
      activeHeaderPeer?.username &&
      !isGroupChat &&
      !isChannelChat &&
      !isSavedChat,
  );
  const headerUserContextMenu = {
    disabled: !canOpenHeaderUserMenu,
    isMobile: isMobileTouchDevice,
    onOpen: ({ event, targetEl, isMobile }) =>
      onOpenContextMenu?.({
        kind: "user",
        event,
        targetEl,
        isMobile,
        data: {
          member: activeHeaderPeer,
          sourceChatType: "dm",
          onOpenProfile: () => onOpenHeaderProfile?.(),
        },
      }),
  };
  const headerChatContextMenu = {
    disabled: !canOpenHeaderChatMenu,
    isMobile: isMobileTouchDevice,
    onOpen: ({ event, targetEl, isMobile }) =>
      onOpenContextMenu?.({
        kind: "chat",
        event,
        targetEl,
        isMobile,
        data: { chat: activeChat },
      }),
  };
  const headerPrimaryContextMenu = canOpenHeaderChatMenu
    ? headerChatContextMenu
    : headerUserContextMenu;
  const isTypingActive = Boolean(typingIndicator?.label);

  const readMediaCache = useCallback(
    async (store, key) => {
      if (!canUseIdb()) return null;
      const cached = await readIdbCache(store, key);
      if (!cached || cached.version !== MEDIA_CACHE_VERSION) return null;
      const updatedAt = Number(cached.updatedAt || 0);
      if (!Number.isFinite(updatedAt)) return null;
      if (Date.now() - updatedAt > MEDIA_CACHE_TTL_MS) {
        await deleteIdbCache(store, key);
        return null;
      }
      return cached;
    },
    [MEDIA_CACHE_TTL_MS, MEDIA_CACHE_VERSION],
  );

  const [loadedMediaThumbs, setLoadedMediaThumbs] = useState(
    () => new Set(),
  );
  const [composerFocused, setComposerFocused] = useState(false);
  const touchStartXRef = useRef(0);
  const touchStartYRef = useRef(0);
  const touchDxRef = useRef(0);
  const touchDyRef = useRef(0);
  const trackingSwipeRef = useRef(false);
  const uploadMenuRef = useRef(null);
  const mediaInputRef = useRef(null);
  const documentInputRef = useRef(null);
  const [showUploadMenu, setShowUploadMenu] = useState(false);
  const [composerHeight, setComposerHeight] = useState(80);
  const [mediaAspectByKey, setMediaAspectByKey] = useState(() => ({}));
  const [videoPosterByUrl, setVideoPosterByUrl] = useState(() => ({}));
  const uploadBusy = !fileUploadEnabled || fileUploadInProgress;
  const timelineBottomSpacerPx = 4;
  const jumpButtonBaseBottomPx = showComposer
    ? Math.max(80, composerHeight + 8)
    : showChannelMuteFooter
      ? 94
      : 24;
  const sectionRef = useRef(null);
  useEffect(() => {
    if (typeof document === "undefined") return undefined;
    const syncComposerFocus = () => {
      const activeEl = document.activeElement;
      setComposerFocused(activeEl === composerInputRef?.current);
    };
    syncComposerFocus();
    document.addEventListener("focusin", syncComposerFocus);
    document.addEventListener("focusout", syncComposerFocus);
    return () => {
      document.removeEventListener("focusin", syncComposerFocus);
      document.removeEventListener("focusout", syncComposerFocus);
    };
  }, [composerInputRef]);
  const {
    focusedMedia,
    setFocusedMedia,
    focusVisible,
    setFocusVisible,
    focusedVideoRef,
    focusedVideoPlaying,
    focusedVideoMuted,
    focusedVideoTime,
    focusedVideoDuration,
    focusedVideoHint,
    focusedMediaLoaded,
    setFocusedMediaLoaded,
    focusedVideoDecodeIssue,
    focusExpiryWarning,
    openFocusMedia,
    closeFocusMedia,
    toggleFocusedVideoPlay,
    toggleFocusedVideoMute,
    seekFocusedVideo,
    handleFocusedVideoLoadedData,
    handleFocusedVideoLoadedMetadata,
    handleFocusedVideoCanPlay,
    handleFocusedVideoError,
    handleFocusTouchStart,
    handleFocusTouchEnd,
    getFocusAspectRatio,
    getFocusFrameStyle,
    formatSeconds,
  } = useFocusedMedia({ isDesktop, isMobileTouchDevice });
  const {
    floatingDay,
    setFloatingDay,
    floatingChipRef,
    floatingDayLockByClickRef,
    _floatingDayLockUntilRef,
    isTimelineScrollable,
    setIsTimelineScrollable,
    resetFloatingLocks,
    updateFloatingDayFromScroll,
    handleFloatingChipClick,
  } = useFloatingDayChip();
  const showJumpToLatestButton = Boolean(
    activeChatId &&
      userScrolledUp &&
      isTimelineScrollable &&
      !isAtBottom,
  );
  const getMessageDayLabel = useCallback((msg) => {
    const rawDate = msg?.created_at || msg?._createdAt;
    if (rawDate) {
      const date = parseServerDate(rawDate);
      if (!Number.isNaN(date.getTime())) {
        return formatDayLabel(rawDate);
      }
    }
    if (msg?._dayLabel) return msg._dayLabel;
    if (msg?._dayKey) return msg._dayKey;
    return "";
  }, []);

  const getMessageDayKey = useCallback(
    (msg) => {
      const rawDate = msg?.created_at || msg?._createdAt;
      if (rawDate) {
        const date = parseServerDate(rawDate);
        if (!Number.isNaN(date.getTime())) {
          return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
        }
      }
      return msg?._dayKey || getMessageDayLabel(msg);
    },
    [getMessageDayLabel],
  );

  const groupedMessages = useMemo(() => {
    const groups = [];
    messages.forEach((msg) => {
      const dayKey = getMessageDayKey(msg);
      const dayLabel = getMessageDayLabel(msg);
      const lastGroup = groups[groups.length - 1];
      if (!lastGroup || lastGroup.dayKey !== dayKey) {
        groups.push({
          dayKey,
          dayLabel,
          items: [msg],
        });
      } else {
        lastGroup.items.push(msg);
      }
    });
    return groups;
  }, [messages, getMessageDayKey, getMessageDayLabel]);

  const refreshTimelineScrollable = useCallback(() => {
    const scroller = chatScrollRef?.current;
    if (!scroller || !activeChatId) {
      setIsTimelineScrollable(false);
      return;
    }
    const canScroll = scroller.scrollHeight - scroller.clientHeight > 2;
    setIsTimelineScrollable(canScroll);
  }, [activeChatId, chatScrollRef, setIsTimelineScrollable]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const media = window.matchMedia("(min-width: 768px)");
    const update = () => setIsDesktop(media.matches);
    update();
    if (media.addEventListener) {
      media.addEventListener("change", update);
      return () => media.removeEventListener("change", update);
    }
    media.addListener(update);
    return () => media.removeListener(update);
  }, []);


  useEffect(() => {
    if (!activeChatId || !messages.length) {
      setFloatingDay({ key: "", label: "" });
      return;
    }
    const syncFloatingDay = () => {
      const scroller = chatScrollRef?.current;
      if (!scroller) return;
      const canScroll = scroller.scrollHeight - scroller.clientHeight > 2;
      setIsTimelineScrollable(canScroll);
      if (!canScroll) {
        const last = messages[messages.length - 1];
        const key = getMessageDayKey(last);
        const label = getMessageDayLabel(last);
        setFloatingDay(key && label ? { key, label } : { key: "", label: "" });
        return;
      }
      updateFloatingDayFromScroll(scroller);
    };
    const raf1 = requestAnimationFrame(syncFloatingDay);
    const raf2 = requestAnimationFrame(syncFloatingDay);
    const timer = window.setTimeout(syncFloatingDay, 90);
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      window.clearTimeout(timer);
    };
  }, [
    activeChatId,
    messages,
    chatScrollRef,
    setFloatingDay,
    setIsTimelineScrollable,
    updateFloatingDayFromScroll,
    getMessageDayKey,
    getMessageDayLabel,
  ]);

  const startReachedLockRef = useRef(false);
  const scrollIntentTouchStartYRef = useRef(null);
  const requestOlderMessagesIfNeeded = useCallback(
    (target) => {
      if (
        !target ||
        !hasOlderMessages ||
        loadingOlderMessages ||
        !onStartReached ||
        startReachedLockRef.current
      ) {
        return;
      }
      if (target.scrollTop <= 80) {
        startReachedLockRef.current = true;
        Promise.resolve(onStartReached())
          .catch(() => null)
          .finally(() => {
            window.setTimeout(() => {
              startReachedLockRef.current = false;
            }, 120);
          });
      }
    },
    [hasOlderMessages, loadingOlderMessages, onStartReached],
  );

  const handlePanelScroll = useCallback(
    (event) => {
      onChatScroll?.(event);
      const target = event?.currentTarget;
      if (target) {
        const isNearBottom =
          target.scrollHeight - (target.scrollTop + target.clientHeight) <= 4;
        if (isNearBottom && floatingDayLockByClickRef.current) {
          resetFloatingLocks();
        }
        const canScroll = target.scrollHeight - target.clientHeight > 2;
        if (canScroll !== isTimelineScrollable) {
          setIsTimelineScrollable(canScroll);
        }
        updateFloatingDayFromScroll(target);
      }
      requestOlderMessagesIfNeeded(target);
    },
    [
      onChatScroll,
      isTimelineScrollable,
      setIsTimelineScrollable,
      resetFloatingLocks,
      updateFloatingDayFromScroll,
      floatingDayLockByClickRef,
      requestOlderMessagesIfNeeded,
    ],
  );

  const handleScrollIntent = useCallback((event) => {
    resetFloatingLocks();
    onUserScrollIntent?.();
    const target = event?.currentTarget;
    if (event?.type === "touchstart") {
      scrollIntentTouchStartYRef.current = Number(
        event?.touches?.[0]?.clientY ?? event?.changedTouches?.[0]?.clientY ?? 0,
      );
      return;
    }
    if (event?.type === "touchmove") {
      const startY = Number(scrollIntentTouchStartYRef.current);
      const currentY = Number(
        event?.touches?.[0]?.clientY ?? event?.changedTouches?.[0]?.clientY ?? 0,
      );
      if (Number.isFinite(startY) && currentY > startY + 6) {
        requestOlderMessagesIfNeeded(target);
      }
      return;
    }
    const deltaY = Number(event?.deltaY || 0);
    if (event?.type === "wheel" && deltaY < 0) {
      requestOlderMessagesIfNeeded(target);
    }
  }, [onUserScrollIntent, resetFloatingLocks, requestOlderMessagesIfNeeded]);

  const isSmoothScrollLocked = useCallback(() => {
    if (!smoothScrollLockRef) return false;
    return Number(smoothScrollLockRef.current || 0) > Date.now();
  }, [smoothScrollLockRef]);
  const shouldIgnoreSmoothLock = useCallback(
    () =>
      Boolean(
        isAtBottomRef?.current &&
          !(Number(smoothScrollLockRef?.current || 0) > Date.now()),
      ),
    [isAtBottomRef, smoothScrollLockRef],
  );

  const scrollToBottomImmediate = useCallback(() => {
    const container = chatScrollRef?.current;
    if (!container) return;
    container.scrollTo({
      top: container.scrollHeight + 1000,
      behavior: "auto",
    });
  }, [chatScrollRef]);

  const handleComposerResize = useCallback(() => {
    if (
      !activeChatId ||
      !isAtBottomRef?.current ||
      userScrolledUp ||
      (isSmoothScrollLocked() && !shouldIgnoreSmoothLock())
    )
      return;
    scrollToBottomImmediate();
  }, [
    activeChatId,
    isAtBottomRef,
    isSmoothScrollLocked,
    scrollToBottomImmediate,
    shouldIgnoreSmoothLock,
    userScrolledUp,
  ]);

  useEffect(() => {
    if (!activeChatId || !pendingUploadFiles?.length) return;
    if (
      !isAtBottomRef?.current ||
      userScrolledUp ||
      (isSmoothScrollLocked() && !shouldIgnoreSmoothLock())
    )
      return;
    const raf = requestAnimationFrame(scrollToBottomImmediate);
    return () => cancelAnimationFrame(raf);
  }, [
    activeChatId,
    isAtBottomRef,
    pendingUploadFiles?.length,
    messages.length,
    chatScrollRef,
    isSmoothScrollLocked,
    scrollToBottomImmediate,
    shouldIgnoreSmoothLock,
    userScrolledUp,
  ]);

  useEffect(() => {
    if (
      !activeChatId ||
      !isAtBottomRef?.current ||
      userScrolledUp ||
      (isSmoothScrollLocked() && !shouldIgnoreSmoothLock())
    )
      return;
    const raf1 = requestAnimationFrame(scrollToBottomImmediate);
    const raf2 = requestAnimationFrame(scrollToBottomImmediate);
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [
    activeChatId,
    isAtBottomRef,
    userScrolledUp,
    composerHeight,
    pendingUploadFiles?.length,
    pendingVoiceMessage,
    replyTarget,
    chatScrollRef,
    isSmoothScrollLocked,
    scrollToBottomImmediate,
    shouldIgnoreSmoothLock,
  ]);

  useEffect(() => {
    if (isDesktop || !activeChatId || userScrolledUp || !composerFocused) return;
    if (!isAtBottomRef?.current) return;
    if (typeof window === "undefined") return;
    if (isSmoothScrollLocked() && !shouldIgnoreSmoothLock()) return;
    const viewport = window.visualViewport;
    const run = () => {
      if (userScrolledUp || !isAtBottomRef?.current) return;
      if (isSmoothScrollLocked() && !shouldIgnoreSmoothLock()) return;
      requestAnimationFrame(scrollToBottomImmediate);
    };
    const raf1 = requestAnimationFrame(scrollToBottomImmediate);
    const raf2 = requestAnimationFrame(scrollToBottomImmediate);
    viewport?.addEventListener("resize", run);
    viewport?.addEventListener("scroll", run);
    window.addEventListener("resize", run);
    window.addEventListener("orientationchange", run);
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      viewport?.removeEventListener("resize", run);
      viewport?.removeEventListener("scroll", run);
      window.removeEventListener("resize", run);
      window.removeEventListener("orientationchange", run);
    };
  }, [
    activeChatId,
    composerFocused,
    isDesktop,
    isAtBottomRef,
    isSmoothScrollLocked,
    scrollToBottomImmediate,
    shouldIgnoreSmoothLock,
    userScrolledUp,
  ]);

  useEffect(() => {
    if (!activeChatId || isDesktop || composerFocused || userScrolledUp) return;
    if (!isAtBottomRef?.current) return;
    if (isSmoothScrollLocked() && !shouldIgnoreSmoothLock()) return;
    const run = () => requestAnimationFrame(scrollToBottomImmediate);
    const t0 = window.setTimeout(run, 0);
    const t1 = window.setTimeout(run, 120);
    const t2 = window.setTimeout(run, 260);
    return () => {
      window.clearTimeout(t0);
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [
    activeChatId,
    composerFocused,
    isDesktop,
    isAtBottomRef,
    isSmoothScrollLocked,
    scrollToBottomImmediate,
    shouldIgnoreSmoothLock,
    userScrolledUp,
  ]);

  useEffect(() => {
    if (!activeChatId) {
      setIsTimelineScrollable(false);
      return;
    }
    const run = () => refreshTimelineScrollable();
    const raf1 = requestAnimationFrame(run);
    const raf2 = requestAnimationFrame(run);
    const timer = window.setTimeout(run, 120);
    window.addEventListener("resize", run);
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      window.clearTimeout(timer);
      window.removeEventListener("resize", run);
    };
  }, [
    activeChatId,
    messages.length,
    groupedMessages.length,
    pendingUploadFiles?.length,
    activeUploadProgress,
    loadingMessages,
    refreshTimelineScrollable,
    setIsTimelineScrollable,
  ]);

  const getFileRenderType = useCallback((file) => {
    const explicitKind = String(file?.kind || "").toLowerCase();
    const mimeType = String(file?.mimeType || "").toLowerCase();
    const name = String(file?.name || "").toLowerCase();
    if (mimeType.startsWith("audio/")) return "audio";
    if (explicitKind === "voice" || explicitKind === "audio") return "audio";
    if (explicitKind === "document") return "document";
    if (explicitKind === "media") {
      const explicitMime = String(file?.mimeType || "").toLowerCase();
      if (explicitMime.startsWith("image/")) return "image";
      if (explicitMime.startsWith("video/")) return "video";
    }
    if (mimeType.startsWith("audio/")) return "audio";
    if (mimeType.startsWith("image/")) return "image";
    if (mimeType.startsWith("video/")) return "video";
    if (/\.(mp3|m4a|aac|wav|ogg|opus|webm)$/.test(name)) return "audio";
    if (/\.(gif|png|jpe?g|webp|bmp|svg)$/.test(name)) return "image";
    if (/\.(mp4|mov|webm|mkv|avi|m4v)$/.test(name)) return "video";
    return "document";
  }, []);

  useEffect(() => {
    if (!showUploadMenu) return;
    const handleOutside = (event) => {
      if (uploadMenuRef.current?.contains(event.target)) return;
      setShowUploadMenu(false);
    };
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, [showUploadMenu]);

  useEffect(() => {
    if (!uploadBusy) return;
    setShowUploadMenu(false);
  }, [uploadBusy]);

  useEffect(() => {
    if (!replyTarget && !editTarget) return;
    if (composerFocused) return;
    const node = composerInputRef?.current;
    if (!node) return;
    window.setTimeout(() => {
      try {
        node.focus?.({ preventScroll: true });
      } catch {
        node.focus?.();
      }
    }, 0);
  }, [replyTarget, editTarget, composerFocused, composerInputRef]);



  useEffect(() => {
    setFocusedMedia(null);
    setFocusVisible(false);
  }, [activeChatId, setFocusedMedia, setFocusVisible]);

  useEffect(() => {
    let isActive = true;
    void (async () => {
      const cached = await readMediaCache(
        CACHE_STORES.mediaThumbs,
        MEDIA_THUMB_CACHE_KEY,
      );
      const items = Array.isArray(cached?.items) ? cached.items : [];
      if (isActive) {
        setLoadedMediaThumbs(new Set(items.map((item) => String(item))));
        setMediaAspectByKey({});
      }
    })();
    return () => {
      isActive = false;
    };
  }, [activeChatId, readMediaCache]);

  useEffect(() => {
    let isActive = true;
    void (async () => {
      const cached = await readMediaCache(
        CACHE_STORES.mediaPosters,
        VIDEO_POSTER_CACHE_KEY,
      );
      const posters = cached?.posters;
      if (isActive) {
        setVideoPosterByUrl(
          posters && typeof posters === "object" ? posters : {},
        );
      }
    })();
    return () => {
      isActive = false;
    };
  }, [activeChatId, readMediaCache, VIDEO_POSTER_CACHE_KEY]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const media = window.matchMedia("(max-width: 767px) and (pointer: coarse)");
    const update = () => setIsMobileTouchDevice(media.matches);
    update();
    if (media.addEventListener) {
      media.addEventListener("change", update);
      return () => media.removeEventListener("change", update);
    }
    media.addListener(update);
    return () => media.removeListener(update);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const el = sectionRef.current;
    if (!el) return undefined;
    if (isDesktop) {
      el.style.height = "";
      el.style.top = "";
      return undefined;
    }
    const viewport = window.visualViewport;
    if (!viewport) return undefined;
    const userAgent = String(window.navigator?.userAgent || "");
    const platform = String(window.navigator?.platform || "");
    const isIOSViewport =
      /iP(ad|hone|od)/i.test(userAgent) ||
      (platform === "MacIntel" && Number(window.navigator?.maxTouchPoints || 0) > 1);
    const isStandalone =
      window.matchMedia?.("(display-mode: standalone)")?.matches ||
      window.navigator?.standalone;
    const isMobileSafari =
      isIOSViewport &&
      !isStandalone &&
      /Safari/i.test(userAgent) &&
      !/CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo/i.test(userAgent);

    let frameId = 0;
    let retryTimerId = 0;
    const update = () => {
      frameId = 0;
      const nextEl = sectionRef.current;
      if (!nextEl) return;
      const layoutHeight = Number(window.innerHeight || 0);
      const nextHeight = Number(viewport.height || layoutHeight || 0);
      const nextTop = Math.max(0, Number(viewport.offsetTop || 0));
      const activeEl = document.activeElement;
      const focusedEditable =
        !!activeEl &&
        (activeEl.tagName === "INPUT" ||
          activeEl.tagName === "TEXTAREA" ||
          activeEl.isContentEditable);
      const visualBottom = nextTop + nextHeight;
      const collapsedSafariFrame =
        isMobileSafari &&
        focusedEditable &&
        layoutHeight > 0 &&
        nextHeight > 0 &&
        visualBottom < layoutHeight * 0.48;
      if (collapsedSafariFrame) {
        if (!retryTimerId) {
          retryTimerId = window.setTimeout(() => {
            retryTimerId = 0;
            scheduleUpdate();
          }, 48);
        }
        return;
      }
      nextEl.style.height =
        nextHeight > 0
          ? `${nextHeight}px`
          : "calc(100% - var(--mobile-bottom-offset, 0px))";
      nextEl.style.top = `${nextTop}px`;
    };
    const scheduleUpdate = () => {
      if (frameId) return;
      frameId = window.requestAnimationFrame(update);
    };

    scheduleUpdate();
    viewport.addEventListener("resize", scheduleUpdate);
    viewport.addEventListener("scroll", scheduleUpdate);
    window.addEventListener("resize", scheduleUpdate);
    window.addEventListener("orientationchange", scheduleUpdate);
    window.addEventListener("focusin", scheduleUpdate);
    window.addEventListener("focusout", scheduleUpdate);
    return () => {
      if (frameId) {
        window.cancelAnimationFrame(frameId);
      }
      if (retryTimerId) {
        window.clearTimeout(retryTimerId);
      }
      viewport.removeEventListener("resize", scheduleUpdate);
      viewport.removeEventListener("scroll", scheduleUpdate);
      window.removeEventListener("resize", scheduleUpdate);
      window.removeEventListener("orientationchange", scheduleUpdate);
      window.removeEventListener("focusin", scheduleUpdate);
      window.removeEventListener("focusout", scheduleUpdate);
      el.style.height = "";
      el.style.top = "";
    };
  }, [isDesktop]);

  const handleGroupChipClick = (groupKeyOrIndex) => {
    const dayKey =
      typeof groupKeyOrIndex === "string"
        ? groupKeyOrIndex
        : groupedMessages[groupKeyOrIndex]?.dayKey;
    if (!dayKey) return;
    const node = document.getElementById(`day-group-${dayKey}`);
    const scroller = chatScrollRef?.current;
    if (!node || !scroller) return;
    const containerRect = scroller.getBoundingClientRect();
    const nodeRect = node.getBoundingClientRect();
    const targetTop = Math.max(
      0,
      Math.min(
        scroller.scrollHeight - scroller.clientHeight,
        scroller.scrollTop + (nodeRect.top - containerRect.top) - 12,
      ),
    );
    const distance = Math.abs(targetTop - scroller.scrollTop);
    scroller.scrollTo({
      top: targetTop,
      behavior: distance > 1 ? "smooth" : "auto",
    });
  };

  const chatScrollStaticStyle = useMemo(
    () => ({
      backgroundImage: isDark
        ? "radial-gradient(circle at top right, rgba(16,185,129,0.22), transparent 48%), radial-gradient(circle at bottom left, rgba(16,185,129,0.20), transparent 44%)"
        : "radial-gradient(circle at top right, rgba(16,185,129,0.10), transparent 45%), radial-gradient(circle at bottom left, rgba(16,185,129,0.09), transparent 40%)",
      backgroundColor: isDark ? "#0b1320" : "#dcfce7",
      scrollbarGutter: "stable both-edges",
      overflowAnchor: "none",
    }),
    [isDark],
  );

  const chatScrollStyle = useMemo(
    () => ({
      ...chatScrollStaticStyle,
      overscrollBehaviorY:
        !isDesktop && composerFocused ? "none" : "contain",
      paddingBottom: activeChatId
        ? showComposer || showChannelMuteFooter
          ? "0.75rem"
          : "0.5rem"
        : undefined,
    }),
    [
      activeChatId,
      chatScrollStaticStyle,
      composerFocused,
      isDesktop,
      showComposer,
      showChannelMuteFooter,
    ],
  );

  const handleTouchStart = (event) => {
    if (!activeChatId) return;
    if (isDesktop) return;
    const touch = event.touches?.[0];
    if (!touch) return;
    // Start near left edge to avoid interfering with message scroll/swipes.
    trackingSwipeRef.current = touch.clientX <= 40;
    touchStartXRef.current = touch.clientX;
    touchStartYRef.current = touch.clientY;
    touchDxRef.current = 0;
    touchDyRef.current = 0;
  };

  const handleTouchMove = (event) => {
    if (!trackingSwipeRef.current) return;
    const touch = event.touches?.[0];
    if (!touch) return;
    touchDxRef.current = touch.clientX - touchStartXRef.current;
    touchDyRef.current = touch.clientY - touchStartYRef.current;
  };

  const handleTouchEnd = () => {
    if (!trackingSwipeRef.current) return;
    const dx = touchDxRef.current;
    const dy = Math.abs(touchDyRef.current);
    trackingSwipeRef.current = false;
    if (dx > 80 && dy < 70) {
      closeChat?.();
    }
  };

  const handleVideoThumbLoadedMetadata = useCallback(
    (event) => {
    const video = event.currentTarget;
    try {
      if (!isMobileTouchDevice) return;
      const duration = Number(video.duration || 0);
      if (!Number.isFinite(duration) || duration <= 0) return;
      // iOS/Safari can render blank/solid thumbnail at t=0.
      const target = Math.min(0.12, Math.max(duration * 0.02, 0.02));
      if (video.currentTime < target) {
        video.currentTime = target;
      }
    } catch (_) {
      // no-op
    }
    },
    [isMobileTouchDevice],
  );

  const messageFilesProps = useMemo(
    () => ({
      isDesktop,
      isOffline,
      loadedMediaThumbs,
      setLoadedMediaThumbs,
      mediaAspectByKey,
      setMediaAspectByKey,
      videoPosterByUrl,
      setVideoPosterByUrl,
      videoPosterCacheKey: VIDEO_POSTER_CACHE_KEY,
      mediaThumbCacheKey: MEDIA_THUMB_CACHE_KEY,
      mediaCacheVersion: MEDIA_CACHE_VERSION,
      openFocusMedia,
      onMessageMediaLoaded,
      handleVideoThumbLoadedMetadata,
      getFileRenderType,
    }),
    [
      isDesktop,
      isOffline,
      loadedMediaThumbs,
      mediaAspectByKey,
      videoPosterByUrl,
      VIDEO_POSTER_CACHE_KEY,
      openFocusMedia,
      onMessageMediaLoaded,
      handleVideoThumbLoadedMetadata,
      getFileRenderType,
    ],
  );

  const handleComposerFocusChange = useCallback((nextFocused) => {
    setComposerFocused(Boolean(nextFocused));
  }, []);

  // Channel kind of the active conversation: "support" threads are helpdesk
  // tickets opened through the department picker; everything else (default)
  // is a messenger-style direct chat. Referred tickets are GROUP chats that
  // keep their support identity — the ticket UI follows the channel, not the
  // chat type.
  //
  // Defensive gate: the strip must never silently vanish when the `channel`
  // field is missing from stale data. A chat list restored from an old
  // IndexedDB offline cache (or any partial patch) can come back without
  // `channel`, while the ticket furniture (ticket_status / department tag)
  // is still there — those fields only exist on helpdesk threads, so their
  // presence alone identifies a ticket. Messenger chats never carry either.
  const isSupportChat =
    activeChat?.channel === "support" ||
    Boolean(activeChat?.ticket_status) ||
    (activeChat?.department_id !== null &&
      activeChat?.department_id !== undefined &&
      String(activeChat?.department_id) !== "");
  const activeChatChannel = isSupportChat
    ? "support"
    : activeChat?.type === "dm"
      ? "direct"
      : null;
  const supportDepartmentName = activeChat?.department_name || null;
  // Ticket lifecycle (migration 045): support chats carry an open/closed
  // status owned by the `tickets` table. Messenger chats never have one.
  const ticketStatus = isSupportChat
    ? String(activeChat?.ticket_status || "open").toLowerCase() === "closed"
      ? "closed"
      : "open"
    : null;
  const ticketClosed = ticketStatus === "closed";
  // Ticket AI layer (migration 051): the responder flag lives on the ticket
  // row — 1 while the assistant answers, 0 once a human took over. While it
  // is on, the customer sees the "AI assistant is answering" status plus the
  // "request human support" affordance instead of staff-only actions.
  const isAiHandledTicket =
    Number(activeChat?.ticket_ai_active) === 1 ||
    activeChat?.ticket_ai_active === true;
  const [ticketActionBusy, setTicketActionBusy] = useState(false);
  const [escalateBusy, setEscalateBusy] = useState(false);
  // Field review: the escalate button used to swallow every error silently —
  // a stale strip plus a dead button with zero feedback. Any non-success
  // outcome now surfaces here.
  const [escalateNotice, setEscalateNotice] = useState("");

  const handleEscalateToHuman = async () => {
    if (!activeChatId || escalateBusy) return;
    setEscalateBusy(true);
    setEscalateNotice("");
    try {
      const result = await escalateTicketToHuman({
        chatId: activeChatId,
        creator: user?.username,
      });
      if (result?.alreadyHuman || result?.escalated === false) {
        setEscalateNotice(t("common.ticketAlreadyHuman"));
      }
      // A successful hand-off is announced in-thread by the server (the
      // hand-off note + ticket_updated + chat_list_changed); the strip
      // flips via the refreshed chat payload.
    } catch (e) {
      // Server keeps the authority (403 non-member / 400 closed /
      // 503 no operator available) — but the customer must SEE that.
      setEscalateNotice(e?.message || t("common.ticketEscalateFailed"));
    } finally {
      setEscalateBusy(false);
    }
  };

  const handleTicketAction = async (action) => {
    if (!activeChatId || ticketActionBusy) return;
    setTicketActionBusy(true);
    try {
      const result = await setTicketStatus({
        chatId: activeChatId,
        action,
        creator: user?.username,
      });
      if (result?.status && typeof onTicketStatusChanged === "function") {
        onTicketStatusChanged(activeChatId, result.status);
      }
    } catch {
      // The server keeps the authority (e.g. 403 non-member) — surface it
      // through the shared toast handling of the parent when available.
      if (typeof onTicketStatusChanged === "function") {
        onTicketStatusChanged(activeChatId, null);
      }
    } finally {
      setTicketActionBusy(false);
    }
  };

  // ─── Ticket referral (dev.8) ──────────────────────────────────────────────
  // Permission-gated (1.7.0): hand the ticket to another operator only with
  // the configurable 'ticket.refer' permission (operators by default; the
  // owner can extend or revoke it per role from the admin panel). The
  // server enforces the same gate.
  const canReferTickets = hasPermission(user, "ticket.refer");
  const canChangeTicketStatus = hasPermission(user, "ticket.close");
  // Field review (2.0.1-dev.3): the "request human support" affordance is a
  // CUSTOMER-only escape hatch — staff (owner/operator) already run the
  // ticket through refer/close and must never see the escalate button next
  // to them. Purely a display gate; the server keeps its own authority.
  const isStaffViewer = ["owner", "operator"].includes(
    String(user?.role || "").toLowerCase(),
  );
  const [referOpen, setReferOpen] = useState(false);
  const [referCandidates, setReferCandidates] = useState([]);
  const [referDepartments, setReferDepartments] = useState([]);
  const [referExpandedDept, setReferExpandedDept] = useState(null);
  const [referLoading, setReferLoading] = useState(false);
  const [referQuery, setReferQuery] = useState("");
  const [referSelected, setReferSelected] = useState(null);
  const [referBusy, setReferBusy] = useState(false);
  const [referError, setReferError] = useState("");

  const openReferModal = async () => {
    if (!activeChatId || referBusy) return;
    setReferOpen(true);
    setReferQuery("");
    setReferSelected(null);
    setReferExpandedDept(null);
    setReferError("");
    setReferCandidates([]);
    setReferDepartments([]);
    setReferLoading(true);
    try {
      // fetchReferCandidates resolves to parsed data ({ candidates,
      // departments }) and throws on HTTP errors — see chatApi.js.
      const result = await fetchReferCandidates({
        chatId: activeChatId,
        creator: user?.username,
      });
      setReferCandidates(Array.isArray(result?.candidates) ? result.candidates : []);
      setReferDepartments(Array.isArray(result?.departments) ? result.departments : []);
    } catch (err) {
      setReferError(err?.message || t("common.ticketReferError"));
    } finally {
      setReferLoading(false);
    }
  };

  const referQueryTrimmed = referQuery.trim().toLowerCase();
  const filteredReferCandidates = referQueryTrimmed
    ? referCandidates.filter(
        (candidate) =>
          String(candidate?.username || "").toLowerCase().includes(referQueryTrimmed) ||
          String(candidate?.nickname || "").toLowerCase().includes(referQueryTrimmed) ||
          String(candidate?.id || "").toLowerCase().includes(referQueryTrimmed),
      )
    : referCandidates;

  // Department → operator browser: group the full staff directory under
  // their departments (server sends the active departments alongside), so
  // the picker keeps working even when the actor has no recent contacts.
  const referDepartmentsWithStaff = referDepartments
    .map((department) => ({
      ...department,
      staff: referCandidates.filter(
        (candidate) => candidate.departmentId === department.id,
      ),
    }))
    .concat(
      referCandidates.some((candidate) => !candidate.departmentId)
        ? [{
            id: "__none__",
            name: t("common.ticketReferNoDepartment"),
            color: null,
            staff: referCandidates.filter((candidate) => !candidate.departmentId),
          }]
        : [],
    );

  const referRecentCandidates = referCandidates.filter(
    (candidate) => candidate.lastInteraction,
  );

  const handleConfirmRefer = async () => {
    if (!activeChatId || !referSelected || referBusy) return;
    setReferBusy(true);
    setReferError("");
    try {
      // referTicket resolves to parsed data and throws with the server's
      // message on rejections (unknown ID, already a member, closed…).
      await referTicket({
        chatId: activeChatId,
        creator: user?.username,
        operatorUsername: referSelected.username,
      });
      setReferOpen(false);
      setReferSelected(null);
      // The server fans out chat_list_changed to every member, which reloads
      // the (now group-shaped) thread for everyone — including this client.
      if (typeof onTicketStatusChanged === "function") {
        onTicketStatusChanged(activeChatId, null);
      }
    } catch (err) {
      setReferError(err?.message || t("common.ticketReferError"));
    } finally {
      setReferBusy(false);
    }
  };

  // One candidate row, reused by the search results, the "Recent" section
  // and the department browser. Staff already inside the thread stay listed
  // (full directory!) but are disabled — the server would refuse them (409).
  const renderReferCandidateRow = (candidate) => {
    const selected = referSelected?.id === candidate.id;
    const inTicket = Boolean(candidate.inTicket);
    return (
      <li key={candidate.id}>
        <button
          type="button"
          onClick={() => {
            if (inTicket) return;
            setReferSelected(candidate);
          }}
          disabled={inTicket}
          aria-pressed={selected}
          className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition ${
            selected
              ? "bg-emerald-50 dark:bg-emerald-500/10"
              : inTicket
                ? "opacity-55"
                : "hover:bg-slate-50 dark:hover:bg-white/5"
          }`}
        >
          <Avatar
            name={candidate.nickname || candidate.username}
            color={candidate.color || undefined}
            src={candidate.avatarUrl || undefined}
            className="h-8 w-8 shrink-0"
          />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium text-slate-700 dark:text-slate-200">
              {candidate.nickname || candidate.username}
            </span>
            <span className="block truncate text-xs text-slate-400 dark:text-slate-500">
              @{candidate.username}
              {candidate.departmentName
                ? ` · ${candidate.departmentName}`
                : ""}
            </span>
          </span>
          {inTicket ? (
            <span className="shrink-0 rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500 dark:bg-white/10 dark:text-slate-400">
              {t("common.ticketReferInTicket")}
            </span>
          ) : candidate.lastInteraction ? (
            <span className="shrink-0 rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500 dark:bg-white/10 dark:text-slate-400">
              {t("common.ticketReferRecent")}
            </span>
          ) : null}
          {selected ? (
            <span
              className="shrink-0 text-emerald-600 dark:text-emerald-400"
              aria-hidden="true"
            >
              ✓
            </span>
          ) : null}
        </button>
      </li>
    );
  };

  const renderMessageItem = (msg, options = {}) => (
    <MessageItem
      msg={msg}
      isOffline={isOffline}
      sseConnected={sseConnected}
      isFirstInGroup={options.isFirstInGroup}
      user={user}
      formatTime={formatTime}
      unreadMarkerId={unreadMarkerId}
      messageFilesProps={messageFilesProps}
      getMessageDayLabel={getMessageDayLabel}
      isDesktop={isDesktop}
      isMobileTouchDevice={isMobileTouchDevice}
      onReply={onReplyToMessage}
      canSwipeReply={canSwipeReply}
      isGroupChat={isGroupChat}
      isChannelChat={isChannelChat}
      isSavedChat={isSavedChat}
      chatChannel={activeChatChannel}
      supportDepartmentName={supportDepartmentName}
      chatId={activeChatId}
      chatName={activeFallbackTitle}
      chatColor={groupAvatarColor}
      seenCount={
        isChannelChat
          ? (channelSeenCounts?.[msg?._serverId || msg?.id] ??
            msg?.seenCount ??
            null)
          : null
      }
      onOpenSenderProfile={onOpenMessageSenderProfile}
      onOpenMention={onOpenMention}
      onOpenForwardOrigin={onOpenForwardOrigin}
      forwardedChat={
        msg?.forwarded_from_chat_id
          ? forwardedChatsById?.[msg.forwarded_from_chat_id] || null
          : null
      }
      forwardedChatStatus={
        msg?.forwarded_from_chat_id
          ? forwardedChatStatusById?.[msg.forwarded_from_chat_id] || null
          : null
      }
      forwardedUser={
        msg?.forwarded_from_user_id
          ? forwardedUsersById?.[msg.forwarded_from_user_id] || null
          : null
      }
      forwardedUserStatus={
        msg?.forwarded_from_user_id
          ? forwardedUserStatusByKey?.[
              `id:${msg.forwarded_from_user_id}`
            ] || null
          : String(msg?.forwarded_from_username || "").trim()
            ? forwardedUserStatusByKey?.[
                `username:${String(msg?.forwarded_from_username || "")
                  .trim()
                  .toLowerCase()}`
              ] || null
          : null
      }
      onForwardMessage={onForwardMessage}
      onCallLogCall={(type) => {
        if (type === "video" ? isVideoCallDisabled : isVoiceCallDisabled) return;
        type === "video" ? onStartVideoCall?.() : onStartVoiceCall?.();
      }}
      mentionRefreshToken={mentionRefreshToken}
      onOpenContextMenu={onOpenContextMenu}
      visibilityRef={registerMessageRef ? registerMessageRef(msg) : null}
      onJumpToMessage={(messageId) => {
        const target = document.getElementById(`message-${messageId}`);
        if (target && typeof target.scrollIntoView === "function") {
          target.scrollIntoView({ block: "center", behavior: "smooth" });
        }
        const bubble = target?.querySelector?.("[data-message-bubble]");
        if (!bubble) return;
        let flashed = false;
        const playFlash = () => {
          if (flashed) return;
          flashed = true;
          bubble.classList.remove("reply-flash");
          void bubble.offsetWidth;
          bubble.classList.add("reply-flash");
          window.setTimeout(() => {
            bubble.classList.remove("reply-flash");
          }, 700);
        };
        const scrollRoot = chatScrollRef?.current || null;
        if (!("IntersectionObserver" in window)) {
          window.setTimeout(playFlash, 360);
          return;
        }
        const observer = new IntersectionObserver(
          (entries) => {
            if (!entries.some((entry) => entry.isIntersecting)) return;
            observer.disconnect();
            playFlash();
          },
          { root: scrollRoot, threshold: 0.5 },
        );
        observer.observe(target);
        window.setTimeout(() => {
          observer.disconnect();
          playFlash();
        }, 900);
      }}
    />
  );

  return (
    <section
      ref={sectionRef}
      className="fixed inset-0 top-0 md:relative md:inset-auto md:top-auto flex h-full flex-1 flex-col overflow-hidden border-x border-slate-300/80 bg-white shadow-xl shadow-emerald-500/10 dark:border-white/5 dark:bg-slate-900 md:border md:w-[65%] md:shadow-2xl md:shadow-emerald-500/15 transition-transform duration-300 ease-out will-change-transform"
      style={{
        top: "0px",
        height: isDesktop
          ? "100%"
          : "calc(100% - var(--mobile-bottom-offset, 0px))",
        zIndex: isDesktop ? "auto" : "var(--app-z, 20)",
        paddingTop: "max(0px, env(safe-area-inset-top))",
        transform: isDesktop || mobileTab === "chat" ? "none" : "translateX(100%)",
      }}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
    >
      {activeChatId ? (
        <>
          <div className="sticky top-0 z-30 shrink-0">
            <div
              className="flex h-[72px] items-center justify-between gap-3 border-b border-slate-300/80 bg-white px-6 py-4 dark:border-emerald-500/20 dark:bg-slate-900"
              style={{
                position: "relative",
              }}
            >
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={closeChat}
                className={`inline-flex h-9 w-9 items-center justify-center rounded-full border border-emerald-200 bg-white/80 text-emerald-700 transition hover:border-emerald-300 hover:shadow-md dark:border-emerald-500/30 dark:bg-slate-950 dark:text-emerald-200 ${
                  isDmChat && (onStartVoiceCall || onStartVideoCall)
                    ? "md:hidden"
                    : "md:invisible md:pointer-events-none"
                }`}
                aria-label={t("chat.header.backToChats")}
              >
                <ArrowLeft size={18} />
              </button>
              {isDmChat && (onStartVoiceCall || onStartVideoCall) ? (
                <div className="hidden md:flex items-center gap-2">
                  {onStartVoiceCall ? (
                    <Tooltip
                      label={
                        callsDisabled
                          ? t("chat.call.disabledServer")
                          : isDeletedPeer
                            ? t("chat.call.deletedPeer")
                            : !callSupported
                              ? t("chat.call.needSecure")
                              : isInCall
                                ? t("chat.call.alreadyInCall")
                                : t("chat.call.voice")
                      }
                      placement="bottom"
                    >
                      <button
                        type="button"
                        onClick={isVoiceCallDisabled ? undefined : onStartVoiceCall}
                        disabled={isVoiceCallDisabled}
                        className={`inline-flex h-10 w-10 items-center justify-center rounded-full border border-emerald-200 bg-white/80 text-emerald-700 transition dark:border-emerald-500/30 dark:bg-slate-950 dark:text-emerald-200 ${
                          isVoiceCallDisabled
                            ? "opacity-40 cursor-not-allowed hover:shadow-none hover:border-emerald-200 dark:hover:border-emerald-500/30"
                            : "hover:border-emerald-300 hover:shadow-[0_0_16px_rgba(16,185,129,0.22)] cursor-pointer"
                        }`}
                        aria-label={t("chat.call.voice")}
                      >
                        <Phone size={20} className={isVoiceCallDisabled ? "" : "icon-anim-pop"} />
                      </button>
                    </Tooltip>
                  ) : null}
                  {onStartVideoCall ? (
                    <Tooltip
                      label={
                        videoCallsDisabled
                          ? t("chat.call.videoDisabledServer")
                          : isDeletedPeer
                            ? t("chat.call.deletedPeer")
                            : !callSupported
                              ? t("chat.call.needSecure")
                              : isInCall
                                ? t("chat.call.alreadyInCall")
                                : t("chat.call.video")
                      }
                      placement="bottom"
                    >
                      <button
                        type="button"
                        onClick={isVideoCallDisabled ? undefined : onStartVideoCall}
                        disabled={isVideoCallDisabled}
                        className={`inline-flex h-10 w-10 items-center justify-center rounded-full border border-emerald-200 bg-white/80 text-emerald-700 transition dark:border-emerald-500/30 dark:bg-slate-950 dark:text-emerald-200 ${
                          isVideoCallDisabled
                            ? "opacity-40 cursor-not-allowed hover:shadow-none hover:border-emerald-200 dark:hover:border-emerald-500/30"
                            : "hover:border-emerald-300 hover:shadow-[0_0_16px_rgba(16,185,129,0.22)] cursor-pointer"
                        }`}
                        aria-label={t("chat.call.video")}
                      >
                        <Video size={20} className={isVideoCallDisabled ? "" : "icon-anim-pop"} />
                      </button>
                    </Tooltip>
                  ) : null}
                </div>
              ) : null}
            </div>
            <ContextMenuSurface
              as="div"
              className="flex min-w-0 flex-1 flex-col items-center justify-center gap-1"
              contextMenu={headerPrimaryContextMenu}
            >
              <>
                {activeHeaderPeer?.isDeleted ? (
                  <Tooltip label={activeFallbackTitle} placement="bottom" asChild>
                    <span
                      className={`block min-w-0 max-w-[60vw] truncate text-center text-lg font-semibold text-slate-500 dark:text-slate-400 sm:max-w-[40vw] md:max-w-[28vw] ${
                        hasPersian(activeFallbackTitle) ? "font-fa" : ""
                      }`}
                      dir="auto"
                      style={{ unicodeBidi: "plaintext" }}
                    >
                      {activeFallbackTitle}
                    </span>
                  </Tooltip>
                ) : canOpenHeaderProfile ? (
                  <Tooltip label={activeFallbackTitle} placement="bottom" asChild>
                    <button
                      type="button"
                      onClick={onOpenHeaderProfile}
                      className="inline-flex min-w-0 max-w-[60vw] items-center gap-0.5 text-center text-lg font-semibold transition hover:text-emerald-600 dark:hover:text-emerald-300 sm:max-w-[40vw] md:max-w-[28vw]"
                      dir="ltr"
                    >
                      <span
                        className={`block min-w-0 truncate ${hasPersian(activeFallbackTitle) ? "font-fa" : ""}`}
                        dir="auto"
                      >
                        {activeFallbackTitle}
                      </span>
                      {Boolean(activeChat?.verified) && <VerifiedBadge size={17} />}
                      {!activeChat?.verified && Boolean(activeHeaderPeer?.user_verified) && <VerifiedBadge size={17} />}
                      <UserRoleBadge role={activeHeaderPeer?.user_role} size={17} />
                      {activeChatChannel && (
                        <ChannelBadge
                          channel={activeChatChannel}
                          departmentName={supportDepartmentName}
                          ticketStatus={ticketStatus}
                        />
                      )}
                    </button>
                  </Tooltip>
                ) : (
                  <Tooltip label={activeFallbackTitle} placement="bottom" asChild>
                    <span
                      className="inline-flex min-w-0 max-w-[60vw] items-center gap-0.5 truncate text-center text-lg font-semibold text-slate-700 dark:text-slate-100 sm:max-w-[40vw] md:max-w-[28vw]"
                      dir="ltr"
                    >
                      <span className={`truncate ${hasPersian(activeFallbackTitle) ? "font-fa" : ""}`} dir="auto">{activeFallbackTitle}</span>
                      {Boolean(activeChat?.verified) && <VerifiedBadge size={17} />}
                      {!activeChat?.verified && Boolean(activeHeaderPeer?.user_verified) && <VerifiedBadge size={17} />}
                      <UserRoleBadge role={activeHeaderPeer?.user_role} size={17} />
                      {activeChatChannel && (
                        <ChannelBadge
                          channel={activeChatChannel}
                          departmentName={supportDepartmentName}
                          ticketStatus={ticketStatus}
                        />
                      )}
                    </span>
                  </Tooltip>
                )}
                {showStatus ? (
                  <p className="flex min-w-0 max-w-[70vw] items-center gap-2 text-xs text-slate-500 dark:text-slate-400 sm:max-w-[42vw] md:max-w-[30vw]">
                    {!isConnected ? (
                      <>
                        <LoaderCircle className="h-4 w-4 animate-spin text-emerald-500" />
                        {t("chat.header.connecting")}
                      </>
                    ) : isTypingActive ? (
                      <>
                        <span
                          className="sb-typing-dots inline-flex h-2.5 items-center gap-1"
                          aria-hidden="true"
                        >
                          <span className="sb-typing-dot" />
                          <span className="sb-typing-dot" />
                          <span className="sb-typing-dot" />
                        </span>
                        <Tooltip
                          label={typingIndicator?.fullLabel || typingIndicator?.label}
                          placement="bottom"
                          asChild
                          // fullLabel names every typist, which the collapsed
                          // label omits, so show it even when nothing is clipped.
                          whenTruncated={false}
                        >
                          <span
                            className={`block min-w-0 truncate whitespace-nowrap font-semibold leading-[1.2] text-emerald-500 dark:text-emerald-300 ${
                              hasPersian(typingIndicator?.label) ? "font-fa sb-fa-baseline-fix" : ""
                            }`}
                            dir="auto"
                            style={{ unicodeBidi: "plaintext" }}
                          >
                            {typingIndicator?.label}
                          </span>
                        </Tooltip>
                      </>
                    ) : isGroupChat || isChannelChat ? (
                      <Tooltip label={peerStatusLabel} placement="bottom" asChild>
                        <span
                          className={`block min-w-0 truncate whitespace-nowrap text-[11px] leading-[1.2] sm:text-xs ${
                            hasPersian(peerStatusLabel) ? "font-fa sb-fa-baseline-fix" : ""
                          }`}
                          dir="auto"
                          style={{ unicodeBidi: "plaintext" }}
                        >
                          {peerStatusLabel}
                        </span>
                      </Tooltip>
                    ) : (
                      <Tooltip label={peerStatusLabel} placement="bottom" asChild>
                        <span
                          className={`block min-w-0 truncate leading-[1.2] ${
                            peerStatusLabel === t("common.states.online")
                              ? "font-semibold text-emerald-500 dark:text-emerald-300"
                              : ""
                          } ${
                            hasPersian(peerStatusLabel) ? "font-fa sb-fa-baseline-fix" : ""
                          }`}
                          dir="auto"
                          style={{ unicodeBidi: "plaintext" }}
                        >
                          {peerStatusLabel}
                        </span>
                      </Tooltip>
                    )}
                  </p>
                ) : null}
              </>
            </ContextMenuSurface>
            {headerAvatarIcon ? (
              <ContextMenuSurface
                as="div"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full"
                style={getAvatarStyle(activePeerColor)}
                contextMenu={headerPrimaryContextMenu}
              >
                {headerAvatarIcon}
              </ContextMenuSurface>
            ) : activeHeaderPeer ? (
              activeHeaderPeer?.isDeleted ? (
                <ContextMenuSurface
                  as="div"
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full"
                  style={getAvatarStyle(activePeerColor)}
                  contextMenu={headerPrimaryContextMenu}
                >
                  <Ghost size={18} className="text-slate-600" />
                </ContextMenuSurface>
              ) : activeHeaderPeer?.avatar_url ? (
                canOpenHeaderProfile ? (
                  <ContextMenuSurface
                    as="button"
                    type="button"
                    onClick={onOpenHeaderProfile}
                    className="group"
                    contextMenu={headerPrimaryContextMenu}
                  >
                    <Avatar
                      src={activeHeaderPeer?.avatar_url}
                      alt={activeFallbackTitle}
                      name={activeFallbackTitle}
                      color={activePeerColor}
                      initials={activePeerInitials}
                      className="h-9 w-9 shrink-0 transition group-hover:ring-2 group-hover:ring-emerald-300"
                    />
                  </ContextMenuSurface>
                ) : (
                  <ContextMenuSurface
                    as="div"
                    contextMenu={headerPrimaryContextMenu}
                  >
                    <Avatar
                      src={activeHeaderPeer?.avatar_url}
                      alt={activeFallbackTitle}
                      name={activeFallbackTitle}
                      color={activePeerColor}
                      initials={activePeerInitials}
                      className="h-9 w-9 shrink-0"
                    />
                  </ContextMenuSurface>
                )
              ) : canOpenHeaderProfile ? (
                <ContextMenuSurface
                  as="button"
                  type="button"
                  onClick={onOpenHeaderProfile}
                  className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition hover:ring-2 hover:ring-emerald-300 ${hasPersian(activePeerInitials) ? "font-fa" : ""}`}
                  style={getAvatarStyle(activePeerColor)}
                  contextMenu={headerPrimaryContextMenu}
                >
                  {activePeerInitials}
                </ContextMenuSurface>
              ) : (
                <ContextMenuSurface
                  as="div"
                  className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${hasPersian(activePeerInitials) ? "font-fa" : ""}`}
                  style={getAvatarStyle(activePeerColor)}
                  contextMenu={headerPrimaryContextMenu}
                >
                  {activePeerInitials}
                </ContextMenuSurface>
              )
            ) : groupAvatarUrl ? (
              canOpenHeaderProfile ? (
                <ContextMenuSurface
                  as="button"
                  type="button"
                  onClick={onOpenHeaderProfile}
                  className="group"
                  contextMenu={headerPrimaryContextMenu}
                >
                  <img
                    src={groupAvatarUrl}
                    alt={activeFallbackTitle}
                    className="h-9 w-9 shrink-0 rounded-full object-cover transition group-hover:ring-2 group-hover:ring-emerald-300"
                  />
                </ContextMenuSurface>
              ) : (
                <ContextMenuSurface
                  as="div"
                  contextMenu={headerPrimaryContextMenu}
                >
                  <img
                    src={groupAvatarUrl}
                    alt={activeFallbackTitle}
                    className="h-9 w-9 shrink-0 rounded-full object-cover"
                  />
                </ContextMenuSurface>
              )
            ) : canOpenHeaderProfile ? (
                <ContextMenuSurface
                  as="button"
                  type="button"
                  onClick={onOpenHeaderProfile}
                  className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition hover:ring-2 hover:ring-emerald-300 ${hasPersian(activePeerInitials) ? "font-fa" : ""}`}
                  style={getAvatarStyle(activePeerColor)}
                  contextMenu={headerPrimaryContextMenu}
                >
                  {activePeerInitials}
                </ContextMenuSurface>
              ) : (
              <ContextMenuSurface
                as="div"
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${hasPersian(activePeerInitials) ? "font-fa" : ""}`}
                style={getAvatarStyle(activePeerColor)}
                contextMenu={headerPrimaryContextMenu}
              >
                {activePeerInitials}
              </ContextMenuSurface>
            )}
            </div>
          </div>
        </>
      ) : null}

      <div className="flex-1 min-h-0">
        {activeChatId && floatingDay.key && isTimelineScrollable ? (
          <div
            className="absolute left-1/2 z-3 -translate-x-1/2"
            style={{
              top: "84px",
              // Keep the chip in the DOM at all times so floatingChipRef always
              // has a valid layout position for updateFloatingDayFromScroll.
              visibility: showFloatingLabel ? "visible" : "hidden",
              pointerEvents: showFloatingLabel ? "auto" : "none",
            }}
          >
            <button
              ref={floatingChipRef}
              type="button"
              onClick={(event) => {
                onFloatingDayNavigate?.();
                handleFloatingChipClick(event, {
                  chatScrollRef,
                  isDesktop,
                  floatingDay,
                });
              }}
              className="inline-flex items-center justify-center rounded-full border border-emerald-200/60 bg-white/90 px-3 py-1 text-[11px] font-semibold text-emerald-700 shadow-xs transition hover:border-emerald-300 hover:shadow-md dark:border-emerald-500/30 dark:bg-slate-950 dark:text-emerald-200"
            >
              <span className="leading-none">{floatingDay.label}</span>
            </button>
          </div>
        ) : null}

        {!activeChatId ? (
          <div
            ref={chatScrollRef}
            className="chat-scroll flex h-full items-center justify-center overflow-y-auto overflow-x-hidden px-6 py-6"
            style={chatScrollStyle}
          >
            <div className="rounded-full border border-emerald-200 bg-white/80 px-4 py-2 text-sm font-semibold text-emerald-700 dark:border-emerald-500/30 dark:bg-slate-950 dark:text-emerald-200">
              {t("chat.empty.selectChat")}
            </div>
          </div>
        ) : (
          <MessageTimeline
            key={`timeline-${activeChatId || ""}`}
            activeChatId={activeChatId}
            loadingMessages={loadingMessages}
            messages={messages}
            groupedMessages={groupedMessages}
            loadingOlderMessages={loadingOlderMessages}
            hasOlderMessages={hasOlderMessages}
            isOffline={isOffline}
            handleGroupChipClick={handleGroupChipClick}
            renderMessageItem={renderMessageItem}
            chatScrollRef={chatScrollRef}
            handlePanelScroll={handlePanelScroll}
            handleScrollIntent={handleScrollIntent}
            chatScrollStyle={chatScrollStyle}
            timelineBottomSpacerPx={timelineBottomSpacerPx}
          />
        )}
      </div>

      {/* Ticket lifecycle strip (migration 045): support chats show their
          open/closed state and the close/reopen action. A CLOSED ticket stops
          accepting messages (server enforces 403 ticket_closed), so the
          composer is replaced by the banner with a reopen button. Messenger
          chats have no ticket row and never see this strip. */}
      {isSupportChat ? (
        <div
          className="mx-2 mb-1 flex items-center justify-between gap-3 rounded-xl bg-slate-50 px-3 py-2 text-xs sm:mx-3 dark:bg-white/[0.04]"
          role="status"
          data-testid="ticket-status-strip"
          dir="auto"
        >
          {ticketClosed ? (
            <>
              <span className="min-w-0 truncate text-slate-500 dark:text-slate-400">
                {t("common.ticketClosedBanner")}
              </span>
              {/* Permission-gated (1.7.0): reopen needs 'ticket.close'. */}
              {canChangeTicketStatus ? (
                <button
                  type="button"
                  onClick={() => handleTicketAction("reopen")}
                  disabled={ticketActionBusy}
                  className="shrink-0 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 font-semibold text-emerald-700 transition hover:bg-emerald-100 disabled:opacity-50 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300 dark:hover:bg-emerald-500/20"
                >
                  {t("common.ticketReopen")}
                </button>
              ) : null}
            </>
          ) : (
            <>
              <span className="flex min-w-0 items-center gap-1.5 text-slate-500 dark:text-slate-400">
                <span
                  className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500"
                  aria-hidden="true"
                />
                {isAiHandledTicket
                  ? t("common.ticketStatusAi")
                  : t("common.ticketStatusOpen")}
              </span>
              <span className="flex shrink-0 items-center gap-1.5">
                {/* Ticket AI layer: the "request human support" button is
                    shown to CUSTOMERS only — staff run the ticket via
                    refer/close and never escalate the AI thread back. */}
                {isAiHandledTicket && !isStaffViewer ? (
                  <button
                    type="button"
                    onClick={handleEscalateToHuman}
                    disabled={escalateBusy}
                    data-testid="ticket-escalate-button"
                    className="rounded-full border border-orange-200 bg-orange-50 px-3 py-1 font-semibold text-orange-600 transition hover:bg-orange-100 disabled:opacity-50 dark:border-orange-500/30 dark:bg-orange-500/10 dark:text-orange-300 dark:hover:bg-orange-500/20"
                  >
                    {t("common.ticketRequestHuman")}
                  </button>
                ) : null}
                {escalateNotice ? (
                  <span
                    role="status"
                    className="max-w-[240px] truncate text-[11px] font-medium text-orange-600 dark:text-orange-300"
                    title={escalateNotice}
                  >
                    {escalateNotice}
                  </span>
                ) : null}
                {/* Permission-gated (1.7.0): the close action needs
                    'ticket.close'; refer needs 'ticket.refer'. */}
                {canReferTickets ? (
                  <button
                    type="button"
                    onClick={openReferModal}
                    disabled={ticketActionBusy}
                    data-testid="ticket-refer-button"
                    className="rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 font-semibold text-emerald-700 transition hover:bg-emerald-100 disabled:opacity-50 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300 dark:hover:bg-emerald-500/20"
                  >
                    {t("common.ticketRefer")}
                  </button>
                ) : null}
                {canChangeTicketStatus ? (
                  <button
                    type="button"
                    onClick={() => handleTicketAction("close")}
                    disabled={ticketActionBusy}
                    className="rounded-full border border-slate-200 bg-slate-50 px-3 py-1 font-semibold text-slate-600 transition hover:bg-slate-100 disabled:opacity-50 dark:border-slate-500/30 dark:bg-slate-500/10 dark:text-slate-300 dark:hover:bg-slate-500/20"
                  >
                    {t("common.ticketClose")}
                  </button>
                ) : null}
              </span>
            </>
          )}
        </div>
      ) : null}

      {/* Ticket referral picker (dev.8, reworked in dev.9/dev.10): staff-only
          operator chooser with two ways to pick a target — search across the
          whole staff directory (username / nickname / ID — a pasted UUID
          matches the operator's ID directly), or browse by department (click
          a department to unfold its operators, alias first). Staff already
          inside the thread stay visible but disabled. */}
      {referOpen ? (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-label={t("common.ticketReferTitle")}
          onClick={() => {
            if (!referBusy) setReferOpen(false);
          }}
        >
          <div
            className="flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-white/10 dark:bg-slate-900"
            dir="auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="border-b border-slate-100 px-4 py-3 dark:border-white/5">
              <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                {t("common.ticketReferTitle")}
              </h2>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {t("common.ticketReferHint")}
              </p>
            </div>
            <div className="px-4 pt-3">
              <input
                type="text"
                value={referQuery}
                onChange={(e) => setReferQuery(e.target.value)}
                placeholder={t("common.ticketReferSearch")}
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700 outline-none transition focus:border-emerald-400 dark:border-white/10 dark:bg-slate-950 dark:text-slate-200"
              />
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
              {referLoading ? (
                <div className="flex items-center justify-center py-8 text-xs text-slate-500 dark:text-slate-400">
                  {t("common.ticketReferLoading")}
                </div>
              ) : referQueryTrimmed ? (
                // Search mode: one flat list over the entire staff directory.
                filteredReferCandidates.length ? (
                  <ul className="flex flex-col gap-1">
                    {filteredReferCandidates.map((candidate) =>
                      renderReferCandidateRow(candidate),
                    )}
                  </ul>
                ) : (
                  <div className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
                    {t("common.ticketReferEmpty")}
                  </div>
                )
              ) : (
                <>
                  {referRecentCandidates.length ? (
                    <section className="mb-1">
                      <p className="px-2.5 py-1 text-[10px] font-bold uppercase tracking-wide text-slate-400 dark:text-slate-500">
                        {t("common.ticketReferRecent")}
                      </p>
                      <ul className="flex flex-col gap-1">
                        {referRecentCandidates.map((candidate) =>
                          renderReferCandidateRow(candidate),
                        )}
                      </ul>
                    </section>
                  ) : null}
                  {referDepartmentsWithStaff.length ? (
                    <section>
                      <p className="px-2.5 py-1 text-[10px] font-bold uppercase tracking-wide text-slate-400 dark:text-slate-500">
                        {t("common.ticketReferDepartments")}
                      </p>
                      <ul className="flex flex-col gap-1">
                        {referDepartmentsWithStaff.map((department) => {
                          const expanded =
                            referExpandedDept === department.id;
                          return (
                            <li key={String(department.id)}>
                              <button
                                type="button"
                                onClick={() =>
                                  setReferExpandedDept(
                                    expanded ? null : department.id,
                                  )
                                }
                                aria-expanded={expanded}
                                className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-slate-50 dark:hover:bg-white/5"
                              >
                                {expanded ? (
                                  <ChevronDown
                                    className="h-4 w-4 shrink-0 text-slate-400 dark:text-slate-500"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <ChevronRight
                                    className="h-4 w-4 shrink-0 text-slate-400 dark:text-slate-500"
                                    aria-hidden="true"
                                  />
                                )}
                                {department.color ? (
                                  <span
                                    className="inline-block h-2.5 w-2.5 shrink-0 rounded-full"
                                    style={{ backgroundColor: department.color }}
                                    aria-hidden="true"
                                  />
                                ) : null}
                                <span className="min-w-0 flex-1 truncate text-sm font-semibold text-slate-700 dark:text-slate-200">
                                  {department.name}
                                </span>
                                <span className="shrink-0 rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500 dark:bg-white/10 dark:text-slate-400">
                                  {department.staff.length}{" "}
                                  {t("common.ticketReferOperators")}
                                </span>
                              </button>
                              {expanded ? (
                                department.staff.length ? (
                                  <ul className="mb-1 ml-4 flex flex-col gap-1 border-l border-slate-100 pl-1 dark:border-white/5">
                                    {department.staff.map((candidate) =>
                                      renderReferCandidateRow(candidate),
                                    )}
                                  </ul>
                                ) : (
                                  <p className="mb-1 ml-4 px-2.5 py-1.5 text-xs text-slate-400 dark:text-slate-500">
                                    {t("common.ticketReferEmpty")}
                                  </p>
                                )
                              ) : null}
                            </li>
                          );
                        })}
                      </ul>
                    </section>
                  ) : null}
                  {!referRecentCandidates.length &&
                  !referDepartmentsWithStaff.length ? (
                    <div className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
                      {t("common.ticketReferEmpty")}
                    </div>
                  ) : null}
                </>
              )}
            </div>
            {referError ? (
              <p className="px-4 pb-1 text-xs font-medium text-rose-600 dark:text-rose-400">
                {referError}
              </p>
            ) : null}
            <div className="flex items-center justify-end gap-2 border-t border-slate-100 px-4 py-3 dark:border-white/5">
              <button
                type="button"
                onClick={() => setReferOpen(false)}
                disabled={referBusy}
                className="rounded-full border border-slate-200 px-3.5 py-1.5 text-xs font-semibold text-slate-600 transition hover:bg-slate-50 disabled:opacity-50 dark:border-white/10 dark:text-slate-300 dark:hover:bg-white/5"
              >
                {t("common.actions.cancel")}
              </button>
              <button
                type="button"
                onClick={handleConfirmRefer}
                disabled={!referSelected || referBusy}
                data-testid="ticket-refer-confirm"
                className="rounded-full bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-50"
              >
                {referBusy ? t("common.ticketReferBusy") : t("common.ticketReferConfirm")}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {showComposer && !ticketClosed ? (
          <MessageComposer
            activeChatId={activeChatId}
            isDesktop={isDesktop}
            handleSend={handleSend}
            onComposerResize={handleComposerResize}
            replyTarget={replyTarget}
            currentUsername={user?.username}
            onClearReply={onClearReply}
            editTarget={editTarget}
            onClearEdit={onClearEdit}
            pendingUploadFiles={pendingUploadFiles}
            pendingUploadType={pendingUploadType}
            pendingVoiceMessage={pendingVoiceMessage}
            fileUploadEnabled={fileUploadEnabled}
            mediaInputRef={mediaInputRef}
            documentInputRef={documentInputRef}
            onClearPendingUploads={onClearPendingUploads}
            onRemovePendingUpload={onRemovePendingUpload}
            onUploadFilesSelected={onUploadFilesSelected}
            onVoiceRecorded={onVoiceRecorded}
            onClearPendingVoiceMessage={onClearPendingVoiceMessage}
            uploadError={uploadError}
            activeUploadProgress={activeUploadProgress}
            messageMaxChars={messageMaxChars}
            onMessageInput={onMessageInput}
            uploadBusy={uploadBusy}
            showUploadMenu={showUploadMenu}
            setShowUploadMenu={setShowUploadMenu}
            uploadMenuRef={uploadMenuRef}
            handleVideoThumbLoadedMetadata={handleVideoThumbLoadedMetadata}
            onComposerHeightChange={(value) => {
              setComposerHeight(Math.max(80, Number(value || 80)));
            }}
            onComposerFocusChange={handleComposerFocusChange}
            composerInputRef={composerInputRef}
            microphonePermissionStatus={microphonePermissionStatus}
            onRequestMicrophonePermission={onRequestMicrophonePermission}
          />
      ) : null}

      {activeChatId ? (
        <div
          className={`pointer-events-none absolute left-1/2 z-30 -translate-x-1/2 transition-all duration-200 ${
            copyToastVisible
              ? "translate-y-0 opacity-100"
              : "translate-y-3 opacity-0"
          }`}
          style={{
            bottom: isDesktop
              ? `${showComposer ? composerHeight + 14 : showChannelMuteFooter ? 86 : 18}px`
              : `calc(${
                  showComposer ? composerHeight + 12 : showChannelMuteFooter ? 84 : 18
                }px + env(safe-area-inset-bottom))`,
          }}
          aria-hidden={!copyToastVisible}
        >
          <div className="inline-flex items-center gap-2 rounded-full border border-emerald-300/70 bg-emerald-500 px-4 py-2 text-xs font-semibold text-white shadow-lg shadow-emerald-500/30">
            <Copy size={14} strokeWidth={2.4} className="icon-anim-pop" />
            {t("common.actions.copied")}
          </div>
        </div>
      ) : null}

      {showChannelMuteFooter ? (
        <div
          className="sticky bottom-0 z-30 flex min-h-[68px] shrink-0 items-center justify-center border-t border-slate-300/80 bg-white px-4 py-3 dark:border-emerald-500/20 dark:bg-slate-900 sm:px-6 md:static md:mt-auto"
          style={{
            paddingBottom: isDesktop
              ? "0.75rem"
              : "max(0.75rem, calc(env(safe-area-inset-bottom) + 0.5rem))",
          }}
        >
          <button
            type="button"
            onClick={() => onToggleChannelMute?.()}
            className="inline-flex h-11 items-center rounded-2xl border border-emerald-200 bg-white px-6 text-sm font-semibold text-emerald-700 transition hover:border-emerald-300 hover:bg-emerald-50 hover:shadow-[0_0_14px_rgba(16,185,129,0.2)] dark:border-emerald-500/30 dark:bg-slate-900 dark:text-emerald-200 dark:hover:bg-emerald-500/10"
          >
            {isChannelMuted ? t("chat.footer.unmute") : t("chat.footer.mute")}
          </button>
        </div>
      ) : null}

      {showJumpToLatestButton ? (
        <button
          type="button"
          onClick={onJumpToLatest}
          className="absolute inline-flex h-11 w-11 items-center justify-center rounded-full border border-emerald-200 bg-white text-emerald-700 shadow-lg transition hover:border-emerald-300 dark:border-emerald-500/30 dark:bg-slate-950 dark:text-emerald-200"
          style={{
            bottom: isDesktop
              ? `${jumpButtonBaseBottomPx}px`
              : `calc(${
                  jumpButtonBaseBottomPx
                }px + env(safe-area-inset-bottom))`,
            right: "0.85rem",
            transform: "none",
          }}
          aria-label={t("chat.jump.backAria")}
        >
          <span className="text-lg leading-none">
            <ArrowDown size={18} className="icon-anim-bob" />
          </span>
          {unreadInChat > 0 ? (
            <span className="absolute -right-1 -top-1 inline-flex h-5 min-w-[20px] items-center justify-center rounded-full bg-emerald-500 px-2 text-[10px] font-bold text-white">
              {unreadInChat > 999 ? formatCompactCount(unreadInChat) : unreadInChat}
            </span>
          ) : null}
        </button>
      ) : null}

      <FocusedMediaModal
        focusedMedia={focusedMedia}
        isDesktop={isDesktop}
        focusVisible={focusVisible}
        closeFocusMedia={closeFocusMedia}
        isMobileTouchDevice={isMobileTouchDevice}
        handleFocusTouchStart={handleFocusTouchStart}
        handleFocusTouchEnd={handleFocusTouchEnd}
        getFocusFrameStyle={getFocusFrameStyle}
        focusedVideoRef={focusedVideoRef}
        toggleFocusedVideoPlay={toggleFocusedVideoPlay}
        handleFocusedVideoLoadedMetadata={handleFocusedVideoLoadedMetadata}
        handleFocusedVideoLoadedData={handleFocusedVideoLoadedData}
        handleFocusedVideoCanPlay={handleFocusedVideoCanPlay}
        handleFocusedVideoError={handleFocusedVideoError}
        focusedMediaLoaded={focusedMediaLoaded}
        onFocusedImageLoad={() => setFocusedMediaLoaded(true)}
        focusedVideoHint={focusedVideoHint}
        focusedVideoDecodeIssue={focusedVideoDecodeIssue}
        focusedVideoPlaying={focusedVideoPlaying}
        focusedVideoMuted={focusedVideoMuted}
        toggleFocusedVideoMute={toggleFocusedVideoMute}
        focusedVideoDuration={focusedVideoDuration}
        focusedVideoTime={focusedVideoTime}
        seekFocusedVideo={seekFocusedVideo}
        formatSeconds={formatSeconds}
        focusExpiryWarning={focusExpiryWarning}
        getFocusAspectRatio={getFocusAspectRatio}
      />
    </section>
  );
}
