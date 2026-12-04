// The swipe between a screen's tabs (Discoveries, People): one page per tab in
// a native PAGING scroll view (the opened post's and the theme picker's
// paging), so the OS does the physics and the drag-vs-scroll arbitration with
// each page's own vertical list. The left-edge back swipe still wins at the
// edge on every page (react-native-screens makes a scroll view's pan wait for
// the edge recognizer); a swipe right on the first page only bounces (the
// edge-only back ruling, 2026-07-12).
//
// CONTROLLED by the screen's tab: a tab tap (`active` changes from outside)
// scrolls there; a swipe reports the page nearest the middle through
// `onActive` as it crosses the halfway point. `progress` is the position as a
// float page index, written on the UI thread every frame (TabStrip's
// underline follows it). A page mounts when it is in front, its neighbours a
// moment after the screen opened or as soon as a drag starts (so a swipe
// shows its rows, not a spinner), and stays mounted while you are on the
// screen. Pages behind are hidden from VoiceOver: the tab strip switches.
//
// `contentOffset` alone isn't reliable for the opening page, so the pager
// scrolls there once its pages are laid out (ThemeSwipePicker's recipe). The
// prop is the OPENING page only, never the current one: Fabric sets the native
// offset whenever the prop changes, so following the tab would throw the page
// ahead of the finger at every halfway point (Fable review 2026-12-03).

import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useWindowDimensions, View } from 'react-native';
import Reanimated, { runOnJS, runOnUI, scrollTo, type SharedValue, useAnimatedRef, useAnimatedScrollHandler, useReducedMotion, useSharedValue } from 'react-native-reanimated';
import { runOnUISync } from 'react-native-worklets';

const NEIGHBOURS_AFTER_MS = 450;

