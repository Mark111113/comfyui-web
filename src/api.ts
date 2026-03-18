import type { CaptchaChallenge, ManagedUser, QueueInfo, HistoryInfo, SystemStats, AuthUser } from './types';

type ApiError = Error & {
  status?: number;
  data?: any;
};

async function requestJson<T>(input: RequestInfo | URL, init?: RequestInit): Promise<T> {
  const response = await fetch(input, {
    credentials: 'include',
    ...init,
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data?.error || 'Request failed') as ApiError;
    error.status = response.status;
    error.data = data;
    throw error;
  }

  return data as T;
}

export const comfyAPI = {
  // 获取系统统计
  async getSystemStats(serverUrl: string): Promise<SystemStats> {
    const url = serverUrl.startsWith('http') ? `${serverUrl}/system_stats` : `${serverUrl}/system_stats`;
    const response = await fetch(url);
    if (!response.ok) throw new Error('Failed to get system stats');
    return response.json();
  },

  // 获取队列信息
  async getQueueInfo(serverUrl: string): Promise<QueueInfo> {
    const url = serverUrl.startsWith('http') ? `${serverUrl}/queue` : `${serverUrl}/queue`;
    const response = await fetch(url);
    if (!response.ok) throw new Error('Failed to get queue info');
    return response.json();
  },

  // 获取历史记录
  async getHistory(serverUrl: string): Promise<HistoryInfo> {
    const url = serverUrl.startsWith('http') ? `${serverUrl}/history` : `${serverUrl}/history`;
    const response = await fetch(url);
    if (!response.ok) throw new Error('Failed to get history');
    return response.json();
  },

  // 上传工作流（提交任务）
  async uploadWorkflow(serverUrl: string, workflow: any, clientId?: string): Promise<string> {
    // ===== 完全移除被跳过的节点（mode=2/4）并清理所有引用 =====
    const finalWorkflow: any = {};
    let removedBypassedCount = 0;
    let cleanedConnections = 0;

    // 收集所有被跳过的节点ID
    const bypassedNodeIds = new Set<string>();
    Object.entries(workflow).forEach(([nodeId, nodeData]: [string, any]) => {
      const mode = nodeData.mode;
      if (mode === 2 || mode === 4 || nodeData.bypass === true) {
        bypassedNodeIds.add(nodeId);
        console.log(`⏭️ 检测到被跳过的节点: ${nodeId} (${nodeData.class_type}) - mode=${mode}`);
      }
    });

    if (bypassedNodeIds.size > 0) {
      console.log(`📋 共发现 ${bypassedNodeIds.size} 个被跳过的节点`);
    }

    // 移除被跳过的节点，并清理所有指向它们的连接
    Object.entries(workflow).forEach(([nodeId, nodeData]: [string, any]) => {
      // 跳过被跳过的节点
      if (bypassedNodeIds.has(nodeId)) {
        removedBypassedCount++;
        return; // 不添加到 finalWorkflow
      }

      // 复制节点（不包括 mode 字段）
      finalWorkflow[nodeId] = {
        class_type: nodeData.class_type,
        inputs: { ...(nodeData.inputs || {}) }
      };

      // 保留 _meta 字段（如果存在）
      if (nodeData._meta) {
        finalWorkflow[nodeId]._meta = nodeData._meta;
      }

      // 清理指向被跳过节点的输入连接
      Object.entries(nodeData.inputs || {}).forEach(([inputName, inputValue]) => {
        // 如果输入值是数组（连接）[sourceNodeId, outputIndex]
        if (Array.isArray(inputValue) && inputValue.length >= 1) {
          const sourceNodeId = String(inputValue[0]);

          // 如果源节点被跳过了，移除这个输入
          if (bypassedNodeIds.has(sourceNodeId)) {
            console.log(`🔧 清理连接: 节点 ${nodeId}.${inputName} → 被跳过的节点 ${sourceNodeId}`);
            delete finalWorkflow[nodeId].inputs[inputName];
            cleanedConnections++;
          }
        }
      });
    });

    if (removedBypassedCount > 0) {
      console.log(`✅ 已移除 ${removedBypassedCount} 个被跳过的节点`);
    }
    if (cleanedConnections > 0) {
      console.log(`✅ 已清理 ${cleanedConnections} 个连接到被跳过节点的输入`);
    }

    const url = serverUrl.startsWith('http') ? `${serverUrl}/prompt` : `${serverUrl}/prompt`;
    const payload = {
      prompt: finalWorkflow,  // 使用清理后的工作流
      client_id: clientId || 'comfyui-web-' + Math.random().toString(36).substring(7)
    };
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to upload workflow: ${response.status} - ${errorText}`);
    }
    const data = await response.json();
    return data.prompt_id;
  },

  // 获取图像
  async getImage(serverUrl: string, filename: string, subfolder: string = '', type: string = 'input'): Promise<Blob> {
    const baseUrl = serverUrl.startsWith('http') ? serverUrl : serverUrl;
    const params = new URLSearchParams({
      filename,
      subfolder,
      type,
    });
    const response = await fetch(`${baseUrl}/view?${params}`);
    if (!response.ok) throw new Error('Failed to get image');
    return response.blob();
  },

  // 上传图片
  async uploadImage(serverUrl: string, file: File, overwrite: boolean = false): Promise<string> {
    const url = serverUrl.startsWith('http') ? `${serverUrl}/upload/image` : `${serverUrl}/upload/image`;
    const formData = new FormData();
    formData.append('image', file);
    formData.append('overwrite', overwrite.toString());

    const response = await fetch(url, {
      method: 'POST',
      body: formData,
    });
    if (!response.ok) throw new Error('Failed to upload image');
    const data = await response.json();
    return data.name;
  },

  // 中断当前任务
  async interrupt(serverUrl: string): Promise<void> {
    const url = serverUrl.startsWith('http') ? `${serverUrl}/interrupt` : `${serverUrl}/interrupt`;
    const response = await fetch(url, {
      method: 'POST',
    });
    if (!response.ok) throw new Error('Failed to interrupt');
  },

  // 清空队列
  async clearQueue(serverUrl: string): Promise<void> {
    const url = serverUrl.startsWith('http') ? `${serverUrl}/queue` : `${serverUrl}/queue`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ clear: true }),
    });
    if (!response.ok) throw new Error('Failed to clear queue');
  },

  // 获取 ComfyUI 对象信息（包含所有节点类型）
  async getObjectInfo(serverUrl: string): Promise<any> {
    const url = serverUrl.startsWith('http') ? `${serverUrl}/object_info` : `${serverUrl}/object_info`;
    const response = await fetch(url);
    if (!response.ok) throw new Error('Failed to get object info');
    return response.json();
  },

  // 获取嵌入模型列表
  async getEmbeddings(serverUrl: string): Promise<string[]> {
    const url = serverUrl.startsWith('http') ? `${serverUrl}/embeddings` : `${serverUrl}/embeddings`;
    const response = await fetch(url);
    if (!response.ok) throw new Error('Failed to get embeddings');
    const data = await response.json();
    return data;
  },

  // 获取同源工作流列表（由 Vite/Lucky 转发到本地文件服务）
  async getLocalWorkflows(): Promise<any[]> {
    const response = await fetch('/server-files');
    if (!response.ok) throw new Error('Failed to get local workflows');
    return response.json();
  },

  // 读取同源工作流内容
  async getLocalWorkflow(filename: string): Promise<any> {
    const response = await fetch(`/server-files/${encodeURIComponent(filename)}`);
    if (!response.ok) throw new Error('Failed to get local workflow');
    return response.json();
  },
};

export const authAPI = {
  getCaptcha(): Promise<CaptchaChallenge> {
    return requestJson<CaptchaChallenge>('/auth/captcha');
  },

  login(username: string, password: string, captchaId: string, captchaText: string) {
    return requestJson<{ ok: true; user: AuthUser }>('/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ username, password, captchaId, captchaText }),
    });
  },

  getCurrentUser() {
    return requestJson<{ authenticated: true; user: AuthUser }>('/auth/me');
  },

  logout() {
    return requestJson<{ ok: true }>('/auth/logout', {
      method: 'POST',
    });
  },

  changePassword(currentPassword: string, newPassword: string) {
    return requestJson<{ ok: true; user: AuthUser }>('/auth/change-password', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ currentPassword, newPassword }),
    });
  },

  listUsers() {
    return requestJson<{ users: ManagedUser[] }>('/auth/users');
  },

  createUser(input: { id: string; name: string; role: 'admin' | 'user'; password: string }) {
    return requestJson<{ ok: true; user: ManagedUser }>('/auth/users', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(input),
    });
  },

  setUserEnabled(userId: string, enabled: boolean) {
    return requestJson<{ ok: true; user: ManagedUser }>(`/auth/users/${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ enabled }),
    });
  },

  resetPassword(userId: string, password: string) {
    return requestJson<{ ok: true; user: ManagedUser }>(`/auth/users/${encodeURIComponent(userId)}/reset-password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ password }),
    });
  },
};
