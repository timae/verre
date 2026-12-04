import { DashedAddRow } from '@/components/ui/DashedAddRow';
import * as WebBrowser from 'expo-web-browser';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Animated, Image, Keyboard, Linking, Pressable, useWindowDimensions, View, type ViewInstance } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Reanimated, { clamp, Easing as ReEasing, interpolate, ReduceMotion, runOnJS, runOnUI, type SharedValue, useAnimatedProps, useAnimatedRef, useAnimatedStyle, useDerivedValue, useScrollOffset, useSharedValue, withSpring, withTiming } from 'react-native-reanimated';
import { runOnUISync } from 'react-native-worklets';
import Svg, { Path } from 'react-native-svg';

const MorphPath = Reanimated.createAnimatedComponent(Path);
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Avatar } from '@/components/ui/Avatar';
import { Gradient } from '@/components/ui/Gradient';
import { Icon } from '@/components/ui/Icon';
import { Thumb } from '@/components/ui/Thumb';
import { BarTitle, useBarTitleProgress } from '@/components/VBar';
import { GLASS_FILL, GUTTER, HERO_RATIO, HERO_SCRIM, heroBarHeight, TAB_BAR_CLEARANCE, usePhoneTokens } from '@/lib/layout';
import type { RowHandle } from '@/components/profile/lists/ListParts';
import { releaseTarget, type Band } from '@/lib/impressionLayerCore';
import { alpha } from '@/theme/color';
import { StarScore } from '@/components/scoring/StarScore';
import { FullscreenImage } from '@/components/ui/FullscreenImage';
import { VText } from '@/components/ui/VText';
import { type RatingsView, type SessionState, type WireWine } from '@/lib/api/sessions';
import { SheetSearchField } from '@/components/ui/SheetSearchField';
import { measureTopOf, type MeasureTop } from '@/lib/measureTop';
import { DraggableRows, type RowMoveActions } from '@/components/moments/DraggableRows';
import { AnchoredMenu, MenuItem, MenuSeparator } from '@/components/ui/AnchoredMenu';
import { SessionTabs, type SessionTab } from '@/components/moments/SessionTabs';
import { MOMENT_EDIT_HINT, MOMENT_FIELD_MAX, MomentCoverName, type MomentEditApi } from '@/components/moments/MomentEdit';
import { InlineField, LongPressable, markNoShake } from '@/components/ui/InPlaceEdit';
import { DATE_LOCALE } from '@/lib/locale';
import { sessionWhen, kindLabel } from '@/lib/momentFormat';
import { MOMENT_STATUS_CHANGE } from '@/lib/momentVisibilityCopy';
import { motion, radius, springs, useTheme } from '@/theme';
import { NoTopEdgeFade } from '@/components/ui/NoTopEdgeFade';


// The moment screen's layout parts (moved verbatim from
// app/(tabs)/moments/session/[code]/index.tsx, Moment Visibility step-2 plan
// § 4.7: the look-in reuses the cover hero, its bar, the tab swap, the lock
// card). Every declaration is exported; the moment screen imports them back.
// HERO_RATIO/GUTTER now in lib/layout.ts (the cover hero is .hero-bleed-top, a
// full-bleed photo under the status bar; HERO_RATIO is now shared with — and
// equal to — the impression hero's, per Simon's ruling).
// The floating bar collapses (blur bg + title) when the on-photo title scrolls
// under it — a MEASURED threshold (titleBottom − BAR_H), computed in
// CoverHeroLineup, not a magic scroll constant (which mis-fired on a
// proportional-height hero). Mirrors the impression hero's collapse-by-measure.

export type MetaView = SessionState['meta'];

// Blind reveal/hide surface (direct-manipulation redesign, Simon 2026-07-04 —
// ADR-0007, supersedes the two-state reveal MODE): the photo IS the control.
// Hidden → tap arms ("tap again to reveal", 2.5s auto-disarm), second tap
// reveals; revealed → the corner eye hides instantly (the damage-control
// direction stays fastest). Bulk actions + Blind-for-all live in the eye menu
// on the toolbar line under the tabs. Bundled so both layouts take one prop.
// Line-up sort (toolbar menu; mirrors the compare toolbar's model). Scores
// are the VIEWER'S own. Sorting never renumbers — .lu-idx keeps the wine's
// true line-up position via the indexById map.
export type LuSort = 'lineup' | 'top' | 'bottom' | 'unrated';

// The impression layer's landing (build 2, ADR-0011): each layout exposes its
// scroll so a closing layer can bring the current row into view under it and
// fold into it. `band` = the window band rows are seen in (under the pinned
// toolbar, above the tab bar's clearance), null when it can't be measured.
export type LineupScrollApi = {
  band: () => Promise<Band | null>;
  scrollY: () => number;
  maxY: () => number;
  // Instant by default: the layer covers the line-up while it moves.
  scrollTo: (y: number, animated?: boolean) => void;
  // The window y a toolbar pins at (under the tabs): a focused toolbar search
  // is scrolled up to it, so it and its results stay above the keyboard.
  pinTop: () => Promise<number | null>;
};

// A row's measurable handle, keyed by wine id (the profile list's RowHandle:
// `measure` + an inert `face`); the returned function unregisters it.
export type RegisterRow = (wineId: string, handle: RowHandle) => () => void;
// 'lineup' is the DEFAULT state, not a menu row: tapping the active sort
// again toggles it off, back to line-up order (Simon's ruling — same toggle
// in the compare sort menu).
export const LU_SORTS: { key: Exclude<LuSort, 'lineup'>; label: string }[] = [
  { key: 'top', label: 'My highest rated' },
  { key: 'bottom', label: 'My lowest rated' },
  { key: 'unrated', label: 'Not rated first' },
];

// Same forgiving matcher + field set as Compare's impression search; a blind
// stub matches only its displayed "Impression N" label.
export function luSearchHay(wine: WireWine, lineupIndex: number): string {
  if (wine._blind) return `Impression ${lineupIndex + 1}`;
  return [wine.name, wine.producer, wine.vintage, wine.grape, kindLabel(wine), wine.region, wine.country]
    .filter(Boolean)
    .join(' ');
}

export type RevealProps = {
  hostRevealUi: boolean;
  revealBusy: boolean;
  total: number;
  hiddenCount: number;
  blindForEveryone: boolean;
  bfaBusy: boolean;
  /** Wine currently armed for reveal (first tap landed, awaiting confirm). */
  armedId: string | null;
  onThumbTap: (wineId: string) => void;
  onHideOne: (wineId: string) => void;
  onRevealAll: () => void;
  onHideAll: () => void;
  onToggleBlindForEveryone: (next: boolean) => void;
};

// The collapsed HeroTopBar's painted height is `heroBarHeight` (lib/layout.ts,
// shared with the profile's cover bar). The cover-hero sticky pin offset
// derives from it so the tabs/strip pin flush under the bar; overlays then pin
// at PIN_Y = it − 1 (1px overlap) against sub-pixel rounding.


// ── Line-up ⇄ Compare tab transition (paired-slot model, cover-hero layout) ──
// The cover-hero layout replaced Reanimated layout entering/exiting on a
// DUPLICATED, remounting sticky-toolbar node (which produced the status-bar /
// mid-list ghost toolbars — the search-bar glitch) with a single shared
// PROGRESS value that drives two absolutely-positioned, independently-translated
// slots. Semantic progress: 0 = Line-up settled, 1 = Compare settled.
//
//   lineupX  = -p · width          compareX = (1 - p) · width
//
// Both directions fall out of these two formulas with NO direction variable:
// L→C runs p 0→1 (Line-up 0→-w, Compare w→0); C→L runs p 1→0 (Compare 0→w,
// Line-up -w→0). At every settled endpoint the ACTIVE surface is structurally at
// x=0 with a zero transform — no rebase, and measureInWindow/menu anchoring stay
// correct. The whole transition lives between a mount+measure and an
// unmount-the-offscreen-slot; a reversal reuses the still-mounted source.
//
// Invariants (see .local/compare-toolbar-glitch-decision.md):
//  - shared progress is TEMPORARY transition state; only the active slot is
//    mounted at rest, both during a transition, offscreen one dropped on settle.
//  - callbacks (timing + onLayout) are epoch-guarded: a stale/reversed
//    transition must never tear down or overwrite the current one.
//  - keyboard is dismissed + both toolbars close their local menus before a move.
//  - a viewport-width change mid-flight cancels and settles to the destination.
//
// BOTH layouts run on it since the swipe (2026-12-03): the cover layout's
// panes + toolbar slots, and the plain layout's two pane scroll views (which
// need no certify: their toolbars are native-sticky inside each pane, so a tap
// moves one frame after the destination mounted). A FINGER drives the same
// progress (useTabSwipe): `dragBegin` mounts the other pane without a timing,
// the pan writes `progress` on the UI thread, `dragEnd` times the rest of the
// way to the destination (commit) or back, then the usual epoch-guarded settle.
//
// WARM (device pass 2026-12-03, "not smooth yet"): TAB_WARM_MS after the
// content is first there (`ready`), or at the first swipe, both layouts keep
// BOTH panes mounted from then on, Compare's toolbar included (the impression
// layer's neighbours, the profile pager's). Mounting the other pane in the
// frames the finger starts moving, and unmounting it as the slide lands, put a
// whole pane's native views on the UI thread mid-gesture.
export type TabTransition = {
  /** The settled/active tab (also the destination while transitioning; during
   *  a finger drag the tab it started on until the release commits). */
  tab: SessionTab;
  /** The tab the strip draws active: `tab`, or during a drag the side the
   *  finger is past halfway toward (presentation only). */
  labelTab: SessionTab;
  /** Non-null while a swap is armed OR running (both panes mounted). */
  active: { from: SessionTab; to: SessionTab } | null;
  /** 0 = Line-up, 1 = Compare. Driven by withTiming during a transition, by
   *  the finger during a drag. */
  progress: SharedValue<number>;
  /** UI-thread mirror of `active !== null`: a swipe can't start over a move. */
  busy: SharedValue<boolean>;
  /** Monotonic transition generation — guards stale callbacks + measurements. */
  epoch: number;
  /** Both panes stay mounted from now on (TAB_WARM_MS after the content is first there, or a swipe). */
  warm: boolean;
  /** The finger's claim on `progress`: the running pan's id, 0 = none. Decided on the UI thread. */
  dragOwner: SharedValue<number>;
  /** The last run id handed out, shared by every swipe area (the panes, a cover moment's toolbars), so ids never repeat across them. */
  dragSeq: SharedValue<number>;
  /** False while the cover layout's panes aren't both measured: the swipe waits (CoverHeroLineup). */
  paneReady: SharedValue<boolean>;
  /** Claims the screen for the impression layer (no swipe or tap move starts); false = a move is in flight. */
  holdForLayer: () => boolean;
  /** That claim, for the swipe's UI-thread checks. */
  layerHeld: SharedValue<boolean>;
  releaseHold: () => void;
  /** The swipe was switched off: a drag still holding its claim gives it back. */
  abandonDrag: () => void;
  select: (t: SessionTab) => void;
  /** The child calls this when a slot's anchor is measured for `epoch`; when the
   *  measured slot is the pending DESTINATION, the FIRST such call starts
   *  withTiming (mount+measure before motion — the destination never animates
   *  from unmeasured geometry). */
  certifyReady: (slot: SessionTab, epoch: number) => void;
  dragBegin: (id: number, to: SessionTab) => void;
  dragPast: (id: number, past: boolean) => void;
  /** The finger let go; its release spring already runs on the UI thread. */
  dragEnd: (id: number, commit: boolean) => void;
  /** That spring finished. */
  dragLanded: (id: number) => void;
};
const TAB_WARM_MS = 450;
export function useTabTransition(windowW: number, paired: boolean, ready = true, panePresent = true): TabTransition {
  // `tab` / `active` with synchronous JS mirrors: the native callbacks (a pan's
  // begin / end / landing, a tap) can arrive back to back before React
  // commits, and must see each other's decisions, not the last render's.
  const [tab, setTabState] = useState<SessionTab>('lineup');
  // `active` is set while a swap is armed (measuring) or running.
  const [active, setActiveState] = useState<{ from: SessionTab; to: SessionTab } | null>(null);
  const tabRef = useRef<SessionTab>('lineup');
  const moveRef = useRef<{ from: SessionTab; to: SessionTab } | null>(null);
  const setTab = useCallback((next: SessionTab) => { tabRef.current = next; setTabState(next); }, []);
  const setActive = useCallback((next: { from: SessionTab; to: SessionTab } | null) => { moveRef.current = next; setActiveState(next); }, []);
  const [epoch, setEpoch] = useState(0);
  const progress = useSharedValue(0);
  // Who may move `progress` is decided on the UI thread (Codex 2026-12-03): a
  // pan claims `dragOwner` there before its first write and keeps it until JS
  // has recorded its release; a tap or the impression layer claims there too.
  // 🔒 Every write this hook makes from JS goes through `runOnUISync`: a sync
  // call runs ahead of queued async writes, so mixing the two reorders them
  // (a queued timing could restart after a settle). `busy` is set by a claim
  // and cleared only by `settle` (an effect on `active` missed a begin + end +
  // settle batched into one commit: null → null).
  const busy = useSharedValue(false);
  const dragOwner = useSharedValue(0);
  const dragSeq = useSharedValue(0);
  const held = useSharedValue(false);
  const paneReady = useSharedValue(false);
  const [dragLabel, setDragLabel] = useState<SessionTab | null>(null);
  const [warm, setWarm] = useState(false);
  // Counted from the first content (`ready`), not the hook's mount: a cold open
  // whose poll takes longer would otherwise mount both panes in the commit
  // that first paints the moment.
  useEffect(() => {
    if (!ready || warm) return;
    const t = setTimeout(() => setWarm(true), TAB_WARM_MS);
    return () => clearTimeout(t);
  }, [ready, warm]);
  const dragRef = useRef<{ id: number; from: SessionTab; to: SessionTab; epoch: number } | null>(null);
  const landingRef = useRef<{ id: number; epoch: number; to: SessionTab } | null>(null);
  const epochRef = useRef(0);
  const runningEpochRef = useRef(-1); // the epoch withTiming has been kicked for
  // A cover tap waiting to measure its destination; `fromProgress` = where
  // `progress` is parked meanwhile.
  const pendingRef = useRef<{ to: SessionTab; epoch: number; fromProgress: number } | null>(null);
  const settleJS = useCallback((to: SessionTab) => {
    pendingRef.current = null;
    dragRef.current = null;
    landingRef.current = null;
    setDragLabel(null);
    setTab(to);
    setActive(null);
  }, [setTab, setActive]);
  // Structural settle: land progress on the semantic endpoint and end the move
  // (active=null), every claim released. Before the warm-up the offscreen slot
  // unmounts with `active`; once warm both stay mounted.
  const settle = useCallback((to: SessionTab) => {
    settleJS(to);
    runOnUISync((target: number) => {
      'worklet';
      progress.value = target;
      dragOwner.value = 0;
      busy.value = false;
    }, to === 'compare' ? 1 : 0);
  }, [settleJS, progress, dragOwner, busy]);
  const settleIfCurrent = useCallback((cbEpoch: number, cbTo: SessionTab) => {
    if (cbEpoch !== epochRef.current) return; // a newer transition superseded us
    settle(cbTo);
  }, [settle]);
  // A tap runs the whole width on the house slide (a finger's release is the
  // swipe's own spring, started on the UI thread: useTabSwipe).
  const startTiming = useCallback((to: SessionTab, forEpoch: number) => {
    if (forEpoch !== epochRef.current) return;
    runningEpochRef.current = forEpoch;
    runOnUISync((target: number, run: number, dest: SessionTab) => {
      'worklet';
      progress.value = withTiming(target, { duration: motion.dur3, reduceMotion: ReduceMotion.System }, (finished) => {
        'worklet';
        if (!finished) return; // cancelled by a reversal — that reversal owns the next settle
        runOnJS(settleIfCurrent)(run, dest);
      });
    }, to === 'compare' ? 1 : 0, forEpoch, to);
  }, [progress, settleIfCurrent]);
  const select = useCallback((to: SessionTab) => {
    const active = moveRef.current;
    const from = active ? active.to : tabRef.current; // reversal: the current destination becomes the new source
    // No panes to move (a lock, a fatal view, still loading), a finger owns the
    // move, or already going there (a second press on the tab sliding in: it
    // keeps its own certify or slide, never a jump; Codex 2026-12-03).
    if (!panePresent || dragRef.current || to === from) return;
    // Claimed on the UI thread, where the swipe decides, in one step: a finger
    // already on it wins; from here on no swipe can start into this move.
    const fromProgress = runOnUISync(() => {
      'worklet';
      if (dragOwner.value !== 0 || held.value) return null;
      busy.value = true;
      return progress.value;
    });
    if (fromProgress === null) return;
    landingRef.current = null;
    Keyboard.dismiss(); // a focused search field must not survive the move
    const nextEpoch = epochRef.current + 1;
    const wasRunning = runningEpochRef.current === epochRef.current && !!active;
    epochRef.current = nextEpoch;
    setEpoch(nextEpoch);
    // Menus are suppressed at RENDER time by `active !== null` (set below) — no
    // signal needed; the menu is force-unmounted in the same arm commit.
    setTab(to);
    // Reversal WHILE running: the destination is already mounted + measured, so
    // start immediately from the current progress (no re-arming, no measure wait).
    if (wasRunning) {
      pendingRef.current = null;
      setActive({ from, to });
      startTiming(to, nextEpoch);
      return;
    }
    // Plain (no-cover) layout: nothing to certify (its toolbars are native-sticky
    // inside each pane). Mount both, move one frame later so the destination is
    // drawn before it slides in. `paired` is read from props via the callback
    // deps — no render-written ref (codex R4.P2).
    if (!paired) {
      pendingRef.current = null;
      setActive({ from, to });
      requestAnimationFrame(() => startTiming(to, nextEpoch));
      return;
    }
    // Cold/first arm: mount both, DEFER withTiming until certifyReady confirms the
    // destination measured for this epoch (mount → close menus → measure → move).
    pendingRef.current = { to, epoch: nextEpoch, fromProgress };
    setActive({ from, to });
  }, [panePresent, paired, startTiming, setTab, setActive, busy, dragOwner, held, progress]);
  // A drag JS doesn't take, or one whose area went away: take back ITS claim
  // (only while it still holds it, so no other run is touched). Its own move
  // (or none) ends where the tabs say; another move (a tap's, unreachable while
  // the UI thread arbitrates) is left running: back at its source while it
  // waits to measure, else its slide restarts from where the drag left it.
  const restoreAfterDrag = useCallback((id: number) => {
    const move = moveRef.current;
    const other = move !== null && dragRef.current?.id !== id;
    const rest = !other ? (tabRef.current === 'compare' ? 1 : 0) : pendingRef.current?.fromProgress ?? null;
    const revoked = runOnUISync((owner: number, place: boolean, target: number, idle: boolean) => {
      'worklet';
      if (dragOwner.value !== owner) return false;
      dragOwner.value = 0;
      if (place) progress.value = target;
      if (idle) busy.value = false;
      return true;
    }, id, rest !== null, rest ?? 0, !other);
    if (!revoked) return;
    if (other) {
      if (rest === null) startTiming(move.to, epochRef.current);
      return;
    }
    epochRef.current += 1;
    setEpoch(epochRef.current);
    settleJS(tabRef.current);
  }, [settleJS, startTiming, progress, dragOwner, busy]);
  // A finger's move: both panes mounted, no timing, no certify (the toolbar
  // slot stays hidden until measured, as on a tap). The pan claimed it on the
  // UI thread already; JS records it (if the claim is still its own).
  const dragBegin = useCallback((id: number, to: SessionTab) => {
    if (!runOnUISync((owner: number) => {
      'worklet';
      return dragOwner.value === owner;
    }, id)) return;
    const from = tabRef.current;
    if (moveRef.current || dragRef.current || to === from) { restoreAfterDrag(id); return; }
    setWarm(true); // a swipe before the warm-up: both stay mounted from now on
    Keyboard.dismiss();
    const nextEpoch = epochRef.current + 1;
    epochRef.current = nextEpoch;
    setEpoch(nextEpoch);
    pendingRef.current = null;
    landingRef.current = null;
    dragRef.current = { id, from, to, epoch: nextEpoch };
    setActive({ from, to });
  }, [dragOwner, restoreAfterDrag, setActive]);
  const dragPast = useCallback((id: number, past: boolean) => {
    const d = dragRef.current;
    if (d?.id === id) setDragLabel(past ? d.to : d.from);
  }, []);
  // The release: its spring already runs on the UI thread (no JS round trip
  // before the slide carries on); JS records where it is going, then lets go
  // of the claim. `active` names it like any running move, so a tap after
  // this reverses it.
  const dragEnd = useCallback((id: number, commit: boolean) => {
    const d = dragRef.current;
    if (!d || d.id !== id || d.epoch !== epochRef.current) { restoreAfterDrag(id); return; }
    dragRef.current = null;
    setDragLabel(null);
    const to = commit ? d.to : d.from;
    runningEpochRef.current = d.epoch;
    landingRef.current = { id, epoch: d.epoch, to };
    setTab(to); // the source again on a cancel
    setActive(commit ? { from: d.from, to: d.to } : { from: d.to, to: d.from });
    runOnUISync((owner: number) => {
      'worklet';
      if (dragOwner.value === owner) dragOwner.value = 0;
    }, id);
  }, [restoreAfterDrag, setTab, setActive, dragOwner]);
  const dragLanded = useCallback((id: number) => {
    const l = landingRef.current;
    if (!l || l.id !== id) return; // a tap reversed it (its own settle follows)
    landingRef.current = null;
    settleIfCurrent(l.epoch, l.to);
  }, [settleIfCurrent]);
  // The swipe was switched off (a lock took its area away, editing, the
  // layer): a drag still holding its claim gives it back and the panes rest.
  const abandonDrag = useCallback(() => {
    const id = runOnUISync(() => {
      'worklet';
      return dragOwner.value;
    });
    if (id !== 0) restoreAfterDrag(id);
  }, [dragOwner, restoreAfterDrag]);
  // The impression layer opens only when no move is in flight, and no swipe
  // or tap move starts until it has gone (its own gate takes over once open).
  const holdForLayer = useCallback(() => runOnUISync(() => {
    'worklet';
    if (busy.value || dragOwner.value !== 0) return false;
    held.value = true;
    return true;
  }), [busy, dragOwner, held]);
  const releaseHold = useCallback(() => {
    runOnUISync(() => {
      'worklet';
      held.value = false;
    });
  }, [held]);
  const certifyReady = useCallback((slot: SessionTab, readyEpoch: number) => {
    const p = pendingRef.current;
    if (!p || p.epoch !== readyEpoch || p.to !== slot) return; // not the pending destination
    pendingRef.current = null;
    startTiming(p.to, p.epoch);
  }, [startTiming]);
  // A viewport-width change invalidates every ±width offset in flight; a
  // change of layout (the cover photo added or removed) or the panes going
  // away (a lock, a fatal view) a move waiting for a measurement that will
  // never come, or a drag on an area that is gone → a new epoch, and
  // everything rests where the tabs say (Codex 2026-12-03).
  const lastLayout = useRef({ windowW, paired, panePresent });
  useLayoutEffect(() => {
    const last = lastLayout.current;
    if (last.windowW === windowW && last.paired === paired && last.panePresent === panePresent) return;
    lastLayout.current = { windowW, paired, panePresent };
    epochRef.current += 1;
    setEpoch(epochRef.current);
    settle(tabRef.current);
  }, [windowW, paired, panePresent, settle]);
  return { tab, labelTab: dragLabel ?? tab, active, progress, busy, epoch, warm, dragOwner, dragSeq, paneReady, holdForLayer, layerHeld: held, releaseHold, abandonDrag, select, certifyReady, dragBegin, dragPast, dragEnd, dragLanded };
}

