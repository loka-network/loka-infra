export const APPS = ['lokachat', 'lokaword', 'exchange'] as const;
export type App = (typeof APPS)[number];

/** L3（私钥、证件、账户、信用数据）不允许进入基建层，所以这里没有它。 */
export const LEVELS = ['L0', 'L1', 'L2'] as const;
export type Level = (typeof LEVELS)[number];

export const PURPOSES = ['view', 'ai.draft'] as const;
export type Purpose = (typeof PURPOSES)[number];

export const ACTIONS = ['read', 'write'] as const;
export type Action = (typeof ACTIONS)[number];

export interface Actor {
  userId: string;
  app: App;
  /** agent 永远代表某个用户行动，权限不会超过该用户。 */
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
/** 衍生数据继承来源中的最高级别。 */
export const maxLevel = (...levels: Level[]): Level =>
  levels.reduce((a, b) => (rank(a) >= rank(b) ? a : b), 'L0');
