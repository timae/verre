// .vtabs — the screen-level underline tab strip: the moment screen's Line-up |
// Compare (SessionTabs, a thin wrapper), People's Friends / Followers /
// Following and Discoveries' Impressions / Moments / Cravings. CONTROLLED: the
// screen owns the active tab. Centred in the strip (Simon's try-it ruling
// 2026-07-02 for the moment screen; one strip, one look).
//
// `fit`: the labels shrink to fit instead of pushing the strip past the screen
// (three counted tabs at large Dynamic Type); without it each tab is sized by
// its label, as the moment screen always was.
//
// `progress` (a swipeable screen's TabPager position, a float index into
// `tabs`): the underline FOLLOWS the swipe, sliding between the measured tabs
// and taking each one's width on the way (ruled 2026-12-03). It is one line
// moved by transform + opacity only (the sync UI-props allowlist), drawn where
// the active tab's own border sits; the labels' ink still follows `active`
// (the pager moves it at the halfway point). Until every tab is measured the
// active tab draws its own border, so the first frame isn't bare.

import { useState } from 'react';
import { type LayoutChangeEvent, Pressable, View } from 'react-native';
import Reanimated, { Extrapolation, interpolate, type SharedValue, useAnimatedStyle } from 'react-native-reanimated';
import { VText } from '@/components/ui/VText';
import { usePhoneTokens } from '@/lib/layout';
import { useTheme } from '@/theme';

export type TabStripItem<K extends string> = { key: K; label: string; accessibilityLabel?: string };

// The line's drawn width before its scale (any width works: it is a flat fill).
const LINE = 100;

export function TabStrip<K extends string>({
  tabs, active, onSelect, fit, progress,
}: {
  tabs: readonly TabStripItem<K>[];
  active: K;
  onSelect: (tab: K) => void;
  fit?: boolean;
  progress?: SharedValue<number>;
}) {
  const { theme } = useTheme();
  const phone = usePhoneTokens();
  const [frames, setFrames] = useState<Partial<Record<K, { x: number; w: number }>>>({});
  const onTabLayout = (key: K) => (e: LayoutChangeEvent) => {
    const { x, width: w } = e.nativeEvent.layout;
    setFrames((f) => (f[key]?.x === x && f[key]?.w === w ? f : { ...f, [key]: { x, w } }));
  };
  const measured = tabs.map((t) => frames[t.key]);
  const sliding = progress != null && measured.every((f) => f != null);
  const centres = sliding ? measured.map((f) => f!.x + f!.w / 2) : [];
  const widths = sliding ? measured.map((f) => f!.w) : [];
  // Built here, not in the worklet: the React Compiler hoists an inline
  // callback like `(_, i) => i` out to a plain JS function, which the UI
  // thread can't call ("Tried to synchronously call a Remote Function").
  const steps = centres.map((_, i) => i);
  const line = useAnimatedStyle(() => {
    if (!progress || centres.length === 0) return { opacity: 0, transform: [{ translateX: 0 }, { scaleX: 1 }] };
    const p = progress.value;
    const c = centres.length === 1 ? centres[0] : interpolate(p, steps, centres, Extrapolation.CLAMP);
    const w = widths.length === 1 ? widths[0] : interpolate(p, steps, widths, Extrapolation.CLAMP);
    return { opacity: 1, transform: [{ translateX: c - LINE / 2 }, { scaleX: w / LINE }] };
  });
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'center', gap: 2, borderBottomWidth: 1, borderBottomColor: theme.rule, marginBottom: 4 }}>
      {tabs.map(({ key, label, accessibilityLabel }) => {
        const on = key === active;
        return (
          <Pressable
            key={key}
            accessibilityRole="tab"
            accessibilityLabel={accessibilityLabel}
            accessibilityState={{ selected: on }}
            onPress={() => { if (!on) onSelect(key); }}
            onLayout={progress ? onTabLayout(key) : undefined}
            style={({ pressed }) => ({
              // 13 (was 10) — Simon's call for a roomier strip, same round as centering.
              paddingVertical: 13,
              paddingHorizontal: 12,
              borderBottomWidth: 2,
              borderBottomColor: on && !sliding ? theme.accent : 'transparent',
              marginBottom: -1,
              opacity: pressed && !on ? 0.6 : 1,
              ...(fit ? { flexShrink: 1, minWidth: 0 } : null),
            })}
          >
            <VText
              style={{ fontFamily: 'InstrumentSans_600SemiBold', ...phone.text('body') }}
              color={on ? 'ink' : 'inkSoft'}
              {...(fit ? { numberOfLines: 1, adjustsFontSizeToFit: true, minimumFontScale: 0.7 } : null)}
            >
              {label}
            </VText>
          </Pressable>
        );
      })}
      {progress ? (
        // Over the strip's own rule, like a tab's 2pt border (its -1 margin).
        <Reanimated.View
          pointerEvents="none"
          style={[{ position: 'absolute', left: 0, bottom: -1, width: LINE, height: 2, backgroundColor: theme.accent }, line]}
        />
      ) : null}
    </View>
  );
}