// The finger swipe between Line-up and Compare (ruled 2026-12-03): a pan on
// the pane area (never the photo or the tabs) moves the same `progress` a tab
// tap's timing moves, so only the content under the tabs slides. It goes only
// toward the other tab (Line-up: left, Compare: right), activates after
// TAB_SWIPE_ACTIVATE sideways and fails on TAB_SWIPE_FAIL_Y vertical first (the
// list scrolls), never starts within TAB_SWIPE_EDGE_GUARD of the left edge (the
// back swipe), nor while a move runs or with a second finger. Past
// PAGE_COMMIT_FRACTION of the width or a flick finishes the move
// (`releaseTarget`, the impression layer's rule); anything else returns. A row
// lifted for reordering (its pan, activated after the hold) cancels this one.
// One hook call per swipe AREA (RNGH: "Using the same gesture instance across
// multiple GestureDetectors is not possible"; a shared one swiped on one
// toolbar only): the panes, and on a cover moment each toolbar overlay, which
// sit outside the
// pane area (ruled 2026-12-04: a swipe on the toolbar row switches tabs there
// too, as the plain layout's in-pane toolbar always did). The areas share the
// claim (`dragOwner`) and the run ids (`dragSeq`); each keeps its own run.
// The JS callbacks go through refs so the gesture object stays the same during
// a drag (a changed `enabled` would cancel it: keep it off the drag's state).
// The app's drag-vs-scroll intent numbers (ScoreInput, the native-first
// input ruling): sideways before UIScrollView's own ~10 pt start, so a
// slightly diagonal swipe isn't taken by the list.
const TAB_SWIPE_ACTIVATE = 6;
const TAB_SWIPE_FAIL_Y = 8;
const TAB_SWIPE_EDGE_GUARD = 24;
// The builder API's pan (GH 3's own `PanGesture` names the hook API's type).
export type TabSwipeGesture = ReturnType<typeof Gesture.Pan>;
export function useTabSwipe(transition: TabTransition, width: number, enabled: boolean, paired: boolean): TabSwipeGesture {
  const { progress, busy, dragOwner, dragSeq: seq, paneReady, layerHeld } = transition;
  const toCompare = transition.tab === 'lineup';
  const latest = useRef(transition);
  useLayoutEffect(() => { latest.current = transition; }, [transition]);
  // Switched off mid-drag (a lock takes the area away in the same commit, so
  // the gesture's own end never comes): give the claim back.
  useEffect(() => { if (!enabled) latest.current.abandonDrag(); }, [enabled]);
  const begin = useCallback((id: number, to: SessionTab) => latest.current.dragBegin(id, to), []);
  const past = useCallback((id: number, p: boolean) => latest.current.dragPast(id, p), []);
  const end = useCallback((id: number, commit: boolean) => latest.current.dragEnd(id, commit), []);
  const landed = useCallback((id: number) => latest.current.dragLanded(id), []);
  const owns = useSharedValue(0);
  const over = useSharedValue(false);
  return useMemo(() => {
    const from = toCompare ? 0 : 1;
    // Let go: the house RELEASE spring (the impression pager's / close's)
    // starts HERE, on the UI thread, carrying the finger's speed toward the
    // destination (a speed away from it dropped, like the close's): no JS
    // round trip between the finger and the slide. JS hears first (`end`, so
    // it knows the run before the spring can land, and lets go of the claim
    // once it has recorded it), then `landed`.
    const release = (commit: boolean, velocity: number) => {
      'worklet';
      const id = owns.value;
      owns.value = 0;
      if (id === 0 || dragOwner.value !== id) return;
      runOnJS(end)(id, commit);
      const target = commit ? 1 - from : from;
      const toward = target > progress.value ? Math.max(0, velocity) : Math.min(0, velocity);
      progress.value = withSpring(target, { ...springs.release, velocity: toward, reduceMotion: ReduceMotion.System }, (finished) => {
        'worklet';
        if (finished) runOnJS(landed)(id);
      });
    };
    return Gesture.Pan()
      .enabled(enabled)
      .hitSlop({ left: -TAB_SWIPE_EDGE_GUARD })
      .activeOffsetX(toCompare ? -TAB_SWIPE_ACTIVATE : TAB_SWIPE_ACTIVATE)
      .failOffsetX(toCompare ? TAB_SWIPE_ACTIVATE : -TAB_SWIPE_ACTIVATE)
      .failOffsetY([-TAB_SWIPE_FAIL_Y, TAB_SWIPE_FAIL_Y])
      .onTouchesDown((e, sm) => {
        if (busy.value || dragOwner.value !== 0 || layerHeld.value || (paired && !paneReady.value) || e.numberOfTouches > 1) sm.fail();
      })
      .onStart(() => {
        // The claim, on the UI thread before the first write: nothing else in
        // flight (a tap's move, the layer's hold, another run), the panes at
        // rest where this gesture starts (a stale gesture object can't drive).
        if (busy.value || dragOwner.value !== 0 || layerHeld.value || (paired && !paneReady.value) || progress.value !== from) return;
        const id = seq.value + 1;
        seq.value = id;
        owns.value = id;
        dragOwner.value = id;
        busy.value = true;
        over.value = false;
        runOnJS(begin)(id, toCompare ? 'compare' : 'lineup');
      })
      .onUpdate((e) => {
        const id = owns.value;
        if (id === 0 || dragOwner.value !== id) return;
        const p = clamp(from - e.translationX / width, 0, 1);
        progress.value = p;
        const beyond = Math.abs(p - from) > 0.5;
        if (beyond !== over.value) {
          over.value = beyond;
          runOnJS(past)(id, beyond);
        }
      })
      .onEnd((e, success) => {
        // progress = from - translationX / width, so its speed is -velocityX / width
        release(success && releaseTarget(e.translationX, e.velocityX, width, toCompare ? 1 : -1, true) !== 0, success ? -e.velocityX / width : 0);
      })
      .onFinalize(() => {
        release(false, 0);
      });
  }, [enabled, paired, toCompare, width, busy, progress, dragOwner, paneReady, layerHeld, seq, owns, over, begin, past, end, landed]);
}

// The swipe's detector, or the child alone where a layout has none (the look-in).
export function TabSwipeArea({ gesture, children }: { gesture?: TabSwipeGesture; children: React.ReactElement }) {
  return gesture ? <GestureDetector gesture={gesture}>{children}</GestureDetector> : children;
}


