// The bar's accent pill on a swipeable screen whose tabs have different
// actions (Discoveries: "+ Check In" on Impressions, "+ New" on Moments,
// nothing on Cravings). It MORPHS with the swipe (Simon, 2026-12-04: "the top
// right button should morph / transition nicely from one to the next when
// swiping"): one pill follows the TabPager's `progress`, its left edge sliding
// between the two tabs' pill widths (the right edge stays at the bar's end)
// while the labels cross-fade; toward a tab without an action it narrows from
// its left end into a CIRCLE at the bar's end (the "+" centred in it, the label
// fading as it goes), and the circle shrinks into nothing, gone at that tab; on
// the way back a dot grows into the circle, which stretches into the pill as it
// grows (Simon, 2026-12-04: "start small as circle and while grow transition
// into the shape of the button"). The right edge stays put, as between two
// pills. Fading only at the tiny end. The press target still changes at
// halfway, with the tab. Transform + opacity only (the sync
// UI-props path): the fill is a full-width pill slid right inside a capsule
// that clips it, so its round ends never stretch.
//
// Widths come from invisible copies of each IconPill (Dynamic Type included);
// until they are measured the shown page's plain IconPill shows. The press
// target and VoiceOver's button are the page the pill SHOWS (`progress`
// rounded: past halfway the next one, as the labels cross over), never the
// screen's tab: a tap on a tab sets it at once while the pill still shows the
// old page for the slide (Codex 2026-12-04: a press there opened the other
// action). A press runs only if that page is still the one shown, and a page
// change remounts the target, so a press in flight is dropped. The moving
// layers are hidden from VoiceOver and take no touch.

import { type ReactNode, useCallback, useState } from 'react';
import { type LayoutChangeEvent, Pressable, View } from 'react-native';
import Reanimated, { Extrapolation, interpolate, runOnJS, type SharedValue, useAnimatedReaction, useAnimatedStyle } from 'react-native-reanimated';
import { runOnUISync } from 'react-native-worklets';
import { Icon, type IconName } from '@/components/ui/Icon';
import { IconPill, useIconPillMetrics } from '@/components/ui/IconPill';
import { VText } from '@/components/ui/VText';
import { useTheme } from '@/theme';

export type TabAction = { icon: IconName; label: string; accessibilityLabel?: string; onPress: () => void };

// Room the invisible copies are measured in (wider than any pill can get).
const MEASURE_ROOM = 600;
// Toward a tab without an action, by how far the pill is still shown (v: 1 =
// a tab with one, 0 = without): the size grows from nothing over v 0 → SIZE_END,
// the circle stretches into the pill over SHAPE_START → 1 (overlapping: it
// stretches while it grows), the label fades in over LABEL_FROM → 1 of the
// stretch, and the whole fades in over the first FADE_BELOW of the size.
const SIZE_END = 0.5;
const SHAPE_START = 0.25;
const LABEL_FROM = 0.3;
const FADE_BELOW = 0.3;
// Never a zero scale (a singular transform); invisible by then anyway.
const MIN_SCALE = 0.01;

// A value per tab, at a float tab index.
function track(p: number, steps: number[], values: number[]): number {
  'worklet';
  return values.length === 1 ? values[0] : interpolate(p, steps, values, Extrapolation.CLAMP);
}

// 0 = nothing (the scale itself never goes under MIN_SCALE).
function sizeAt(v: number): number {
  'worklet';
  return interpolate(v, [0, SIZE_END], [0, 1], Extrapolation.CLAMP);
}
// 0 = a circle, 1 = the pill.
function shapeAt(v: number): number {
  'worklet';
  return interpolate(v, [SHAPE_START, 1], [0, 1], Extrapolation.CLAMP);
}
// The visible width: the circle's (the height) stretched toward the pill's.
function visibleWidth(p: number, steps: number[], widths: number[], shown: number[], height: number): number {
  'worklet';
  const w = Math.max(height, track(p, steps, widths));
  return height + (w - height) * shapeAt(track(p, steps, shown));
}