export function TabPager<K extends string>({ pages, active, onActive, progress, renderPage }: {
  pages: readonly K[];
  active: K;
  onActive: (page: K) => void;
  progress: SharedValue<number>;
  renderPage: (page: K) => ReactNode;
}) {
  const { width } = useWindowDimensions();
  const reduceMotion = useReducedMotion();
  const ref = useAnimatedRef<Reanimated.ScrollView>();
  const count = pages.length;
  const index = Math.max(0, pages.indexOf(active));
  const pagesKey = pages.join('|');
  // Published after the commit (before the placement effect below), so a
  // report resolves against the pages on screen, never a render's.
  const pagesRef = useRef(pages);
  const activeRef = useRef(active);
  const onActiveRef = useRef(onActive);
  useLayoutEffect(() => {
    pagesRef.current = pages;
    activeRef.current = active;
    onActiveRef.current = onActive;
  });

  const [mounted, setMounted] = useState<ReadonlySet<K>>(() => new Set([active]));
  const mountAround = useCallback((from: number, to = from) => {
    const ps = pagesRef.current;
    const keys = ps.slice(Math.max(0, Math.min(from, to) - 1), Math.max(from, to) + 2);
    setMounted((m) => (keys.every((k) => m.has(k)) ? m : new Set([...m, ...keys])));
  }, []);
  useEffect(() => {
    const t = setTimeout(() => mountAround(pagesRef.current.indexOf(activeRef.current)), NEIGHBOURS_AFTER_MS);
    return () => clearTimeout(t);
  }, [mountAround]);

  // Where the scroll is (the page nearest the middle, JS mirror) and the page a
  // tab tap is scrolling to: the pages it passes on the way are not reported.
  const nearest = useRef({ key: active, index });
  const target = useRef<K | null>(null);
  const lastIndex = useSharedValue(index);
  // The page set and width the scroll position was last placed for: a report
  // queued under another one names an index of a different page (Codex
  // 2026-12-03: someone's hidden tile arriving mid-scroll).
  const layoutKey = `${width}|${pagesKey}`;
  const placedLayout = useRef(layoutKey);
  // Every scroll the pager issues is numbered, and the number is set on the UI
  // thread in the same step as the scroll is issued: a report carries the
  // number current when the UI thread made it, so one made before a newer
  // tap's scroll (queued behind JS work, or with Reduce Motion, where no
  // target suppresses it) is dropped instead of taking the tab back. The
  // layout the pager was last placed for is published there too: a scroll
  // event from another layout (the old handler, or the old geometry before
  // the new one is mounted) is ignored before it touches `progress` (Codex
  // 2026-12-03).
  const issued = useRef(0);
  const command = useSharedValue(0);
  const uiLayout = useSharedValue<string | null>(null);
  // `dragged`: a finger takes over. A tab tap's scroll it catches no longer
  // suppresses reports, and the page under it (from the native event, not the
  // JS mirror) is the tab from now on.
  const onNearest = useCallback((i: number, id: number, dragged: boolean) => {
    if (id !== issued.current) return;
    const key = pagesRef.current[i];
    if (key === undefined) return;
    nearest.current = { key, index: i };
    mountAround(i);
    if (dragged) target.current = null;
    if (target.current !== null) {
      if (key !== target.current) return;
      target.current = null;
    }
    if (key !== activeRef.current) onActiveRef.current(key);
  }, [mountAround]);
  // A NEW layout (the opening, a page set or width change) is placed with
  // React Native's own command, which runs after the commit's views are
  // mounted: Reanimated's `scrollTo` reaches the view at once and would be
  // clamped to the old content size. A tap on a layout already there takes
  // the direct path. A command never overtakes a newer one (`n <= command`:
  // a queued tap after a synchronous re-place).
  const scrollToPage = useCallback((page: number, animated: boolean, newLayout: boolean) => {
    const id = ++issued.current;
    const x = page * width;
    if (newLayout) {
      const fresh = runOnUISync((n: number, key: string, at: number) => {
        'worklet';
        if (n <= command.value) return false;
        command.value = n;
        uiLayout.value = key;
        lastIndex.value = at;
        progress.value = at;
        return true;
      }, id, layoutKey, page);
      if (fresh) ref.current?.scrollTo({ x, animated: false });
      return;
    }
    runOnUI((n: number, key: string, to: number, slide: boolean, at: number) => {
      'worklet';
      if (n <= command.value) return;
      command.value = n;
      uiLayout.value = key;
      if (!slide) {
        lastIndex.value = at;
        progress.value = at;
      }
      scrollTo(ref, to, 0, slide);
    })(id, layoutKey, x, animated, page);
  }, [command, uiLayout, layoutKey, lastIndex, progress, ref, width]);

  const onScroll = useAnimatedScrollHandler({
    onScroll: (e) => {
      if (uiLayout.value !== layoutKey || Math.abs(e.layoutMeasurement.width - width) > 1 || Math.abs(e.contentSize.width - count * width) > 1) return;
      const p = e.contentOffset.x / width;
      progress.value = p;
      const i = Math.min(count - 1, Math.max(0, Math.round(p)));
      if (i !== lastIndex.value) {
        lastIndex.value = i;
        runOnJS(onNearest)(i, command.value, false);
      }
    },
    onBeginDrag: (e) => {
      if (uiLayout.value !== layoutKey || Math.abs(e.layoutMeasurement.width - width) > 1 || Math.abs(e.contentSize.width - count * width) > 1) return;
      const i = Math.min(count - 1, Math.max(0, Math.round(e.contentOffset.x / width)));
      lastIndex.value = i;
      runOnJS(onNearest)(i, command.value, true);
    },
  });

  // A tab tap scrolls to its page; a change of the page set (someone's hidden
  // tile, known once their header loads) or of the width puts the same page
  // back in front without a slide. A tap back to the page still nearest,
  // before a tap's scroll crossed halfway, scrolls back there: the scroll
  // must not go on to the page left behind and report it (Codex 2026-12-03).
  useLayoutEffect(() => {
    const layoutChanged = placedLayout.current !== layoutKey;
    placedLayout.current = layoutKey;
    const atActive = nearest.current.key === active && nearest.current.index === index;
    if (!layoutChanged && atActive && target.current === null) return;
    const animated = !layoutChanged && !reduceMotion;
    target.current = animated && !atActive ? active : null;
    if (!animated) nearest.current = { key: active, index };
    mountAround(nearest.current.index, index);
    scrollToPage(index, animated, layoutChanged);
  }, [active, index, layoutKey, reduceMotion, mountAround, scrollToPage]);

  const opening = useRef({ x: index * width, y: 0 }).current;
  const placed = useRef(false);
  const place = () => {
    if (placed.current) return;
    placed.current = true;
    scrollToPage(index, false, true);
  };

  return (
    <Reanimated.ScrollView
      ref={ref}
      horizontal
      pagingEnabled
      // Never the status bar's scroll view: the page in front's list is
      // (UIKit picks one only when exactly one allows it).
      scrollsToTop={false}
      bounces={count > 1}
      showsHorizontalScrollIndicator={false}
      contentOffset={opening}
      onContentSizeChange={place}
      onScroll={onScroll}
      scrollEventThrottle={16}
      contentInsetAdjustmentBehavior="never"
      keyboardDismissMode="on-drag"
      // Every ancestor scroll view of a list needs it, or a tap on a row while
      // a search field is focused only closes the keyboard.
      keyboardShouldPersistTaps="handled"
      // flex:1 bounds the pager so each page's vertical list gets a real height
      // (the page wrappers stretch to it: a horizontal row stretches).
      style={{ flex: 1 }}
    >
      {pages.map((k) => {
        const front = k === active;
        return (
          <View
            key={k}
            // Always a real native view: the accessibility props below flip at
            // halfway, and a wrapper that is a view only while hidden would be
            // created / removed then, moving its list between native parents
            // mid-swipe (Codex 2026-12-03; ViewShadowNode's FormsView).
            collapsable={false}
            style={{ width }}
            accessibilityElementsHidden={!front}
            importantForAccessibility={front ? 'auto' : 'no-hide-descendants'}
          >
            {mounted.has(k) ? renderPage(k) : null}
          </View>
        );
      })}
    </Reanimated.ScrollView>
  );
}