// 02b·10 cover-hero body. The immersive design (full-bleed photo under the
// status bar + a floating bar that collapses to a solid title bar) is LOCKED;
// only the implementation differs from the mock.
//
// 📖 Full recipe + the dead ends that cost ~5 attempts + the library survey:
//    docs/design/patterns/collapsing-hero-sticky-subheaders.md
//    Opaque-bar rationale: docs/design/decisions/0003-collapsed-bars-opaque.md
//    (Read those before building a NEW hero screen, e.g. the feed cards.)
//
// Sticky tabs + toolbar use the "Dynamic Overlay" pattern (an absolute copy
// tracks scrollY on the UI thread — over contentInset/native-sticky, which
// can't pin BELOW an absolute bar and diverge on Android/New-Arch):
//   - INLINE flow (design .hero-sticky + tBlindHost): photo → TABS → pane region.
//     The pane region holds both panes (Line-up: ovc → toolbar spacer →
//     rows/footer; Compare: toolbar spacer → CompareBody) at their at-rest
//     positions. Tabs sit above; each toolbar has its OWN anchor (Line-up below
//     ovc, Compare directly below tabs). Inline toolbar presence is an INERT
//     SPACER only — the interactive toolbar lives in the overlay.
//   - TABS overlay: one absolute copy, invisible/non-interactive until its inline
//     copy reaches the pin line (tabsStuck), then the pinned copy.
//   - TOOLBAR overlays: ONE live copy of each toolbar, ALWAYS visible, riding
//     Y = max(anchorTop − scrollY, floor) (floor = PIN_Y + tabsH). No opacity
//     gate — the inline copy is a spacer, so nothing else shows the toolbar.
//   - Line-up ⇄ Compare is a PAIRED-SLOT horizontal swap: both panes AND both
//     toolbar overlays translate by the shared progress (lineupX = -p·w,
//     compareX = (1-p)·w), preserving the synchronized push seam without a
//     duplicated/remounting sticky node (the old approach's search-bar glitch —
//     see useTabTransition + .local/compare-toolbar-glitch-decision.md).
//   - collapse is driven by a MEASURED threshold (the photo title's bottom vs
//     the bar bottom), like the impression hero — not a magic scroll constant,
//     so a proportional-height hero collapses at the right point with one title.
//
// react-native-screens defense (unchanged): the zero-size collapsable={false}
// dead-end first sibling stops RNSScreen's subviews[0] finder from flipping
// contentInsetAdjustmentBehavior never→automatic. Reanimated.ScrollView wraps a
// real ScrollView (still a UIScrollView), so the dead-end still applies.
export function CoverHeroLineup({
  meta, coverUrl, edit, scrollByRef, bottomPad, lock, wines, indexById, luNarrowed, toolbar, reorder, ratings, myIdentityId, canAdd, windowH, windowW, ovc, reveal, transition, onSelectTab, compare, compareRail, noTabs, onCollapsedChange, onPressWine, onAdd,
  renderRow, empty, lockCard, registerRow, scrollApiRef, tabSwipe, toolbarSwipes,
}: {
  /** Only the name is read (the look-in passes just that). */
  meta: Pick<NonNullable<MetaView>, 'name'>;
  coverUrl: string;
  /** A host's in-place edit (MomentEdit.tsx): the cover + name hold, the inert rest. */
  edit?: MomentEditApi;
  /** Installed here: the edit keeps the focused field above the keyboard. */
  scrollByRef: React.RefObject<((dy: number) => void) | null>;
  /** The list's bottom padding (the pill clearance, more while editing). */
  bottomPad: number;
  lock: number | null;
  wines: WireWine[] | null;
  /** True line-up position per wine id (rows arrive search/sort-transformed). */
  indexById: Map<string, number>;
  /** A search query is narrowing the rows (drives the empty copy). */
  luNarrowed: boolean;
  /** null = no line-up toolbar at all (the look-in, Moment Visibility T8). */
  toolbar: LuToolbarProps | null;
  reorder: { enabled: boolean; denied: boolean; deniedNote: string; onCommit: (orderedIds: string[]) => boolean; onDenied: () => void };
  ratings: RatingsView | null;
  myIdentityId: string;
  canAdd: boolean;
  windowH: number;
  windowW: number;
  ovc: React.ReactNode;
  reveal: RevealProps;
  /** Paired-slot tab transition (see useTabTransition) — drives the horizontal
   *  swap of both the toolbar slots and the panes off one shared progress. */
  transition: TabTransition;
  onSelectTab: (t: SessionTab) => void;
  /** The Compare tab's content — the Compare pane. */
  compare: React.ReactNode;
  /** The compare toolbar (People + sort + search). Rides the Compare toolbar slot. */
  compareRail: React.ReactNode;
  /** No Line-up ⇄ Compare tabs (the look-in, ruled 2026-11-24: each bottle's
   *  page carries its compare card): the panel keeps only its rounded overlap
   *  over the photo, nothing pins under the bar, the Line-up is the only pane. */
  noTabs?: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
  onPressWine: (wineId: string) => void;
  onAdd: () => void;
  // The look-in's seams (Moment Visibility step-2 plan § 4.7); the moment
  // screen passes none of them. A row of its own (no reveal, no drag), its
  // empty line, and a lock card of its own (a hidden line-up without a time).
  renderRow?: (wine: WireWine, index: number) => React.ReactNode;
  empty?: React.ReactNode;
  lockCard?: React.ReactNode;
  /** The impression layer's row handles + this layout's scroll (the moment screen only). */
  registerRow?: RegisterRow;
  scrollApiRef?: React.RefObject<LineupScrollApi | null>;
  /** The finger swipe between the tabs (useTabSwipe), on the pane region. */
  tabSwipe?: TabSwipeGesture;
  /** The same swipe on each toolbar overlay (more useTabSwipe calls: one gesture object per detector, never shared). */
  toolbarSwipes?: { lineup: TabSwipeGesture; compare: TabSwipeGesture };
}) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const phone = usePhoneTokens();
  const [fullscreen, setFullscreen] = useState(false);
  const heroH = Math.round(windowH * HERO_RATIO);
  // Scrim stops scaled to the VISIBLE region (the container runs radius.xl
  // past the seam) so the darkening behind the title is unchanged; past the
  // last stop the darkest colour continues into the underlap/notches.
  const scrimEnd = heroH / (heroH + radius.xl);
  const BAR_CONTROL = phone.size('heroAction');
  const BAR_H = heroBarHeight(insets.top, BAR_CONTROL);
  const rows = useMemo(() => wines ?? [], [wines]);
  const tab = transition.tab;
  const active = transition.active;
  // Which slots/panes are mounted: the active one always; both mid-transition;
  // both from the moment the transition is warm (a swipe must not mount one,
  // useTabTransition). A look-in has no tabs: its line-up alone, as before.
  const keepBoth = transition.warm && !noTabs;
  // Under a lock neither pane is drawn (the lock card is): never counted as
  // mounted, so the mount gens see the unlock as the fresh mount it is.
  const showLineup = !lock && (keepBoth || (!active ? tab === 'lineup' : true));
  const showCompare = !lock && (keepBoth || (!active ? tab === 'compare' : true));
  // Interaction + a11y gate: ONLY the SETTLED tab's pane/toolbar is touchable and
  // in the a11y tree. While a swap is in flight NEITHER is interactive — a moving
  // (and, under the synchronous-props fast path, shadow-tree-misaligned) control
  // must not receive taps or expose itself to VoiceOver (codex P1).
  const settledLineup = !active && tab === 'lineup';
  const settledCompare = !active && tab === 'compare';
  // A toolbar exists on the line-up whenever line-up content is present + unlocked.
  const showLineupToolbar = !lock && showLineup && toolbar !== null;
  const showCompareToolbar = !lock && showCompare && !!compareRail;

  // UI-thread scroll position for the overlay translates.
  const aref = useAnimatedRef<Reanimated.ScrollView>();
  const scrollY = useScrollOffset(aref);
  // Max scrollable offset — the drag auto-scroll clamp.
  const heroMaxScroll = useSharedValue(0);
  const heroContentH = useRef(0);
  const heroViewportH = useRef(0);
  const rowById = useMemo(() => new Map(rows.map((w) => [w.id, w] as const)), [rows]);
  const progress = transition.progress;
  // ── Horizontal paired-slot offsets (semantic progress, see useTabTransition).
  // lineupX = -p·w, compareX = (1-p)·w — both settled endpoints land the active
  // surface at x=0 with a zero transform. Transform-only worklets (fast-path).
  const lineupX = useDerivedValue(() => -progress.value * windowW);
  const compareX = useDerivedValue(() => (1 - progress.value) * windowW);

  // Content-Y of the inline tabs — unchanged single sticky element (tabs are NOT
  // swapped; they sit above both panes). Measured on a direct scroll child.
  const tabsTop = useSharedValue(0);
  const [tabsTopJS, setTabsTopJS] = useState(0);
  const tabsH = useSharedValue(0); // shared-value only — the toolbar floor reads it on the UI thread
  // Content-Y of each toolbar's INERT inline spacer. The two toolbars sit at
  // DIFFERENT rest positions (Line-up below ovc; Compare directly below tabs),
  // so each has its own vertical anchor. Both clamp to the same pinned floor.
  // ⚠️ Anchors are paneRegionTop + spacerLocalY (the spacer is nested inside a
  // horizontally-translated pane, so its raw layout.y is pane-relative — see
  // measurement below). Epoch-tagged so a stale/reversed measurement can't
  // overwrite the live one.
  // Each anchor carries its measurement EPOCH (a shared value read by the
  // worklet), so the toolbar shows only when its geometry belongs to the CURRENT
  // generation — a coherent-but-stale anchor from a prior mount is treated as
  // unmeasured (opacity 0) until re-certified for this epoch (codex P1). The
  // parent Y and each spacer's local Y are cached so the anchor recomputes when
  // EITHER changes, not just on a spacer relayout (codex P2).
  const lineupStripTop = useSharedValue(0);
  const compareStripTop = useSharedValue(0);
  // Validity is keyed on a per-slot MOUNT GENERATION, NOT the transition epoch: a
  // slot's anchor is valid while the slot stays mounted, and a transition (epoch
  // bump) must NOT invalidate the continuously-mounted source (codex R2-1). Each
  // anchor stamps the mount-gen it was measured under; the opacity worklet shows
  // the toolbar only when its stamp equals the slot's CURRENT mount-gen. A
  // remounted destination gets a new gen → its old anchor is stale until
  // re-measured; the source's gen is unchanged → it stays visible.
  // The anchor's stamp is a SharedValue (written only from onLayout callbacks —
  // never during render). The slot's CURRENT gen is a plain render value captured
  // in the worklet closure (NOT mirrored into a SharedValue during render, which
  // reanimated warns against + is unsafe for an abandoned render — codex R3.1).
  const lineupStripGen = useSharedValue(-1);
  const compareStripGen = useSharedValue(-1);
  // parentY starts UNMEASURED (-1, not 0 — a real region top is never 0 under the
  // hero photo, and 0 is a valid-looking value that would defeat the guard).
  const paneRegionTopRef = useRef(-1);
  const lineupSpacerYRef = useRef(-1);
  const compareSpacerYRef = useRef(-1);
  // Per-slot: the mount-gen its anchor was last measured under (JS mirror driving
  // the readiness gate).
  const lineupMeasGenRef = useRef(-1);
  const compareMeasGenRef = useRef(-1);
  // ── Per-slot MOUNT GENERATION, resolved DURING RENDER (before any layout
  // callback or visibility evaluation — codex R2-1) but IDEMPOTENTLY (this app
  // runs the React Compiler + react 19, so render may run more than once; a
  // self-incrementing `ref += 1` during render would double-count). The gen is
  // derived as committedGen + (this render is a fresh mount ? 1 : 0); the
  // committed base is advanced only in a post-commit effect. Same value for
  // repeated renders of the same inputs.
  const committedMountRef = useRef<{ lineup: boolean; compare: boolean }>({ lineup: false, compare: false });
  const committedGenRef = useRef<{ lineup: number; compare: number }>({ lineup: 0, compare: 0 });
  const lineupNewMount = showLineup && !committedMountRef.current.lineup;
  const compareNewMount = showCompare && !committedMountRef.current.compare;
  const lineupGen = committedGenRef.current.lineup + (lineupNewMount ? 1 : 0);
  const compareGen = committedGenRef.current.compare + (compareNewMount ? 1 : 0);
  // No destructive render-time cache reset (it could clobber a measurement that
  // landed between two renders of the same mount). Instead the cache is
  // self-invalidating BY GEN: a cached spacerY / anchor stamped under an OLD gen
  // is ignored (readiness + the opacity worklet both require gen match), so a
  // fresh mount's anchor is invalid until it re-measures under the new gen.
  // The render-captured gens (lineupGen/compareGen) are passed EXPLICITLY into
  // the layout callbacks + readiness — never read back from a render-written
  // "latest" ref (codex R4.P2: an interrupted render could leave such a ref
  // holding an uncommitted value that a committed-tree callback then observes).
  const renderEpoch = transition.epoch;
  // Advance the committed base once the mount is committed (post-paint). Safe to
  // run repeatedly: it only moves the base forward to match the current gen.
  useEffect(() => {
    committedMountRef.current = { lineup: showLineup, compare: showCompare };
    committedGenRef.current = { lineup: lineupGen, compare: compareGen };
  }, [showLineup, showCompare, lineupGen, compareGen]);
  // Measured heights of each toolbar slot — the inert inline spacer mirrors this
  // so the flow reserves the toolbar's space at its anchor.
  // Stamped with the mount gen they were measured under: after a lock round
  // trip the spacer still starts at the old height (no collapse), but only the
  // NEW toolbar's measurement makes the slot ready (Codex 2026-12-03).
  const [lineupBar, setLineupBar] = useState({ gen: -1, height: 0 });
  const [compareBar, setCompareBar] = useState({ gen: -1, height: 0 });
  const lineupToolbarH = lineupBar.height;
  const compareToolbarH = compareBar.height;
  // Bumped whenever an anchor is (re)measured — lets the readiness effect re-run
  // certification once a late input (toolbar height, parent Y) lands.
  const [measTick, setMeasTick] = useState(0);
  // A slot's readiness against an EXPLICIT gen: parent measured, its own anchor
  // measured for that gen, and its toolbar height known. (Menus are already closed
  // — the render-time suppression removed them in the arm commit.)
  // A look-in has no line-up toolbar (`toolbar: null`): its slot is ready once
  // measured. A boolean dependency, so the moment's own fresh `toolbar` object
  // each render changes nothing here (review r1).
  const noLineupToolbar = toolbar === null;
  const slotReady = useCallback((slot: SessionTab, gen: number) => {
    if (paneRegionTopRef.current < 0) return false;
    if (slot === 'lineup') return lineupMeasGenRef.current === gen && (noLineupToolbar || (lineupBar.gen === gen && lineupBar.height > 0));
    return compareMeasGenRef.current === gen && compareBar.gen === gen && compareBar.height > 0;
  }, [lineupBar, compareBar, noLineupToolbar]);
  // Stamp an anchor from cached parent-Y + spacer-local-Y under the EXPLICIT gen
  // (passed by the caller from its render capture), then certify if the slot is
  // now fully ready. `certify` is false on the re-stamp path (reused cached
  // geometry must not start motion — only a genuine fresh onLayout does).
  const writeAnchor = useCallback((slot: SessionTab, spacerY: number, certify: boolean, gen: number, epoch: number) => {
    if (slot === 'lineup') { lineupSpacerYRef.current = spacerY; } else { compareSpacerYRef.current = spacerY; }
    if (spacerY < 0 || paneRegionTopRef.current < 0) return;
    const top = paneRegionTopRef.current + spacerY;
    if (slot === 'lineup') { lineupStripTop.value = top; lineupStripGen.value = gen; lineupMeasGenRef.current = gen; }
    else { compareStripTop.value = top; compareStripGen.value = gen; compareMeasGenRef.current = gen; }
    if (certify) {
      if (slotReady(slot, gen)) transition.certifyReady(slot, epoch);
      setMeasTick((n) => n + 1); // re-check via the effects (a toolbar height pending; the swipe's readiness)
    }
  }, [lineupStripTop, compareStripTop, lineupStripGen, compareStripGen, slotReady, transition]);
  // Re-attempt certification once a late readiness input lands (toolbar height or
  // a re-measure). Uses the render-captured gens/epoch. The hook ignores calls for
  // a non-pending-destination slot, so trying both is safe.
  useEffect(() => {
    if (slotReady('lineup', lineupGen)) transition.certifyReady('lineup', renderEpoch);
    if (slotReady('compare', compareGen)) transition.certifyReady('compare', renderEpoch);
  }, [measTick, lineupGen, compareGen, renderEpoch, slotReady, transition]);
  // The swipe waits until both panes are mounted AND measured (a tap waits on
  // its own certify): before that Compare's toolbar spacer would grow mid-slide
  // and push the cards down (Codex 2026-12-03, the first-swipe report). Only
  // the first ~half second after the content shows, and after an unlock.
  const paneReady = transition.paneReady;
  useLayoutEffect(() => {
    paneReady.value = showLineup && showCompare && slotReady('lineup', lineupGen) && slotReady('compare', compareGen);
  }, [paneReady, showLineup, showCompare, slotReady, lineupGen, compareGen, measTick]);
  useLayoutEffect(() => () => { paneReady.value = false; }, [paneReady]);
  // (Mount-continuity is resolved DURING RENDER above — no post-commit effect,
  // so a continuously-mounted source is never briefly hidden by a stale gen, and
  // a fresh destination onLayout can't be clobbered by a later effect. The
  // reversal-while-running source keeps its unchanged gen + anchor stamp, so its
  // opacity stays valid with no re-stamp.)
  // Content-Y of the photo title's bottom — drives the measured collapse.
  const [titleBottom, setTitleBottom] = useState(heroH); // sane default pre-measure
  // The tabs overlay still opacity-swaps with its inline copy at the pin line.
  const [tabsStuck, setTabsStuck] = useState(false);
  const collapsedRef = useRef(false);
  const [pulled, setPulled] = useState(false);
  const pulledRef = useRef(false);
  const lastYRef = useRef(0);
  // Pane heights feed the transition-only minHeight reserve (max(source,dest))
  // so a taller source sliding out doesn't shrink the region mid-swap. At rest
  // the active pane is in flow, so no reserve is needed (a shorter dest just
  // lets the ScrollView clamp its offset after settle — verify on device).
  const [lineupPaneH, setLineupPaneH] = useState(0);
  const [comparePaneH, setComparePaneH] = useState(0);

  // Pin 1px UNDER the bar's bottom so the opaque bg tucks beneath the bar — a
  // flush pin can leave a sub-pixel hairline after rounding. (The bar paints on
  // top, zIndex 8 > 7, so the overlap is invisible.)
  const PIN_Y = BAR_H - 1;

  // The in-place edit: this layout's scroll, and everything but the fields
  // dimmed + inert IN PLACE (props only, nothing remounts).
  useEffect(() => {
    const scrollBy = (dy: number) => aref.current?.scrollTo({ y: lastYRef.current + dy, animated: true });
    scrollByRef.current = scrollBy;
    return () => {
      if (scrollByRef.current === scrollBy) scrollByRef.current = null;
    };
  }, [aref, scrollByRef]);
  // The impression layer's landing: rows sit under the pinned bar + tabs +
  // toolbar (the toolbar floor) and above the tab bar's clearance.
  const lineupToolbarHRef = useRef(0);
  useEffect(() => {
    if (!scrollApiRef) return;
    const api: LineupScrollApi = {
      band: async () => ({ top: PIN_Y + tabsH.value + lineupToolbarHRef.current, bottom: windowH - TAB_BAR_CLEARANCE }),
      scrollY: () => lastYRef.current,
      maxY: () => heroMaxScroll.value,
      scrollTo: (y, animated = false) => aref.current?.scrollTo({ y, animated }),
      pinTop: async () => PIN_Y + tabsH.value,
    };
    scrollApiRef.current = api;
    return () => {
      if (scrollApiRef.current === api) scrollApiRef.current = null;
    };
  }, [scrollApiRef, PIN_Y, tabsH, windowH, heroMaxScroll, aref]);
  const editing = !!edit?.draft;
  const inertA11y = {
    accessibilityElementsHidden: editing,
    importantForAccessibility: editing ? ('no-hide-descendants' as const) : ('auto' as const),
  };
  const dim = { opacity: editing ? 0.35 : 1 };

  useEffect(() => {
    const y = lastYRef.current;
    setTabsStuck(tabsTopJS > PIN_Y && y >= tabsTopJS - PIN_Y);
  }, [tabsTopJS, PIN_Y]);

  const onScrollJS = (y: number) => {
    lastYRef.current = y;
    // Collapse when the on-photo title has scrolled under the bar's bottom
    // (measured — matches the impression hero; robust to a proportional hero).
    const next = y >= titleBottom - BAR_H;
    if (next !== collapsedRef.current) {
      collapsedRef.current = next;
      onCollapsedChange(next);
    }
    const ts = tabsTopJS > PIN_Y && y >= tabsTopJS - PIN_Y;
    setTabsStuck((prev) => (prev === ts ? prev : ts));
    const p = y < -1;
    if (p !== pulledRef.current) {
      pulledRef.current = p;
      setPulled(p);
    }
  };

  // Tabs overlay: ride with the page, clamp at the bar bottom.
  const tabsOverlayStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: clamp(tabsTop.value - scrollY.value, PIN_Y, tabsTop.value || PIN_Y) }],
  }));
  // Each toolbar slot is VISIBLE through both pinned + unpinned states (the
  // inline copy is an inert spacer — nothing else shows the toolbar). Vertical:
  // Y = max(anchorTop − scrollY, floor). Horizontal: the slot's paired-slot X.
  // Both are transform-only (+ a coherent opacity gate on the SAME thread) ⇒
  // fast-path clean; menu anchors stay correct because the settled slot lands at
  // X=0 with a zero transform. ⚠️ opacity stays 0 until the anchor is MEASURED
  // (> 0) — before that, translateY would collapse to the floor and the toolbar
  // would flash pinned-at-the-top for a frame (the class of the original glitch).
  const stripFloorSV = useDerivedValue(() => PIN_Y + tabsH.value);
  const lineupStripStyle = useAnimatedStyle(() => ({
    // Visible only when the anchor is measured (>0) AND stamped with this slot's
    // CURRENT mount-gen (captured as a plain render value in the deps — NOT a
    // render-written SharedValue). A stale anchor from a prior mount stays hidden
    // until re-measured; a transition does NOT change the source's gen, so a
    // continuously-mounted toolbar is never hidden mid-swap (codex R2-1/R3.1).
    opacity: lineupStripTop.value > 0 && lineupStripGen.value === lineupGen ? 1 : 0,
    transform: [
      { translateX: lineupX.value },
      { translateY: Math.max(lineupStripTop.value - scrollY.value, stripFloorSV.value) },
    ],
  }), [lineupGen]);
  const compareStripStyle = useAnimatedStyle(() => ({
    opacity: compareStripTop.value > 0 && compareStripGen.value === compareGen ? 1 : 0,
    transform: [
      { translateX: compareX.value },
      { translateY: Math.max(compareStripTop.value - scrollY.value, stripFloorSV.value) },
    ],
  }), [compareGen]);
  // Pane wrappers: horizontal paired-slot X only (vertical position is the flow
  // layout inside the reserved region).
  const lineupPaneStyle = useAnimatedStyle(() => ({ transform: [{ translateX: lineupX.value }] }));
  const comparePaneStyle = useAnimatedStyle(() => ({ transform: [{ translateX: compareX.value }] }));

  // Top corners rounded on BOTH copies: inline, the tabs panel overlaps the
  // photo's underlap strip (the photo shows in the corner notches); the pinned
  // overlay keeps the identical shape so the inline↔overlay swap is seamless
  // (at the pin the photo still fills the notches, then slides away; past it
  // the notches sit over theme.bg content and read as nothing).
  // While editing only the tabs dim (the panel's bg stays opaque over the photo).
  const Tabs = noTabs ? (
    <View style={{ backgroundColor: theme.bg, height: radius.xl, borderTopLeftRadius: radius.xl, borderTopRightRadius: radius.xl }} />
  ) : (
    <View style={{ backgroundColor: theme.bg, paddingHorizontal: GUTTER, borderTopLeftRadius: radius.xl, borderTopRightRadius: radius.xl }} pointerEvents={editing ? 'none' : 'auto'}>
      {/* Out of VoiceOver too while editing: activating Compare would unmount the fields. */}
      <View style={dim} {...inertA11y}>
        <SessionTabs active={transition.labelTab} onSelect={onSelectTab} progress={transition.progress} />
      </View>
    </View>
  );
  // The toolbars render ONCE each, in their overlay slot (no inline interactive
  // copy — the inline flow carries an inert measured spacer of the same height).
  // Each slot follows its own vertical anchor + the paired-slot horizontal X, so
  // it is the single source of the toolbar's TextInput / menu tree. `onLayout`
  // here measures the SLOT height, which the inline spacer mirrors so the flow
  // reserves the same space (menus/keyboard already dismissed before a move).
  const LineupToolbarSlot = showLineupToolbar && toolbar ? (
    <View style={{ backgroundColor: theme.bg, paddingHorizontal: GUTTER }}>
      <View style={dim}>
        <LineupToolbar toolbar={toolbar} />
      </View>
    </View>
  ) : null;
  const CompareToolbarSlot = showCompareToolbar ? (
    <View style={{ backgroundColor: theme.bg }}>
      <View style={dim}>{compareRail}</View>
    </View>
  ) : null;

  return (
    <>
      <View collapsable={false} style={{ width: 0, height: 0 }} />
      <NoTopEdgeFade style={{ flex: 1 }}>
      <Reanimated.ScrollView
        ref={aref}
        onScroll={(e) => onScrollJS(e.nativeEvent.contentOffset.y)}
        // 1 (not 16): the overlay translate reads scrollY every frame, so a
        // coarser throttle would let the inline↔overlay swap show a sub-pixel
        // seam on a fast fling. The JS onScroll work is cheap (equality-guarded
        // setState). Matches reanimated's own AnimatedScrollView default.
        scrollEventThrottle={1}
        contentInsetAdjustmentBehavior="never"
        // Compare's toolbar has a search field — card taps must land while the
        // keyboard is up (default would swallow the first tap to dismiss).
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        onLayout={(e) => {
          heroViewportH.current = e.nativeEvent.layout.height;
          heroMaxScroll.value = Math.max(0, heroContentH.current - heroViewportH.current);
        }}
        onContentSizeChange={(w, h) => {
          heroContentH.current = h;
          heroMaxScroll.value = Math.max(0, h - heroViewportH.current);
        }}
        showsVerticalScrollIndicator={false}
        // flexGrow + the pane region's: a short line-up's empty space below its
        // rows is still the swipe area (the content never ends above the screen's).
        contentContainerStyle={{ flexGrow: 1, paddingBottom: bottomPad }}
      >
        {/* .hero-bleed-top: full-bleed photo at content-y 0 (bleeds under the
            status bar via the dead-end + never). Soft top corners while pulled. */}
        <View
          style={{
            // The photo runs radius.xl PAST the visual seam so the content
            // below (the tabs strip, or the lock panel — rounded top corners,
            // negative margin) overlaps it and the photo stays visible in the
            // corner notches. The panel is what's rounded, not the photo —
            // matching the impression hero.
            height: heroH + radius.xl,
            overflow: 'hidden',
            borderTopLeftRadius: pulled ? radius.xl : 0,
            borderTopRightRadius: pulled ? radius.xl : 0,
          }}
        >
          {edit ? (
            // A host: a tap opens the cover, a hold changes it (not while
            // editing: then a tap shakes the edit bar). The profile's cover.
            <LongPressable
              fill
              style={{ width: '100%', height: '100%' }}
              disabled={editing || edit.busy}
              onPress={() => setFullscreen(true)}
              onLongPress={edit.changeCover}
              accessibilityLabel="Cover Photo"
              accessibilityHint="Double-tap to view. Double-tap and hold to change the cover."
            >
              <Image source={{ uri: coverUrl }} alt="" style={{ width: '100%', height: '100%' }} resizeMode="cover" />
            </LongPressable>
          ) : (
            <Pressable accessibilityRole="button" accessibilityLabel="Open cover photo fullscreen" onPress={() => setFullscreen(true)} style={{ width: '100%', height: '100%' }}>
              <Image source={{ uri: coverUrl }} alt="" style={{ width: '100%', height: '100%' }} resizeMode="cover" />
            </Pressable>
          )}
          {/* Shared HERO_SCRIM (converged to the impression hero's gradient — was
              0.28/0.05/0.72, slightly lighter at the bottom). */}
          <Gradient
            pointerEvents="none"
            colors={HERO_SCRIM}
            locations={[0, 0.45 * scrimEnd, scrimEnd]}
            style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}
          />
          {/* Title: measure its bottom in content space (its parent is the photo
              View whose top is content-y 0, so y + height is content-Y). */}
          <View
            // A host holds the name to edit (MomentCoverName); for everyone
            // else it lets touches through to the cover.
            pointerEvents={edit ? 'box-none' : 'none'}
            style={{ position: 'absolute', left: 18, right: 18, bottom: 14 + radius.xl }}
            onLayout={(e) => setTitleBottom(e.nativeEvent.layout.y + e.nativeEvent.layout.height)}
          >
            <MomentCoverName name={meta.name} edit={edit} onView={() => setFullscreen(true)} />
          </View>
          {edit?.coverBusy ? (
            <View pointerEvents="none" style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: radius.xl, alignItems: 'center', justifyContent: 'center' }}>
              <ActivityIndicator color="#fff" />
            </View>
          ) : null}
          <FullscreenImage uri={coverUrl} visible={fullscreen} label={meta.name} onClose={() => setFullscreen(false)} />
        </View>
        {/* INLINE tabs — right under the photo, ABOVE the about block (design
            .hero-sticky). At-rest position + flow spacer. Direct scroll child →
            layout.y is content-space; measure top + height (height feeds the
            strip's pin floor so it stacks under the pinned tabs). */}
        {!lock ? (
          <View
            style={{ marginTop: -radius.xl }}
            accessibilityElementsHidden={tabsStuck}
            importantForAccessibility={tabsStuck ? 'no-hide-descendants' : 'auto'}
            onLayout={(e) => {
              const { y, height } = e.nativeEvent.layout;
              tabsTop.value = y;
              setTabsTopJS(y);
              tabsH.value = height;
            }}
          >
            {Tabs}
          </View>
        ) : null}
        {lock ? (
          // No tabs on a locked moment — the lock panel is what sits directly
          // under the photo, so IT carries the rounded overlap. No swap.
          <View style={{ paddingHorizontal: GUTTER, marginTop: -radius.xl, borderTopLeftRadius: radius.xl, borderTopRightRadius: radius.xl, backgroundColor: theme.bg }}>
            {lockCard ?? <LockCard revealAt={lock} />}
            {ovc}
          </View>
        ) : (
          // ── Paired-slot PANE REGION. Holds both panes (Line-up: ovc → toolbar
          // spacer → rows/footer; Compare: toolbar spacer → CompareBody), each
          // translated horizontally by the shared progress (transform doesn't
          // affect layout). The ACTIVE pane (tab) stays IN FLOW so the region
          // always has its height (no first-frame 0-height flash); the other pane
          // is an absolute overlay. During a transition a minHeight reserves
          // max(source,dest) so a taller source sliding out doesn't shrink the
          // region. Toolbars live in the overlay slots; panes carry only an INERT
          // spacer at the toolbar's anchor to reserve space + report the anchor.
          <TabSwipeArea gesture={tabSwipe}>
          <View
            collapsable={false}
            style={{ flexGrow: 1, minHeight: active ? Math.max(lineupPaneH, comparePaneH) : undefined }}
            onLayout={(e) => {
              const y = e.nativeEvent.layout.y;
              if (y === paneRegionTopRef.current) return;
              paneRegionTopRef.current = y;
              // Parent Y moved (e.g. ovc grew) → recompute anchors from each
              // slot's cached spacer-local Y so a stale anchor can't linger (P2).
              // Reuse a cache ONLY if it was measured under the slot's CURRENT
              // mount-gen (this render's captured lineupGen/compareGen; else it's
              // a prior mount's Y — let the fresh onLayout stamp it). certify=true:
              // parentY may unblock a pending dest.
              if (lineupSpacerYRef.current >= 0 && lineupMeasGenRef.current === lineupGen) writeAnchor('lineup', lineupSpacerYRef.current, true, lineupGen, renderEpoch);
              if (compareSpacerYRef.current >= 0 && compareMeasGenRef.current === compareGen) writeAnchor('compare', compareSpacerYRef.current, true, compareGen, renderEpoch);
            }}
          >
            {showLineup ? (
              <Reanimated.View
                style={[tab === 'lineup' ? { position: 'relative' } : { position: 'absolute', left: 0, right: 0, top: 0 }, lineupPaneStyle]}
                pointerEvents={settledLineup ? 'auto' : 'none'}
                accessibilityElementsHidden={!settledLineup}
                importantForAccessibility={settledLineup ? 'auto' : 'no-hide-descendants'}
                onLayout={(e) => setLineupPaneH(e.nativeEvent.layout.height)}
              >
                <View style={{ paddingHorizontal: GUTTER }}>{ovc}</View>
                {/* inert toolbar spacer — reserves the LineupToolbar's height at
                    its anchor; writeAnchor stamps (paneRegionTop + local y) under
                    this render's captured gen + epoch, and certifies once measured.
                    A late/reversed relayout is handled by the gen stamp itself
                    (a stale-gen stamp is ignored by readiness + the worklet). */}
                <View
                  onLayout={(e) => writeAnchor('lineup', e.nativeEvent.layout.y, true, lineupGen, renderEpoch)}
                  style={{ height: lineupToolbarH }}
                />
                {rows.length === 0 ? (
                  <View style={[{ paddingHorizontal: GUTTER }, dim]} pointerEvents={editing ? 'none' : 'auto'} {...inertA11y}>
                    {luNarrowed ? (
                      <VText variant="small" color="inkSoft" style={{ paddingTop: 16 }}>No impressions match.</VText>
                    ) : (
                      empty ?? <EmptyLineup canAdd={canAdd} onAdd={onAdd} />
                    )}
                  </View>
                ) : renderRow ? (
                  <View style={{ paddingHorizontal: GUTTER }}>
                    {rows.map((w, i) => (
                      <View key={w.id}>
                        {i > 0 ? <View style={{ height: 1, backgroundColor: theme.ruleSoft }} /> : null}
                        {renderRow(w, indexById.get(w.id) ?? i)}
                      </View>
                    ))}
                  </View>
                ) : (
                  <View style={[{ paddingHorizontal: GUTTER }, dim]} pointerEvents={editing ? 'none' : 'auto'} {...inertA11y}>
                    <DraggableRows
                      ids={rows.map((w) => w.id)}
                      enabled={reorder.enabled && settledLineup}
                      denied={reorder.denied}
                      deniedNote={reorder.deniedNote}
                      onDenied={reorder.onDenied}
                      scrollRef={aref}
                      scrollY={scrollY}
                      maxScrollY={heroMaxScroll}
                      onCommit={reorder.onCommit}
                      renderRow={(id, i, move) => {
                        const item = rowById.get(id);
                        if (!item) return null;
                        return (
                          <>
                            {i > 0 ? <View style={{ height: 1, backgroundColor: theme.ruleSoft }} /> : null}
                            <LuRow
                              wine={item}
                              index={indexById.get(id) ?? 0}
                              myIdentityId={myIdentityId}
                              ratings={ratings}
                              onPress={() => onPressWine(id)}
                              reveal={reveal}
                              move={move}
                              registerHandle={registerRow}
                            />
                          </>
                        );
                      }}
                    />
                  </View>
                )}
                {rows.length > 0 && canAdd && !luNarrowed ? (
                  <View style={[{ paddingHorizontal: GUTTER }, dim]} pointerEvents={editing ? 'none' : 'auto'} {...inertA11y}>
                    <AddImpressionRow onPress={onAdd} />
                  </View>
                ) : null}
              </Reanimated.View>
            ) : null}
            {showCompare ? (
              <Reanimated.View
                style={[tab === 'compare' ? { position: 'relative' } : { position: 'absolute', left: 0, right: 0, top: 0 }, comparePaneStyle, dim]}
                pointerEvents={settledCompare && !editing ? 'auto' : 'none'}
                accessibilityElementsHidden={!settledCompare || editing}
                importantForAccessibility={settledCompare && !editing ? 'auto' : 'no-hide-descendants'}
                onLayout={(e) => setComparePaneH(e.nativeEvent.layout.height)}
              >
                {/* inert toolbar spacer — reserves the CompareToolbar's height at
                    its anchor (directly below the tabs; no ovc). Stamped under this
                    render's captured gen + epoch; stale-gen stamps are ignored. */}
                <View
                  onLayout={(e) => writeAnchor('compare', e.nativeEvent.layout.y, true, compareGen, renderEpoch)}
                  style={{ height: compareToolbarH }}
                />
                {compare}
              </Reanimated.View>
            ) : null}
          </View>
          </TabSwipeArea>
        )}
      </Reanimated.ScrollView>
      </NoTopEdgeFade>
      {/* OVERLAYS. Tabs: the pinned copy at the bar (opacity-swaps with its inline
          copy at the pin line — unchanged). Toolbars: the SINGLE live copy of
          each toolbar, always visible, riding its own vertical anchor
          (max(anchorTop − scrollY, floor)) + the paired-slot horizontal X. The
          inline flow carries only inert spacers. zIndex 7, UNDER HeroTopBar (8);
          the toolbar slot pins under the tabs (floor = PIN_Y + tabsH). */}
      {!lock && !noTabs ? (
        <Reanimated.View
          pointerEvents={tabsStuck && !editing ? 'auto' : 'none'}
          // Exactly ONE copy in the accessibility tree at a time (codex): the
          // opacity/pointerEvents gate hides the duplicate visually and from
          // touch, but VoiceOver/TalkBack still walked both.
          accessibilityElementsHidden={!tabsStuck}
          importantForAccessibility={tabsStuck ? 'auto' : 'no-hide-descendants'}
          style={[tabsOverlayStyle, { position: 'absolute', left: 0, right: 0, zIndex: 7, opacity: tabsStuck ? 1 : 0 }]}
        >
          {Tabs}
        </Reanimated.View>
      ) : null}
      {LineupToolbarSlot ? (
        <Reanimated.View
          // Only the SETTLED toolbar takes touches/a11y; a moving or offscreen
          // copy is inert (keyboard/menus already dismissed at transition start).
          // So is it while the moment is edited.
          pointerEvents={settledLineup && !editing ? 'auto' : 'none'}
          accessibilityElementsHidden={!settledLineup || editing}
          importantForAccessibility={settledLineup && !editing ? 'auto' : 'no-hide-descendants'}
          onLayout={(e) => {
            lineupToolbarHRef.current = e.nativeEvent.layout.height;
            setLineupBar({ gen: lineupGen, height: e.nativeEvent.layout.height });
          }}
          style={[lineupStripStyle, { position: 'absolute', left: 0, right: 0, zIndex: 7 }]}
        >
          {/* The swipe's detector sits INSIDE the overlay: the overlay's
              pointerEvents flip when a move starts, under the finger, and a pan
              on a real native view below such a flip keeps running (the
              impression layer's page wrappers and pull-down). */}
          <TabSwipeArea gesture={toolbarSwipes?.lineup}>
            <View collapsable={false}>{LineupToolbarSlot}</View>
          </TabSwipeArea>
        </Reanimated.View>
      ) : null}
      {CompareToolbarSlot ? (
        <Reanimated.View
          pointerEvents={settledCompare && !editing ? 'auto' : 'none'}
          accessibilityElementsHidden={!settledCompare || editing}
          importantForAccessibility={settledCompare && !editing ? 'auto' : 'no-hide-descendants'}
          onLayout={(e) => setCompareBar({ gen: compareGen, height: e.nativeEvent.layout.height })}
          style={[compareStripStyle, { position: 'absolute', left: 0, right: 0, zIndex: 7 }]}
        >
          <TabSwipeArea gesture={toolbarSwipes?.compare}>
            <View collapsable={false}>{CompareToolbarSlot}</View>
          </TabSwipeArea>
        </Reanimated.View>
      ) : null}
    </>
  );
}