const sizeKey = (a: TabAction) => `${a.icon}|${a.label}`;

export function TabActionPill({ actions, current, progress }: {
  /** One per tab, in the pager's order; null = no action on that tab. */
  actions: readonly (TabAction | null)[];
  /** The screen's tab when the pill mounts (then it follows `progress`). */
  current: number;
  progress: SharedValue<number>;
}) {
  const m = useIconPillMetrics();
  const [sizes, setSizes] = useState<Partial<Record<string, { w: number; h: number }>>>({});
  const [pressed, setPressed] = useState(false);
  const count = actions.length;
  const [page, setPage] = useState(current);
  // A target remounted mid-press never sends its press-out.
  const showPage = useCallback((next: number) => {
    setPressed(false);
    setPage(next);
  }, []);
  const shownPage = () => {
    'worklet';
    return Math.max(0, Math.min(count - 1, Math.round(progress.value)));
  };
  useAnimatedReaction(shownPage, (next, prev) => {
    if (next !== prev) runOnJS(showPage)(next);
  });
  const present = actions.filter((a): a is TabAction => a !== null);
  if (present.length === 0) return null;
  const onMeasure = (k: string) => (e: LayoutChangeEvent) => {
    const { width: w, height: h } = e.nativeEvent.layout;
    setSizes((s) => (s[k]?.w === w && s[k]?.h === h ? s : { ...s, [k]: { w, h } }));
  };
  const keys = [...new Set(present.map(sizeKey))];
  const copies = (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ position: 'absolute', top: 0, right: 0, width: MEASURE_ROOM, alignItems: 'flex-end', opacity: 0 }}
    >
      {keys.map((k) => {
        const a = present.find((x) => sizeKey(x) === k)!;
        return (
          <View key={k} onLayout={onMeasure(k)}>
            <IconPill icon={a.icon} label={a.label} onPress={() => {}} />
          </View>
        );
      })}
    </View>
  );
  const cur = actions[page] ?? null;
  const run = () => {
    if (cur && runOnUISync(shownPage) === page) cur.onPress();
  };
  const measured = keys.every((k) => sizes[k] != null);
  // The copies stay the first child in both branches, so they never remount.
  if (!measured) return <View>{copies}{cur ? <IconPill key={page} {...cur} onPress={run} /> : null}</View>;

  const size = (a: TabAction) => sizes[sizeKey(a)]!;
  // A tab without an action borrows its nearest neighbour's pill (the left one
  // on a tie), so the pill keeps that shape while it fades out.
  const donor = actions.map((a, i) => {
    if (a) return a;
    for (let d = 1; d < actions.length; d++) {
      const near = actions[i - d] ?? actions[i + d];
      if (near) return near;
    }
    return present[0];
  });
  const maxW = Math.max(...present.map((a) => size(a).w));
  const height = Math.max(m.minHeight, ...present.map((a) => size(a).h));
  const steps = actions.map((_, i) => i);
  const widths = donor.map((a) => size(a).w);
  const shown = actions.map((a) => (a ? 1 : 0));
  const icons = [...new Set(present.map((a) => a.icon))].map((icon) => ({ icon, at: donor.map((a) => (a.icon === icon ? 1 : 0)) }));
  const labels = [...new Set(present.map((a) => a.label))].map((label) => ({ label, at: donor.map((a) => (a.label === label ? 1 : 0)) }));
  return (
    <View style={{ width: maxW, height }}>
      {copies}
      <Morph progress={progress} steps={steps} widths={widths} shown={shown} maxW={maxW} height={height} pressed={pressed}
        icons={icons} labels={labels} labelInset={m.padLeft + m.iconSize + m.gap} />
      {cur ? (
        <Pressable
          key={page}
          accessibilityRole="button"
          accessibilityLabel={cur.accessibilityLabel ?? cur.label}
          onPress={run}
          onPressIn={() => setPressed(true)}
          onPressOut={() => setPressed(false)}
          hitSlop={6}
          style={{ position: 'absolute', top: 0, right: 0, width: size(cur).w, height }}
        />
      ) : null}
    </View>
  );
}

