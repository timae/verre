import { BottomSheetModalProvider } from '@gorhom/bottom-sheet';
import { keepPreviousData, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Keyboard, RefreshControl, View } from 'react-native';
import { useSharedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AddFriendsSheet } from '@/components/people/AddFriendsSheet';
import { Avatar } from '@/components/ui/Avatar';
import { PeopleRow } from '@/components/people/PeopleRow';
import { ToolRow } from '@/components/profile/lists/ListParts';
import { ToggleCard } from '@/components/moments/settingsParts';
import { FollowButton, compactCount } from '@/components/profile/ProfileHeader';
import { CenteredMessage, ErrorState } from '@/components/ui/ConnectionState';
import { IconPill } from '@/components/ui/IconPill';
import { TabPager } from '@/components/ui/TabPager';
import { TabStrip } from '@/components/ui/TabStrip';
import { ToolButton } from '@/components/ui/ToolButton';
import { VText } from '@/components/ui/VText';
import { VBar } from '@/components/VBar';
import { PeopleGoneError, getPeoplePage, peopleKey, type PeopleTab, type PersonRow } from '@/lib/api/people';
import { profileQueryOptions } from '@/lib/api/users';
import { GUTTER, TAB_BAR_CLEARANCE } from '@/lib/layout';
import { confirmUnfollow, relate, usePersonBusy } from '@/lib/relationship';
import { feedHref, useSessionTab } from '@/lib/sessionStack';
import { usePushGuard } from '@/lib/usePushGuard';
import { useTheme } from '@/theme';
import { useMeId } from '@/lib/meId';
import { useScreenReaderEnabled } from '@/lib/screenReader';

// People (handoff 04·11 / 04·11a / 04·11c): someone's Friends / Followers /
// Following, yours or anyone's whose profile you may see. Pushed from the
// profile's counts and in-common row (lib/sessionStack.ts feedHref 'people').
//
//   bar: "People" + (yours) the + Add pill → Add Friends, (theirs) your
//        connection to them (the FollowButton, D7 confirm on unfollow);
//   tabs: counted from their profile header (`compactCount`), switched by a
//        tap or a swipe between the lists (TabPager, ruled 2026-12-03: one
//        list per tab, mounted in front or next to it, so a swipe shows rows;
//        the search and the switch below are shared by the three);
//   tool row (D12, a flagged deviation: the app's 36pt search standard, not
//        the mock's 46): Discoveries' ToolRow at the top of EVERY page, bound
//        to the one shared search (device pass 2026-12-04: above the pager a
//        swipe on it didn't switch tabs and opened the keyboard; on a page it
//        moves the pager, and the field focuses only on a tap, like
//        Discoveries'): yours = your code button + search; theirs = search,
//        then "Only people you know" (D4: people you follow, the server's
//        `known=1`; its count is the first page's `knownCount`);
//   rows: PeopleRow, one useInfiniteQuery per (id, tab, known, q) in each
//        tab's PeoplePane; search debounced 250 ms, from 2 characters.
// Relationship writes go through lib/relationship.ts: an unfollow that went
// through takes the row off a list your follow put them on (your Friends and
// Following, their "Only People You Know"); the confirm is the slip guard
// (ruled 2026-11-12).

const PEOPLE_TABS: readonly PeopleTab[] = ['friends', 'followers', 'following'];

