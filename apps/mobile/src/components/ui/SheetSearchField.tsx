import { useRef, useState } from 'react';
import { Pressable, View, type TextInputInstance, type ViewInstance } from 'react-native';
import { useRegisterInput } from '@/lib/keyboardDismiss';
import { usePhoneTokens } from '@/lib/layout';
import { useTheme } from '@/theme';
import { Icon } from './Icon';
import { TextField } from './TextField';

// How far a finger may travel between down and up for a tap (`tapToFocus`).
const TAP_SLOP = 10;

// The app-wide compact sheet/search pill. Extracted from CompareBody when the
// aroma detail sheet became its seventh consumer; feature components should
// not import a generic input from one another.
export function SheetSearchField({
  value,
  onChangeText,
  placeholder,
  highlight,
  onFocus,
  onBlur,
  autoFocus,
  tapToFocus,
}: {
  value: string;
  onChangeText: (text: string) => void;
  placeholder: string;
  highlight?: boolean;
  onFocus?: () => void;
  onBlur?: () => void;
  // Focus on mount (the keyboard comes up at once): a pane that only opens
  // from a tap on a search pseudo-field (Add Friends).
  autoFocus?: boolean;
  // On a pane that swipes sideways (Discoveries' lists, the moment's
  // Line-up | Compare): only a TAP focuses it (Simon, device pass 2026-12-04:
  // "the search field engages on swipe"). A TextInput focuses itself on its
  // own JS press and refuses to give that touch up, so a swipe that ended over
  // the pill focused it. While it isn't focused a cover over the pill takes
  // the touch instead and focuses the field only when the finger never went
  // further than TAP_SLOP from where it touched down: a swipe that starts on
  // it never focuses it, nor one that wanders off and comes back (the press
  // starts again on re-entry, so the start is the TOUCH's, and the first move
  // past the slop rules the touch out; Codex 2026-12-04), whatever moves (the pager, the moment's pan) or doesn't (a cover
  // moment's toolbars sit outside the swipe area). It keeps its touch when a
  // scroll asks for it (`cancelable={false}`, like the field it replaces): a
  // list beside it still coasting asks on every frame, and a tap then must
  // still focus. Once focused the cover is gone (cursor, selection, the clear
  // × as always). Hidden from VoiceOver: the field is the element.
  tapToFocus?: boolean;
}) {
  const { theme } = useTheme();
  const phone = usePhoneTokens();
  // Clearing is part of typing — the × must not bounce the keyboard.
  const clearRef = useRef<ViewInstance | null>(null);
  useRegisterInput(clearRef, value !== '');
  const inputRef = useRef<TextInputInstance | null>(null);
  const coverRef = useRef<ViewInstance | null>(null);
  const pressAt = useRef<{ x: number; y: number } | null>(null);
  const [focused, setFocused] = useState(false);
  const covered = !!tapToFocus && !focused;
  // A tap on it is a tap on an input (lib/keyboardDismiss): it must not close
  // a keyboard another field holds before this one takes it.
  useRegisterInput(coverRef, covered);
  // ONE skin everywhere (Simon's standard, 2026-07-03): surface + rule
  // border, matching the chip controls — never the sunken fill. Height rides
  // the formControl surface: 36 at default scale, growing with the text.
  // The clear target deliberately shares that compact height; widening it is
  // preferable to making every sibling search/control pill 44pt tall.
  const fieldH = phone.surface('formControl').height(36);
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, height: fieldH, paddingHorizontal: 12, borderRadius: 999, backgroundColor: theme.surface, borderWidth: highlight ? 1.5 : 1, borderColor: highlight ? theme.accent : theme.rule }}>
      <Icon name="search" size={16} color={theme.inkSoft} />
      <View style={{ flex: 1 }}>
        <TextField
          ref={inputRef}
          placeholder={placeholder}
          accessibilityLabel={placeholder}
          value={value}
          onChangeText={onChangeText}
          autoCorrect={false}
          autoCapitalize="none"
          onFocus={() => { setFocused(true); onFocus?.(); }}
          onBlur={() => { setFocused(false); onBlur?.(); }}
          autoFocus={autoFocus}
          style={{ height: fieldH, borderWidth: 0, backgroundColor: 'transparent', paddingHorizontal: 0, borderRadius: 0, fontSize: phone.text('small').fontSize, lineHeight: Math.round(phone.text('small').fontSize * 1.2) }}
        />
      </View>
      {covered ? (
        // Before the clear ×, so the × (and its slop) stays on top.
        <Pressable
          ref={coverRef}
          accessible={false}
          // A hardware keyboard reaches the field itself (no touch, no tap).
          focusable={false}
          importantForAccessibility="no"
          cancelable={false}
          // Window coordinates: the pill moves WITH a pager page, the finger
          // doesn't. A second finger is no tap.
          onTouchStart={({ nativeEvent: { pageX, pageY, touches } }) => {
            pressAt.current = touches.length <= 1 ? { x: pageX, y: pageY } : null;
          }}
          onPressMove={({ nativeEvent: { pageX, pageY } }) => {
            const at = pressAt.current;
            if (at && Math.hypot(pageX - at.x, pageY - at.y) > TAP_SLOP) pressAt.current = null;
          }}
          onTouchCancel={() => { pressAt.current = null; }}
          onPress={({ nativeEvent: { pageX, pageY } }) => {
            const at = pressAt.current;
            pressAt.current = null;
            if (at && Math.hypot(pageX - at.x, pageY - at.y) <= TAP_SLOP) inputRef.current?.focus();
          }}
          style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}
        />
      ) : null}
      {value !== '' ? (
        <Pressable
          ref={clearRef}
          accessibilityRole="button"
          accessibilityLabel="Clear Search"
          onPress={() => onChangeText('')}
          hitSlop={{ left: 8, right: 8 }}
          style={{ width: 40, height: fieldH, alignItems: 'center', justifyContent: 'center', marginRight: -6 }}
        >
          <Icon name="x" size={14} color={theme.inkFaint} />
        </Pressable>
      ) : null}
    </View>
  );
}
