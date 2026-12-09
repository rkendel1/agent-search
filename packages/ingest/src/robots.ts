/**
 * Minimal RFC 9309 robots.txt evaluation: the group matching our product token (or "*"),
 * longest-match Allow/Disallow with "*" and "$". An unreachable robots.txt (5xx, network
 * failure) means "do not crawl"; a missing one (4xx) means "allowed", per RFC 9309 §2.3.1.
 */

interface Rule {
  allow: boolean;
  pattern: string;
}

export interface RobotsPolicy {
  status: "rules" | "absent" | "unreachable";
  rules: Rule[];
  /** Why robots.txt could not be read, when unreachable. */
  failure?: { category: string; message: string; retryable: boolean };
}

export function parseRobots(text: string, productToken: string): Rule[] {
  const token = productToken.toLowerCase();
  type Group = { agents: string[]; rules: Rule[] };
  const groups: Group[] = [];
  let current: Group | undefined;
  let lastWasAgent = false;
  for (const rawLine of text.slice(0, 512 * 1024).split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const value = m[2]!.trim();
    if (key === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if (key === "allow" || key === "disallow") {
      lastWasAgent = false;
      if (!current) continue;
      if (key === "disallow" && value === "") continue;
      current.rules.push({ allow: key === "allow", pattern: value });
    } else {
      lastWasAgent = false;
    }
  }
  const specific = groups.filter((g) => g.agents.some((a) => a !== "*" && token.startsWith(a)));
  const chosen = specific.length ? specific : groups.filter((g) => g.agents.includes("*"));
  return chosen.flatMap((g) => g.rules);
}

function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const regex = new RegExp("^" + body.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + (anchored ? "$" : ""));
  return regex.test(path);
}

export function isAllowed(policy: RobotsPolicy, pathAndQuery: string): boolean {
  if (policy.status === "unreachable") return false;
  if (policy.status === "absent") return true;
  let best: Rule | undefined;
  for (const rule of policy.rules) {
    if (!matches(rule.pattern, pathAndQuery)) continue;
    if (!best || rule.pattern.length > best.pattern.length || (rule.pattern.length === best.pattern.length && rule.allow)) best = rule;
  }
  return best ? best.allow : true;
}
