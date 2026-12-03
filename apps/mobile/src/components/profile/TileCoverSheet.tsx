import { BottomSheetFlatList, BottomSheetFooter, type BottomSheetFooterProps } from '@gorhom/bottom-sheet';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Image } from 'expo-image';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, View } from 'react-native';
import { pickPhoto } from '@/components/moments/momentForm';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ToggleRow } from '@/components/moments/settingsParts';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { Sheet } from '@/components/ui/Sheet';
import { VText } from '@/components/ui/VText';
import { getTilePhotos, type TileKey } from '@/lib/api/profile';
import { useScreenReaderEnabled } from '@/lib/screenReader';
import { radius, useTheme } from '@/theme';

const GAP = 8;
const LABEL: Record<TileKey, string> = { impressions: 'Impressions', moments: 'Moments', cravings: 'Cravings' };
// The selection of the photo you just took or chose (not a URL yet).
const PICKED = '__picked__';
type GridItem = { kind: 'add' } | { kind: 'picked' } | { kind: 'photo'; url: string };
const RowGap = () => <View style={{ height: GAP }} />;

// 04·R5g2 — "Cover for <Tile>": pick a tile's cover from that tile's own
// photos (the server's pickable pool: yours, never an unrevealed blind wine;
// every one, newest first, 60 a page, the next loaded as you scroll; the
// tile's own upload leads). Fixed snap + the sheet's own (virtualised) list,
// Cancel | Use Photo pinned by gorhom's footer (apps/mobile/CLAUDE.md Sheet
// notes). Cells carry an explicit height, never `aspectRatio`: in the old
// wrapping grid Yoga stretched aspect-ratio cells to their line and every row
// after the first collapsed to nothing (only two photos showed, 2026-12-03).
// Pre-selected = the server's pin (the tile's chosen photo while it is offered);
// Use Photo is live when the selection is not the current pin (so an automatic
// photo can be pinned, and an unchanged pin is never re-written).
// Selected = the 3pt accent ring + check badge (a selection state, not a card
// border — flagged in the plan).
// "Always Show the Newest" (ruled 2026-11-14, not in the design): the switch
// is part of the selection, saved by the footer like a photo ("Use Newest",
// the PATCH's null). On = no photo picked (it starts on for an automatic
// tile); selecting a photo turns it off; turning it off goes back to the pin.
// Leaving your own uploaded photo deletes it (server-side), as picking
// another photo does.
// Your own photo (ruled 2026-11-12): the first cell, Add Photo, offers Take
// Photo / Choose from Library; the result joins the grid selected, and Use
// Photo uploads + pins it (nothing is uploaded before, so Cancel leaves no
// trace). A tile's own upload comes back from the server as the pin.
export function TileCoverSheet({
  tile, pinned, onClose, onUse, onUpload,
}: {
  tile: TileKey | null;
  // The header says the tile shows a CHOSEN cover. A chosen photo that was
  // hidden again still shows on the tile (D3) but the pool can't offer it
  // (`pin` null there), so the switch reads both.
  pinned: boolean;
  onClose: () => void;
  // Resolves when saved; throws to keep the sheet open (the caller alerts).
  // `null` = back to the newest photo (automatic).
  onUse: (tile: TileKey, url: string | null) => Promise<void>;
  // The same for your own photo (a fitted data URL).
  onUpload: (tile: TileKey, dataUrl: string) => Promise<void>;
}) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  // Hold the last tile through the close animation (the title mustn't blank).
  const [held, setHeld] = useState<TileKey | null>(tile);
  useEffect(() => {
    if (tile) setHeld(tile);
  }, [tile]);
  // The OPEN tile keys the pool (the held one only covers the close).
  const active = tile ?? held;
  const [selected, setSelected] = useState<string | null>(null);
  // The switch; null until this opening's fresh pool says whether a photo is pinned.
  const [auto, setAuto] = useState<boolean | null>(null);
  const [picked, setPicked] = useState<{ dataUrl: string; previewUri: string } | null>(null);
  const [gridW, setGridW] = useState(0);
  const [saving, setSaving] = useState(false);
  // One read per OPENING, and a clean start, decided during the render that
  // opens it: a new opening never shows (or seeds from) an earlier one's pages
  // (a cached pool can list a photo re-hidden since: Codex). A close keeps
  // everything, so the grid and its selection stay put while the sheet
  // animates away (clearing your added photo on Cancel shifted every row).
  const [opening, setOpening] = useState(() => (tile ? Date.now() : 0));
  const [prevTile, setPrevTile] = useState(tile);
  if (tile !== prevTile) {
    setPrevTile(tile);
    if (tile) {
      setOpening(Date.now());
      setSelected(null);
      setPicked(null);
      setAuto(null);
    }
  }
  const photos = useInfiniteQuery({
    queryKey: ['profile-photos', active, opening],
    queryFn: ({ pageParam }) => getTilePhotos(active!, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next ?? undefined,
    enabled: tile != null && opening > 0,
    staleTime: Infinity,
    gcTime: 0,
    // No background refetch: it would re-read every loaded page, and after a
    // failed page drop the retry footer without retrying that page (Codex).
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  // Every loaded page (the server pages by cursor; the de-duplication is only a
  // belt for React's keys). `pin` comes with the first page.
  const pages = photos.data?.pages;
  const pool = useMemo(() => (pages ? [...new Set(pages.flatMap((p) => p.photos))] : null), [pages]);
  const fresh = tile != null && pool != null;
  const pin = fresh ? pages![0].pin : null;
  const chosen = pinned || pin !== null;
  // Seed ONCE per opening, from the fresh first page: an automatic tile starts
  // with the switch on and nothing selected; a pinned one with the switch off
  // and the server's pin selected (maybe on a page not loaded yet; none when
  // it was hidden again; never the header's copy, which can be stale: Codex).
  // A pick made meanwhile is kept.
  const seededFor = useRef(0);
  // Anything you did in this opening (a photo, the switch, Add Photo) before
  // the fresh pool arrived wins over the seed (Codex: a cleared selection is
  // a choice too, not "untouched").
  const touched = useRef(false);
  useEffect(() => {
    if (!tile) {
      seededFor.current = 0;
      touched.current = false;
      return;
    }
    if (seededFor.current === opening || !pool) return;
    seededFor.current = opening;
    if (touched.current) return;
    setAuto(!chosen);
    setSelected(pin);
  }, [tile, opening, pool, chosen, pin]);
  const select = (url: string) => {
    touched.current = true;
    setSelected(url);
    setAuto(false);
  };
  const toggleAuto = (on: boolean) => {
    touched.current = true;
    setAuto(on);
    setSelected(on ? null : pin);
  };

  // Live for "the newest" when a cover is chosen now, for your picked photo,
  // or for a photo the FRESH pool offers that isn't already the pin.
  // Only while open: a close keeps the selection but clears `pin` (Codex).
  const canUse = tile != null && !saving && (auto ? fresh && chosen : selected === PICKED ? picked != null : pool != null && selected != null && pool.includes(selected) && selected !== pin);
  const use = useCallback(async () => {
    if (!tile || (!auto && !selected)) return;
    setSaving(true);
    try {
      if (auto) await onUse(tile, null);
      else if (selected === PICKED) {
        if (picked) await onUpload(tile, picked.dataUrl);
      } else await onUse(tile, selected!);
    } catch {
      // The caller alerted; the sheet stays open with the selection.
    } finally {
      setSaving(false);
    }
  }, [tile, auto, selected, picked, onUse, onUpload]);
  // The live OPENING, read after the picker resolves: a pick that lands after
  // the sheet closed, moved to another tile, or was closed and reopened (the
  // image fitting runs on after the native picker is gone) is dropped, not
  // carried into the next opening (review 2026-11-12, Codex 2026-12-03).
  const liveOpening = useRef<number | null>(null);
  useLayoutEffect(() => {
    liveOpening.current = tile ? opening : null;
    return () => {
      liveOpening.current = null;
    };
  }, [tile, opening]);
  const addOwn = useCallback(async () => {
    const forOpening = liveOpening.current;
    if (forOpening == null) return;
    const r = await pickPhoto();
    if (!r || liveOpening.current !== forOpening) return;
    if ('failed' in r) {
      Alert.alert('Couldn’t Use This Photo', 'Try another one.');
      return;
    }
    touched.current = true;
    setPicked(r);
    setSelected(PICKED);
    setAuto(false);
  }, []);

  const renderFooter = useCallback(
    (props: BottomSheetFooterProps) => (
      <BottomSheetFooter {...props}>
        <View style={{ flexDirection: 'row', gap: 12, paddingHorizontal: 20, paddingTop: 10, paddingBottom: insets.bottom + 12, backgroundColor: theme.surface }}>
          <Button title="Cancel" variant="secondary" onPress={onClose} disabled={saving} style={{ flex: 1 }} />
          <Button title={auto ? 'Use Newest' : 'Use Photo'} variant="primary" onPress={use} disabled={!canUse} loading={saving} style={{ flex: 1 }} />
        </View>
      </BottomSheetFooter>
    ),
    [insets.bottom, theme.surface, onClose, use, canUse, saving, auto],
  );

  // Add Photo + your picked photo first, then the tile's photos loaded so far
  // (kept through the close animation).
  const items = useMemo<GridItem[]>(
    () => [{ kind: 'add' }, ...(picked ? [{ kind: 'picked' } as const] : []), ...(pool ?? []).map((url) => ({ kind: 'photo', url }) as const)],
    [picked, pool],
  );
  const cellW = gridW > 0 ? (gridW - 2 * GAP) / 3 : 0;
  const extra = useMemo(() => ({ selected, saving, cellW }), [selected, saving, cellW]);
  const screenReader = useScreenReaderEnabled();
  const label = active ? LABEL[active] : '';
  return (
    <Sheet open={tile != null} onClose={onClose} snapPoints={['62%']} enableDynamicSizing={false} footerComponent={renderFooter}>
      {/* Plain View, never BottomSheetView, around the scrollable (the
          sheet-scroll invariant, apps/mobile/CLAUDE.md). */}
      <View style={{ flex: 1 }}>
        <View style={{ paddingHorizontal: 20, paddingTop: 8, gap: 6, paddingBottom: 14 }}>
          <VText variant="subhead" style={{ fontFamily: 'InstrumentSans_600SemiBold' }}>{`Cover for ${label}`}</VText>
          <VText variant="small" color="inkSoft">{`Pick a photo from your ${label.toLowerCase()}, or add your own.`}</VText>
          <View style={{ paddingTop: 8 }}>
            <ToggleRow flush title="Always Show the Newest" value={auto === true} onChange={toggleAuto} disabled={auto === null || saving} />
          </View>
        </View>
        <BottomSheetFlatList
          data={cellW > 0 ? items : []}
          keyExtractor={(it) => (it.kind === 'photo' ? it.url : it.kind)}
          numColumns={3}
          columnWrapperStyle={{ gap: GAP }}
          ItemSeparatorComponent={RowGap}
          contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: insets.bottom + 96 }}
          showsVerticalScrollIndicator={false}
          removeClippedSubviews={!screenReader}
          onLayout={(e) => setGridW(e.nativeEvent.layout.width - 40)}
          onEndReachedThreshold={0.5}
          onEndReached={() => {
            if (tile && photos.hasNextPage && photos.fetchStatus === 'idle' && !photos.isError) void photos.fetchNextPage({ cancelRefetch: false });
          }}
          renderItem={({ item }) =>
            item.kind === 'add' ? (
              <AddCell width={cellW} disabled={saving} onPress={() => void addOwn()} />
            ) : item.kind === 'picked' ? (
              <Cell url={picked!.previewUri} width={cellW} on={selected === PICKED} onPress={() => select(PICKED)} />
            ) : (
              <Cell url={item.url} width={cellW} on={item.url === selected} onPress={() => select(item.url)} />
            )
          }
          extraData={extra}
          ListFooterComponent={
            (!photos.data && !photos.isError) || photos.fetchStatus !== 'idle' ? (
              <ActivityIndicator color={theme.inkSoft} style={{ paddingVertical: 24 }} />
            ) : photos.isError ? (
              <Pressable
                accessibilityRole="button"
                disabled={!tile}
                onPress={() => void (photos.isFetchNextPageError ? photos.fetchNextPage({ cancelRefetch: false }) : photos.refetch({ cancelRefetch: false }))}
                style={{ paddingVertical: 16 }}
              >
                <VText variant="small" color="inkSoft">Couldn’t load your photos. Check your connection and tap to try again.</VText>
              </Pressable>
            ) : undefined
          }
        />
      </View>
    </Sheet>
  );
}

