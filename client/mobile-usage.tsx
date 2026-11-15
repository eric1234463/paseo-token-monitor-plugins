import type { PluginButtonContentProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { CacheStore } from "./cache";
import { ContextPopover } from "./context";
import { CachePopover, UsagePopover } from "./usage";

const sections = ["Limits", "Speed", "Cache", "Context"] as const;

export function MobileUsagePopover(props: PluginButtonContentProps & { cacheStore: CacheStore }) {
  const [section, setSection] = useState<typeof sections[number]>("Limits");
  const { theme } = props;
  return <View style={{ gap: 16 }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
      {sections.map((label) => <Pressable key={label} accessibilityRole="tab"
        aria-selected={section === label} onPress={() => setSection(label)}
        style={{ minHeight: 44, paddingHorizontal: 12, justifyContent: "center", borderRadius: 8,
          backgroundColor: section === label ? theme.colors.surface2 : theme.colors.surface1 }}>
        <Text style={{ color: section === label ? theme.colors.foreground : theme.colors.foregroundMuted }}>{label}</Text>
      </Pressable>)}
    </View>
    {section === "Context" ? <ContextPopover {...props} />
      : section === "Cache" ? <CachePopover {...props} />
      : <UsagePopover {...props} section={section === "Speed" ? "tokens" : "limits"} />}
  </View>;
}
