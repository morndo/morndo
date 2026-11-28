// Whether the hub may offer a structured lane on this node. The hello's `sessions` cap means the agent
// speaks the protocol. The offer follows the node's health, which is what says the daemon can run one now.
export function offersStructuredLanes(health: { sessiond?: { state: string } } | null | undefined): boolean {
  return health?.sessiond?.state === "up";
}
