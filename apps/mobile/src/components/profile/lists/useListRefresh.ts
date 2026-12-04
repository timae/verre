import * as Haptics from 'expo-haptics';
import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';

type Refetch = () => Promise<unknown>;

// The tile lists' freshness (lists plan D12): refreshed IN PLACE, never
// blanked. Every list refetches when it regains focus (a write inside a moment
// (rate, Crave) only marks your header stale), not on its first focus. Pull to
// refresh is the house pattern (PeopleScreen / FeedList): an explicit
// `pulling` state with a 600 ms floor, never `isRefetching`. On the swipeable
// Discoveries page all three lists are mounted, so only the one in FRONT
// (`active`) refetches on refocus; one behind refetches when it comes to the
// front (each refetch is a request on the lists' shared rate budget).
export function useListRefresh(refetchList: Refetch, refetchHeader?: Refetch, active = true) {
  const [pulling, setPulling] = useState(false);
  const listRef = useRef(refetchList);
  listRef.current = refetchList;
  const headerRef = useRef(refetchHeader);
  headerRef.current = refetchHeader;
  const onPullRefresh = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    setPulling(true);
    const minVisible = new Promise<void>((r) => setTimeout(r, 600));
    Promise.allSettled([listRef.current(), headerRef.current?.(), minVisible]).then(() => setPulling(false));
  }, []);
  const refetchInPlace = useCallback(() => { void listRef.current(); }, []);
  const activeRef = useRef(active);
  activeRef.current = active;
  const missed = useRef(false);
  const focused = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (focused.current) {
        if (activeRef.current) void listRef.current();
        else missed.current = true;
      }
      focused.current = true;
    }, []),
  );
  useEffect(() => {
    if (!active || !missed.current) return;
    missed.current = false;
    void listRef.current();
  }, [active]);
  return { pulling, onPullRefresh, refetchInPlace };
}
