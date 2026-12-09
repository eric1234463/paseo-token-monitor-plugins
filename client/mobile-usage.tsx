import type { PluginButtonContentProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { CacheStore } from "./cache";
import { ContextPopover } from "./context";
import { POPOVER_PADDING, PopoverContainer } from "./popover";
import { CachePopover, UsagePopover } from "./usage";

const sections = ["Limits", "Speed", "Cache", "Context"] as const;

export function MobileUsagePopover(props: PluginButtonContentProps & { cacheStore: CacheStore }) {
  const [section, setSection] = useState<typeof sections[number]>("Limits");
  const { theme } = props;
  const header = (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        gap: 4,
        paddingHorizontal: POPOVER_PADDING,
        paddingTop: 4,
        paddingBottom: POPOVER_PADDING,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      }}
    >
      {sections.map((label) => <Pressable key={label} accessibilityRole="tab"
        aria-selected={section === label} onPress={() => setSection(label)}
        style={{ minHeight: 44, paddingHorizontal: 12, justifyContent: "center", borderRadius: 8,
          backgroundColor: section === label ? theme.colors.surface2 : theme.colors.surface1 }}>
        <Text style={{ color: section === label ? theme.colors.foreground : theme.colors.foregroundMuted }}>{label}</Text>
      </Pressable>)}
    </View>
  );
  return (
    <PopoverContainer compact={props.layout.compact} header={header}>
      {section === "Context" ? <ContextPopover {...props} embedded />
        : section === "Cache" ? <CachePopover {...props} embedded />
        : <UsagePopover {...props} section={section === "Speed" ? "tokens" : "limits"} embedded />}
    </PopoverContainer>
  );
}
