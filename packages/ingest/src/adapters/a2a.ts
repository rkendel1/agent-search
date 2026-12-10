import type { IdentifierInput, RelationshipInput } from "@appport/search-core";
import type { AdapterObservation, AdapterOutput, DocumentAdapter, DocumentContext, Finding } from "./types.js";
import { boundJson, httpUrl, invalid, isObject, observation, parseJsonDocument, requiresAuth, statements, str, strArray } from "./util.js";

/**
 * A2A Agent Card adapter.
 *
 * Supports the two published card shapes:
 *  - A2A 1.0: `supportedInterfaces[]` of `{ url, protocolBinding, protocolVersion, tenant? }`.
 *  - A2A 0.3: top-level `url` + `preferredTransport` + `additionalInterfaces[]`, top-level `protocolVersion`.
 *
 * A card is a self-declaration. Parsing it proves nothing about the agent: signatures
 * are recorded as present, not verified; interfaces are not contacted.
 */
export const a2aAdapter: DocumentAdapter = {
  id: "a2a-agent-card",
  version: "0.2.0",
  accept: ["application/json", "application/*+json"],
  retainOriginal: true,
  parse(body: Uint8Array, context: DocumentContext): AdapterOutput {
    const parsed = parseJsonDocument(body);
    if (!parsed.ok) return invalid(parsed.finding);
    const card = parsed.value;
    if (!isObject(card)) return invalid({ severity: "error", code: "a2a.not-object", message: "an Agent Card must be a JSON object" });
    const findings: Finding[] = [];
    const cardUrl = context.url;

    const name = str(card["name"], 200);
    if (!name) return invalid({ severity: "error", code: "a2a.name-missing", message: "required field name is missing", path: "/name" });
    const description = str(card["description"]);
    if (!description) findings.push({ severity: "warning", code: "a2a.description-missing", message: "required field description is missing", path: "/description" });
    const version = str(card["version"], 100);
    if (!version) findings.push({ severity: "warning", code: "a2a.version-missing", message: "required field version is missing", path: "/version" });

    // Interfaces: 1.0 shape first, then 0.3.
    type Iface = { url: string; binding: string; protocolVersion?: string; tenant?: string };
    const interfaces: Iface[] = [];
    let shape: "1.x" | "0.3" | undefined;
    if (Array.isArray(card["supportedInterfaces"])) {
      shape = "1.x";
      card["supportedInterfaces"].slice(0, 50).forEach((raw, i) => {
        const url = isObject(raw) ? httpUrl(raw["url"]) : undefined;
        const binding = isObject(raw) ? str(raw["protocolBinding"], 200) : undefined;
        if (!url || !binding) {
          findings.push({ severity: "warning", code: "a2a.interface-invalid", message: "interface needs an http(s) url and a protocolBinding", path: `/supportedInterfaces/${i}` });
          return;
        }
        const pv = isObject(raw) ? str(raw["protocolVersion"], 50) : undefined;
        if (!pv) findings.push({ severity: "warning", code: "a2a.interface-version-missing", message: "interface protocolVersion is missing", path: `/supportedInterfaces/${i}` });
        const tenant = isObject(raw) ? str(raw["tenant"], 200) : undefined;
        interfaces.push({ url, binding, ...(pv ? { protocolVersion: pv } : {}), ...(tenant ? { tenant } : {}) });
      });
    } else if (typeof card["url"] === "string") {
      shape = "0.3";
      const pv = str(card["protocolVersion"], 50);
      const url = httpUrl(card["url"]);
      if (url) interfaces.push({ url, binding: str(card["preferredTransport"], 200) ?? "JSONRPC", ...(pv ? { protocolVersion: pv } : {}) });
      else findings.push({ severity: "warning", code: "a2a.interface-invalid", message: "url is not an http(s) URL", path: "/url" });
      if (Array.isArray(card["additionalInterfaces"])) {
        card["additionalInterfaces"].slice(0, 50).forEach((raw, i) => {
          const u = isObject(raw) ? httpUrl(raw["url"]) : undefined;
          const t = isObject(raw) ? str(raw["transport"], 200) : undefined;
          if (!u || !t) {
            findings.push({ severity: "warning", code: "a2a.interface-invalid", message: "additional interface needs url and transport", path: `/additionalInterfaces/${i}` });
            return;
          }
          if (!interfaces.some((x) => x.url === u && x.binding === t)) interfaces.push({ url: u, binding: t, ...(pv ? { protocolVersion: pv } : {}) });
        });
      }
    }
    if (interfaces.length === 0) {
      return invalid(...findings, { severity: "error", code: "a2a.no-interface", message: "the card declares no usable interface (supportedInterfaces or url)" });
    }

    if (!Array.isArray(card["skills"])) {
      return invalid(...findings, { severity: "error", code: "a2a.skills-missing", message: "required field skills must be an array", path: "/skills" });
    }
    const identifiers: IdentifierInput[] = [];
    if (cardUrl) identifiers.push({ scheme: "a2a-agent-card", value: cardUrl });
    // An interface URL identifies the agent unless it is multi-tenant.
    for (const i of interfaces) if (!i.tenant) identifiers.push({ scheme: "api-endpoint", value: i.url });
    const capabilityBase = cardUrl ?? interfaces[0]!.url;
    const protocolVersion = interfaces[0]!.protocolVersion ?? (shape === "1.x" ? "1.x" : "0.3");
    // Which security the card requires of every skill. A skill's own requirements replace it.
    const cardRequirements = card["securityRequirements"] ?? card["security"];
    const cardAuth = requiresAuth(cardRequirements);

    const skillObservations: AdapterObservation[] = [];
    const relationships: RelationshipInput[] = [];
    const seen = new Set<string>();
    const skills = card["skills"].slice(0, 200);
    if (card["skills"].length > 200) findings.push({ severity: "warning", code: "a2a.skills-truncated", message: `only the first 200 of ${card["skills"].length} skills were ingested` });
    skills.forEach((raw, i) => {
      if (!isObject(raw)) {
        findings.push({ severity: "warning", code: "a2a.skill-invalid", message: "skill is not an object", path: `/skills/${i}` });
        return;
      }
      const id = str(raw["id"], 200);
      const skillName = str(raw["name"], 200);
      if (!id || !skillName) {
        findings.push({ severity: "warning", code: "a2a.skill-invalid", message: "skill requires id and name", path: `/skills/${i}` });
        return;
      }
      if (seen.has(id)) {
        findings.push({ severity: "warning", code: "a2a.skill-duplicate", message: `duplicate skill id ${id}`, path: `/skills/${i}` });
        return;
      }
      seen.add(id);
      if (!str(raw["description"])) findings.push({ severity: "warning", code: "a2a.skill-description-missing", message: "skill description is missing", path: `/skills/${i}` });
      const skillIds: IdentifierInput[] = [{ scheme: "capability-ref", value: `${capabilityBase}#a2a-skill=${encodeURIComponent(id)}` }];
      const skillRequirements = raw["securityRequirements"] ?? raw["security"];
      const skillAuth = requiresAuth(skillRequirements);
      relationships.push({ kind: "implements", target: { type: "capability", identifiers: skillIds } });
      skillObservations.push({
        input: observation(
          context,
          a2aAdapter,
          "capability",
          skillIds,
          statements({
            name: skillName,
            description: str(raw["description"]),
            "capability.kind": "a2a-skill",
            "a2a.skill.id": id,
            tags: strArray(raw["tags"]),
            examples: strArray(raw["examples"], 20),
            inputModes: strArray(raw["inputModes"]),
            outputModes: strArray(raw["outputModes"]),
            securityRequirements: skillRequirements !== undefined ? boundJson(skillRequirements) : undefined,
            // As the card states it: the skill's own requirements, else the card's. Absent when neither says.
            "auth.required": skillAuth ?? cardAuth,
            "auth.basis": skillAuth !== undefined ? "a2a skill securityRequirements" : cardAuth !== undefined ? "a2a card securityRequirements (applies to every skill)" : undefined,
            protocols: ["a2a"],
            native: { protocol: "a2a", protocolVersion, id, kind: "skill", ...(cardUrl ? { document: cardUrl } : {}), ...(version ? { documentVersion: version } : {}) },
          }),
          { protocol: { name: "a2a", version: protocolVersion } },
        ),
      });
    });

    const provider = isObject(card["provider"]) ? card["provider"] : undefined;
    const providerUrl = provider ? httpUrl(provider["url"]) : undefined;
    const providerName = provider ? str(provider["organization"], 200) : undefined;
    const orgObservations: AdapterObservation[] = [];
    if (providerUrl) {
      relationships.push({ kind: "published_by", target: { type: "organization", identifiers: [{ scheme: "url", value: providerUrl }] } });
      orgObservations.push({ input: observation(context, a2aAdapter, "organization", [{ scheme: "url", value: providerUrl }], statements({ name: providerName })) });
    }
    const docs = httpUrl(card["documentationUrl"]);
    if (docs) relationships.push({ kind: "has_documentation", target: { type: "document", identifiers: [{ scheme: "url", value: docs }] } });

    const caps = isObject(card["capabilities"]) ? card["capabilities"] : undefined;
    if (!caps) findings.push({ severity: "warning", code: "a2a.capabilities-missing", message: "required field capabilities is missing", path: "/capabilities" });
    const protocolVersions = [...new Set(interfaces.map((i) => i.protocolVersion).filter((v): v is string => !!v))];
    const signatures = Array.isArray(card["signatures"]) ? card["signatures"].length : 0;

    const agent = observation(
      context,
      a2aAdapter,
      "agent",
      identifiers,
      statements({
        name,
        description,
        version,
        protocols: ["a2a"],
        "a2a.cardShape": shape,
        "a2a.protocolVersions": protocolVersions,
        interfaces: interfaces.map((i) => ({ protocol: "a2a", url: i.url, binding: i.binding, ...(i.protocolVersion ? { protocolVersion: i.protocolVersion } : {}), ...(i.tenant ? { tenant: i.tenant } : {}) })),
        provider: provider ? boundJson(provider) : undefined,
        documentationUrl: docs,
        iconUrl: httpUrl(card["iconUrl"]),
        "a2a.capabilities": caps ? boundJson(caps) : undefined,
        securitySchemes: card["securitySchemes"] !== undefined ? boundJson(card["securitySchemes"]) : undefined,
        securityRequirements:
          card["securityRequirements"] !== undefined ? boundJson(card["securityRequirements"]) : card["security"] !== undefined ? boundJson(card["security"]) : undefined,
        "auth.required": cardAuth ?? (isObject(card["securitySchemes"]) && Object.keys(card["securitySchemes"]).length > 0 ? true : cardAuth),
        defaultInputModes: strArray(card["defaultInputModes"]),
        defaultOutputModes: strArray(card["defaultOutputModes"]),
        skills: [...seen],
        // Present means "the card carries signatures". It does not mean they were verified.
        "a2a.signatures.present": signatures > 0 ? signatures : undefined,
        "a2a.extendedCard.declared": caps?.["extendedAgentCard"] === true || card["supportsAuthenticatedExtendedCard"] === true ? true : undefined,
        native: { protocol: "a2a", protocolVersion, kind: "agent-card", cardShape: shape, ...(cardUrl ? { document: cardUrl } : {}), ...(version ? { documentVersion: version } : {}) },
      }),
      { relationships, protocol: { name: "a2a", ...(protocolVersions[0] ? { version: protocolVersions[0] } : {}) } },
    );
    if (!cardUrl) findings.push({ severity: "info", code: "a2a.no-card-url", message: "card has no source URL; identified by its interfaces" });

    return {
      status: "parsed",
      protocol: { name: "a2a", ...(protocolVersions[0] ? { version: protocolVersions[0] } : {}) },
      observations: [{ input: agent }, ...skillObservations, ...orgObservations],
      primary: { resourceType: "agent", identifiers },
      // Every skill the card lists was read, unless the list was cut at the limit.
      complete: !findings.some((f) => f.code === "a2a.skills-truncated"),
      followUps: [],
      findings,
    };
  },
};

