export type MobileTabKey = 'inbox' | 'pipelines' | 'contacts' | 'calendar' | 'dashboard';

export interface WorkspaceBranding {
  workspaceId: string;
  appName: string;
  logoUrl: string;
  icon192Url: string;
  icon512Url: string;
  primaryColor: string;
  accentColor: string;
  bgColor: string;
  enabledTabs: MobileTabKey[];
  terminology: Record<string, string>;
}

export interface OfflineActionItem {
  clientActionId: string;
  actionType: 'note' | 'stage_move' | 'task_create';
  payload: Record<string, unknown>;
  queuedAt: string;
  attempts: number;
}

export interface DeepLinkTarget {
  tab: MobileTabKey;
  entityId?: string;
  filter?: string;
}
