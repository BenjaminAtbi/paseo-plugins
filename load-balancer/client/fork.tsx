import type { PluginClientContext, PluginScreenProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { forkAgentAccountRpc } from "../shared/accounts";

type ForkRequest = {
  key: string;
  input: { agentId: string; accountId: string };
  run?: Promise<{ agentId: string; warning?: string }>;
};

/** Screen navigation provides openAgent, which is unavailable to composer menu actions. */
export function contributeFork(client: PluginClientContext) {
  let nextKey = 0;
  let pending: ForkRequest | undefined;

  function ForkScreen({ params, navigation, theme }: PluginScreenProps) {
    const [error, setError] = useState<string | null>(null);
    const toast = useToast();
    const openAgent = navigation?.openAgent;

    useEffect(() => {
      const request = pending;
      if (!request || request.key !== params.key) {
        setError("Choose an account from the chat to start a fork.");
        return;
      }
      if (!openAgent) {
        setError("This Paseo client does not support opening an agent tab from a plugin.");
        return;
      }

      let active = true;
      setError(null);
      request.run ??= client.rpc(forkAgentAccountRpc, request.input);
      void request.run.then(({ agentId, warning }) => {
        if (!active) return;
        openAgent({ agentId });
        if (warning) toast.error(warning);
      }).catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : String(reason));
      });
      return () => { active = false; };
    }, [openAgent, params.key, toast]);

    return (
      <View style={{ padding: 16 }}>
        <Text accessibilityLiveRegion="polite" style={{ color: error ? theme.colors.statusDanger : theme.colors.foreground }}>
          {error ?? "Opening fork…"}
        </Text>
      </View>
    );
  }

  client.addScreen({ id: "account-fork", title: "Fork chat", Component: ForkScreen });
  return (agentId: string, accountId: string) => {
    const key = String(++nextKey);
    pending = { key, input: { agentId, accountId } };
    client.openScreen({ screenId: "account-fork", params: { key } });
  };
}