export function PeopleScreen({ userId, initialTab, initialKnown }: { userId: string; initialTab: PeopleTab; initialKnown: boolean }) {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const mount = useSessionTab();
  const queryClient = useQueryClient();
  const guard = usePushGuard();
  const meId = useMeId();
  const own = meId === userId;

  const headerQ = useQuery(profileQueryOptions(userId));
  const profile = headerQ.data;
  const full = profile?.state === 'ok' ? profile : null;

  const [tab, setTab] = useState<PeopleTab>(initialTab);
  const [knownOn, setKnown] = useState(initialKnown);
  const known = knownOn && !own;
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  useEffect(() => {
    const q = query.trim();
    const t = setTimeout(() => setSearch(q.length >= 2 ? q : ''), 250);
    return () => clearTimeout(t);
  }, [query]);
  const [addOpen, setAddOpen] = useState(false);

  const [gone, setGone] = useState(false);
  const onGone = useCallback(() => setGone(true), []);
  // Every page has its own search field: a focused one must not stay up on a
  // page out of view (a VoiceOver activation of a tab is no touch, so the
  // outside-touch dismissal never runs; Discoveries' select does the same).
  const selectTab = (next: PeopleTab) => {
    Keyboard.dismiss();
    setTab(next);
  };
  const progress = useSharedValue(PEOPLE_TABS.indexOf(initialTab));
  const onOpenRow = useCallback((row: PersonRow) => guard(() => router.push(feedHref(mount, 'profile', { id: String(row.id) }))), [guard, router, mount]);
  const onFollowRow = useCallback((row: PersonRow) => {
    if (row.isFollowing) confirmUnfollow({ name: row.name, followsYou: row.followsViewer }, () => void relate(queryClient, row.id, 'unfollow', meId));
    else void relate(queryClient, row.id, 'follow');
  }, [queryClient, meId]);

  // Your connection to them, top right (theirs only).
  const ownerBusy = usePersonBusy(userId);
  const relOwner = profile && !own && (profile.state === 'ok' || profile.state === 'shell') ? profile : null;
  const ownerFollow = () => {
    if (!relOwner) return;
    if (relOwner.isFollowing) confirmUnfollow(relOwner, () => void relate(queryClient, userId, 'unfollow', meId));
    else void relate(queryClient, userId, 'follow');
  };
  const barRight = own ? (
    <IconPill icon="user-plus" label="Add" accessibilityLabel="Add Friends" onPress={() => setAddOpen(true)} />
  ) : relOwner ? (
    <FollowButton isFollowing={relOwner.isFollowing} followsYou={relOwner.followsYou} busy={ownerBusy} onPress={ownerFollow} name={relOwner.name} />
  ) : null;

  const counts: Record<PeopleTab, number | null> = {
    friends: full?.friendsCount ?? null,
    followers: full?.stats.followers ?? null,
    following: full?.stats.following ?? null,
  };
  const tabs = PEOPLE_TABS.map((key) => {
    const word = key === 'friends' ? 'Friends' : key === 'followers' ? 'Followers' : 'Following';
    const n = counts[key];
    return { key, label: n == null ? word : `${word} ${compactCount(n)}`, accessibilityLabel: n == null ? word : `${word}, ${n}` };
  });

  const body = gone ? (
    <CenteredMessage title="These people aren’t available" />
  ) : (
    <>
      <View style={{ paddingHorizontal: GUTTER }}>
        <TabStrip tabs={tabs} active={tab} onSelect={selectTab} fit progress={progress} />
      </View>
      <TabPager
        pages={PEOPLE_TABS}
        active={tab}
        onActive={setTab}
        progress={progress}
        renderPage={(key) => (
          <PeoplePane
            userId={userId}
            tab={key}
            front={key === tab}
            own={own}
            meId={meId}
            known={known}
            knownOn={knownOn}
            onKnown={setKnown}
            query={query}
            onQuery={setQuery}
            onCode={own ? () => setAddOpen(true) : undefined}
            search={search}
            inCommon={full?.inCommon?.count}
            refetchHeader={headerQ.refetch}
            onGone={onGone}
            onOpen={onOpenRow}
            onFollow={onFollowRow}
          />
        )}
      />
    </>
  );

  return (
    // A SCREEN-LOCAL provider for the Add Friends sheet (apps/mobile/CLAUDE.md:
    // there is no root provider).
    <BottomSheetModalProvider>
      <View style={{ flex: 1, paddingTop: insets.top }}>
        <View style={{ paddingHorizontal: GUTTER }}>
          {/* The owner's 26pt photo before the title (the mock's pushBar `.yo-tav`), like the profile's bar: only with a photo. */}
          <VBar title="People" titleLeading={full?.imageUrl ? <Avatar imageUrl={full.imageUrl} name={full.name} size={26} /> : undefined} right={barRight} />
        </View>
        {body}
        {own ? <AddFriendsSheet open={addOpen} onClose={() => setAddOpen(false)} meId={userId} /> : null}
      </View>
    </BottomSheetModalProvider>
  );
}