// .hero-topfix — the floating collapsing bar over the cover hero. Pre-collapse:
// transparent, glass back + ⋯ circles, white icons. Collapsed (once the on-photo
// title scrolls under it — measured, see CoverHeroLineup): SOLID opaque theme bg
// (no blur, no bottom rule — Simon's ruling), the moment name, ink icons. The ⋯
// anchors the shared SessionMenu via measureInWindow (same protocol as
// SessionMenuButton).
export function HeroTopBar({
  title, collapsed, canAdd, showAdd, onAdd, onBack, onMenu, inert, trailing,
}: {
  title: string;
  collapsed: boolean;
  canAdd: boolean;
  /** The moment is edited in place: Add + ⋯ dim and take no touches (Back stays). */
  inert?: boolean;
  /** Tab-driven: Add is line-up furniture — false on Compare, where it morphs into the ⋯. */
  showAdd: boolean;
  onAdd: () => void;
  onBack: () => void;
  /** Absent = no ⋯ (the look-in: read-only, Moment Visibility § 4.4). */
  onMenu?: (anchorBottomY: number) => void;
  /** At the right end (the look-in's Join pill). */
  trailing?: React.ReactNode;
}) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const phone = usePhoneTokens();
  const moreRef = useRef<ViewInstance>(null);
  // Add ⇄ ⋯ morph: pill fill + circle fill are ONE SVG path (capsule ∪
  // circle, single GLASS_FILL) — the union paints uniformly by definition,
  // so the intersection can't double into a dark crescent (two stacked
  // translucent fills always doubled it; a uniform counter-dim on the circle
  // just produced a two-tone circle — both device-rejected). The morph is
  // literally a blob absorption. `morph` is driven by CollapsingAdd (1 =
  // resting, 0 = merged); pill size arrives via onSize.
  const morph = useSharedValue(showAdd ? 1 : 0);
  const [pillSize, setPillSize] = useState<{ w: number; h: number } | null>(null);
  // The shared bar-title motion; the same value also fades the solid bar in.
  const anim = useBarTitleProgress(collapsed);

  const iconColor = collapsed ? theme.ink : '#fff';
  const controlSize = phone.size('heroAction');
  const iconSize = phone.size('heroActionIcon');
  const circle = collapsed
    ? { width: controlSize, height: controlSize, alignItems: 'center' as const, justifyContent: 'center' as const }
    : { width: controlSize, height: controlSize, borderRadius: controlSize / 2, backgroundColor: GLASS_FILL, alignItems: 'center' as const, justifyContent: 'center' as const };
  return (
    <View
      pointerEvents="box-none"
      style={{ position: 'absolute', top: 0, left: 0, right: 0, zIndex: 8 }}
    >
      {/* Collapsed bar — a SOLID opaque theme fill (Simon's ruling: the
          collapsed title bar must not be transparent; deviates from the mock's
          86%-translucent blur). The whole layer fades in on collapse via
          `opacity: anim`; no BlurView — it's pointless (and a wasted render)
          behind an opaque fill, and an opaque bar also kills any seam shine-
          through with the pinned tabs below it. Pre-collapse the bar is fully
          transparent (this layer at opacity 0) so the photo shows through — that
          immersive state is unchanged. */}
      <Animated.View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, opacity: anim }}>
        <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: theme.bg }} />
      </Animated.View>
      {/* Layout = heroBarHeight(insets.top, controlSize): safe area + control row + 6
          bottom (no border — opaque fill, ADR-0003). Keep in sync with
          heroBarHeight (the cover-hero sticky pin offset derives from it). */}
      <View style={{ paddingTop: insets.top, paddingHorizontal: 14, paddingBottom: 6 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', height: controlSize }}>
          <Pressable accessibilityRole="button" accessibilityLabel="Back" onPress={onBack} hitSlop={8}
            onStartShouldSetResponderCapture={markNoShake}
            style={({ pressed }) => ({ ...circle, opacity: pressed ? 0.5 : 1 })}>
            <Icon name="back" size={iconSize} color={iconColor} />
          </Pressable>
          {/* Title appears only collapsed (the shared BarTitle: fade + 4pt rise). */}
          <BarTitle title={title} progress={anim} inset={10} />
          {/* Add (left of ⋯) — glass pill over the photo, collapsing to a bare
              + glyph once the bar goes solid (label drop mirrors the Crave
              button). Host/cohost/provider only; morphs into the ⋯ on Compare. */}
          <View
            collapsable={false}
            style={{ flexDirection: 'row', alignItems: 'center', opacity: inert ? 0.35 : 1 }}
            pointerEvents={inert ? 'none' : 'auto'}
            accessibilityElementsHidden={!!inert}
            importantForAccessibility={inert ? 'no-hide-descendants' : 'auto'}
          >
            {/* THE UNION FILL — one path for pill capsule + ⋯ circle (see
                `morph` above). Glass state only: the collapsed bar's controls
                are fill-less (ADR-0003), and without Add the ⋯ keeps its own
                static circle fill below. */}
            {!collapsed && canAdd && pillSize ? (
              <MorphUnionFill morph={morph} pillW={pillSize.w} pillH={pillSize.h} circle={controlSize} reach={6 + controlSize / 2} />
            ) : null}
            {canAdd ? (
              // Center-vanish (Simon's spec) with the fill drawn by the union
              // SVG — the pill itself carries only content (noBg).
              <CollapsingAdd show={showAdd} reach={6 + controlSize / 2} progress={morph} onSize={(w, h) => setPillSize({ w, h })}>
                <LineupAddButton onPress={onAdd} collapsed={collapsed} glass noBg={!collapsed} />
              </CollapsingAdd>
            ) : null}
            {onMenu ? (
            <View ref={moreRef} collapsable={false} style={{ marginLeft: 6 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Session menu"
                hitSlop={8}
                onPress={() => moreRef.current?.measureInWindow((_x, y, _w, h) => onMenu(y + h))}
                style={({ pressed }) => ({
                  ...circle,
                  // With Add present the union SVG paints the circle's fill.
                  backgroundColor: !collapsed && canAdd ? undefined : circle.backgroundColor,
                  opacity: pressed ? 0.5 : 1,
                })}
              >
                <Icon name="more" size={iconSize} color={iconColor} />
              </Pressable>
            </View>
            ) : null}
            {trailing ? <View style={{ marginLeft: 6 }}>{trailing}</View> : null}
          </View>
        </View>
      </View>
    </View>
  );
}

// ── the line-up toolbar — [eye ⌄][sort ⌄][search────]: the eye menu (ADR-
// 0007: count + Reveal all / Hide all / Blind for all) on the very LEFT when
// the viewer is a blind host/cohost, search on the very RIGHT, sort between.
// Always rendered — no size threshold (Simon's calls, 2026-07-04).
export type LuToolbarProps = {
  reveal: RevealProps;
  query: string;
  onQuery: (q: string) => void;
  sort: LuSort;
  onSort: (s: LuSort) => void;
  /** Bumps on every denied reorder-hold → note + accent flash. */
  deniedTick: number;
  /** RENDER-TIME suppression: true while a tab transition is armed/running, so
   *  both local menus are force-unmounted before motion starts (codex R2-2). */
  menusSuppressed?: boolean;
  /** The search field's focus: the screen pins the toolbar above the keyboard. */
  onSearchFocus?: (measureTop: MeasureTop) => void;
  onSearchBlur?: () => void;
};
export function LineupToolbar({ toolbar }: { toolbar: LuToolbarProps }) {
  const { reveal, query, onQuery, sort, onSort, deniedTick, menusSuppressed, onSearchFocus, onSearchBlur } = toolbar;
  const rootRef = useRef<ViewInstance | null>(null);
  const { theme } = useTheme();
  // Denied-reorder feedback: a short explainer line + an accent flash on the
  // control that blocks the drag (sort chip / search pill), ~2.6s.
  const [deniedShown, setDeniedShown] = useState(false);
  const deniedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (deniedTick === 0) return;
    setDeniedShown(true);
    if (deniedTimer.current) clearTimeout(deniedTimer.current);
    deniedTimer.current = setTimeout(() => setDeniedShown(false), 2600);
  }, [deniedTick]);
  useEffect(() => () => { if (deniedTimer.current) clearTimeout(deniedTimer.current); }, []);
  const phone = usePhoneTokens();
  const { width: screenW } = useWindowDimensions();
  const btnRef = useRef<ViewInstance>(null);
  const sortBtnRef = useRef<ViewInstance>(null);
  const [anchorRaw, setAnchor] = useState<{ top: number; bottom: number } | null>(null);
  const [sortAnchorRaw, setSortAnchor] = useState<{ top: number; bottom: number } | null>(null);
  const [menuRight, setMenuRight] = useState(16);
  const [sortMenuRight, setSortMenuRight] = useState(16);
  // Suppression wins at RENDER time — neither menu can survive into a transition.
  const anchor = menusSuppressed ? null : anchorRaw;
  const sortAnchor = menusSuppressed ? null : sortAnchorRaw;
  // Also clear the raw state when suppression begins, so a reverse-and-settle-back
  // can't reopen a menu at its pre-transition coordinates (codex R3.2).
  useEffect(() => { if (menusSuppressed) { setAnchor(null); setSortAnchor(null); } }, [menusSuppressed]);
  const sorted = sort !== 'lineup';
  const searching = query.trim() !== '';
  const sortLabel = LU_SORTS.find((o) => o.key === sort)?.label ?? 'Line-up order';
  const openSortMenu = () => {
    sortBtnRef.current?.measureInWindow((x, y, w, h) => {
      setSortMenuRight(Math.max(12, screenW - x - 224));
      setSortAnchor({ top: y, bottom: y + h });
    });
  };
  // Auto-close shortly after a Blind-for-all flip (same beat the ⋯ menu had)
  // so the row is seen going active before the menu leaves.
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (closeTimer.current) clearTimeout(closeTimer.current); }, []);
  const openMenu = () => {
    btnRef.current?.measureInWindow((x, y, w, h) => {
      // AnchoredMenu is right-anchored; land the panel a panel-width right of
      // the button's left edge so it unfolds from the trigger (the compare
      // toolbar's sort-menu math).
      setMenuRight(Math.max(12, screenW - x - 224));
      setAnchor({ top: y, bottom: y + h });
    });
  };
  const countLabel = reveal.blindForEveryone
    ? (reveal.hiddenCount === 0 ? 'All revealed' : `${reveal.hiddenCount} of ${reveal.total} hidden from everyone`)
    : (reveal.hiddenCount === 0 ? 'All revealed to guests' : `${reveal.hiddenCount} of ${reveal.total} hidden from guests`);
  return (
    // Horizontal inset comes from the HOST (plain: the list's GUTTER content
    // padding; hero: the strip wrapper) — none here, or it would double up.
    <View ref={rootRef} collapsable={false} style={{ paddingTop: 4, paddingBottom: 8, gap: 6 }}>
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
      {reveal.hostRevealUi ? (
      <Pressable
        ref={btnRef}
        accessibilityRole="button"
        accessibilityLabel={`Reveal controls, ${countLabel}`}
        onPress={openMenu}
        hitSlop={{ top: 4, bottom: 4 }}
        style={({ pressed }) => ({
          flexDirection: 'row', alignItems: 'center', gap: 5, minHeight: 36, paddingHorizontal: 11,
          borderRadius: 999, borderWidth: 1, borderColor: theme.rule, backgroundColor: theme.surface,
          opacity: pressed ? 0.6 : 1,
        })}
      >
        <Icon name={reveal.hiddenCount > 0 ? 'eyeoff' : 'eye'} size={16} color={reveal.hiddenCount > 0 ? theme.accent : theme.inkSoft} />
        {reveal.hiddenCount > 0 ? (
          <VText surface="badge" color="accent" style={{ fontFamily: 'InstrumentSans_600SemiBold', ...phone.text('small'), fontVariant: ['tabular-nums'] }}>
            {reveal.hiddenCount}
          </VText>
        ) : null}
        <Icon name="chevrondown" size={13} color={theme.inkSoft} />
      </Pressable>
      ) : null}
      <AnchoredMenu anchor={anchor} onClose={() => setAnchor(null)} right={menuRight} minWidth={210}>
        <View style={{ paddingHorizontal: 12, paddingTop: 8, paddingBottom: 6 }}>
          <VText variant="caption" color="inkSoft" style={{ fontFamily: 'InstrumentSans_600SemiBold' }}>{countLabel}</VText>
        </View>
        <MenuItem icon="eye" label="Reveal All" disabled={reveal.revealBusy} onPress={() => { setAnchor(null); reveal.onRevealAll(); }} />
        <MenuItem icon="eyeoff" label="Hide All" disabled={reveal.revealBusy} onPress={() => { setAnchor(null); reveal.onHideAll(); }} />
        <MenuSeparator />
        {/* .sess-menu-mode — moved here from the ⋯ menu (Simon 2026-07-04):
            reveal-scope controls live together. Press-to-activate field. */}
        <MenuItem
          icon="eyeoff"
          label="Blind for All"
          active={reveal.blindForEveryone}
          disabled={reveal.bfaBusy}
          accessibilityState={{ selected: reveal.blindForEveryone }}
          onPress={() => {
            reveal.onToggleBlindForEveryone(!reveal.blindForEveryone);
            if (closeTimer.current) clearTimeout(closeTimer.current);
            closeTimer.current = setTimeout(() => setAnchor(null), 300);
          }}
        />
      </AnchoredMenu>
      <Pressable
        ref={sortBtnRef}
        accessibilityRole="button"
        accessibilityLabel={`Sort impressions, ${sortLabel}`}
        onPress={openSortMenu}
        hitSlop={{ top: 4, bottom: 4 }}
        style={({ pressed }) => ({
          flexDirection: 'row', alignItems: 'center', justifyContent: 'center', minHeight: 36, paddingHorizontal: 11,
          borderRadius: 999,
          borderWidth: deniedShown && sorted ? 1.5 : 1,
          borderColor: deniedShown && sorted ? theme.accent : theme.rule,
          backgroundColor: theme.surface,
          opacity: pressed ? 0.6 : 1,
        })}
      >
        <Icon name="sort" size={16} color={sorted ? theme.accent : theme.inkSoft} />
      </Pressable>
      <View style={{ flex: 1 }}>
        <SheetSearchField value={query} onChangeText={onQuery} placeholder="Search impressions" highlight={deniedShown && searching} tapToFocus
          onFocus={() => onSearchFocus?.(measureTopOf(rootRef))} onBlur={onSearchBlur} />
      </View>
      <AnchoredMenu anchor={sortAnchor} onClose={() => setSortAnchor(null)} right={sortMenuRight} minWidth={190}>
        {LU_SORTS.map((o) => (
          <MenuItem
            key={o.key}
            label={o.label}
            active={sort === o.key}
            accessibilityState={{ selected: sort === o.key }}
            // Tap the active sort again → OFF (line-up order).
            onPress={() => { onSort(sort === o.key ? 'lineup' : o.key); setSortAnchor(null); }}
          />
        ))}
      </AnchoredMenu>
    </View>
    </View>
  );
}

