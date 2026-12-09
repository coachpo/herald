import type { MessageInput, RoutingCondition, RoutingInput } from "./models.ts";

function matches(condition: RoutingCondition, message: MessageInput): boolean {
  if (condition.field === "priority") {
    switch (condition.op) {
      case "eq": return message.priority === condition.value;
      case "gte": return message.priority >= condition.value;
      case "lte": return message.priority <= condition.value;
    }
  }
  const text = message[condition.field];
  switch (condition.op) {
    case "eq": return text === condition.value;
    case "prefix": return text.startsWith(condition.value);
    case "contains": return text.includes(condition.value);
  }
}

export function matchRules(rules: RoutingInput["rules"], message: MessageInput) {
  const matchedRuleIds: string[] = [];
  const targetIds = new Set<string>();
  for (const rule of rules) {
    if (rule.enabled && rule.all.every((condition) => matches(condition, message))) {
      matchedRuleIds.push(rule.id);
      for (const target of rule.target_ids) targetIds.add(target);
    }
  }
  return { matchedRuleIds, targetIds: [...targetIds].sort() };
}
