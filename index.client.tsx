import type { PluginButtonContentProps, PluginButtonIconProps, PluginButtonRegistration, PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import type { PaseoAgent, OwnedSubscription, PaseoAgentListResult } from "@getpaseo/client";
import { CacheIcon, CachePopover, UsageIcon, UsagePopover } from "./client/usage";
import { providerId } from "./shared/usage";
import { createCacheStore } from "./client/cache";
import type { CacheStore } from "./client/cache";
import { TokenHistory } from "./client/history";
import { MobileUsagePopover } from "./client/mobile-usage";
import { BreakdownPopover } from "./client/breakdown";

function TokenHistorySidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="ChartColumn"
      label="Token usage"
      active={currentScreen?.screenId === "token-history"}
      onPress={() => openScreen({ screenId: "token-history" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "token-history", title: "Token usage", Component: TokenHistory });
  client.addSidebarHeaderItem({ id: "token-history", title: "Token usage", Component: TokenHistorySidebarItem });
  const pills = new Map<string, { workspaceId: string; provider: string; cacheStore: CacheStore; registrations: PluginButtonRegistration[] }>();
  const lifetime = new AbortController();
  let subscription: OwnedSubscription<PaseoAgentListResult> | undefined;
  const remove = (id: string) => {
    for (const registration of pills.get(id)?.registrations ?? []) registration.remove();
    pills.delete(id);
  };
  const register = (agent: PaseoAgent) => {
    if (lifetime.signal.aborted) return;
    if (!agent.workspaceId || !providerId(agent.provider) || agent.archivedAt) return remove(agent.id);
    const existing = pills.get(agent.id);
    // Directory replay is not cache activity. The host update is an upper bound on the last usage.
    const updated = Date.parse(agent.updatedAt);
    const observedAt = Number.isFinite(updated) ? Math.min(updated, Date.now()) : Date.now();
    if (existing?.workspaceId === agent.workspaceId && existing.provider === agent.provider) {
      existing.cacheStore.update(agent, observedAt);
      return;
    }
    remove(agent.id);
    const cacheStore = createCacheStore();
    cacheStore.update(agent, observedAt);
    const workspaceId = agent.workspaceId;
    const onCompact = (compact: boolean) => {
      registrations[0].update({ title: compact ? "Token usage" : "Average tokens per second" });
      for (const registration of registrations.slice(1)) registration.update({ visible: !compact });
    };
    const registrations = (["tokens", "cache"] as const).map((section) => {
      let registration: PluginButtonRegistration;
      const onLabel = (label: string) => registration?.update({ label });
      const titles = { tokens: "Average tokens per second", cache: "Prompt cache expiry" };
      const labels = { tokens: "Speed…", cache: "Cache…" };
      const Icon = section === "cache"
        ? (props: PluginButtonIconProps) => <CacheIcon {...props} cacheStore={cacheStore} onLabel={onLabel} />
        : (props: PluginButtonIconProps) => <UsageIcon {...props} onLabel={onLabel} onCompact={onCompact} />;
      const Content = section === "cache"
        ? (props: PluginButtonContentProps) => <CachePopover {...props} cacheStore={cacheStore} />
        : (props: PluginButtonContentProps) => props.layout.compact
          ? <MobileUsagePopover {...props} cacheStore={cacheStore} />
          : <UsagePopover {...props} />;
      registration = client.addComposerPill({
        id: `usage-${section}`, workspaceId, agentId: agent.id,
        button: { title: titles[section], label: labels[section], icon: Icon, behavior: { kind: "popover", Content } },
      });
      return registration;
    });
    // Keep the trigger static. Only the open popover needs this agent's timeline.
    registrations.push(client.addComposerPill({
      id: "usage-context", workspaceId, agentId: agent.id,
      button: {
        title: "Session context breakdown", label: "Breakdown", icon: "ChartPie",
        behavior: { kind: "popover", Content: BreakdownPopover },
      },
    }));
    pills.set(agent.id, { workspaceId, provider: agent.provider, cacheStore, registrations });
  };
  void client.paseo.agents.list({ scope: "active", subscribe: {}, signal: lifetime.signal }).then((directory) => {
    if (lifetime.signal.aborted) return directory.subscription.release();
    subscription = directory.subscription;
    subscription.subscribe({
      snapshot({ entries }) {
        const active = new Set(entries.map(({ agent }) => agent.id));
        for (const id of pills.keys()) if (!active.has(id)) remove(id);
        for (const { agent } of entries) register(agent);
      },
      update(message) {
        if (message.type !== "agent_update") return;
        if (message.payload.kind === "remove") remove(message.payload.agentId);
        else register(message.payload.agent);
      },
    });
  }).catch(() => {
    if (!lifetime.signal.aborted) console.error("Token monitor could not observe the agent directory.");
  });
  return async () => {
    lifetime.abort();
    for (const id of pills.keys()) remove(id);
    await subscription?.release();
  };
}