// .ovc — the session about block: location + Map pill, when, event link,
// clamped description, avatar-stack foot.
// A host's lines are touch-and-hold targets (`edit`, components/moments/
// MomentEdit.tsx): while editing, the address, link and description are
// fields in place (the ones set, plus any added from the edit bar) and the
// date line opens the date picker; the people foot dims.
export function OvcAbout({ meta, isHostViewer, myIdentityId, onPeople, edit, status }: { meta: MetaView; isHostViewer: boolean; myIdentityId: string; onPeople: () => void; edit?: MomentEditApi; status?: { line: string; onChange: () => void } | null }) {
  const { theme } = useTheme();
  const phone = usePhoneTokens();
  const [descOpen, setDescOpen] = useState(false);
  // Character count of the first three laid-out lines (from the invisible
  // measurer), or null when the description fits unclamped.
  const [clampLen, setClampLen] = useState<number | null>(null);
  if (!meta) return null;
  // While a host edits: the DRAFT's lines (a set detail, or one added from
  // the edit bar, shows even while empty: its field is the line).
  const d = edit?.draft ?? null;
  const address = d ? (d.shown.address ? d.address : null) : meta.address || null;
  const link = d ? (d.shown.link ? d.link : null) : meta.link || null;
  const description = d ? (d.shown.description ? d.description : null) : meta.description || null;
  const when = d ? sessionWhen(d.dateFrom?.toISOString(), d.dateTo?.toISOString()) : sessionWhen(meta.dateFrom, meta.dateTo);

  // Word-boundary truncation: slice the original string at the 3-line break,
  // walk back to a word end (freeing room for "… more" on the same line),
  // append the ellipsis. " more" then flows inline — never mid-word, never
  // its own line.
  let truncated: string | null = null;
  if (clampLen !== null && description) {
    let txt = description.slice(0, clampLen).replace(/\s+$/, '');
    let cut = txt.lastIndexOf(' ');
    while (cut > 0 && txt.length - cut < 9) cut = txt.lastIndexOf(' ', cut - 1);
    if (cut > 0) txt = txt.slice(0, cut);
    truncated = txt.replace(/[\s,.;:]+$/, '') + ' …';
  }
  // A host's empty description: the profile bio's quiet prompt (hosts only).
  const descHint = !!edit && !d && description == null;
  // D1 (Moment Defaults): your own Incognito / hidden from feeds, under the
  // date; never while a host edits in place (the date line is an edit target).
  const statusShown = status && !d ? status : null;
  const hasAny = address != null || when || link != null || description != null || descHint || !!statusShown || meta.participants.length > 0;
  if (!hasAny) return null;
  // Foot-only block (no about lines): the foot's 14px separation margin would
  // stack on the container's paddingTop and read top-heavy against the 14px
  // below (Simon's centering call) — drop it; the paddings carry the spacing.
  const footOnly = address == null && !when && link == null && description == null && !descHint && !statusShown;

  const row = { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 2 } as const;
  // A guest's line is a plain Pressable; a host's holds to edit (`swaps`: the
  // line becomes a field, see LongPressable swapsOut).
  const line = (children: React.ReactNode, key: string, onPress: (() => void) | undefined, hold: 'address' | 'link' | 'when') => {
    if (!edit) {
      return (
        <Pressable key={key} disabled={!onPress} onPress={onPress} style={row}>
          {children}
        </Pressable>
      );
    }
    return (
      <LongPressable key={key} swapsOut={hold !== 'when'} disabled={edit.busy} onPress={onPress} onLongPress={() => edit.start(hold)} accessibilityHint={MOMENT_EDIT_HINT}>
        <View style={row}>{children}</View>
      </LongPressable>
    );
  };
  // The in-place fields: the line's own type (single lines without a line
  // height, the Dynamic Type gate's policy), the placeholder grey.
  const small = phone.text('small');
  const fieldText = { fontFamily: 'InstrumentSans_400Regular', fontSize: small.fontSize, letterSpacing: small.letterSpacing };
  const mapChip = (
    <View
      style={{
        flexDirection: 'row', alignItems: 'center', gap: 3, marginLeft: 6,
        // Tuned against the mock with Simon (2026-06-12): tight
        // 14px label line box + spec 3px v-padding (~20px pill),
        // seated 2px low. The rendered mock, not the CSS literal,
        // was the tiebreaker here.
        marginTop: 2,
        paddingVertical: 3, paddingHorizontal: 9, borderRadius: radius.pill, backgroundColor: theme.accentTint,
      }}
    >
      <Icon name="pin" size={11} color={theme.accent} />
      <VText style={{ fontFamily: 'InstrumentSans_600SemiBold', fontSize: 12, lineHeight: 14 }} color="accent">Map</VText>
    </View>
  );

  return (
    <View style={{ paddingTop: 12, paddingBottom: 14, marginBottom: 4, borderBottomWidth: 1, borderBottomColor: theme.rule, gap: 0 }}>
      {address == null ? null : d && edit ? (
        <View key="loc-edit" style={row}>
          <Icon name="pin" size={16} color={theme.inkSoft} />
          <View style={{ flexShrink: 1 }}>
            <InlineField
              ref={edit.refs.address}
              value={d.address}
              onChangeText={(s) => edit.set('address', s)}
              onFocus={() => edit.onFieldFocus('address')}
              autoFocus={edit.focus === 'address'}
              maxLength={MOMENT_FIELD_MAX.address}
              placeholder="Where’s it happening?"
              placeholderTextColor={theme.inkFaint}
              onSubmit={edit.done}
              accessibilityLabel="Address"
              style={{ ...fieldText, color: theme.ink }}
            />
          </View>
          {/* Dimmed while editing, like everything that isn't a field. */}
          {d.address.trim() ? <View pointerEvents="none" style={{ opacity: 0.35 }}>{mapChip}</View> : null}
        </View>
      ) : (
        line(
          <>
            <Icon name="pin" size={16} color={theme.inkSoft} />
            <VText variant="small" numberOfLines={1} style={{ flexShrink: 1 }}>{address}</VText>
            {mapChip}
          </>,
          'loc',
          () => Linking.openURL(`https://maps.apple.com/?q=${encodeURIComponent(address)}`).catch(() => {}),
          'address',
        )
      )}
      {when ? (
        // The same line in and out of the edit (nothing swaps): while editing
        // a tap opens the date picker, and it never shakes the edit bar.
        <View key="when" onStartShouldSetResponderCapture={edit ? markNoShake : undefined}>
          {line(
            <>
              <Icon name="clock" size={16} color={theme.inkSoft} />
              <VText variant="small">{when}</VText>
            </>,
            'when',
            d ? edit?.chooseDate : undefined,
            'when',
          )}
        </View>
      ) : null}
      {statusShown ? (
        // The struck-through eye (step 3's status words), then "Change": the
        // whole line opens Moment Privacy.
        <Pressable
          key="status"
          accessibilityRole="button"
          accessibilityLabel={`${statusShown.line}. ${MOMENT_STATUS_CHANGE}`}
          onPress={statusShown.onChange}
          style={({ pressed }) => [row, { opacity: pressed ? 0.6 : 1 }]}
        >
          <Icon name="eyeoff" size={16} color={theme.inkSoft} />
          <VText variant="small" color="inkSoft" style={{ flexShrink: 1 }}>
            {`${statusShown.line} · `}
            <VText variant="small" color="accent" style={{ fontFamily: 'InstrumentSans_600SemiBold' }}>{MOMENT_STATUS_CHANGE}</VText>
          </VText>
        </Pressable>
      ) : null}
      {link == null ? null : d && edit ? (
        <View key="link-edit" style={row}>
          <Icon name="link" size={16} color={theme.inkSoft} />
          <View style={{ flexShrink: 1 }}>
            <InlineField
              ref={edit.refs.link}
              value={d.link}
              onChangeText={(s) => edit.set('link', s)}
              onFocus={() => edit.onFieldFocus('link')}
              autoFocus={edit.focus === 'link'}
              maxLength={MOMENT_FIELD_MAX.link}
              url
              placeholder="Menu, event page…"
              placeholderTextColor={theme.inkFaint}
              onSubmit={edit.done}
              accessibilityLabel="Event Link"
              style={{ ...fieldText, color: theme.accent }}
            />
          </View>
        </View>
      ) : (
        line(
          <>
            {/* .ovc-line svg is ink-soft even on the accent line — only
                the label text carries accent. */}
            <Icon name="link" size={16} color={theme.inkSoft} />
            <VText variant="small" color="accent">Event Link</VText>
          </>,
          'link',
          // In-app browser — keep the user inside the moment (the Map
          // line above stays Linking: it should open the Maps app).
          () => WebBrowser.openBrowserAsync(link).catch(() => {}),
          'link',
        )
      )}
      {description == null ? (
        descHint && edit ? (
          // Reads as a prompt, not the moment's text (the profile bio's ruling,
          // 2026-11-12): a pencil and the placeholder grey. Touch and hold
          // only, as it says; it becomes the description field (swapsOut).
          <LongPressable
            key="desc-hint"
            swapsOut
            disabled={edit.busy}
            onLongPress={() => edit.start('description')}
            accessibilityLabel="Add a Description"
            accessibilityHint={MOMENT_EDIT_HINT}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 10 }}>
              <Icon name="edit" size={Math.round(small.fontSize)} color={theme.inkFaint} />
              <VText variant="small" color="inkFaint" style={{ flexShrink: 1 }}>Touch and hold to add a description</VText>
            </View>
          </LongPressable>
        ) : null
      ) : d && edit ? (
        <View key="desc-edit" style={{ marginTop: 10 }}>
          <InlineField
            ref={edit.refs.description}
            value={d.description}
            onChangeText={(s) => edit.set('description', s)}
            onFocus={() => edit.onFieldFocus('description')}
            autoFocus={edit.focus === 'description'}
            multiline
            // Return writes a new line here; the edit bar's Done saves.
            newlines
            maxLength={MOMENT_FIELD_MAX.description}
            placeholder="Notes for your guests…"
            placeholderTextColor={theme.inkFaint}
            accessibilityLabel="Description"
            style={{ ...fieldText, lineHeight: small.lineHeight, color: theme.inkSoft }}
          />
        </View>
      ) : (
        <DescriptionBlock
          key="desc"
          text={description}
          descOpen={descOpen}
          truncated={truncated}
          onToggle={truncated === null && !descOpen ? undefined : () => setDescOpen((o) => !o)}
          onLines={setClampLen}
          edit={edit}
        />
      )}
      {/* Always wrapped (dimmed + inert in place while editing): the
          participants' photos must never remount on an edit. */}
      <View style={{ opacity: d ? 0.35 : 1 }} pointerEvents={d ? 'none' : 'auto'} accessibilityElementsHidden={!!d} importantForAccessibility={d ? 'no-hide-descendants' : 'auto'}>
        <AvatarFoot meta={meta} isHostViewer={isHostViewer} myIdentityId={myIdentityId} onPress={onPeople} first={footOnly} />
      </View>
    </View>
  );
}

