import type { RoutingImpact } from "../lib/targetAvailability";

interface RoutingImpactDetailsProps {
  readonly impact: RoutingImpact;
}

export function RoutingImpactDetails({ impact }: RoutingImpactDetailsProps) {
  return (
    <>
      {impact.rules === null ? (
        <p>
          Routing rules aren’t loaded, so the dashboard can’t check whether an
          enabled rule selects this target. If one does, every message that
          matches it is rejected and not stored.
        </p>
      ) : impact.rules.length > 0 && (
        <>
          <p>
            Enabled routing rules still select this target. Every message that
            matches one of these rules is rejected and not stored, so the rule’s
            other targets don’t receive it either:
          </p>
          <ul className="impact-rules">
            {impact.rules.map(({ position, id }) => (
              <li key={id}>
                Rule {position} · <code>{id}</code>
              </li>
            ))}
          </ul>
        </>
      )}
      {impact.lastDefault && (
        <p>
          This is the only enabled default target. Automatically routed messages
          that match no rule are rejected and not stored.
        </p>
      )}
    </>
  );
}
