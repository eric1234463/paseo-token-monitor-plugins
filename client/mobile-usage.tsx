import type { PluginButtonContentProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { CacheStore } from "./cache";
import { BreakdownPopover } from "./breakdown";
import { POPOVER_PADDING, PopoverContainer } from "./popover";
import { CachePopover, UsagePopover } from "./usage";

const sections = ["Speed", "Cache", "Breakdown"] as const;

export function MobileUsagePopover(props: PluginButtonContentProps & { cacheStore: CacheStore }) {
  const [section, setSection] = useState<typeof sections[number]>("Speed");
  const { theme } = props;
  const header = (
    <View
      accessibilityRole="tablist"
      accessibilityLabel="Usage sections"
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        gap: 8,
        paddingHorizontal: POPOVER_PADDING,
        paddingTop: 4,
        paddingBottom: POPOVER_PADDING,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      }}
    >
      {sections.map((label) => {
        const active = section === label;
        return (
          <Pressable
            key={label}
            accessibilityRole="tab"
            accessibilityLabel={label}
            accessibilityState={{ selected: active }}
            aria-selected={active}
            onPress={() => setSection(label)}
            style={{
              minHeight: 44,
              minWidth: 56,
              flexGrow: 1,
              paddingHorizontal: 5,
              justifyContent: "center",
              alignItems: "center",
              borderRadius: 8,
              borderWidth: 1,
              borderColor: active ? theme.colors.accent : theme.colors.border,
              backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
            }}
          >
            <Text
              style={{
                color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                fontSize: 14,
                fontWeight: "600",
                textAlign: "center",
              }}
            >
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
  return (
    <PopoverContainer scrollKey={section} compact={props.layout.compact} header={header}>
      {section === "Cache" ? <CachePopover {...props} embedded />
        : section === "Breakdown" ? <BreakdownPopover {...props} embedded />
        : <UsagePopover {...props} embedded />}
    </PopoverContainer>
  );
}