// The description, clamped to three lines with "more" / "less" inline. A
// host holds it to edit (it becomes the field: swapsOut); a tap still toggles.
export function DescriptionBlock({ text, descOpen, truncated, onToggle, onLines, edit }: {
  text: string;
  descOpen: boolean;
  truncated: string | null;
  onToggle: (() => void) | undefined;
  onLines: (len: number | null) => void;
  edit?: MomentEditApi;
}) {
  const body = (
    <>
      {/* Invisible un-clamped twin: reports the laid-out lines so the
          visible text can be cut at the real 3-line break. */}
      <VText
        variant="small"
        pointerEvents="none"
        onTextLayout={(e) => {
          const lines = e.nativeEvent.lines;
          onLines(lines.length > 3 ? lines.slice(0, 3).reduce((n, l) => n + l.text.length, 0) : null);
        }}
        style={{ position: 'absolute', left: 0, right: 0, opacity: 0 }}
      >
        {text}
      </VText>
      {descOpen ? (
        // Expanded: "less" flows inline at the end of the last line.
        <VText variant="small" color="inkSoft" style={{ marginTop: 10 }}>
          {text}
          <VText variant="small" style={{ fontFamily: 'InstrumentSans_600SemiBold' }} color="accent">
            {'  less'}
          </VText>
        </VText>
      ) : (
        <VText variant="small" color="inkSoft" numberOfLines={3} style={{ marginTop: 10 }}>
          {truncated ?? text}
          {truncated !== null ? (
            <VText variant="small" style={{ fontFamily: 'InstrumentSans_600SemiBold' }} color="accent">
              {' more'}
            </VText>
          ) : null}
        </VText>
      )}
    </>
  );
  if (!edit) return <Pressable onPress={onToggle} disabled={!onToggle}>{body}</Pressable>;
  return (
    <LongPressable swapsOut disabled={edit.busy} onPress={onToggle} onLongPress={() => edit.start('description')} accessibilityHint={MOMENT_EDIT_HINT}>
      {body}
    </LongPressable>
  );
}

