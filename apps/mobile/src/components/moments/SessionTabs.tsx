// .vtabs — Line-up | Compare, one strip shared by both layouts of the session
// screen. CONTROLLED (Simon's ruling 2026-07-02): Compare is an in-screen tab
// swap — everything above the tabs (bar or cover hero) stays identical and
// there is no route change, no back-to-line-up. A thin wrapper over the shared
// strip (components/ui/TabStrip.tsx, People's tabs too): same props, same
// metrics. `progress` = the transition's 0 (Line-up) → 1 (Compare): the
// underline follows a tap's slide and a finger's swipe (2026-12-03).

import type { SharedValue } from 'react-native-reanimated';
import { TabStrip } from '@/components/ui/TabStrip';

export type SessionTab = 'lineup' | 'compare';

const TABS = [{ key: 'lineup', label: 'Line-up' }, { key: 'compare', label: 'Compare' }] as const;

export function SessionTabs({ active, onSelect, progress }: { active: SessionTab; onSelect: (tab: SessionTab) => void; progress?: SharedValue<number> }) {
  return <TabStrip tabs={TABS} active={active} onSelect={onSelect} progress={progress} />;
}
