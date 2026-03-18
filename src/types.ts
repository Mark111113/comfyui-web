export interface ComfyUIWorkflow {
  id: string;
  name: string;
  description: string;
  workflowJson: any; // ComfyUI workflow JSON
  createdAt: string;
  lastModified: string;
}

export interface QueueInfo {
  queue_running: number[];
  queue_pending: number[];
}

export interface HistoryInfo {
  [key: string]: {
    inputs: any;
    outputs: any;
  };
}

export interface SystemStats {
  system?: {
    devices: Array<{
      name: string;
      type: string;
      index: number;
      vram_total?: number;
      vram_free?: number;
    }>;
  };
}

export interface AuthUser {
  id: string;
  name: string;
  role: 'admin' | 'user';
  enabled: boolean;
  mustChangePassword: boolean;
}

export interface ManagedUser extends AuthUser {
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string | null;
}

export interface CaptchaChallenge {
  captchaId: string;
  svg: string;
  expiresInMs: number;
}
