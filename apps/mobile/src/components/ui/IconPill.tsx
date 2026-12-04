import { Pressable } from 'react-native';
import { Icon, type IconName } from '@/components/ui/Icon';
import { VText } from '@/components/ui/VText';
import { usePhoneTokens } from '@/lib/layout';
import { radius, useTheme } from '@/theme';

// .hv-add — the bar's accent pill with a glyph (34h, glyph 17, label small
// 600, pad 0 14 0 11): the metrics of the Feed's Check In pill and Moments
// home's NewPill, extracted for the profile lists' "+ Check In" / "+ New" and
// People's "+ Add" (the older copies migrate when next touched).
export function IconPill({ icon, label, accessibilityLabel, onPress }: { icon: IconName; label: string; accessibilityLabel?: string; onPress: () => void }) {
  const { theme } = useTheme();
  const m = useIconPillMetrics();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      onPress={onPress}
      hitSlop={6}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: m.gap,
        minHeight: m.minHeight,
        paddingLeft: m.padLeft,
        paddingRight: m.padRight,
        borderRadius: radius.pill,
        backgroundColor: theme.accent,
        opacity: pressed ? 0.8 : 1,
      })}
    >
      <Icon name={icon} size={m.iconSize} color={theme.accentInk} />
      <VText surface="button" style={{ ...m.text, color: theme.accentInk }}>
        {label}
      </VText>
    </Pressable>
  );
}

// The pill's metrics, one definition for IconPill and the pill that morphs
// between a swipeable screen's tabs (TabActionPill).
export function useIconPillMetrics() {
  const phone = usePhoneTokens();
  return {
    minHeight: phone.surface('button').height(phone.size('actionPillHeight')),
    padLeft: phone.lerp(11, 14),
    padRight: phone.lerp(14, 17),
    gap: 6,
    iconSize: phone.size('actionIcon'),
    text: { fontFamily: 'InstrumentSans_600SemiBold', ...phone.text('small') },
  };
}
