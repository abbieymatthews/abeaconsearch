import { createHash } from 'node:crypto';
import { matchKey } from './resolution.js';
import type { DocumentedAttribute, ProfessionalAttributeKind } from './types.js';

export interface PublicEntityGraph {
  nodes: { id: string; label: string; kind: 'candidate' | ProfessionalAttributeKind }[];
  edges: {
    from: string;
    to: string;
    kind: ProfessionalAttributeKind;
    evidence: {
      sourceId: number;
      url: string;
      passage: string;
      publishedAt?: string;
      verifiedAt?: string;
    }[];
  }[];
}

// Do not retain a professional passage in the graph if it also exposes
// contact details. The underlying source remains accessible by citation.
const CONTACT_DETAIL =
  /\b(?:home address|personal mobile|private (?:phone|email))\b|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\+?\d(?:[\s().-]*\d){8,}/i;

export function buildPublicEntityGraph(
  candidates: readonly { entityId: string; label: string; attributes: DocumentedAttribute[] }[],
): PublicEntityGraph {
  const nodes = new Map<string, PublicEntityGraph['nodes'][number]>();
  const edges = new Map<string, PublicEntityGraph['edges'][number]>();
  for (const candidate of candidates) {
    if (CONTACT_DETAIL.test(candidate.label)) continue;
    nodes.set(candidate.entityId, {
      id: candidate.entityId,
      label: candidate.label,
      kind: 'candidate',
    });
    for (const attribute of candidate.attributes) {
      if (
        !attribute.sourceUrl ||
        CONTACT_DETAIL.test(attribute.value) ||
        CONTACT_DETAIL.test(attribute.passage)
      )
        continue;
      let url: URL;
      try {
        url = new URL(attribute.sourceUrl);
      } catch {
        continue;
      }
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) continue;
      const key = `${attribute.kind}:${matchKey(attribute.value)}`;
      const target = `attribute:${createHash('sha256').update(key).digest('hex')}`;
      if (!nodes.has(target))
        nodes.set(target, { id: target, label: attribute.value, kind: attribute.kind });
      const id = `${candidate.entityId}:${target}`;
      const edge = edges.get(id) ?? {
        from: candidate.entityId,
        to: target,
        kind: attribute.kind,
        evidence: [],
      };
      edge.evidence.push({
        sourceId: attribute.sourceId,
        url: url.toString(),
        passage: attribute.passage,
        publishedAt: attribute.publishedAt,
        verifiedAt: attribute.verifiedAt,
      });
      edges.set(id, edge);
    }
  }
  return { nodes: [...nodes.values()], edges: [...edges.values()] };
}