// .ovc-foot + .ovc-chip: 28px initials circles, -8 overlap, host = accent,
// overflow chip = accent tint, "Hosted by <b>…</b>".
export function AvatarFoot({ meta, isHostViewer, myIdentityId, onPress, first }: { meta: NonNullable<MetaView>; isHostViewer: boolean; myIdentityId: string; onPress: () => void; first?: boolean }) {
  const { theme } = useTheme();
  if (meta.participants.length === 0) return null;
  const hostId = meta.hostIdentityId ?? (meta.hostUserId !== null ? `u:${meta.hostUserId}` : null);
  const ordered = [...meta.participants].sort((a, b) => (a.id === hostId ? -1 : b.id === hostId ? 1 : 0));
  const shown = ordered.slice(0, 3);
  const extra = ordered.length - shown.length;
  const isSelfHost = hostId === myIdentityId && isHostViewer;
  // Prefer the roster entry (kept fresh by rename propagation) over the
  // create-time meta.host snapshot.
  const hostName = ordered.find((p) => p.id === hostId)?.displayName ?? meta.host;

  const chip = (p: { id: string; displayName: string; imageUrl: string | null }, i: number) => (
    // The overlapping avatar-stack chip: shared Avatar with the `ring` treatment
    // (2px theme.bg border + image inset), host-tinted, in a negative-margin wrap.
    <View key={p.id} style={{ marginLeft: i === 0 ? 0 : -8 }}>
      <Avatar imageUrl={p.imageUrl} name={p.displayName} size={30} ring host={p.id === hostId} initialsSize={12} />
    </View>
  );

  return (
    // Tapping the avatar stack opens People (design behaviour).
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="View people"
      onPress={onPress}
      style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: first ? 0 : 14, opacity: pressed ? 0.6 : 1 })}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        {shown.map(chip)}
        {extra > 0 ? (
          <View
            style={{
              width: 30, height: 30, borderRadius: 15, marginLeft: -8,
              borderWidth: 2, borderColor: theme.bg, backgroundColor: theme.accentTint,
              alignItems: 'center', justifyContent: 'center',
            }}
          >
            <VText variant="small" style={{ fontFamily: 'InstrumentSans_600SemiBold' }} color="accent">+{extra}</VText>
          </View>
        ) : null}
      </View>
      <VText variant="small" color="inkSoft">
        Hosted by <VText variant="small" style={{ fontFamily: 'InstrumentSans_600SemiBold' }}>{isSelfHost ? 'you' : hostName}</VText>
      </VText>
    </Pressable>
  );
}

// Pre-tasting hide-lineup gate: the server returns an empty wine list until
// revealAt (lib/sessionState.ts buildWinesView).
// .lock-card + .cd countdown cells + .lock-start.
// `revealAt` null (a look-in whose record yields no time): the title and the
// text only, no countdown (Moment Visibility R5).
export function LockCard({ revealAt }: { revealAt: number | null }) {
  const { theme } = useTheme();
  const phone = usePhoneTokens();
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const remaining = revealAt === null ? 0 : Math.max(0, revealAt - Date.now());
  const s = Math.floor(remaining / 1000);
  const cells: Array<[string, number]> = [
    ['days', Math.floor(s / 86400)],
    ['hrs', Math.floor((s % 86400) / 3600)],
    ['min', Math.floor((s % 3600) / 60)],
    ['sec', s % 60],
  ];
  // DATE_LOCALE → English words, region's date order + 12/24h (see
  // lib/locale.ts). Date + time joined with a space (no comma/dot between them,
  // matching the "when" line), so format the two parts separately rather than
  // letting toLocaleString insert a locale comma.
  const revealDate = new Date(revealAt ?? 0);
  const when =
    revealDate.toLocaleDateString(DATE_LOCALE, { weekday: 'short', day: 'numeric', month: 'short' }) +
    ' ' +
    revealDate.toLocaleTimeString(DATE_LOCALE, { hour: 'numeric', minute: '2-digit' });
  return (
    <View style={{ alignItems: 'center', paddingTop: 30, paddingBottom: 34, borderBottomWidth: 1, borderBottomColor: theme.rule }}>
      <View style={{ width: 56, height: 56, borderRadius: 28, backgroundColor: theme.surfaceSunk, alignItems: 'center', justifyContent: 'center', marginBottom: 16 }}>
        <Icon name="eyeoff" size={24} color={theme.inkSoft} />
      </View>
      <VText style={{ fontFamily: 'InstrumentSans_600SemiBold', ...phone.text('subhead') }}>
        Something good awaits you
      </VText>
      <VText color="inkSoft" style={{ textAlign: 'center', ...phone.text('small'), maxWidth: 280, marginTop: 8, marginBottom: 22 }}>
        The host has kept the line-up under wraps. It opens when the reveal time arrives.
      </VText>
      {revealAt !== null ? (
      <>
      <View style={{ flexDirection: 'row', gap: 8 }}>
        {cells.map(([label, v]) => (
          <View key={label} style={{ width: phone.lerp(58, 64), backgroundColor: theme.surfaceSunk, borderRadius: radius.md, paddingTop: 10, paddingBottom: 7, alignItems: 'center' }}>
            <VText style={{ fontFamily: 'InstrumentSans_600SemiBold', ...phone.text('title') }}>
              {String(v).padStart(2, '0')}
            </VText>
            <VText color="inkSoft" style={{ fontFamily: 'InstrumentSans_600SemiBold', fontSize: 10, letterSpacing: 1, textTransform: 'uppercase', marginTop: 5 }}>
              {label}
            </VText>
          </View>
        ))}
      </View>
      <VText variant="small" style={{ fontFamily: 'InstrumentSans_600SemiBold', marginTop: 18 }} color="accent">
        Line-up reveals {when}
      </VText>
      </>
      ) : null}
    </View>
  );
}

// .tempty — role-aware: only viewers with add-rights get the "add the first
// thing" invitation (guest copy is unspecced in the handoff; flagged).
export function EmptyLineup({ canAdd, onAdd }: { canAdd: boolean; onAdd: () => void }) {
  const { theme } = useTheme();
  const phone = usePhoneTokens();
  // The empty state lives in a flex:1 slot. When the tab bar hides for a sheet,
  // that slot grows (the freed bar space), and center-justified content would
  // shift down by half the delta — then back on close: the "jump". Fix: freeze
  // this view's FIRST measured height (bar present) and pin it as a FIXED height.
  // A fixed-height block doesn't grow with the slot, so the centering holds.
  const [h, setH] = useState(0);
  return (
    <View
      onLayout={(e) => { const m = e.nativeEvent.layout.height; if (h === 0 && m > 0) setH(m); }}
      style={[h > 0 ? { height: h } : { flex: 1 }, { alignItems: 'center', justifyContent: 'center', paddingVertical: 32 }]}
    >
      <View style={{ width: 64, height: 64, borderRadius: 32, backgroundColor: theme.surfaceSunk, alignItems: 'center', justifyContent: 'center', marginBottom: 16 }}>
        <Icon name="glass" size={30} color={theme.inkSoft} />
      </View>
      <VText style={{ fontFamily: 'InstrumentSans_600SemiBold', ...phone.text('subhead') }}>Nothing in the line-up yet</VText>
      <VText color="inkSoft" style={{ textAlign: 'center', ...phone.text('small'), maxWidth: 260, marginTop: 6 }}>
        {canAdd
          ? "Add the first thing you're tasting: a bottle, a cup, a plate."
          : 'The host is still putting the line-up together.'}
      </VText>
      {canAdd ? (
        <Pressable
          accessibilityRole="button"
          onPress={onAdd}
          style={({ pressed }) => ({
            flexDirection: 'row', alignItems: 'center', gap: 7, marginTop: 20,
            paddingVertical: 11, paddingHorizontal: 18, borderRadius: radius.pill,
            backgroundColor: theme.accent, opacity: pressed ? 0.85 : 1,
          })}
        >
          <Icon name="plus" size={17} color={theme.accentInk} />
          <VText variant="body" style={{ fontFamily: 'InstrumentSans_600SemiBold' }} color={theme.accentInk}>
            Add Impression
          </VText>
        </Pressable>
      ) : null}
    </View>
  );
}

// .lu-add — full-width dashed-accent "Add impression" row that trails a
// populated line-up (host/cohost/provider only). The empty state uses a filled
// accent pill instead (above); this dashed variant matches the design's
// in-list affordance.
export function AddImpressionRow({ onPress }: { onPress: () => void }) {
  return <DashedAddRow title="Add Impression" onPress={onPress} />;
}