// One tab's list. Its own query (the search and "Only People You Know" come
// from the screen, shared by the three); "Friends and people you follow · N"
// from its own first page, kept while a search runs (a q page carries no
// count); before the Friends tab's first page, the header's in-common count is
// the same number (lib/profileHeader.ts). A list the server calls gone
// reports it: the screen then shows only the message, as before.
function PeoplePane({ userId, tab, front, own, meId, known, knownOn, onKnown, query, onQuery, onCode, search, inCommon, refetchHeader, onGone, onOpen, onFollow }: {
  userId: string;
  tab: PeopleTab;
  front: boolean;
  own: boolean;
  meId: string | null;
  known: boolean;
  knownOn: boolean;
  onKnown: (on: boolean) => void;
  /** The search as typed (the tool row on every page shows it) and its setter. */
  query: string;
  onQuery: (q: string) => void;
  /** Your own People: the code button. */
  onCode?: () => void;
  search: string;
  inCommon: number | undefined;
  refetchHeader: () => Promise<unknown>;
  onGone: () => void;
  onOpen: (row: PersonRow) => void;
  onFollow: (row: PersonRow) => void;
}) {
  const screenReader = useScreenReaderEnabled();
  const { theme } = useTheme();
  // Only the pane in FRONT follows the shared search and switch, and only it
  // refetches (a follow's invalidation, the app's return): a pane behind keeps
  // the values it last had in front, so once the neighbours have loaded each
  // search step or follow refetches only the pane in front on the people
  // budget, not all three (a refetch reloads the pages it has loaded;
  // `rl:profile-people`, Fable review 2026-12-03). Not a hard limit: a
  // neighbour mounting for the first time loads the current search once, and
  // a short list behind can still load its next page (see `onEndReached`).
  // It catches up when it
  // comes to the front (its key changes, or its stale data refetches); while
  // that catch-up loads it keeps its rows (a spinner would replace them
  // mid-swipe), but a search typed in front still shows the spinner, as before.
  const latched = useRef({ known, search });
  const wasFront = useRef(front);
  const adopted = useRef<string | null>(null);
  if (front && !wasFront.current && (latched.current.known !== known || latched.current.search !== search)) adopted.current = `${known}|${search}`;
  wasFront.current = front;
  if (front) latched.current = { known, search };
  const q = latched.current;
  const listQ = useInfiniteQuery({
    queryKey: peopleKey(userId, tab, q.known, q.search),
    queryFn: ({ pageParam }) => getPeoplePage(userId, tab, { known: q.known, q: q.search || undefined, cursor: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (p) => p.nextCursor,
    staleTime: 15_000,
    // Behind: only its first load ('pending'). A failed one stays failed until
    // it comes to the front, or every follow's invalidation and every return
    // to the app would retry it there (Codex 2026-12-03).
    enabled: (query) => front || query.state.status === 'pending',
    placeholderData: adopted.current === `${q.known}|${q.search}` ? keepPreviousData : undefined,
    retry: (n, e) => !(e instanceof PeopleGoneError) && n < 1,
  });
  if (adopted.current && listQ.data && !listQ.isPlaceholderData) adopted.current = null; // caught up: typing shows the spinner again
  // Only the list in FRONT: a list behind doesn't refetch a failure, so it can
  // hold a 404 from an earlier visit (access restored since) and would blank a
  // working screen (Codex 2026-12-04). In front it refetches first, and a
  // list that had rows keeps the old error visible during that refetch: only
  // a settled answer counts.
  const gone = front && listQ.fetchStatus === 'idle' && listQ.error instanceof PeopleGoneError;
  useEffect(() => { if (gone) onGone(); }, [gone, onGone]);

  const [knownCount, setKnownCount] = useState<number | undefined>(undefined);
  const firstKnown = listQ.data?.pages[0]?.knownCount;
  useEffect(() => { if (firstKnown !== undefined) setKnownCount(firstKnown); }, [firstKnown]);
  const shownKnownCount = knownCount ?? (tab === 'friends' ? inCommon : undefined);

  const rows = useMemo(() => {
    const seen = new Set<string>();
    return (listQ.data?.pages ?? []).flatMap((p) => p.users).filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)));
  }, [listQ.data]);

  // Pull-to-refresh, the house pattern (FeedList / Moments home): an explicit
  // `pulling` state with a 600 ms floor, never `isRefetching` (the trailing
  // refresh after every follow would spin it).
  const [pulling, setPulling] = useState(false);
  const onPullRefresh = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    setPulling(true);
    const minVisible = new Promise<void>((r) => setTimeout(r, 600));
    Promise.allSettled([refetchHeader(), listQ.refetch(), minVisible]).then(() => setPulling(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refetchHeader, listQ.refetch]);

  const emptyText = search
    ? 'No matches.'
    : known
      ? 'No one you know here yet.'
      : !own
        ? 'No one here yet.'
        : tab === 'friends' ? 'No friends yet.' : tab === 'followers' ? 'No followers yet.' : 'Not following anyone yet.';
  const listBody = listQ.isPending ? (
    <View style={{ paddingVertical: 40, alignItems: 'center' }}>
      <ActivityIndicator color={theme.inkSoft} />
    </View>
  ) : listQ.isError && !listQ.data ? (
    <View style={{ height: 320 }}>
      <ErrorState onRetry={() => listQ.refetch()} retrying={listQ.isFetching} />
    </View>
  ) : null;

  return (
    <View style={{ flex: 1 }}>
    {/* .yo-toolrow — 36pt round button + the app's search pill (D12). */}
    <View style={{ paddingHorizontal: GUTTER }}>
      <ToolRow query={query} onQuery={onQuery} placeholder="Search people">
        {onCode ? <ToolButton icon="qr" label="Your Code and Scan" onPress={onCode} /> : null}
      </ToolRow>
    </View>
    <FlatList
      // A tap on the status bar scrolls to the top only when ONE scroll view
      // allows it (UIKit): the lists beside it in the pager don't.
      scrollsToTop={front}
      removeClippedSubviews={!screenReader}
      data={listBody ? [] : rows}
      keyExtractor={(r) => String(r.id)}
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ paddingHorizontal: GUTTER, paddingBottom: TAB_BAR_CLEARANCE }}
      refreshControl={<RefreshControl refreshing={pulling} onRefresh={onPullRefresh} tintColor={theme.inkSoft} />}
      onEndReachedThreshold={0.5}
      onEndReached={() => {
        if (listQ.hasNextPage && !listQ.isFetchingNextPage && !listQ.isPlaceholderData) void listQ.fetchNextPage();
      }}
      ListHeaderComponent={
        own ? undefined : (
          <View style={{ paddingBottom: 6 }}>
            <ToggleCard
              title="Only People You Know"
              subtitle={shownKnownCount == null ? 'Friends and people you follow' : `Friends and people you follow · ${shownKnownCount}`}
              value={knownOn}
              onChange={onKnown}
            />
          </View>
        )
      }
      ListEmptyComponent={
        listBody ?? (
          <VText variant="small" color="inkSoft" style={{ paddingVertical: 16 }}>
            {emptyText}
          </VText>
        )
      }
      ListFooterComponent={
        listQ.isFetchingNextPage ? (
          <View style={{ paddingVertical: 16, alignItems: 'center' }}>
            <ActivityIndicator color={theme.inkSoft} />
          </View>
        ) : undefined
      }
      renderItem={({ item }) => (
        <PeopleRow row={item} self={item.id === meId} onPress={() => onOpen(item)} onFollow={() => onFollow(item)} />
      )}
    />
    </View>
  );
}