function Morph({ progress, steps, widths, shown, maxW, height, pressed, icons, labels, labelInset }: {
  progress: SharedValue<number>;
  steps: number[];
  widths: number[];
  shown: number[];
  maxW: number;
  height: number;
  pressed: boolean;
  icons: { icon: IconName; at: number[] }[];
  labels: { label: string; at: number[] }[];
  labelInset: number;
}) {
  const { theme } = useTheme();
  const m = useIconPillMetrics();
  // The size grows about the CIRCLE's centre at the bar's end (maxW - height / 2;
  // the slot's own centre is maxW / 2, hence the shift).
  const group = useAnimatedStyle(() => {
    const size = sizeAt(track(progress.value, steps, shown));
    const s = Math.max(MIN_SCALE, size);
    return { opacity: interpolate(size, [0, FADE_BELOW], [0, 1], Extrapolation.CLAMP), transform: [{ translateX: ((maxW - height) / 2) * (1 - s) }, { scale: s }] };
  });
  const fill = useAnimatedStyle(() => ({ transform: [{ translateX: maxW - visibleWidth(progress.value, steps, widths, shown, height) }] }));
  return (
    <View
      // Never flattened: its opacity changes under a press.
      collapsable={false}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ opacity: pressed ? 0.8 : 1 }}
    >
      <Reanimated.View style={group}>
        <View style={{ width: maxW, height, borderRadius: height / 2, overflow: 'hidden' }}>
          <Reanimated.View style={[{ position: 'absolute', left: 0, top: 0, width: maxW, height, borderRadius: height / 2, backgroundColor: theme.accent }, fill]} />
          {icons.map(({ icon, at }) => (
            // In the circle the glyph is centred in it.
            <Layer key={`i:${icon}`} progress={progress} steps={steps} widths={widths} shown={shown} at={at} maxW={maxW} height={height} inset={m.padLeft}
              circleShift={(height - m.iconSize) / 2 - m.padLeft}>
              <Icon name={icon} size={m.iconSize} color={theme.accentInk} />
            </Layer>
          ))}
          {labels.map(({ label, at }) => (
            <Layer key={`l:${label}`} progress={progress} steps={steps} widths={widths} shown={shown} at={at} maxW={maxW} height={height} inset={labelInset} label>
              <VText surface="button" numberOfLines={1} style={{ ...m.text, color: theme.accentInk }}>{label}</VText>
            </Layer>
          ))}
        </View>
      </Reanimated.View>
    </View>
  );
}

// One glyph or label, riding the pill's left edge and cross-fading with its
// tab (a quick fade: at halfway both are faint, each well under a third). In
// the circle a glyph moves by `circleShift` (to its centre) and a label fades.
function Layer({ progress, steps, widths, shown, at, maxW, height, inset, circleShift = 0, label = false, children }: {
  progress: SharedValue<number>;
  steps: number[];
  widths: number[];
  shown: number[];
  at: number[];
  maxW: number;
  height: number;
  inset: number;
  circleShift?: number;
  label?: boolean;
  children: ReactNode;
}) {
  const style = useAnimatedStyle(() => {
    const p = progress.value;
    const t = shapeAt(track(p, steps, shown));
    const own = interpolate(track(p, steps, at), [0.35, 1], [0, 1], Extrapolation.CLAMP);
    return {
      opacity: label ? own * interpolate(t, [LABEL_FROM, 1], [0, 1], Extrapolation.CLAMP) : own,
      transform: [{ translateX: maxW - visibleWidth(p, steps, widths, shown, height) + circleShift * (1 - t) }],
    };
  });
  return (
    <Reanimated.View style={[{ position: 'absolute', left: 0, top: 0, height, paddingLeft: inset, flexDirection: 'row', alignItems: 'center' }, style]}>
      {children}
    </Reanimated.View>
  );
}