// .lurow: idx · thumb · name/vintage + maker + style · score/rated column.
// The whole row opens the impression detail (02e); unrated rows carry the
// .lu-rate pill, rated rows the one-star score chip.
//
// Blind variants (host on a blind session — `reveal.hostRevealUi`), per the
// ADR-0007 direct-manipulation model:
//  - hidden (host sees the real wine, guests don't): a translucent eye-off
//    overlay covers the photo; tapping the photo ARMS (accent overlay + the
//    hint line flips to "tap again"), tapping again reveals.
//  - revealed: the photo is clear except a corner eye badge — tapping the
//    badge hides again INSTANTLY (the damage-control path).
//  - masked (_blind, blind-for-all): the mystery placeholder is the same
//    tap target.
// Guests' masked rows carry their own hint line (the old quiet strip died).
export function LuRow({
  wine, index, myIdentityId, ratings, onPress, reveal, move, registerHandle,
}: {
  wine: WireWine;
  index: number;
  myIdentityId: string;
  ratings: RatingsView | null;
  onPress: () => void;
  reveal: RevealProps;
  /** Accessible reorder (PR #65): VoiceOver rotor actions mirroring the
   *  drag gesture. Null when reordering is unavailable. */
  move?: RowMoveActions | null;
  /** The impression layer grows out of this row and folds back into it
   *  (build 2): its window frame on demand + a static copy (the face), keyed
   *  by wine id. */
  registerHandle?: RegisterRow;
}) {
  const { theme } = useTheme();
  const rowRef = useRef<ViewInstance>(null);
  // The face is built when asked (a fold after paging needs today's row).
  const faceProps = useRef({ wine, index, myIdentityId, ratings, reveal });
  faceProps.current = { wine, index, myIdentityId, ratings, reveal };
  useEffect(() => {
    if (!registerHandle) return;
    const handle: RowHandle = {
      // A belt on the callback: a row that unmounted never answers.
      measure: () => new Promise((resolve) => {
        const node = rowRef.current;
        if (!node) return resolve(null);
        const t = setTimeout(() => resolve(null), 120);
        node.measureInWindow((x, y, width, height) => {
          clearTimeout(t);
          resolve(width > 0 && height > 0 ? { x, y, width, height } : null);
        });
      }),
      get face() {
        const p = faceProps.current;
        return (
          <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
            <LuRow wine={p.wine} index={p.index} myIdentityId={p.myIdentityId} ratings={p.ratings} reveal={{ ...p.reveal, armedId: null }} onPress={() => {}} />
          </View>
        );
      },
    };
    return registerHandle(wine.id, handle);
  }, [registerHandle, wine.id]);
  const phone = usePhoneTokens();
  const compact = phone.surface('compactList');
  const badge = phone.surface('badge');
  const myScore = ratings?.[myIdentityId]?.ratings[wine.id]?.score ?? 0;
  const { hostRevealUi, revealBusy } = reveal;
  const armed = reveal.armedId === wine.id;
  const revealedToGuests = !!wine.revealedAt;
  // A _blind wine is the SERVER'S redaction stub (name "Wine N", blank fields) —
  // render the mystery placeholder while it's _blind, FULL STOP. Do NOT un-mask
  // on an optimistic revealedAt: under blind-for-all the host's reveal stamps
  // revealedAt locally but the real fields only arrive on the next poll (which
  // also clears _blind), so un-masking early would surface the literal "Wine N"
  // stub as if it were the wine's name. The pill label uses revealedToGuests, so
  // a just-revealed stub correctly shows a "Hide" pill on the placeholder until
  // the poll brings the real row. (Normal blind never hits this — the host's
  // wines come back _blind:false with real data, so masked is always false.)
  const masked = !!wine._blind;
  // Host sees the real wine but it's still hidden from guests (normal blind,
  // unrevealed). Drives the eye-off thumb badge + the resting "Hidden from
  // guests" tag. A revealed wine, or a masked one, is not this.
  const hostSeesHidden = hostRevealUi && !masked && !revealedToGuests;

  // The whole row always opens the impression; the photo (host, blind) is an
  // INNER Pressable that claims its own taps for arm/reveal — same nesting
  // pattern as the IrBar sibling controls.
  const thumbSize = phone.size('recentThumb');
  const moveActions = [
    ...(move?.up ? [{ name: 'moveUp', label: 'Move up in the line-up' }] : []),
    ...(move?.down ? [{ name: 'moveDown', label: 'Move down in the line-up' }] : []),
  ];
  return (
    <Pressable
      ref={rowRef}
      onPress={onPress}
      accessibilityActions={moveActions.length > 0 ? moveActions : undefined}
      onAccessibilityAction={(e) => {
        if (e.nativeEvent.actionName === 'moveUp') move?.up?.();
        else if (e.nativeEvent.actionName === 'moveDown') move?.down?.();
      }}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: phone.lerp(12, 16),
        paddingVertical: compact.paddingY(phone.lerp(12, 16)),
        opacity: pressed ? 0.6 : 1,
      })}
    >
      {/* .lu-idx: 18w, 13/600, ink-faint, tabular */}
      <VText
        surface="badge"
        color="inkFaint"
        style={{ width: phone.lerp(18, 22), textAlign: 'center', fontFamily: 'InstrumentSans_600SemiBold', ...phone.text('small'), fontVariant: ['tabular-nums'] }}
      >
        {index + 1}
      </VText>
      {masked ? (
        // .lu-masked: sunk bg, dashed rule border, eye-off. For the host under
        // blind-for-all the placeholder is ALSO the reveal trigger (same
        // arm→confirm as a photo; armed = accent). A just-revealed stub shows
        // the corner eye while the poll fetches the real row.
        hostRevealUi ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              revealedToGuests ? `Hide impression ${index + 1} from guests`
              : armed ? `Tap again to reveal impression ${index + 1}`
              : `Reveal impression ${index + 1}, tap twice`
            }
            disabled={revealBusy}
            onPress={() => (revealedToGuests ? reveal.onHideOne(wine.id) : reveal.onThumbTap(wine.id))}
            style={{
              width: thumbSize, height: thumbSize, borderRadius: radius.sm,
              backgroundColor: armed ? theme.accentTint : theme.surfaceSunk,
              borderWidth: 1, borderStyle: armed ? 'solid' : 'dashed', borderColor: armed ? theme.accentLine : theme.rule,
              alignItems: 'center', justifyContent: 'center',
            }}
          >
            <Icon name={armed || revealedToGuests ? 'eye' : 'eyeoff'} size={phone.size('pushChevron')} color={armed ? theme.accent : theme.inkFaint} />
          </Pressable>
        ) : (
          <View
            style={{
              width: thumbSize, height: thumbSize, borderRadius: radius.sm, backgroundColor: theme.surfaceSunk,
              borderWidth: 1, borderStyle: 'dashed', borderColor: theme.rule,
              alignItems: 'center', justifyContent: 'center',
            }}
          >
            <Icon name="eyeoff" size={phone.size('pushChevron')} color={theme.inkFaint} />
          </View>
        )
      ) : (
        // .lu-thumbwrap — on a blind session the photo IS the host's reveal
        // control (ADR-0007).
        <View style={{ width: thumbSize, height: thumbSize }}>
          <Thumb uri={wine.imageUrl} size={thumbSize} />
          {hostSeesHidden ? (
            // Hidden: translucent glass over the WHOLE photo (sanctioned
            // over-photo fill) + centred glyph; armed flips it accent. Tap =
            // arm, tap again = reveal.
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={armed ? `Tap again to reveal ${wine.name}` : `Reveal ${wine.name}, tap twice`}
              disabled={revealBusy}
              onPress={() => reveal.onThumbTap(wine.id)}
              style={{
                position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, borderRadius: radius.sm,
                backgroundColor: armed ? alpha(theme.accent, 0.55) : GLASS_FILL,
                borderWidth: armed ? 1.5 : 0, borderColor: theme.accent,
                alignItems: 'center', justifyContent: 'center',
              }}
            >
              <Icon name={armed ? 'eye' : 'eyeoff'} size={phone.size('pushChevron')} color="#fff" />
            </Pressable>
          ) : hostRevealUi && revealedToGuests ? (
            // Revealed: the WHOLE photo is the hide trigger (Simon — not just
            // the badge); the corner eye badge (.lu-hidebadge geometry) is the
            // visual cue riding inside the transparent overlay.
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Hide ${wine.name} from guests`}
              disabled={revealBusy}
              onPress={() => reveal.onHideOne(wine.id)}
              style={{ position: 'absolute', top: 0, left: 0, right: -4, bottom: -4 }}
            >
              <View
                style={{
                  position: 'absolute', right: 0, bottom: 0, width: 22, height: 22, borderRadius: 11,
                  backgroundColor: theme.surface, borderWidth: 1, borderColor: theme.rule,
                  alignItems: 'center', justifyContent: 'center',
                }}
              >
                <Icon name="eye" size={13} color={theme.inkSoft} />
              </View>
            </Pressable>
          ) : null}
        </View>
      )}
      <View style={{ flex: 1, minWidth: 0 }}>
        {masked ? (
          <>
            <VText surface="compactList" numberOfLines={1} style={{ fontFamily: 'InstrumentSans_600SemiBold', ...phone.text('body') }}>
              Impression {index + 1}
            </VText>
            {/* The old quiet strip's context, moved onto the thing itself:
                guests learn WHY it's masked right on the row (Simon's call). */}
            <VText surface="compactList" color="inkSoft" style={{ ...phone.text('small'), marginTop: 1 }}>
              {hostRevealUi ? 'Hidden from everyone' : 'Hidden until the host reveals it'}
            </VText>
            {hostRevealUi && !revealedToGuests ? (
              <VText surface="compactList" variant="caption" numberOfLines={1} style={{ marginTop: 1 }} color={armed ? 'accent' : 'inkFaint'}>
                {armed ? 'Tap once more to reveal' : 'Double-tap the box to reveal'}
              </VText>
            ) : null}
          </>
        ) : (
          <>
            {/* .lu-name: "Oslavje - 2018" — the dash stays in the name
                colour; only the year itself is ink-soft regular. The host's
                hidden-from-guests tag rides the name line (resting only). */}
            <VText surface="compactList" numberOfLines={1} style={{ fontFamily: 'InstrumentSans_600SemiBold', ...phone.text('body') }}>
              {wine.name}
              {wine.vintage ? (
                <>
                  {' - '}
                  <VText surface="compactList" color="inkSoft" style={{ fontFamily: 'InstrumentSans_400Regular', ...phone.text('body') }}>{wine.vintage}</VText>
                </>
              ) : null}
            </VText>
            {hostSeesHidden ? (
              <>
                <VText surface="compactList" variant="caption" numberOfLines={1} style={{ fontFamily: 'InstrumentSans_600SemiBold', marginTop: 1 }} color="inkSoft">
                  Hidden from guests
                </VText>
                <VText surface="compactList" variant="caption" numberOfLines={1} style={{ marginTop: 1 }} color={armed ? 'accent' : 'inkFaint'}>
                  {armed ? 'Tap once more to reveal' : 'Double-tap the photo to reveal'}
                </VText>
              </>
            ) : wine.producer ? (
              <VText surface="compactList" color="inkSoft" numberOfLines={1} style={{ ...phone.text('small'), marginTop: 1 }}>{wine.producer}</VText>
            ) : null}
            {hostRevealUi && revealedToGuests ? (
              // The hide direction needs its own hint (Simon) — it takes the
              // caption slot (grape/type still lives on the impression detail)
              // so revealed rows keep the 3-line rhythm: name / producer / hint.
              <VText surface="compactList" variant="caption" color="inkFaint" numberOfLines={1} style={{ marginTop: 1 }}>
                Tap the photo to hide
              </VText>
            ) : null}
            {/* Normal (non-blind) rows drop the grape/type caption entirely —
                the row sizes to name + producer centered against the thumb.
                Blind/host rows keep their 3 lines. Grape/type still lives on
                the impression detail. (Simon) */}
          </>
        )}
      </View>
      {(
        // .lu-right2: score chip when rated, .lu-rate pill when not
        <View style={{ alignItems: 'flex-end', gap: 4 }}>
          {myScore > 0 ? (
            <StarScore value={myScore} size={18} />
          ) : (
            <View
              style={{
                borderWidth: 1,
                borderColor: theme.accentLine,
                borderRadius: radius.pill,
                paddingVertical: badge.paddingY(phone.lerp(5, 7)),
                paddingHorizontal: phone.lerp(13, 16),
              }}
            >
              <VText surface="badge" style={{ fontFamily: 'InstrumentSans_600SemiBold', ...phone.text('small') }} color="accent">
                Rate
              </VText>
            </View>
          )}
        </View>
      )}
    </Pressable>
  );
}


// Add ⇄ ⋯ hand-off (Simon's ask): on Compare the Add control slides INTO the
// ⋯ beside it and grows back out of it on Line-up, instead of popping.
// Mechanics: the outer window's layout width animates to 0 (the bar's
// flexible title absorbs the freed space, so the window — and the
// left-anchored pill riding in it — moves right); opacity holds ~solid and
// fades only at the tail (a linear fade on the fast-start ease read as "just
// disappears" on device). Duration matches the pane push (dur3).
// `reach` (hero bar): the clip window overhangs the layout footprint by
// `reach` (`width + reach`, `marginRight: -reach`), and the pill gets the
// same extra translateX travel — so it slides toward the ⋯ and vanishes at
// the window's right edge. The hero passes reach=6 (the gap): the vanish
// line is the ⋯ circle's LEFT edge — clipping at its CENTER doubled the two
// translucent glass fills wherever they overlapped, unfixable by fading.
// reach=0 (plain bar) clips at the window edge; that bar's borderless
// controls have no fill to stack.
export function CollapsingAdd({ show, reach = 0, progress, onSize, children }: { show: boolean; reach?: number; progress?: SharedValue<number>; onSize?: (w: number, h: number) => void; children: React.ReactNode }) {
  const [w, setW] = useState(0);
  // Optionally driven through a caller-owned shared value so a sibling (the
  // hero ⋯) can animate off the SAME morph progress (its counter-dim).
  const internal = useSharedValue(show ? 1 : 0);
  const anim = progress ?? internal;
  useEffect(() => {
    // Directional easing: the shared fast-start curve made the collapse read
    // much quicker than the expand (most travel + the tail fade landed in the
    // first third; the expand stayed visible for the full duration — Simon's
    // device call). Exit accelerates (slow → swallowed at the end), entrance
    // decelerates (out fast → settle) — perceived duration now matches.
    anim.value = withTiming(show ? 1 : 0, {
      duration: motion.dur3,
      easing: ReEasing.bezier(...(show ? motion.easeOut : motion.easeIn)),
      reduceMotion: ReduceMotion.System,
    });
  }, [show, anim]);
  const style = useAnimatedStyle(() =>
    w > 0
      ? {
          width: w * anim.value + reach,
          marginRight: -reach,
          // Solid slide, tail fade only: with the clip at the ⋯'s LEFT edge
          // (zero fill overlap — see the call site) the pill can stay solid
          // for the whole travel and just soften at the vanish point.
          opacity: interpolate(anim.value, [0, 0.25, 1], [0, 1, 1]),
        }
      : { opacity: anim.value, marginRight: 0, ...(show ? null : { width: 0 }) },
  );
  const pill = useAnimatedStyle(() => ({
    transform: [{ translateX: (1 - anim.value) * reach }],
  }));
  return (
    <Reanimated.View
      pointerEvents={show ? 'auto' : 'none'}
      // pointerEvents blocks touch only — keep the collapsed (or mid-collapse)
      // control out of the accessibility tree too, on both platforms.
      accessibilityElementsHidden={!show}
      importantForAccessibility={show ? 'auto' : 'no-hide-descendants'}
      style={[{ overflow: 'hidden', flexDirection: 'row' }, style]}
    >
      <Reanimated.View
        style={[{ flexShrink: 0 }, pill]}
        onLayout={(e) => {
          setW(e.nativeEvent.layout.width);
          onSize?.(e.nativeEvent.layout.width, e.nativeEvent.layout.height);
        }}
      >
        {children}
      </Reanimated.View>
    </Reanimated.View>
  );
}

// The Add ⇄ ⋯ morph's single fill: pill capsule ∪ ⋯ circle in ONE nonzero
// path, so overlapping subpaths paint once (uniform — no dark crescent at
// the intersection, structurally). Geometry mirrors CollapsingAdd's window
// math in the cluster's coordinate space: visible capsule = [ (1-t)·reach,
// min((1-t)·reach + w, w·t + reach) ]; circle at [w·t + 6, +C]. The capsule
// subpath is dropped once its width falls under a hair's breadth.
export function MorphUnionFill({ morph, pillW, pillH, circle, reach }: { morph: SharedValue<number>; pillW: number; pillH: number; circle: number; reach: number }) {
  // 2px bleed on every side: the control sizes are comfort-lerped
  // (fractional), and shapes drawn flush to the canvas edge get their bottom
  // arc shaved by sub-pixel rounding (Simon's "cut at the bottom" nit).
  const PAD = 2;
  const H = Math.max(pillH, circle) + PAD * 2;
  const W = pillW + reach + 6 + circle + PAD * 2;
  const props = useAnimatedProps(() => {
    'worklet';
    const t = morph.value;
    const cx = PAD + pillW * t + 6 + circle / 2;
    const cy = H / 2;
    const r = circle / 2;
    // ⚠️ Same winding as the capsule (both sweep=1 / clockwise): under the
    // NONZERO fill rule, opposite windings cancel — the overlap would render
    // as a HOLE instead of a union.
    const circlePath = `M ${cx - r} ${cy} A ${r} ${r} 0 1 1 ${cx + r} ${cy} A ${r} ${r} 0 1 1 ${cx - r} ${cy} Z`;
    const x0 = PAD + (1 - t) * reach;
    const x1 = PAD + Math.min((1 - t) * reach + pillW, pillW * t + reach);
    const w = x1 - x0;
    if (w < 1) return { d: circlePath };
    const pr = Math.min(pillH / 2, w / 2);
    const py = cy - pillH / 2;
    const capsule = `M ${x0 + pr} ${py} L ${x1 - pr} ${py} A ${pr} ${pr} 0 0 1 ${x1 - pr} ${py + pillH} L ${x0 + pr} ${py + pillH} A ${pr} ${pr} 0 0 1 ${x0 + pr} ${py} Z`;
    return { d: capsule + ' ' + circlePath };
  });
  return (
    <Svg pointerEvents="none" width={W} height={H} style={{ position: 'absolute', left: -PAD, top: '50%', marginTop: -H / 2 }}>
      <MorphPath animatedProps={props} fill={GLASS_FILL} fillRule="nonzero" />
    </Svg>
  );
}

// Header "Add" control (.hv-add) — sits left of the ⋯ for host/cohost/provider.
// Collapses label→glyph exactly like the impression Crave button: when
// `collapsed`, the label is dropped and only the + glyph remains (no width
// animation — the row just reflows, same as IrBar's crave). Visual modes:
//  - plain bar (no cover): BORDERLESS bare-ink + glyph + "Add", NO background
//    fill and NO accent — it sits beside the borderless ink back/⋯ on that bar,
//    so it reads as one of that bar's controls (Simon's call).
//  - cover-hero bar: a GLASS pill pre-collapse (white + glyph + "Add" on the dark
//    scrim — the fill IS needed there for legibility over the photo), collapsing
//    to a bare ink + glyph once the bar goes solid, matching the back/⋯ circles.
export function LineupAddButton({
  onPress, collapsed, glass, noBg,
}: {
  onPress: () => void;
  // cover-hero only: drop the label, leave the + glyph (mirrors crave's titleShown)
  collapsed?: boolean;
  // cover-hero only: glass pill treatment over the photo (pre-collapse)
  glass?: boolean;
  /** Hero morph: the capsule FILL is drawn by the union SVG behind (one shape
   * with the ⋯ circle — two stacked translucent fills double their
   * intersection as a dark crescent); this keeps only content + paddings. */
  noBg?: boolean;
}) {
  const { theme } = useTheme();
  const phone = usePhoneTokens();
  const surface = phone.surface('button');
  const onGlass = glass && !collapsed;
  // Plain bar + collapsed cover: bare ink (like the back/⋯). Only the over-photo
  // glass variant is white.
  const iconColor = onGlass ? '#fff' : theme.ink;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Add Impression"
      onPress={onPress}
      hitSlop={6}
      style={({ pressed }) => ({
        flexDirection: 'row', alignItems: 'center', gap: phone.lerp(6, 8), minHeight: surface.height(phone.size('actionPillHeight')),
        // Only the over-photo glass variant carries a fill + rounded pill; the
        // plain-bar and collapsed variants are borderless.
        paddingHorizontal: onGlass ? phone.lerp(13, 16) : 4,
        borderRadius: onGlass ? phone.lerp(17, 19) : 0,
        backgroundColor: onGlass && !noBg ? GLASS_FILL : 'transparent',
        opacity: pressed ? 0.6 : 1,
      })}
    >
      {/* Base 17px glyph in every state — matches the .hv-add spec; we borrow
          the Crave button's collapse mechanism, not its icon size. */}
      <Icon name="plus" size={phone.size('actionIcon')} color={iconColor} />
      {!collapsed ? (
        <VText surface="button" style={{ fontFamily: 'InstrumentSans_600SemiBold', ...phone.text('small'), color: iconColor }}>
          Add
        </VText>
      ) : null}
    </Pressable>
  );
}