// The first cell: Take Photo / Choose from Library (the house chooser). The
// photo cell's 4:5 footprint on the sunk fill, no border; the glyph above the
// label, the pair centred both ways (the label too when it wraps at large
// text sizes).
function AddCell({ width, disabled, onPress }: { width: number; disabled: boolean; onPress: () => void }) {
  const { theme } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Add Your Own Photo"
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({ width, height: (width * 5) / 4, borderRadius: radius.md, backgroundColor: theme.surfaceSunk, opacity: pressed ? 0.6 : 1 })}
    >
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 6, paddingHorizontal: 8 }}>
        <Icon name="cam" size={24} color={theme.inkSoft} />
        <VText variant="caption" color="inkSoft" numberOfLines={2} style={{ fontFamily: 'InstrumentSans_600SemiBold', textAlign: 'center' }}>Add Photo</VText>
      </View>
    </Pressable>
  );
}

// .yo-tpimg — a 4:5 photo, radius md; selected = inset 3pt accent ring + the
// check badge (20pt accent disc, white check, 6pt in from the top-right).
function Cell({ url, width, on, onPress }: { url: string; width: number; on: boolean; onPress: () => void }) {
  const { theme } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: on }}
      accessibilityLabel="Photo"
      onPress={onPress}
      style={{ width, height: (width * 5) / 4, borderRadius: radius.md, overflow: 'hidden', backgroundColor: theme.surfaceSunk }}
    >
      <Image source={{ uri: url }} style={StyleSheet.absoluteFill} contentFit="cover" transition={120} />
      {on ? (
        <>
          <View pointerEvents="none" style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, borderRadius: radius.md, borderWidth: 3, borderColor: theme.accent }} />
          <View pointerEvents="none" style={{ position: 'absolute', top: 6, right: 6, width: 20, height: 20, borderRadius: 10, backgroundColor: theme.accent, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name="check" size={14} color={theme.accentInk} />
          </View>
        </>
      ) : null}
    </Pressable>
  );
}
