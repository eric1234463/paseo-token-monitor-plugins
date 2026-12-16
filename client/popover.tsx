import { ScrollView } from "@getpaseo/plugin/client/react-native";
import type { ReactNode } from "react";
import { View } from "react-native";

export const POPOVER_PADDING = 12;
export const POPOVER_GAP = 12;
export const POPOVER_DESKTOP_WIDTH = 344;

/**
 * Provides plugin-owned outer padding and sheet-aware scrolling inside Paseo's raw bounded popover canvas.
 * When `embedded` is true, omits outer padding and `ScrollView` so a parent popover owns scrolling.
 */
export function PopoverContainer({
  compact,
  embedded = false,
  header,
  scrollKey,
  children,
}: {
  compact: boolean;
  embedded?: boolean;
  header?: ReactNode;
  scrollKey?: string;
  children: ReactNode;
}) {
  if (embedded) {
    return <View style={{ width: "100%", gap: POPOVER_GAP }}>{children}</View>;
  }
  return (
    <View
      style={{
        width: compact ? "100%" : POPOVER_DESKTOP_WIDTH,
        // Keep flexBasis "auto" so short popovers hug content while tall ones shrink to maxHeight and scroll.
        flexGrow: 1,
        flexShrink: 1,
        minHeight: 0,
      }}
    >
      {header}
      <ScrollView
        key={scrollKey}
        style={{ flexGrow: 1, flexShrink: 1, minHeight: 0 }}
        contentContainerStyle={{ padding: POPOVER_PADDING, gap: POPOVER_GAP }}
        keyboardShouldPersistTaps="handled"
      >
        {children}
      </ScrollView>
    </View>
  );
}
