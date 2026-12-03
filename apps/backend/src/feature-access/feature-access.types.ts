import type { FeatureCatalogEntry, FeatureKey } from './feature-access.catalog';

export type FeatureAccessSource = 'legacy' | 'trial' | 'explicit';

export interface FeatureTrialSnapshot {
  featureKey: FeatureKey;
  expiresAt: string;
  status: 'active' | 'expired';
  remainingMs: number;
}

export interface ResolvedTeacherFeatureAccess {
  teacherId: string;
  allowedFeatureKeys: FeatureKey[];
  source: FeatureAccessSource;
  version: number;
  updatedAt: string | null;
  serverNow: string;
  trials: FeatureTrialSnapshot[];
}

export interface AdminTeacherFeatureAccessResponse extends ResolvedTeacherFeatureAccess {
  features: FeatureCatalogEntry[];
}

export interface TeacherSelfFeatureAccessResponse {
  teacherId: string;
  allowedFeatureKeys: FeatureKey[];
  version: number;
  serverNow: string;
  trials: FeatureTrialSnapshot[];
}

export interface FeatureAccessChangeEvent {
  teacherId: string;
  allowedFeatureKeys: FeatureKey[];
  version: number;
}

export interface ReadOnlyFeatureClassroomStudent {
  id: string;
  name: string;
  studentNo: string;
  group?: string;
  photo: string | null;
}

export interface ReadOnlyFeatureClassroom {
  id: string;
  name: string;
  groups: string[];
  students: ReadOnlyFeatureClassroomStudent[];
}

export interface FeatureAccessRequirement {
  features: readonly string[];
  mode: 'all' | 'any';
}
