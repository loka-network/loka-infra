export const APPS = ['lokachat', 'lokaword', 'exchange'] as const;
export type App = (typeof APPS)[number];

/** L3 (private keys, ID documents, accounts, credit data) must never enter this layer, so it is absent here. */
export const LEVELS = ['L0', 'L1', 'L2'] as const;
export type Level = (typeof LEVELS)[number];

export const PURPOSES = ['view', 'ai.draft', 'ai.memory'] as const;
export type Purpose = (typeof PURPOSES)[number];

export const ACTIONS = ['read', 'write'] as const;
export type Action = (typeof ACTIONS)[number];

export interface Actor {
  userId: string;
  app: App;
  /** An agent always acts for a user and never has more access than that user. */
  kind: 'human' | 'agent';
  runId?: string;
}

export interface Protected {
  id: string;
  workspaceId: string;
  projectId: string | null;
  ownerId: string;
  originApp: App;
  level: Level;
  expiresAt: Date | null;
}

export interface Grant {
  id: string;
  workspaceId: string;
  projectId: string;
  userId: string;
  toApp: App;
  fromApp: App;
  purposes: Purpose[];
  actions: Action[];
  maxLevel: Level;
  expiresAt: Date | null;
  revokedAt: Date | null;
}

const rank = (l: Level) => LEVELS.indexOf(l);
export const levelAtMost = (a: Level, b: Level) => rank(a) <= rank(b);
/** Derived data inherits the highest level among its sources. */
export const maxLevel = (...levels: Level[]): Level =>
  levels.reduce((a, b) => (rank(a) >= rank(b) ? a : b), 'L0');
