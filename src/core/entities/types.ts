export type ProfessionalAttributeKind = 'occupation' | 'affiliation' | 'publication';

export interface ProfessionalAttribute {
  kind: ProfessionalAttributeKind;
  value: string;
  passage: string;
}

export interface DocumentedAttribute extends ProfessionalAttribute {
  sourceId: number;
  sourceUrl?: string;
  verifiedAt?: string;
  publishedAt?: string;
}
