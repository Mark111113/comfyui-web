import { useState, useEffect } from 'react';
import './App.css';
import { authAPI, comfyAPI } from './api';
import type { AuthUser, ManagedUser, SystemStats, QueueInfo, HistoryInfo } from './types';

const PASSWORD_MIN_LENGTH = 8;

// 获取用户专属的 localStorage key
const getUserStorageKey = (baseKey: string, userId: string) => {
  return `${baseKey}_${userId}`;
};

const formatDateTime = (value: string | null) => {
  if (!value) return '从未';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', { hour12: false });
};

const getErrorMessage = (error: unknown, fallback: string) => {
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return error.message;
  }
  return fallback;
};

interface Workflow {
  id: string;
  name: string;
  description: string;
  workflowJson: any;
  createdAt: string;
  lastModified: string;
}

// Workflow Executor Component
function WorkflowExecutor({
  workflow,
  onSubmit,
  serverUrl,
  onClose
}: {
  workflow: Workflow;
  onSubmit: (modifiedJson: any) => void;
  serverUrl: string;
  onClose?: () => void;
}) {
  const [params, setParams] = useState<any>(null);
  const [modifiedWorkflow, setModifiedWorkflow] = useState<any>(workflow.workflowJson);
  const [uploadedImages, setUploadedImages] = useState<Record<string, File>>({});

  useEffect(() => {
    const parsedParams = parseWorkflowParameters(workflow.workflowJson);
    setParams(parsedParams);
    setModifiedWorkflow(JSON.parse(JSON.stringify(workflow.workflowJson)));
  }, [workflow]);

  const parseWorkflowParameters = (workflowJson: any) => {
    const parameters: any = {
      textPrompts: [],
      images: [],
      samplers: [],
      dimensions: [],
      checkpoints: []
    };

    // 首先遍历所有节点，找到 KSampler 节点，建立正负面提示词的映射
    const promptTypeMap = new Map<string, 'positive' | 'negative'>();

    Object.entries(workflowJson).forEach(([, node]: [string, any]) => {
      if (!node.class_type) return;

      // 找到 KSampler 节点，记录 positive 和 negative 连接的节点
      if (node.class_type === 'KSampler' || node.class_type.includes('KSampler')) {
        if (node.inputs?.positive && Array.isArray(node.inputs.positive)) {
          const positiveNodeId = node.inputs.positive[0];
          if (positiveNodeId) promptTypeMap.set(positiveNodeId.toString(), 'positive');
        }
        if (node.inputs?.negative && Array.isArray(node.inputs.negative)) {
          const negativeNodeId = node.inputs.negative[0];
          if (negativeNodeId) promptTypeMap.set(negativeNodeId.toString(), 'negative');
        }
      }
    });

    console.log('Prompt type map from KSampler:', promptTypeMap);

    Object.entries(workflowJson).forEach(([nodeId, node]: [string, any]) => {
      if (!node.class_type) return;

      // Text encoding nodes (support more types)
      const textEncodeTypes = [
        'CLIPTextEncode',
        'TextEncodeQwenImageEditPlus',
        'TextEncode',
        'Conditioning',
        'CLIPTextEncodeSDXL'
      ];

      if (textEncodeTypes.includes(node.class_type) || node.class_type.includes('TextEncode')) {
        // Find text input - 优先从 widgets_values 读取
        let textValue = '';
        let isNegative = false;

        // 优先从 KSampler 连接关系中判断
        if (promptTypeMap.has(nodeId)) {
          isNegative = promptTypeMap.get(nodeId) === 'negative';
        }
        // 其次从标题判断
        else {
          const title = (node._meta?.title || node.title || '').toLowerCase();
          isNegative = title.includes('negative') || title.includes('leave blank');
        }

        // 优先从 widgets_values 读取（UI格式）
        if (node.widgets_values && Array.isArray(node.widgets_values) && node.widgets_values.length > 0) {
          textValue = node.widgets_values[0];
        }
        // 如果 widgets_values 为空，从 inputs 读取（API格式）
        else if (node.inputs) {
          for (const field of ['text', 'prompt', 'text_positive', 'text_negative', 'positive', 'negative']) {
            if (node.inputs[field] && typeof node.inputs[field] === 'string') {
              textValue = node.inputs[field];
              break;
            }
          }
        }

        if (textValue || node.class_type.includes('TextEncode')) {
          parameters.textPrompts.push({
            nodeId,
            label: node.class_type,
            value: textValue || '',
            type: isNegative ? 'negative' : 'positive'
          });
        }
      }

      // KSampler and variants
      if (node.class_type === 'KSampler' || node.class_type.includes('KSampler')) {
        parameters.samplers.push({
          nodeId,
          seed: node.inputs?.seed || 0,
          steps: node.inputs?.steps || 20,
          cfg: node.inputs?.cfg || 7,
          sampler_name: node.inputs?.sampler_name || 'euler',
          scheduler: node.inputs?.scheduler || 'normal',
          denoise: node.inputs?.denoise || 1.0
        });
      }

      // EmptyLatentImage (image size)
      if (node.class_type === 'EmptyLatentImage' || node.class_type.includes('Latent')) {
        parameters.dimensions.push({
          nodeId,
          width: node.inputs?.width || 512,
          height: node.inputs?.height || 512,
          batch_size: node.inputs?.batch_size || 1
        });
      }

      // LoadImage
      if (node.class_type === 'LoadImage') {
        parameters.images.push({
          nodeId,
          image: node.inputs?.image || ''
        });
      }
    });

    console.log('Parsed parameters:', parameters);
    return parameters;
  };

  const updatePrompt = (nodeId: string, value: string) => {
    console.log(`Updating prompt for node ${nodeId}:`, value);
    setModifiedWorkflow((prev: any) => {
      const node = prev[nodeId];
      if (!node) {
        console.error(`Node ${nodeId} not found in workflow`);
        return prev;
      }

      // Find the text field name in inputs
      let textFieldName = 'text';
      if (node.inputs) {
        for (const field of ['prompt', 'text', 'text_positive', 'text_negative', 'positive', 'negative']) {
          if (field in node.inputs) {
            textFieldName = field;
            break;
          }
        }
      }

      console.log(`Using text field name: ${textFieldName}`);

      // 更新节点，同时更新 inputs 和 widgets_values
      const updatedNode = {
        ...prev[nodeId],
        inputs: {
          ...prev[nodeId].inputs,
          [textFieldName]: value
        }
      };

      // 同时更新 widgets_values（如果存在或需要创建）
      if (prev[nodeId].widgets_values && Array.isArray(prev[nodeId].widgets_values)) {
        updatedNode.widgets_values = [...prev[nodeId].widgets_values];
        updatedNode.widgets_values[0] = value;
      } else {
        // 如果没有 widgets_values，创建一个（UI格式需要）
        updatedNode.widgets_values = [value];
      }

      console.log(`Updated node:`, updatedNode);

      return {
        ...prev,
        [nodeId]: updatedNode
      };
    });
  };

  const updateSampler = (nodeId: string, field: string, value: any) => {
    setModifiedWorkflow((prev: any) => ({
      ...prev,
      [nodeId]: {
        ...prev[nodeId],
        inputs: {
          ...prev[nodeId].inputs,
          [field]: value
        }
      }
    }));
  };

  const updateDimensions = (nodeId: string, field: string, value: number) => {
    setModifiedWorkflow((prev: any) => ({
      ...prev,
      [nodeId]: {
        ...prev[nodeId],
        inputs: {
          ...prev[nodeId].inputs,
          [field]: value
        }
      }
    }));
  };

  const handleImageUpload = async (nodeId: string, file: File) => {
    try {
      console.log('开始上传图片:', file.name, 'Size:', file.size);
      const imageName = await comfyAPI.uploadImage(serverUrl, file);
      console.log('图片上传成功, 服务器返回的文件名:', imageName);

      setUploadedImages((prev) => ({ ...prev, [nodeId]: file }));

      const updatedWorkflow = {
        ...modifiedWorkflow,
        [nodeId]: {
          ...modifiedWorkflow[nodeId],
          inputs: {
            ...modifiedWorkflow[nodeId].inputs,
            image: imageName
          }
        }
      };

      console.log('更新后的工作流节点:', updatedWorkflow[nodeId]);
      setModifiedWorkflow(updatedWorkflow);

      alert(`✅ 图片上传成功！\n文件名: ${imageName}\n已更新到工作流节点 ${nodeId}`);
    } catch (error) {
      console.error('图片上传失败:', error);
      alert('❌ 图片上传失败：' + error);
    }
  };

  const handleSubmit = () => {
    if (confirm('确定要提交这个工作流吗？')) {
      onSubmit(modifiedWorkflow);
    }
  };

  if (!params) return <div className="p-6">加载参数中...</div>;

  return (
    <div className="p-6 space-y-6">
      {/* Text Prompts */}
      {params.textPrompts.length > 0 && (
        <div>
          <h3 className="text-lg font-semibold mb-4 flex items-center gap-2">
            <span>📝</span>
            <span>提示词</span>
          </h3>
          <div className="space-y-4">
            {params.textPrompts.map((prompt: any) => (
              <div key={prompt.nodeId} className="bg-gray-700 rounded-lg p-4">
                <label className="flex items-center gap-2 text-sm mb-2">
                  <span className={`px-2 py-1 rounded text-xs ${
                    prompt.type === 'negative' ? 'bg-red-900 text-red-300' : 'bg-green-900 text-green-300'
                  }`}>
                    {prompt.type === 'negative' ? '❌ 负面提示词' : '✅ 正面提示词'}
                  </span>
                </label>
                <textarea
                  value={modifiedWorkflow[prompt.nodeId]?.inputs?.text || modifiedWorkflow[prompt.nodeId]?.widgets_values?.[0] || prompt.value || ''}
                  onChange={(e) => updatePrompt(prompt.nodeId, e.target.value)}
                  className="w-full h-24 px-3 py-2 bg-gray-600 border border-gray-500 rounded-lg text-white text-sm focus:border-blue-500 focus:ring-1 focus:ring-blue-500 outline-none"
                  placeholder="输入提示词..."
                  style={{ cursor: 'text' }}
                />
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Sampler Parameters */}
      {params.samplers.length > 0 && (
        <div>
          <h3 className="text-lg font-semibold mb-4 flex items-center gap-2">
            <span>⚙️</span>
            <span>采样器参数</span>
          </h3>
          <div className="space-y-4">
            {params.samplers.map((sampler: any, idx: number) => (
              <div key={sampler.nodeId} className="bg-gray-700 rounded-lg p-4">
                <p className="text-sm text-gray-400 mb-3">采样器 #{idx + 1}</p>
                <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                  <div>
                    <label className="text-xs text-gray-400">随机种子</label>
                    <input
                      type="number"
                      value={modifiedWorkflow[sampler.nodeId]?.inputs?.seed ?? sampler.seed}
                      onChange={(e) => updateSampler(sampler.nodeId, 'seed', parseInt(e.target.value))}
                      className="w-full mt-1 px-3 py-2 bg-gray-600 border border-gray-500 rounded-lg text-white text-sm"
                    />
                  </div>
                  <div>
                    <label className="text-xs text-gray-400">采样步数</label>
                    <input
                      type="number"
                      value={modifiedWorkflow[sampler.nodeId]?.inputs?.steps ?? sampler.steps}
                      onChange={(e) => updateSampler(sampler.nodeId, 'steps', parseInt(e.target.value))}
                      className="w-full mt-1 px-3 py-2 bg-gray-600 border border-gray-500 rounded-lg text-white text-sm"
                    />
                  </div>
                  <div>
                    <label className="text-xs text-gray-400">CFG 强度</label>
                    <input
                      type="number"
                      step="0.1"
                      value={modifiedWorkflow[sampler.nodeId]?.inputs?.cfg ?? sampler.cfg}
                      onChange={(e) => updateSampler(sampler.nodeId, 'cfg', parseFloat(e.target.value))}
                      className="w-full mt-1 px-3 py-2 bg-gray-600 border border-gray-500 rounded-lg text-white text-sm"
                    />
                  </div>
                  <div>
                    <label className="text-xs text-gray-400">采样器</label>
                    <select
                      value={modifiedWorkflow[sampler.nodeId]?.inputs?.sampler_name ?? sampler.sampler_name}
                      onChange={(e) => updateSampler(sampler.nodeId, 'sampler_name', e.target.value)}
                      className="w-full mt-1 px-3 py-2 bg-gray-600 border border-gray-500 rounded-lg text-white text-sm"
                    >
                      <option value="euler">Euler</option>
                      <option value="euler_ancestral">Euler Ancestral</option>
                      <option value="dpmpp_2m">DPM++ 2M</option>
                      <option value="dpmpp_sde">DPM++ SDE</option>
                      <option value="ddim">DDIM</option>
                      <option value="uni_pc">UniPC</option>
                    </select>
                  </div>
                  <div>
                    <label className="text-xs text-gray-400">调度器</label>
                    <select
                      value={modifiedWorkflow[sampler.nodeId]?.inputs?.scheduler ?? sampler.scheduler}
                      onChange={(e) => updateSampler(sampler.nodeId, 'scheduler', e.target.value)}
                      className="w-full mt-1 px-3 py-2 bg-gray-600 border border-gray-500 rounded-lg text-white text-sm"
                    >
                      <option value="normal">Normal</option>
                      <option value="karras">Karras</option>
                      <option value="exponential">Exponential</option>
                      <option value="sgm_uniform">SGM Uniform</option>
                    </select>
                  </div>
                  <div>
                    <label className="text-xs text-gray-400">去噪强度</label>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      max="1"
                      value={modifiedWorkflow[sampler.nodeId]?.inputs?.denoise ?? sampler.denoise}
                      onChange={(e) => updateSampler(sampler.nodeId, 'denoise', parseFloat(e.target.value))}
                      className="w-full mt-1 px-3 py-2 bg-gray-600 border border-gray-500 rounded-lg text-white text-sm"
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Image Dimensions */}
      {params.dimensions.length > 0 && (
        <div>
          <h3 className="text-lg font-semibold mb-4 flex items-center gap-2">
            <span>🖼️</span>
            <span>图像尺寸</span>
          </h3>
          <div className="space-y-4">
            {params.dimensions.map((dim: any, idx: number) => (
              <div key={dim.nodeId} className="bg-gray-700 rounded-lg p-4">
                <p className="text-sm text-gray-400 mb-3">尺寸设置 #{idx + 1}</p>
                <div className="grid grid-cols-3 gap-4">
                  <div>
                    <label className="text-xs text-gray-400">宽度</label>
                    <input
                      type="number"
                      value={modifiedWorkflow[dim.nodeId]?.inputs?.width ?? dim.width}
                      onChange={(e) => updateDimensions(dim.nodeId, 'width', parseInt(e.target.value))}
                      className="w-full mt-1 px-3 py-2 bg-gray-600 border border-gray-500 rounded-lg text-white text-sm"
                    />
                  </div>
                  <div>
                    <label className="text-xs text-gray-400">高度</label>
                    <input
                      type="number"
                      value={modifiedWorkflow[dim.nodeId]?.inputs?.height ?? dim.height}
                      onChange={(e) => updateDimensions(dim.nodeId, 'height', parseInt(e.target.value))}
                      className="w-full mt-1 px-3 py-2 bg-gray-600 border border-gray-500 rounded-lg text-white text-sm"
                    />
                  </div>
                  <div>
                    <label className="text-xs text-gray-400">批次大小</label>
                    <input
                      type="number"
                      value={modifiedWorkflow[dim.nodeId]?.inputs?.batch_size ?? dim.batch_size}
                      onChange={(e) => updateDimensions(dim.nodeId, 'batch_size', parseInt(e.target.value))}
                      className="w-full mt-1 px-3 py-2 bg-gray-600 border border-gray-500 rounded-lg text-white text-sm"
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Input Images */}
      {params.images.length > 0 && (
        <div>
          <h3 className="text-lg font-semibold mb-4 flex items-center gap-2">
            <span>🖼️</span>
            <span>输入图片</span>
          </h3>
          <div className="space-y-4">
            {params.images.map((img: any, idx: number) => (
              <div key={img.nodeId} className="bg-gray-700 rounded-lg p-4">
                <p className="text-sm text-gray-400 mb-3">图片输入 #{idx + 1}</p>
                <div className="flex items-center gap-4">
                  {uploadedImages[img.nodeId] ? (
                    <div className="flex items-center gap-3">
                      <span className="text-green-400">✅ {uploadedImages[img.nodeId].name}</span>
                    </div>
                  ) : (
                    <label className="flex-1">
                      <input
                        type="file"
                        accept="image/*"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          if (file) handleImageUpload(img.nodeId, file);
                        }}
                        className="hidden"
                      />
                      <div className="px-4 py-3 bg-gray-600 hover:bg-gray-500 rounded-lg text-center cursor-pointer transition-colors">
                        📁 选择图片
                      </div>
                    </label>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Submit Button */}
      <div className="flex justify-end gap-3 pt-4 border-t border-gray-600">
        <button
          onClick={() => onClose?.()}
          className="px-6 py-3 bg-gray-600 hover:bg-gray-500 rounded-lg transition-colors"
        >
          取消
        </button>
        <button
          onClick={handleSubmit}
          className="px-6 py-3 bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors flex items-center gap-2"
        >
          <span>▶️</span>
          <span>提交到 ComfyUI</span>
        </button>
      </div>
    </div>
  );
}

const WORKFLOWS_STORAGE_KEY = 'comfyui_workflows';
type AppTab = 'workflows' | 'queue' | 'history' | 'users';

// ===== 登录界面组件 =====

function LoginForm({
  onLogin,
  loading
}: {
  onLogin: (user: AuthUser) => void;
  loading: boolean;
}) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [captchaText, setCaptchaText] = useState('');
  const [captchaId, setCaptchaId] = useState('');
  const [captchaSvg, setCaptchaSvg] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [captchaLoading, setCaptchaLoading] = useState(false);

  const loadCaptcha = async () => {
    setCaptchaLoading(true);
    try {
      const challenge = await authAPI.getCaptcha();
      setCaptchaId(challenge.captchaId);
      setCaptchaSvg(challenge.svg);
    } catch (captchaError) {
      console.error('获取验证码失败:', captchaError);
      setError('无法加载验证码，请刷新重试');
    } finally {
      setCaptchaLoading(false);
    }
  };

  useEffect(() => {
    if (!loading) {
      loadCaptcha();
    }
  }, [loading]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      const data = await authAPI.login(username, password, captchaId, captchaText);
      onLogin(data.user);
    } catch (error) {
      console.error('登录失败:', error);
      setError(getErrorMessage(error, '登录失败，请稍后重试'));
      setCaptchaText('');
      await loadCaptcha();
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-gray-900 flex items-center justify-center">
        <div className="text-white text-xl">加载中...</div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-900 flex items-center justify-center">
      <div className="bg-gray-800 p-8 rounded-lg shadow-xl w-96">
        <h1 className="text-2xl font-bold text-white mb-6 text-center">
          ComfyUI Web Platform
        </h1>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-gray-300 mb-2">用户名</label>
            <input
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="w-full px-4 py-2 bg-gray-700 text-white rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder="输入用户名"
              autoComplete="username"
            />
          </div>
          <div>
            <label className="block text-gray-300 mb-2">密码</label>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full px-4 py-2 bg-gray-700 text-white rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder="输入密码"
              autoComplete="current-password"
            />
          </div>
          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="block text-gray-300">验证码</label>
              <button
                type="button"
                onClick={loadCaptcha}
                disabled={captchaLoading || submitting}
                className="text-xs text-blue-400 hover:text-blue-300 disabled:text-gray-500"
              >
                {captchaLoading ? '刷新中...' : '刷新验证码'}
              </button>
            </div>
            <div className="flex gap-3">
              <div
                className="w-[140px] h-[50px] rounded-lg overflow-hidden border border-gray-700 bg-gray-900 flex items-center justify-center"
                dangerouslySetInnerHTML={{ __html: captchaSvg || '<div class="text-gray-500 text-xs">加载中</div>' }}
              />
              <input
                type="text"
                value={captchaText}
                onChange={(e) => setCaptchaText(e.target.value.toUpperCase())}
                className="flex-1 px-4 py-2 bg-gray-700 text-white rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 uppercase tracking-[0.3em]"
                placeholder="输入验证码"
                autoComplete="off"
                maxLength={5}
              />
            </div>
          </div>
          {error && (
            <div className="text-red-400 text-sm text-center bg-red-900/20 p-2 rounded">
              {error}
            </div>
          )}
          <button
            type="submit"
            disabled={submitting}
            className="w-full py-3 bg-blue-600 hover:bg-blue-700 disabled:bg-blue-800 disabled:cursor-not-allowed text-white font-semibold rounded-lg transition-colors"
          >
            {submitting ? '登录中...' : '登录'}
          </button>
        </form>
      </div>
    </div>
  );
}

function PasswordChangePanel({
  currentUser,
  force,
  onSuccess,
  onCancel,
  onLogout
}: {
  currentUser: AuthUser;
  force: boolean;
  onSuccess: (user: AuthUser) => void;
  onCancel?: () => void;
  onLogout?: () => void;
}) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (newPassword.length < PASSWORD_MIN_LENGTH) {
      setError(`新密码长度至少 ${PASSWORD_MIN_LENGTH} 位`);
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('两次输入的新密码不一致');
      return;
    }

    setSubmitting(true);
    try {
      const result = await authAPI.changePassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      onSuccess(result.user);
    } catch (submitError) {
      setError(getErrorMessage(submitError, '修改密码失败'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="bg-gray-800 rounded-xl border border-gray-700 shadow-xl w-full max-w-md p-8">
      <div className="mb-6">
        <h2 className="text-2xl font-bold text-white">
          {force ? '首次登录需要修改密码' : '修改密码'}
        </h2>
        <p className="text-sm text-gray-400 mt-2">
          {force
            ? `欢迎，${currentUser.name}。请先更新密码后再继续使用系统。`
            : '输入当前密码并设置一个新的登录密码。'}
        </p>
      </div>
      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label className="block text-gray-300 mb-2">当前密码</label>
          <input
            type="password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            className="w-full px-4 py-2 bg-gray-700 text-white rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
            autoComplete={force ? 'current-password' : 'off'}
          />
        </div>
        <div>
          <label className="block text-gray-300 mb-2">新密码</label>
          <input
            type="password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            className="w-full px-4 py-2 bg-gray-700 text-white rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
            autoComplete="new-password"
          />
        </div>
        <div>
          <label className="block text-gray-300 mb-2">确认新密码</label>
          <input
            type="password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            className="w-full px-4 py-2 bg-gray-700 text-white rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
            autoComplete="new-password"
          />
        </div>
        <div className="text-xs text-gray-400">
          密码长度至少 {PASSWORD_MIN_LENGTH} 位。
        </div>
        {error && (
          <div className="text-red-400 text-sm text-center bg-red-900/20 p-2 rounded">
            {error}
          </div>
        )}
        <div className="flex gap-3 pt-2">
          {!force && (
            <button
              type="button"
              onClick={onCancel}
              className="flex-1 py-3 bg-gray-700 hover:bg-gray-600 rounded-lg transition-colors"
            >
              取消
            </button>
          )}
          {force && onLogout && (
            <button
              type="button"
              onClick={onLogout}
              className="py-3 px-4 bg-gray-700 hover:bg-gray-600 rounded-lg transition-colors"
            >
              登出
            </button>
          )}
          <button
            type="submit"
            disabled={submitting}
            className="flex-1 py-3 bg-blue-600 hover:bg-blue-700 disabled:bg-blue-800 disabled:cursor-not-allowed rounded-lg transition-colors font-semibold"
          >
            {submitting ? '提交中...' : force ? '更新并进入系统' : '更新密码'}
          </button>
        </div>
      </form>
    </div>
  );
}

function AdminUserManagement({
  users,
  loading,
  error,
  currentUserId,
  onRefresh,
  onCreateUser,
  onToggleUser,
  onResetPassword
}: {
  users: ManagedUser[];
  loading: boolean;
  error: string;
  currentUserId: string;
  onRefresh: () => Promise<void>;
  onCreateUser: (input: { id: string; name: string; role: 'admin' | 'user'; password: string }) => Promise<void>;
  onToggleUser: (userId: string, enabled: boolean) => Promise<void>;
  onResetPassword: (userId: string, password: string) => Promise<void>;
}) {
  const [newUserId, setNewUserId] = useState('');
  const [newUserName, setNewUserName] = useState('');
  const [newUserRole, setNewUserRole] = useState<'admin' | 'user'>('user');
  const [newUserPassword, setNewUserPassword] = useState('');
  const [formError, setFormError] = useState('');
  const [formMessage, setFormMessage] = useState('');
  const [creating, setCreating] = useState(false);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [resetUserId, setResetUserId] = useState<string | null>(null);
  const [resetPassword, setResetPassword] = useState('');

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError('');
    setFormMessage('');

    if (newUserPassword.length < PASSWORD_MIN_LENGTH) {
      setFormError(`初始密码长度至少 ${PASSWORD_MIN_LENGTH} 位`);
      return;
    }

    setCreating(true);
    try {
      await onCreateUser({
        id: newUserId.trim(),
        name: newUserName.trim(),
        role: newUserRole,
        password: newUserPassword
      });
      setNewUserId('');
      setNewUserName('');
      setNewUserRole('user');
      setNewUserPassword('');
      setFormMessage('用户已创建，首次登录后需要修改密码。');
    } catch (createError) {
      setFormError(getErrorMessage(createError, '创建用户失败'));
    } finally {
      setCreating(false);
    }
  };

  const handleToggle = async (user: ManagedUser) => {
    setBusyUserId(user.id);
    setFormError('');
    setFormMessage('');
    try {
      await onToggleUser(user.id, !user.enabled);
      setFormMessage(user.enabled ? '用户已禁用。' : '用户已启用。');
    } catch (toggleError) {
      setFormError(getErrorMessage(toggleError, '更新用户状态失败'));
    } finally {
      setBusyUserId(null);
    }
  };

  const handleResetPassword = async (userId: string) => {
    if (resetPassword.length < PASSWORD_MIN_LENGTH) {
      setFormError(`重置密码长度至少 ${PASSWORD_MIN_LENGTH} 位`);
      return;
    }

    setBusyUserId(userId);
    setFormError('');
    setFormMessage('');
    try {
      await onResetPassword(userId, resetPassword);
      setResetPassword('');
      setResetUserId(null);
      setFormMessage('密码已重置，目标用户下次登录必须修改密码。');
    } catch (resetError) {
      setFormError(getErrorMessage(resetError, '重置密码失败'));
    } finally {
      setBusyUserId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="bg-gray-800 rounded-xl border border-gray-700 p-6">
        <div className="flex items-center justify-between mb-4">
          <div>
            <h2 className="text-xl font-semibold">用户管理</h2>
            <p className="text-sm text-gray-400 mt-1">仅管理员可创建用户、启停账户和重置密码。</p>
          </div>
          <button
            onClick={onRefresh}
            disabled={loading}
            className="px-4 py-2 bg-gray-700 hover:bg-gray-600 disabled:bg-gray-800 disabled:text-gray-500 rounded-lg transition-colors"
          >
            {loading ? '刷新中...' : '刷新列表'}
          </button>
        </div>
        <form onSubmit={handleCreate} className="grid grid-cols-1 md:grid-cols-4 gap-4">
          <input
            type="text"
            value={newUserId}
            onChange={(e) => setNewUserId(e.target.value)}
            placeholder="用户名"
            className="px-4 py-2 bg-gray-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
          <input
            type="text"
            value={newUserName}
            onChange={(e) => setNewUserName(e.target.value)}
            placeholder="显示名称"
            className="px-4 py-2 bg-gray-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
          <select
            value={newUserRole}
            onChange={(e) => setNewUserRole(e.target.value as 'admin' | 'user')}
            className="px-4 py-2 bg-gray-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            <option value="user">普通用户</option>
            <option value="admin">管理员</option>
          </select>
          <input
            type="password"
            value={newUserPassword}
            onChange={(e) => setNewUserPassword(e.target.value)}
            placeholder={`初始密码（至少 ${PASSWORD_MIN_LENGTH} 位）`}
            className="px-4 py-2 bg-gray-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
          <button
            type="submit"
            disabled={creating}
            className="md:col-span-4 py-3 bg-blue-600 hover:bg-blue-700 disabled:bg-blue-800 disabled:cursor-not-allowed rounded-lg transition-colors font-semibold"
          >
            {creating ? '创建中...' : '创建用户'}
          </button>
        </form>
        {(formError || formMessage || error) && (
          <div className={`mt-4 p-3 rounded text-sm ${formError || error ? 'bg-red-900/20 text-red-300' : 'bg-green-900/20 text-green-300'}`}>
            {formError || error || formMessage}
          </div>
        )}
      </div>

      <div className="bg-gray-800 rounded-xl border border-gray-700 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-900/40 text-gray-400">
              <tr>
                <th className="text-left px-4 py-3 font-medium">用户</th>
                <th className="text-left px-4 py-3 font-medium">角色</th>
                <th className="text-left px-4 py-3 font-medium">状态</th>
                <th className="text-left px-4 py-3 font-medium">首次登录</th>
                <th className="text-left px-4 py-3 font-medium">最近登录</th>
                <th className="text-left px-4 py-3 font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {users.map((user) => (
                <tr key={user.id} className="border-t border-gray-700">
                  <td className="px-4 py-4">
                    <div className="font-medium text-white">{user.name}</div>
                    <div className="text-xs text-gray-400">{user.id}{user.id === currentUserId ? ' · 当前账户' : ''}</div>
                  </td>
                  <td className="px-4 py-4">{user.role === 'admin' ? '管理员' : '用户'}</td>
                  <td className="px-4 py-4">
                    <span className={`px-2 py-1 rounded-full text-xs ${user.enabled ? 'bg-green-900 text-green-300' : 'bg-red-900 text-red-300'}`}>
                      {user.enabled ? '启用' : '禁用'}
                    </span>
                  </td>
                  <td className="px-4 py-4">
                    {user.mustChangePassword ? (
                      <span className="text-yellow-300">待修改</span>
                    ) : (
                      <span className="text-gray-400">已完成</span>
                    )}
                  </td>
                  <td className="px-4 py-4 text-gray-300">{formatDateTime(user.lastLoginAt)}</td>
                  <td className="px-4 py-4">
                    <div className="flex flex-wrap gap-2">
                      <button
                        onClick={() => handleToggle(user)}
                        disabled={busyUserId === user.id}
                        className={`px-3 py-2 rounded-lg transition-colors ${user.enabled ? 'bg-red-600 hover:bg-red-700' : 'bg-green-600 hover:bg-green-700'} disabled:bg-gray-700 disabled:text-gray-400`}
                      >
                        {busyUserId === user.id ? '处理中...' : user.enabled ? '禁用' : '启用'}
                      </button>
                      <button
                        onClick={() => {
                          setResetUserId(user.id);
                          setResetPassword('');
                          setFormError('');
                          setFormMessage('');
                        }}
                        className="px-3 py-2 bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors"
                      >
                        重置密码
                      </button>
                    </div>
                    {resetUserId === user.id && (
                      <div className="mt-3 flex flex-col sm:flex-row gap-2">
                        <input
                          type="password"
                          value={resetPassword}
                          onChange={(e) => setResetPassword(e.target.value)}
                          placeholder={`新密码（至少 ${PASSWORD_MIN_LENGTH} 位）`}
                          className="flex-1 px-3 py-2 bg-gray-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                        <button
                          onClick={() => handleResetPassword(user.id)}
                          disabled={busyUserId === user.id}
                          className="px-3 py-2 bg-blue-600 hover:bg-blue-700 disabled:bg-gray-700 rounded-lg transition-colors"
                        >
                          提交
                        </button>
                        <button
                          onClick={() => {
                            setResetUserId(null);
                            setResetPassword('');
                          }}
                          className="px-3 py-2 bg-gray-700 hover:bg-gray-600 rounded-lg transition-colors"
                        >
                          取消
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
              {users.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-gray-500">
                    {loading ? '正在加载用户...' : '暂无用户数据'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function App() {
  // ===== 用户认证状态 =====
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(null);
  const [configLoading, setConfigLoading] = useState(true);

  // ===== 应用状态（所有 useState 必须在条件返回之前）=====
  const [serverUrl] = useState('/api'); // 使用代理
  const [isConnected, setIsConnected] = useState(false);
  const [systemStats, setSystemStats] = useState<SystemStats | null>(null);
  const [queueInfo, setQueueInfo] = useState<QueueInfo | null>(null);
  const [history, setHistory] = useState<HistoryInfo | null>(null);
  const [activeTab, setActiveTab] = useState<AppTab>('workflows');
  const [selectedWorkflow, setSelectedWorkflow] = useState<Workflow | null>(null);
  const [executingWorkflow, setExecutingWorkflow] = useState<Workflow | null>(null);
  const [viewingImage, setViewingImage] = useState<{url: string, filename: string} | null>(null);
  const [autoConnectEnabled, setAutoConnectEnabled] = useState(true);
  const [historyDisplayCount, setHistoryDisplayCount] = useState(10);
  const [serverWorkflows, setServerWorkflows] = useState<any[] | null>(null);
  const [showServerWorkflows, setShowServerWorkflows] = useState(false);
  const [managedUsers, setManagedUsers] = useState<ManagedUser[]>([]);
  const [usersLoading, setUsersLoading] = useState(false);
  const [usersError, setUsersError] = useState('');
  const [showPasswordDialog, setShowPasswordDialog] = useState(false);

  // 工作流状态（初始为空数组，登录后通过 useEffect 加载）
  const [workflows, setWorkflows] = useState<Workflow[]>([]);

  // ===== 所有 Hooks 必须在条件返回之前声明 =====
  
  // 辅助函数：测试连接
  const testConnection = async (showAlert = false) => {
    try {
      const response = await fetch(`${serverUrl}/system_stats`);
      if (response.ok) {
        setIsConnected(true);
        if (showAlert) alert('✅ 连接成功！');
        return true;
      } else {
        setIsConnected(false);
        if (showAlert) alert('❌ 连接失败');
        return false;
      }
    } catch (error) {
      setIsConnected(false);
      if (showAlert) alert('❌ 连接失败：' + error);
      return false;
    }
  };

  // 辅助函数：刷新数据
  const refreshData = async () => {
    try {
      const [stats, queue, hist] = await Promise.all([
        comfyAPI.getSystemStats(serverUrl).catch(() => null),
        comfyAPI.getQueueInfo(serverUrl).catch(() => null),
        comfyAPI.getHistory(serverUrl).catch(() => null),
      ]);
      if (stats) setSystemStats(stats);
      if (queue) setQueueInfo(queue);

      // 过滤历史记录：只显示当前用户的任务
      if (hist && currentUser) {
        const userHistory = Object.entries(hist).reduce((acc: any, [promptId, task]: [string, any]) => {
          // client_id 格式: comfyui-web-{user_id}-{random}
          // 例如: comfyui-web-admin-0junc5
          const clientId = task.prompt?.[3]?.client_id || '';
          const userId = clientId.split('-')[2] || ''; // 提取 user_id 部分
          if (userId === currentUser.id) {
            acc[promptId] = task;
          }
          return acc;
        }, {});
        setHistory(userHistory);
      }
    } catch (error) {
      console.error('Failed to refresh data:', error);
    }
  };

  const loadManagedUsers = async () => {
    if (!currentUser || currentUser.role !== 'admin' || currentUser.mustChangePassword) {
      setManagedUsers([]);
      setUsersError('');
      return;
    }

    setUsersLoading(true);
    setUsersError('');
    try {
      const result = await authAPI.listUsers();
      setManagedUsers(result.users);
    } catch (loadError) {
      console.error('加载用户列表失败:', loadError);
      setUsersError(getErrorMessage(loadError, '加载用户列表失败'));
    } finally {
      setUsersLoading(false);
    }
  };

  // 1. 检查登录状态（页面加载时）
  useEffect(() => {
    const checkSession = async () => {
      try {
        const data = await authAPI.getCurrentUser();
        setCurrentUser(data.user);
      } catch (err) {
        console.error('无法检查登录状态:', err);
        setCurrentUser(null);
      } finally {
        setConfigLoading(false);
      }
    };

    checkSession();
  }, []);

  // 2. 加载用户专属的工作流（需要 currentUser）
  useEffect(() => {
    if (!currentUser) return;
    
    const userWorkflowsKey = getUserStorageKey(WORKFLOWS_STORAGE_KEY, currentUser.id);
    const saved = localStorage.getItem(userWorkflowsKey);
    if (saved) {
      setWorkflows(JSON.parse(saved));
    } else {
      setWorkflows([]);
    }
  }, [currentUser]);

  useEffect(() => {
    if (currentUser?.role === 'admin') {
      loadManagedUsers();
      return;
    }

    setManagedUsers([]);
    setUsersError('');
    if (activeTab === 'users') {
      setActiveTab('workflows');
    }
  }, [currentUser]);

  // 3. 自动连接（需要 autoConnectEnabled）
  useEffect(() => {
    if (!autoConnectEnabled) return;
    
    testConnection(false);
  }, [autoConnectEnabled, serverUrl]);

  // 4. 定期刷新数据（需要 isConnected）
  useEffect(() => {
    if (!isConnected) return;
    
    refreshData();
    const interval = setInterval(refreshData, 2000);
    return () => clearInterval(interval);
  }, [isConnected, serverUrl, currentUser]);

  // 5. 刷新历史记录（当切换到历史标签页时）
  useEffect(() => {
    if (activeTab !== 'history' || !isConnected || !currentUser) return;

    const loadHistory = async () => {
      const hist = await comfyAPI.getHistory(serverUrl);
      if (hist) {
        const userHistory = Object.entries(hist).reduce((acc: any, [promptId, task]: [string, any]) => {
          // client_id 格式: comfyui-web-{user_id}-{random}
          const clientId = task.prompt?.[3]?.client_id || '';
          const userId = clientId.split('-')[2] || ''; // 提取 user_id 部分
          if (userId === currentUser.id) {
            acc[promptId] = task;
          }
          return acc;
        }, {});
        setHistory(userHistory);
      }
    };
    loadHistory();
  }, [activeTab, isConnected, serverUrl, currentUser]);

  // 登录处理
  const handleLogin = (user: AuthUser) => {
    setCurrentUser(user);
    setShowPasswordDialog(false);
  };

  // 登出处理
  const handleLogout = async () => {
    try {
      await authAPI.logout();
    } catch (error) {
      console.error('登出请求失败:', error);
    }
    setCurrentUser(null);
    setWorkflows([]);
    setManagedUsers([]);
    setUsersError('');
    setShowPasswordDialog(false);
    setActiveTab('workflows');
  };

  // 如果未登录，显示登录界面
  if (!currentUser) {
    return (
      <LoginForm
        onLogin={handleLogin}
        loading={configLoading}
      />
    );
  }

  if (currentUser.mustChangePassword) {
    return (
      <div className="min-h-screen bg-gray-900 flex items-center justify-center px-4">
        <PasswordChangePanel
          currentUser={currentUser}
          force
          onSuccess={(user) => setCurrentUser(user)}
          onLogout={handleLogout}
        />
      </div>
    );
  }

  // ===== 已登录后的逻辑 =====
  
  // 获取用户专属的 storage key
  // 保存工作流到 localStorage（用户隔离）
  const saveWorkflowsToStorage = (newWorkflows: Workflow[]) => {
    const userWorkflowsKey = getUserStorageKey(WORKFLOWS_STORAGE_KEY, currentUser.id);
    localStorage.setItem(userWorkflowsKey, JSON.stringify(newWorkflows));
    setWorkflows(newWorkflows);
  };

  const handleOwnPasswordChanged = (user: AuthUser) => {
    setCurrentUser(user);
    setShowPasswordDialog(false);
    if (user.role === 'admin') {
      loadManagedUsers();
    }
  };

  const handleCreateUser = async (input: { id: string; name: string; role: 'admin' | 'user'; password: string }) => {
    await authAPI.createUser(input);
    await loadManagedUsers();
  };

  const handleToggleUser = async (userId: string, enabled: boolean) => {
    await authAPI.setUserEnabled(userId, enabled);
    await loadManagedUsers();
  };

  const handleResetUserPassword = async (userId: string, password: string) => {
    await authAPI.resetPassword(userId, password);
    await loadManagedUsers();
  };

  // 添加工作流
  const addWorkflow = (name: string, description: string, workflowJson: any) => {
    const newWorkflow: Workflow = {
      id: Date.now().toString(),
      name,
      description,
      workflowJson,
      createdAt: new Date().toISOString(),
      lastModified: new Date().toISOString()
    };
    saveWorkflowsToStorage([...workflows, newWorkflow]);
  };

  // 删除工作流
  const deleteWorkflow = (id: string) => {
    if (confirm('确定要删除这个工作流吗？')) {
      saveWorkflowsToStorage(workflows.filter(w => w.id !== id));
    }
  };

  // 导入工作流（从 JSON 文件）
  const importWorkflow = (file: File) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        let workflowJson = JSON.parse(e.target?.result as string);

        // 检测格式：如果是完整格式（有 nodes 数组），转换为 API 格式
        if (workflowJson.nodes && Array.isArray(workflowJson.nodes)) {
          console.log('检测到完整 ComfyUI 格式，正在转换为 API 格式...');

          const apiFormat: any = {};

          workflowJson.nodes.forEach((node: any) => {
            const nodeId = node.id.toString();

            // 基本结构（保留所有原始字段，包括 mode）
            apiFormat[nodeId] = {
              class_type: node.type,  // type → class_type
              mode: node.mode,        // ✅ 保留 mode 字段
              inputs: {}
            };

            // 保留 widgets_values（关键！用于参数解析）
            if (node.widgets_values && Array.isArray(node.widgets_values)) {
              apiFormat[nodeId].widgets_values = [...node.widgets_values];
            }

            // 保留 _meta（用于显示标题）
            if (node.type) {
              apiFormat[nodeId]._meta = {
                title: node.type
              };
            }

            // 注意：不转换节点连接关系（inputs 中的 link）
            // 因为重新构建连接关系需要遍历所有节点的 outputs，非常复杂
            // 对于参数调整来说，连接关系不是必需的
          });

          workflowJson = apiFormat;
          console.log('✅ 转换完成，共', Object.keys(apiFormat).length, '个节点');
        }

        // ===== 清理所有 LoadImage 节点的图片引用 =====
        let clearedCount = 0;
        Object.entries(workflowJson).forEach(([nodeId, nodeData]: [string, any]) => {
          const classType = nodeData.class_type || '';

          // 检查是否是图片加载节点
          if (classType === 'LoadImage' || classType.includes('LoadImage')) {
            const inputs = nodeData.inputs || {};

            // 清除图片文件名
            if (inputs.image) {
              console.log(`清理节点 ${nodeId} 的图片: ${inputs.image}`);
              inputs.image = '';
              clearedCount++;
            }

            // 也清理其他可能的图片字段
            if (inputs.image_name) {
              inputs.image_name = '';
            }
          }
        });

        if (clearedCount > 0) {
          console.log(`✅ 已清理 ${clearedCount} 个图片加载节点的引用`);
        }

        const name = file.name.replace('.json', '');
        addWorkflow(name, '从文件导入的工作流', workflowJson);
        alert('✅ 工作流导入成功！（已自动清理原图片引用）');
      } catch (error) {
        console.error('导入失败：', error);
        alert('❌ 导入失败：不是有效的 JSON 文件');
      }
    };
    reader.readAsText(file);
  };

  // 从历史记录中提取工作流
  const extractWorkflowsFromHistory = () => {
    if (!history) {
      alert('❌ 没有历史记录数据');
      return;
    }

    let count = 0;
    Object.entries(history).forEach(([taskId, task]: [string, any]) => {
      // 检查是否已经存在这个工作流
      if (workflows.some(w => w.id === taskId)) {
        return;
      }

      if (task.prompt && Array.isArray(task.prompt) && task.prompt[2]) {
        let workflowJson = task.prompt[2]; // API格式
        const extraInfo = task.prompt[3]; // 额外信息（包含UI格式）

        // 尝试合并UI格式的 widgets_values
        if (extraInfo?.extra_pnginfo?.workflow?.nodes) {
          const uiNodes = extraInfo.extra_pnginfo.workflow.nodes;

          // 创建一个映射，方便通过节点ID查找UI节点
          const uiNodeMap = new Map();
          uiNodes.forEach((uiNode: any) => {
            uiNodeMap.set(uiNode.id.toString(), uiNode);
          });

          // 将 widgets_values 合并到 workflowJson
          Object.entries(workflowJson).forEach(([nodeId, apiNode]: [string, any]) => {
            const uiNode = uiNodeMap.get(nodeId);
            if (uiNode && uiNode.widgets_values) {
              // 添加 widgets_values 到 API 节点
              apiNode.widgets_values = uiNode.widgets_values;
              // 同时复制 title，用于判断正负面
              if (uiNode.title && !apiNode._meta?.title) {
                apiNode._meta = apiNode._meta || {};
                apiNode._meta.title = uiNode.title;
              }
            }
          });
        }

        let name = `历史工作流 ${taskId.substring(0, 8)}`;
        let description = '从历史记录自动提取';

        // 尝试从 TextEncode 节点提取提示词作为描述
        Object.values(workflowJson).forEach((node: any) => {
          // 优先从 widgets_values 读取
          if (node.widgets_values && node.widgets_values.length > 0) {
            const prompt = node.widgets_values[0];
            if (prompt && typeof prompt === 'string' && prompt.length > 0) {
              const title = (node._meta?.title || '').toLowerCase();
              if (!title.includes('negative') && !title.includes('leave blank')) {
                description = prompt.length > 80 ? prompt.substring(0, 80) + '...' : prompt;
              }
            }
          }
          // 其次从 inputs 读取
          else if (node.inputs?.prompt) {
            const title = (node._meta?.title || '').toLowerCase();
            if (!title.includes('negative') && !title.includes('leave blank')) {
              const prompt = node.inputs.prompt;
              description = prompt.length > 80 ? prompt.substring(0, 80) + '...' : prompt;
            }
          }
        });

        // ===== 清理所有 LoadImage 节点的图片引用 =====
        Object.entries(workflowJson).forEach(([nodeId, nodeData]: [string, any]) => {
          const classType = nodeData.class_type || '';

          // 检查是否是图片加载节点
          if (classType === 'LoadImage' || classType.includes('LoadImage')) {
            const inputs = nodeData.inputs || {};

            // 清除图片文件名
            if (inputs.image) {
              console.log(`清理历史工作流 ${taskId} 节点 ${nodeId} 的图片: ${inputs.image}`);
              inputs.image = '';
            }

            // 也清理其他可能的图片字段
            if (inputs.image_name) {
              inputs.image_name = '';
            }
          }
        });

        const newWorkflow: Workflow = {
          id: taskId,
          name,
          description,
          workflowJson,
          createdAt: new Date().toISOString(),
          lastModified: new Date().toISOString()
        };

        saveWorkflowsToStorage([...workflows, newWorkflow]);
        count++;
      }
    });

    if (count > 0) {
      alert(`✅ 成功从历史记录导入 ${count} 个工作流！`);
    } else {
      alert('ℹ️ 历史记录中没有新的工作流');
    }
  };

  // 从服务器获取工作流列表
  const fetchServerWorkflows = async () => {
    try {
      const files = await comfyAPI.getLocalWorkflows();
      setServerWorkflows(files);
      setShowServerWorkflows(true);
    } catch (error) {
      console.error('Failed to fetch server workflows:', error);
      alert('❌ 无法获取服务器工作流列表：' + error);
    }
  };

  // 清空正提示词（保留负提示词）
  const clearPositivePrompts = (workflow: any) => {
    console.log('🔍 开始清空正提示词...');

    // 步骤 1：找出所有 KSampler 节点，建立正负提示词映射
    const promptTypeMap = new Map<string, 'positive' | 'negative'>();

    Object.entries(workflow).forEach(([nodeId, node]: [string, any]) => {
      const nodeType = node.class_type || node.type || '';

      // 检查是否是 KSampler 系列节点
      if (nodeType.includes('KSampler') && node.inputs) {
        // 检查 positive 输入（正提示词）
        if (node.inputs.positive && Array.isArray(node.inputs.positive)) {
          const positiveNodeId = String(node.inputs.positive[0]);
          promptTypeMap.set(positiveNodeId, 'positive');
          console.log(`   → 节点 ${nodeId} (${nodeType}) 的 positive → 节点 ${positiveNodeId}`);
        }
        // 检查 negative 输入（负提示词）
        if (node.inputs.negative && Array.isArray(node.inputs.negative)) {
          const negativeNodeId = String(node.inputs.negative[0]);
          promptTypeMap.set(negativeNodeId, 'negative');
          console.log(`   → 节点 ${nodeId} (${nodeType}) 的 negative → 节点 ${negativeNodeId}`);
        }
      }
    });

    console.log('   正负提示词映射:', promptTypeMap);

    // 步骤 2：清空正提示词节点，保留负提示词节点
    let clearedCount = 0;
    let preservedCount = 0;

    Object.entries(workflow).forEach(([nodeId, node]: [string, any]) => {
      const nodeType = node.class_type || node.type || '';
      const promptType = promptTypeMap.get(nodeId);

      // 如果已识别为正提示词，清空
      if (promptType === 'positive') {
        // 清空 widgets_values[0]
        if (node.widgets_values && Array.isArray(node.widgets_values) && node.widgets_values.length > 0) {
          const originalText = node.widgets_values[0];
          if (typeof originalText === 'string' && originalText.trim()) {
            node.widgets_values[0] = '';
            clearedCount++;
            console.log(`   ✓ 清空正提示词节点 ${nodeId} (${nodeType}): "${originalText.substring(0, 30)}..."`);
          }
        }
        // 清空 inputs.text（如果存在）
        if (node.inputs && node.inputs.text && typeof node.inputs.text === 'string') {
          node.inputs.text = '';
        }
        // 清空 inputs.prompt（某些节点类型使用 prompt 而不是 text）
        if (node.inputs && node.inputs.prompt && typeof node.inputs.prompt === 'string') {
          node.inputs.prompt = '';
        }
      } else if (promptType === 'negative') {
        preservedCount++;
        console.log(`   ○ 保留负提示词节点 ${nodeId} (${nodeType})`);
      }
    });

    console.log(`✅ 清空完成：清空 ${clearedCount} 个正提示词，保留 ${preservedCount} 个负提示词`);
  };

  // 从服务器导入工作流
  const importServerWorkflow = async (filename: string) => {
    try {
      console.log('开始导入工作流:', filename);
      const workflowJson = await comfyAPI.getLocalWorkflow(filename);
      console.log('原始工作流数据:', workflowJson);

      // 转换 UI 格式到 API 格式
      const apiFormat = convertUIToAPIFormat(workflowJson);
      console.log('转换后的 API 格式:', apiFormat);

      // 清空正提示词（保留负提示词）
      clearPositivePrompts(apiFormat);

      // ===== 清理所有 LoadImage 节点的图片引用 =====
      let clearedImageCount = 0;
      Object.entries(apiFormat).forEach(([nodeId, nodeData]: [string, any]) => {
        const classType = nodeData.class_type || '';

        // 检查是否是图片加载节点
        if (classType === 'LoadImage' || classType.includes('LoadImage')) {
          const inputs = nodeData.inputs || {};

          // 清除图片文件名
          if (inputs.image) {
            console.log(`清理节点 ${nodeId} 的图片: ${inputs.image}`);
            inputs.image = '';
            clearedImageCount++;
          }

          // 也清理其他可能的图片字段
          if (inputs.image_name) {
            inputs.image_name = '';
          }
        }
      });

      if (clearedImageCount > 0) {
        console.log(`✅ 已清理 ${clearedImageCount} 个图片加载节点的引用`);
      }

      const name = filename.replace('.json', '');
      const id = 'server-' + Date.now();
      const newWorkflow: Workflow = {
        id,
        name,
        description: `从服务器导入：${filename}`,
        workflowJson: apiFormat,
        createdAt: new Date().toISOString(),
        lastModified: new Date().toISOString()
      };
      saveWorkflowsToStorage([...workflows, newWorkflow]);
      setShowServerWorkflows(false);
      alert(`✅ 成功导入工作流：${filename}（已自动清理原图片引用）`);
    } catch (error) {
      console.error('Failed to import workflow:', error);
      alert('❌ 导入失败：' + error);
    }
  };

  // 转换 ComfyUI UI 格式到 API 格式
  const convertUIToAPIFormat = (uiWorkflow: any): any => {
    // 检查是否已经是 API 格式（没有 nodes 数组，直接是对象）
    if (!uiWorkflow.nodes || !Array.isArray(uiWorkflow.nodes)) {
      // 即使是 API 格式，也要确保所有节点都有 class_type
      const apiWorkflow: any = {};
      Object.entries(uiWorkflow).forEach(([nodeId, node]: [string, any]) => {
        // 如果节点已经有 class_type，直接使用
        if (node.class_type) {
          apiWorkflow[String(nodeId)] = node;
        } else {
          // 如果没有 class_type，从 type 或 class_type 复制
          apiWorkflow[String(nodeId)] = {
            ...node,
            class_type: node.type || node.class_type || 'Unknown'
          };
        }
      });
      console.log('📋 API 格式工作流：确保所有节点都有 class_type');
      return apiWorkflow;
    }

    // ============ Subgraph 展开 ============
    let expandedNodes = [...uiWorkflow.nodes];
    let expandedLinks = uiWorkflow.links ? [...uiWorkflow.links] : [];

    // 检查是否包含 subgraph 定义
    if (uiWorkflow.definitions?.subgraphs && Array.isArray(uiWorkflow.definitions.subgraphs)) {
      console.log('🔄 检测到 Subgraph，开始展开...');

      // 创建子图 ID 映射：subgraph UUID -> subgraph 定义
      const subgraphMap: { [key: string]: any } = {};
      uiWorkflow.definitions.subgraphs.forEach((sg: any) => {
        subgraphMap[sg.id] = sg;
      });

      // 查找所有 subgraph 引用节点
      const subgraphRefNodes = expandedNodes.filter((n: any) =>
        subgraphMap[n.type] // 节点的 type 匹配某个子图的 ID
      );

      console.log(`   找到 ${subgraphRefNodes.length} 个 subgraph 引用节点`);

      // 为每个子图生成新的节点 ID 前缀（避免冲突）
      let maxNodeId = Math.max(...expandedNodes.map((n: any) => n.id), 0);

      // 处理每个 subgraph 引用节点
      subgraphRefNodes.forEach((refNode: any) => {
        const subgraph = subgraphMap[refNode.type];
        console.log(`   展开子图: ${subgraph.name} (引用节点 ID: ${refNode.id})`);

        // 为子图内的节点分配新的全局 ID
        const nodeIdMap: { [oldId: string]: number } = {};
        const linkIdMap: { [oldId: string]: number } = {};
        const newSubgraphNodes: any[] = [];

        // 1. 先复制节点（创建 nodeIdMap）
        subgraph.nodes.forEach((sgNode: any) => {
          maxNodeId++;
          nodeIdMap[String(sgNode.id)] = maxNodeId;
          const newNode = { ...sgNode, id: maxNodeId };
          newSubgraphNodes.push(newNode);
        });

        // 2. 复制链接并更新节点的 inputs
        const newSubgraphLinks: any[] = [];
        subgraph.links.forEach((sgLink: any) => {
          maxNodeId++;
          // 子图链接是对象格式 {id, origin_id, ...}
          linkIdMap[String(sgLink.id)] = maxNodeId;
          // 重写链接中的节点 ID
          const newFromNodeId = nodeIdMap[String(sgLink.origin_id)];
          const newToNodeId = nodeIdMap[String(sgLink.target_id)];
          const newLink = [maxNodeId, newFromNodeId, sgLink.origin_slot, newToNodeId, sgLink.target_slot, sgLink.type];
          newSubgraphLinks.push(newLink);

          // 关键：同步更新目标节点的 inputs 中的 link 字段
          const targetNode = newSubgraphNodes.find((n: any) => n.id === newToNodeId);
          if (targetNode && targetNode.inputs && Array.isArray(targetNode.inputs)) {
            let updated = false;
            targetNode.inputs.forEach((input: any) => {
              if (input.link === sgLink.id) {
                console.log(`     更新节点 ${newToNodeId} (${targetNode.type}) 的 input[${input.name}]: link ${input.link} → ${maxNodeId}`);
                input.link = maxNodeId;
                updated = true;
              }
            });
            if (!updated) {
              console.log(`     ⚠️ 节点 ${newToNodeId} (${targetNode.type}) 的 inputs 中没有找到 link ${sgLink.id}`);
              console.log(`     inputs:`, JSON.stringify(targetNode.inputs));
            }
          } else {
            console.log(`     ⚠️ 节点 ${newToNodeId} 没有 inputs 数组`);
          }
        });

        // ============ 关键：处理跨 subgraph 的链接 ============
        // 找到所有连接到此 subgraph 引用节点的外部链接
        const externalLinks: any[] = [];
        expandedLinks.forEach((link: any[]) => {
          const [, fromNodeId, , toNodeId] = link;
          if (fromNodeId === refNode.id || toNodeId === refNode.id) {
            externalLinks.push(link);
          }
        });

        console.log(`   找到 ${externalLinks.length} 个外部链接需要重新路由`);

        // 构建子图输出映射：output_index -> 内部节点ID和输出索引
        // subgraph.outputs 定义了子图的输出端口
        const outputMapping: { [outputIndex: number]: { nodeId: number, outputIndex: number } } = {};

        if (subgraph.outputs && Array.isArray(subgraph.outputs)) {
          subgraph.outputs.forEach((output: any, idx: number) => {
            // 在子图链接中找到连接到此输出节点的链接
            // output.linkIds 包含连接到此输出的内部链接 ID
            if (output.linkIds && Array.isArray(output.linkIds) && output.linkIds.length > 0) {
              const outputLinkId = output.linkIds[0]; // 取第一个链接
              // 子图链接是对象格式：{id, origin_id, origin_slot, target_id, target_slot, type}
              const outputLink = subgraph.links.find((l: any) => String(l.id) === String(outputLinkId));
              if (outputLink) {
                const internalFromNodeId = nodeIdMap[String(outputLink.origin_id)];
                const internalFromOutputIndex = outputLink.origin_slot;
                outputMapping[idx] = {
                  nodeId: internalFromNodeId,
                  outputIndex: internalFromOutputIndex
                };
                console.log(`     子图输出 [${idx}] → 内部节点 ${internalFromNodeId}, 输出 ${internalFromOutputIndex}`);
              }
            }
          });
        }

        // 重新路由外部链接
        const reroutedLinks: any[] = [];
        externalLinks.forEach((externalLink: any[]) => {
          const [linkId, fromNodeId, fromOutputIndex, toNodeId, toInputIndex, linkType] = externalLink;

          if (fromNodeId === refNode.id) {
            // 链接从 subgraph 输出 → 外部节点
            // 需要将 fromNodeId 替换为子图内部的实际输出节点
            const mapping = outputMapping[fromOutputIndex];
            if (mapping) {
              const newLinkId = ++maxNodeId;
              const newLink = [newLinkId, mapping.nodeId, mapping.outputIndex, toNodeId, toInputIndex, linkType];
              reroutedLinks.push(newLink);

              // 更新目标节点的 inputs 数组，将旧链接 ID 替换为新链接 ID
              const targetNode = expandedNodes.find((n: any) => n.id === toNodeId);
              if (targetNode && targetNode.inputs && Array.isArray(targetNode.inputs)) {
                targetNode.inputs.forEach((input: any) => {
                  if (input.link === linkId) {
                    input.link = newLinkId;
                    console.log(`     ✓ 更新节点 ${toNodeId} 的 input[${input.name}]: link ${linkId} → ${newLinkId}`);
                  }
                });
              }

              console.log(`     ✓ 重新路由: ${refNode.id}[${fromOutputIndex}] → ${mapping.nodeId}[${mapping.outputIndex}] → ${toNodeId}[${toInputIndex}]`);
            } else {
              console.log(`     ⚠️  无法找到子图输出映射 [${fromOutputIndex}]`);
            }
          } else if (toNodeId === refNode.id) {
            // 链接从外部节点 → subgraph 输入
            // 暂时忽略（简化处理）
            console.log(`     ⚠️  跳过输入链接（简化处理）`);
          }
        });

        // 将子图节点和链接添加到主工作流
        expandedNodes = [...expandedNodes, ...newSubgraphNodes];
        expandedLinks = [...expandedLinks, ...newSubgraphLinks, ...reroutedLinks];

        console.log(`   子图展开完成：新增 ${newSubgraphNodes.length} 个节点，${newSubgraphLinks.length} 个内部链接，${reroutedLinks.length} 个重新路由链接`);
      });

      // 移除 subgraph 引用节点（它们已被展开）
      expandedNodes = expandedNodes.filter((n: any) => !subgraphMap[n.type]);

      // 同时移除连接到 subgraph 引用节点的旧链接（已被重新路由）
      const subgraphRefIds = new Set(subgraphRefNodes.map((n: any) => n.id));
      expandedLinks = expandedLinks.filter((link: any[]) => {
        const [, fromNodeId, , toNodeId] = link;
        return !subgraphRefIds.has(fromNodeId) && !subgraphRefIds.has(toNodeId);
      });

      console.log(`✅ Subgraph 展开完成：总节点数 ${expandedNodes.length}，总链接数 ${expandedLinks.length}`);
    }

    const apiWorkflow: any = {};
    const linkMap: { [key: string]: any } = {};

    // 构建链接映射：linkId -> [fromNodeId, fromOutputIndex, toNodeId, toInputIndex]
    if (expandedLinks && Array.isArray(expandedLinks)) {
      expandedLinks.forEach((link: any[]) => {
        const [linkId, fromNodeId, fromOutputIndex, toNodeId, toInputIndex, linkType] = link;
        linkMap[String(linkId)] = {
          fromNodeId,
          fromOutputIndex,
          toNodeId,
          toInputIndex,
          linkType
        };
      });
    }

    // 遍历展开后的 nodes 数组
    expandedNodes.forEach((node: any) => {
      const apiNode: any = {
        inputs: {},
        class_type: node.type,
        mode: node.mode  // ✅ 保留 mode 字段（用于检测被跳过的节点）
      };

      // 处理 inputs（来自节点的 inputs 数组）
      if (node.inputs && Array.isArray(node.inputs)) {
        node.inputs.forEach((input: any) => {
          if (input.link !== null && input.link !== undefined) {
            // 这个 input 来自其他节点的输出（通过链接）
            const linkInfo = linkMap[String(input.link)];
            if (linkInfo) {
              apiNode.inputs[input.name] = [String(linkInfo.fromNodeId), linkInfo.fromOutputIndex];
            }
          } else if (input.value !== undefined) {
            // 静态值
            apiNode.inputs[input.name] = input.value;
          }
        });
      }

      // 处理 widgets_values（UI 组件的值）
      // 这需要根据具体的节点类型来映射
      if (node.widgets_values && Array.isArray(node.widgets_values)) {
        // 数组类型的 widgets_values（传统节点）
        const mappedInputs = mapWidgetsToInputsByNodeType(node.type, node.widgets_values, node.inputs);
        Object.assign(apiNode.inputs, mappedInputs);
      } else if (node.widgets_values && typeof node.widgets_values === 'object') {
        // 对象类型的 widgets_values（现代节点，如 VHS_VideoCombine）
        // 直接将对象的所有字段合并到 inputs
        Object.assign(apiNode.inputs, node.widgets_values);
      }

      // 过滤非执行节点（前端显示/注释节点，不会被 ComfyUI API 执行）
      const nonExecutableNodeTypes = [
        'MarkdownNote',
        'Note',
        'Reroute',
        // 可以继续添加其他非执行节点类型
      ];

      if (nonExecutableNodeTypes.includes(node.type)) {
        console.log(`⏭️  跳过非执行节点: ${node.type} (ID: ${node.id})`);
        return; // 跳过此节点，不添加到 API 工作流
      }

      // 调试：打印 SaveImage 节点的转换结果
      if (node.type === 'SaveImage') {
        console.log(`SaveImage node ${node.id} after all processing:`, JSON.stringify(apiNode, null, 2));
      }

      // 调试：打印 KSampler 节点的转换结果
      if (node.type === 'KSampler') {
        console.log(`KSampler node ${node.id} - widgets_values:`, node.widgets_values);
        console.log(`KSampler node ${node.id} after all processing:`, JSON.stringify(apiNode, null, 2));
      }

      apiWorkflow[String(node.id)] = apiNode;
    });

    return apiWorkflow;
  };

  // 根据节点类型智能映射 widgets_values 到 inputs
  const mapWidgetsToInputsByNodeType = (nodeType: string, widgets: any[], nodeInputs?: any[]): any => {
    const inputs: any = {};

    // 节点类型到输入字段的映射（基于 ComfyUI 节点定义）
    // 这些映射处理特殊情况（如 KSampler 的 randomize 字段导致索引偏移）
    const typeMappings: { [key: string]: { [key: string]: number } } = {
      'KSampler': {
        seed: 0, steps: 2, cfg: 3, sampler_name: 4, scheduler: 5, denoise: 6
      },
      'KSamplerAdvanced': {
        seed: 0, steps: 1, cfg: 2, sampler_name: 3, scheduler: 4, denoise: 5,
        model: 6, positive: 7, negative: 8, latent_image: 9, add_noise: 10,
        noise_seed: 11, cycles: 12
      },
      'CLIPTextEncode': { text: 0 },
      'CLIPTextEncodeSDXL': { text_g: 0, text_l: 1, width: 2, height: 3, crop_w: 4, crop_h: 5 },
      'VAEDecode': { samples: 0, vae: 1 },
      'VAEEncode': { pixels: 0, vae: 1 },
      'CheckpointLoaderSimple': { ckpt_name: 0 },
      'VAELoader': { vae_name: 0 },
      'LoraLoader': { lora_name: 0, strength_model: 1, strength_clip: 2 },
      'EmptyLatentImage': { width: 0, height: 1, batch_size: 2 },
      'LatentUpscale': { samples: 0, upscale_method: 1, width: 2, height: 3, crop: 4 },
      'SaveImage': { filename_prefix: 0 },  // images 从链接获取，只有 filename_prefix 从 widgets_values 获取
      'PreviewImage': { images: 0 },
      'LoadImage': { image: 0, upload: 1 },
      'ImageScale': { image: 0, upscale_method: 1, width: 2, height: 3, crop: 4 },
      'ImageResize': { image: 0, width: 1, height: 2, interpolation: 3, method: 4 },
      'ImageCrop': { image: 0, width: 1, height: 2, x: 3, y: 4 },
      // GGUF 相关节点
      'CLIPLoaderGGUF': { clip_name: 0, type: 1 },
      'UnetLoaderGGUF': { unet_name: 0 },
      'LoraLoaderModelOnly': { lora_name: 0, strength_model: 1 },
      // AuraFlow 相关节点
      'ModelSamplingAuraFlow': { shift: 0 },
      // 可以继续添加更多节点类型
    };

    const mapping = typeMappings[nodeType];
    if (mapping) {
      // 1. 使用预设映射（处理特殊情况）
      console.log(`✅ 节点 ${nodeType} 使用预设映射`);
      console.log(`   widgets_values:`, widgets);
      console.log(`   映射配置:`, mapping);

      Object.entries(mapping).forEach(([fieldName, widgetIndex]) => {
        if (widgetIndex < widgets.length) {
          const value = widgets[widgetIndex];
          console.log(`   → 映射: [${widgetIndex}] ${fieldName} = ${JSON.stringify(value)}`);
          inputs[fieldName] = value;
        } else {
          console.log(`   → 跳过: [${widgetIndex}] ${fieldName} (超出范围 ${widgets.length})`);
        }
      });

      console.log(`   最终 inputs:`, inputs);
    } else if (nodeInputs && Array.isArray(nodeInputs)) {
      // 2. 未知节点类型：自动推断映射
      console.log(`⚠️ 未知节点类型 ${nodeType}，尝试自动推断映射`);
      console.log(`   widgets_values:`, widgets);
      console.log(`   node.inputs:`, nodeInputs);

      let widgetIndex = 0;
      nodeInputs.forEach((input: any) => {
        // 只处理 link 为 null 的 widget 参数
        if (input.link === null && input.widget && widgetIndex < widgets.length) {
          inputs[input.name] = widgets[widgetIndex];
          console.log(`   → 推断: [${widgetIndex}] ${input.name} = ${JSON.stringify(widgets[widgetIndex])}`);
          widgetIndex++;
        }
      });

      console.log(`   推断结果 inputs:`, inputs);
    } else {
      // 3. 完全未知的情况
      console.log(`❌ 未知节点类型 ${nodeType}，且无 inputs 信息，widgets:`, widgets);
    }

    return inputs;
  };

  // 提交工作流到 ComfyUI
  const submitWorkflow = async (modifiedWorkflowJson: any) => {
    try {
      // 生成包含用户信息的 client_id
      const clientId = `comfyui-web-${currentUser.id}-${Math.random().toString(36).substring(7)}`;

      // 打印提交的工作流（调试用）
      console.log('📤 提交工作流到 ComfyUI:');
      console.log('   Client ID:', clientId);
      console.log('   Workflow:', JSON.stringify(modifiedWorkflowJson, null, 2));

      // 不要修改 workflowJson，直接提交（ComfyUI API 要求 prompt 只包含节点）
      const promptId = await comfyAPI.uploadWorkflow(serverUrl, modifiedWorkflowJson, clientId);
      alert(`✅ 工作流已提交！任务 ID: ${promptId}`);
      setExecutingWorkflow(null);
      refreshData();
      setActiveTab('queue');
    } catch (error) {
      alert('❌ 提交失败：' + error);
    }
  };

  return (
    <div className="min-h-screen bg-gray-900 text-white">
      {/* Header */}
      <header className="bg-gray-800 shadow-lg">
        <div className="max-w-7xl mx-auto px-4 py-6">
          <div className="flex items-center justify-between">
            <div>
              <h1 className="text-3xl font-bold bg-gradient-to-r from-blue-400 to-purple-500 bg-clip-text text-transparent">
                ComfyUI Web Platform
              </h1>
              <p className="text-gray-400 mt-1">工作流管理和图像生成平台</p>
            </div>
            <div className="flex items-center gap-4">
              <div className={`flex items-center gap-2 px-4 py-2 rounded-lg ${
                isConnected ? 'bg-green-900 text-green-300' : 'bg-gray-700 text-gray-400'
              }`}>
                <span className={`w-2 h-2 rounded-full ${isConnected ? 'bg-green-400' : 'bg-gray-500'}`}></span>
                <span className="text-sm">{isConnected ? '已连接' : '未连接'}</span>
              </div>
              <button
                onClick={() => testConnection(true)}
                className="px-4 py-2 bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors"
              >
                测试连接
              </button>
              
              {/* 用户信息 */}
              <div className="flex items-center gap-3 pl-4 border-l border-gray-700">
                <div className="text-right">
                  <div className="text-white font-medium">{currentUser.name}</div>
                  <div className="text-gray-400 text-xs">
                    {currentUser.role === 'admin' ? '管理员' : '用户'}
                    {currentUser.mustChangePassword ? ' · 待修改密码' : ''}
                  </div>
                </div>
                <button
                  onClick={() => setShowPasswordDialog(true)}
                  className="px-4 py-2 bg-gray-700 hover:bg-gray-600 rounded-lg transition-colors text-sm"
                >
                  修改密码
                </button>
                <button
                  onClick={handleLogout}
                  className="px-4 py-2 bg-red-600 hover:bg-red-700 rounded-lg transition-colors text-sm"
                >
                  登出
                </button>
              </div>
            </div>
          </div>

          {/* Server URL Display */}
          <div className="mt-4 flex items-center gap-3">
            <label className="text-sm text-gray-400">服务器地址：</label>
            <input
              type="text"
              value="通过代理连接到 ComfyUI"
              disabled
              className="flex-1 max-w-md px-3 py-2 bg-gray-700 border border-gray-600 rounded-lg opacity-60 cursor-not-allowed"
            />
            <span className="text-xs text-green-400">✓ 通过代理连接</span>
          </div>

          {/* Auto-connect Toggle */}
          <div className="mt-3 flex items-center gap-3">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={autoConnectEnabled}
                onChange={(e) => setAutoConnectEnabled(e.target.checked)}
                className="w-4 h-4 rounded bg-gray-700 border-gray-600 text-blue-600 focus:ring-blue-500"
              />
              <span className="text-sm text-gray-400">启用自动重连 (每 10 秒)</span>
            </label>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="max-w-7xl mx-auto px-4 py-8">
        {/* Tabs */}
        <div className="flex gap-2 mb-6 flex-wrap">
          <button
            onClick={() => setActiveTab('workflows')}
            className={`px-4 py-2 rounded-lg transition-colors ${
              activeTab === 'workflows'
                ? 'bg-blue-600 text-white'
                : 'bg-gray-800 text-gray-400 hover:bg-gray-700'
            }`}
          >
            工作流
          </button>
          <button
            onClick={() => setActiveTab('queue')}
            className={`px-4 py-2 rounded-lg transition-colors ${
              activeTab === 'queue'
                ? 'bg-blue-600 text-white'
                : 'bg-gray-800 text-gray-400 hover:bg-gray-700'
            }`}
          >
            队列 ({queueInfo?.queue_pending.length || 0})
          </button>
          <button
            onClick={() => setActiveTab('history')}
            className={`px-4 py-2 rounded-lg transition-colors ${
              activeTab === 'history'
                ? 'bg-blue-600 text-white'
                : 'bg-gray-800 text-gray-400 hover:bg-gray-700'
            }`}
          >
            历史记录 ({history ? Object.keys(history).length : 0})
          </button>
          {currentUser.role === 'admin' && (
            <button
              onClick={() => setActiveTab('users')}
              className={`px-4 py-2 rounded-lg transition-colors ${
                activeTab === 'users'
                  ? 'bg-blue-600 text-white'
                  : 'bg-gray-800 text-gray-400 hover:bg-gray-700'
              }`}
            >
              用户管理 ({managedUsers.length})
            </button>
          )}
        </div>

        {/* Stats Cards */}
        <div className="grid grid-cols-1 md:grid-cols-4 gap-6 mb-8">
          <div className="bg-gray-800 rounded-xl p-6 border border-gray-700">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-gray-400 text-sm">总工作流</p>
                <p className="text-3xl font-bold mt-2">{workflows.length}</p>
              </div>
              <div className="text-4xl">📊</div>
            </div>
          </div>

          <div className="bg-gray-800 rounded-xl p-6 border border-gray-700">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-gray-400 text-sm">运行中</p>
                <p className="text-3xl font-bold mt-2">{queueInfo?.queue_running.length || 0}</p>
              </div>
              <div className="text-4xl">🎨</div>
            </div>
          </div>

          <div className="bg-gray-800 rounded-xl p-6 border border-gray-700">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-gray-400 text-sm">等待队列</p>
                <p className="text-3xl font-bold mt-2">{queueInfo?.queue_pending.length || 0}</p>
              </div>
              <div className="text-4xl">⏳</div>
            </div>
          </div>

          <div className="bg-gray-800 rounded-xl p-6 border border-gray-700">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-gray-400 text-sm">已完成任务</p>
                <p className="text-3xl font-bold mt-2">{history ? Object.keys(history).length : 0}</p>
              </div>
              <div className="text-4xl">✅</div>
            </div>
          </div>
        </div>

        {/* System Stats */}
        {systemStats?.system?.devices && (
          <div className="bg-gray-800 rounded-xl border border-gray-700 p-6 mb-8">
            <h3 className="text-lg font-semibold mb-4">系统设备</h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {systemStats.system.devices.map((device, idx) => (
                <div key={idx} className="bg-gray-700 rounded-lg p-4">
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="font-semibold text-blue-400">{device.name}</p>
                      <p className="text-sm text-gray-400">类型: {device.type}</p>
                    </div>
                    {device.vram_total && (
                      <div className="text-right">
                        <p className="text-sm text-gray-400">显存</p>
                        <p className="text-lg font-semibold">
                          {((device.vram_free || 0) / 1024 / 1024 / 1024).toFixed(2)}GB
                        </p>
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Workflows Section */}
        {activeTab === 'workflows' && (
          <div className="bg-gray-800 rounded-xl border border-gray-700">
            <div className="p-6 border-b border-gray-700">
              <h2 className="text-xl font-semibold">工作流列表</h2>
            </div>
            <div className="p-6">
              {workflows.length === 0 ? (
                <div className="text-center py-12 text-gray-500">
                  <p className="text-4xl mb-4">📁</p>
                  <p>暂无工作流</p>
                  <p className="text-sm mt-2">点击下方按钮创建新工作流</p>
                </div>
              ) : (
                <div className="space-y-4">
                  {workflows.map((workflow) => (
                    <div
                      key={workflow.id}
                      onClick={() => setSelectedWorkflow(workflow)}
                      className={`bg-gray-700 rounded-lg p-4 hover:bg-gray-650 transition-colors cursor-pointer ${
                        selectedWorkflow?.id === workflow.id ? 'ring-2 ring-blue-500' : ''
                      }`}
                    >
                      <div className="flex items-start justify-between">
                        <div className="flex-1">
                          <h3 className="text-lg font-semibold text-blue-400">{workflow.name}</h3>
                          <p className="text-gray-400 text-sm mt-1">{workflow.description}</p>
                          <div className="flex items-center gap-4 mt-3 text-xs text-gray-500">
                            <span>创建于 {workflow.createdAt}</span>
                            <span>最后修改 {workflow.lastModified}</span>
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              setExecutingWorkflow(workflow);
                            }}
                            className="px-3 py-1 text-sm bg-blue-600 hover:bg-blue-700 rounded transition-colors"
                          >
                            ▶️ 执行
                          </button>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              const dataStr = JSON.stringify(workflow.workflowJson, null, 2);
                              const dataBlob = new Blob([dataStr], { type: 'application/json' });
                              const url = URL.createObjectURL(dataBlob);
                              const link = document.createElement('a');
                              link.href = url;
                              link.download = `${workflow.name}.json`;
                              link.click();
                              URL.revokeObjectURL(url);
                            }}
                            className="px-3 py-1 text-sm bg-green-600 hover:bg-green-700 rounded transition-colors"
                          >
                            导出
                          </button>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              deleteWorkflow(workflow.id);
                            }}
                            className="px-3 py-1 text-sm bg-red-600 hover:bg-red-700 rounded transition-colors"
                          >
                            删除
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className="mt-6 flex gap-3">
                <button
                  onClick={extractWorkflowsFromHistory}
                  className="px-4 py-2 bg-purple-600 hover:bg-purple-700 rounded-lg transition-colors flex items-center gap-2"
                >
                  <span>📦</span>
                  <span>从历史记录导入</span>
                </button>
                <label className="px-4 py-2 bg-gray-700 hover:bg-gray-600 rounded-lg transition-colors flex items-center gap-2 cursor-pointer">
                  <span>📥</span>
                  <span>从文件导入</span>
                  <input
                    type="file"
                    accept=".json"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) importWorkflow(file);
                      e.target.value = ''; // 重置 input
                    }}
                    className="hidden"
                  />
                </label>
                <button
                  onClick={fetchServerWorkflows}
                  className="px-4 py-2 bg-green-600 hover:bg-green-700 rounded-lg transition-colors flex items-center gap-2"
                >
                  <span>🌐</span>
                  <span>从服务器导入</span>
                </button>
              </div>

              {/* Workflow Detail Panel */}
              {selectedWorkflow && (
                <div className="mt-6 bg-gray-750 rounded-xl border border-gray-600 p-6">
                  <div className="flex items-center justify-between mb-4">
                    <h3 className="text-lg font-semibold text-blue-400">工作流详情</h3>
                    <button
                      onClick={() => setSelectedWorkflow(null)}
                      className="px-3 py-1 text-sm bg-gray-600 hover:bg-gray-500 rounded"
                    >
                      关闭
                    </button>
                  </div>

                  <div className="space-y-4">
                    <div>
                      <label className="text-sm text-gray-400">名称</label>
                      <p className="mt-1 text-white">{selectedWorkflow.name}</p>
                    </div>

                    <div>
                      <label className="text-sm text-gray-400">描述</label>
                      <p className="mt-1 text-white">{selectedWorkflow.description}</p>
                    </div>

                    <div>
                      <label className="text-sm text-gray-400">节点统计</label>
                      <div className="mt-2 grid grid-cols-2 md:grid-cols-4 gap-4">
                        <div className="bg-gray-700 rounded-lg p-3">
                          <p className="text-2xl font-bold text-blue-400">
                            {Object.keys(selectedWorkflow.workflowJson).length}
                          </p>
                          <p className="text-xs text-gray-400">总节点数</p>
                        </div>
                        <div className="bg-gray-700 rounded-lg p-3">
                          <p className="text-2xl font-bold text-green-400">
                            {Object.values(selectedWorkflow.workflowJson).filter((n: any) =>
                              n.class_type?.toLowerCase().includes('sampler')
                            ).length}
                          </p>
                          <p className="text-xs text-gray-400">采样器</p>
                        </div>
                        <div className="bg-gray-700 rounded-lg p-3">
                          <p className="text-2xl font-bold text-purple-400">
                            {Object.values(selectedWorkflow.workflowJson).filter((n: any) =>
                              n.class_type?.toLowerCase().includes('clip')
                            ).length}
                          </p>
                          <p className="text-xs text-gray-400">CLIP 节点</p>
                        </div>
                        <div className="bg-gray-700 rounded-lg p-3">
                          <p className="text-2xl font-bold text-yellow-400">
                            {Object.values(selectedWorkflow.workflowJson).filter((n: any) =>
                              n.class_type?.toLowerCase().includes('vae')
                            ).length}
                          </p>
                          <p className="text-xs text-gray-400">VAE 节点</p>
                        </div>
                      </div>
                    </div>

                    <div>
                      <label className="text-sm text-gray-400">使用的节点类型</label>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {Array.from(
                          new Set(
                            Object.values(selectedWorkflow.workflowJson).map((n: any) => n.class_type)
                          )
                        ).slice(0, 10).map((type, idx) => (
                          <span
                            key={idx}
                            className="px-2 py-1 bg-gray-700 rounded text-xs text-gray-300"
                          >
                            {type}
                          </span>
                        ))}
                        {Object.values(selectedWorkflow.workflowJson).length > 10 && (
                          <span className="px-2 py-1 bg-gray-600 rounded text-xs text-gray-400">
                            +{Object.values(selectedWorkflow.workflowJson).length - 10} 更多
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Workflow Execution Panel */}
              {executingWorkflow && (
                <div className="fixed inset-0 bg-black bg-opacity-75 flex items-center justify-center z-50 p-4">
                  <div className="bg-gray-800 rounded-xl border border-gray-600 max-w-4xl w-full max-h-[90vh] overflow-y-auto">
                    <div className="sticky top-0 bg-gray-800 border-b border-gray-600 p-6 flex items-center justify-between">
                      <div>
                        <h2 className="text-xl font-semibold">执行工作流</h2>
                        <p className="text-sm text-gray-400 mt-1">{executingWorkflow.name}</p>
                      </div>
                      <button
                        onClick={() => setExecutingWorkflow(null)}
                        className="px-3 py-1 text-sm bg-gray-600 hover:bg-gray-500 rounded"
                      >
                        ✕ 关闭
                      </button>
                    </div>

                    <WorkflowExecutor
                      workflow={executingWorkflow}
                      onSubmit={submitWorkflow}
                      serverUrl={serverUrl}
                      onClose={() => setExecutingWorkflow(null)}
                    />
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {activeTab === 'users' && currentUser.role === 'admin' && (
          <AdminUserManagement
            users={managedUsers}
            loading={usersLoading}
            error={usersError}
            currentUserId={currentUser.id}
            onRefresh={loadManagedUsers}
            onCreateUser={handleCreateUser}
            onToggleUser={handleToggleUser}
            onResetPassword={handleResetUserPassword}
          />
        )}

        {/* Queue Section */}
        {activeTab === 'queue' && (
          <div className="bg-gray-800 rounded-xl border border-gray-700">
            <div className="p-6 border-b border-gray-700 flex items-center justify-between">
              <h2 className="text-xl font-semibold">任务队列</h2>
              <button
                onClick={async () => {
                  if (confirm('确定要清空队列吗？')) {
                    await comfyAPI.clearQueue(serverUrl);
                    refreshData();
                  }
                }}
                className="px-3 py-1 text-sm bg-red-600 hover:bg-red-700 rounded transition-colors"
              >
                清空队列
              </button>
            </div>
            <div className="p-6">
              {!queueInfo || (queueInfo.queue_running.length === 0 && queueInfo.queue_pending.length === 0) ? (
                <div className="text-center py-12 text-gray-500">
                  <p className="text-4xl mb-4">⏳</p>
                  <p>队列为空</p>
                </div>
              ) : (
                <div className="space-y-6">
                  {/* Running */}
                  {queueInfo.queue_running.length > 0 && (
                    <div>
                      <h3 className="text-lg font-semibold text-green-400 mb-3">运行中</h3>
                      <div className="space-y-2">
                        {queueInfo.queue_running.map((item, idx) => (
                          <div key={idx} className="bg-gray-700 rounded-lg p-4 flex items-center gap-3">
                            <div className="w-3 h-3 bg-green-500 rounded-full animate-pulse"></div>
                            <span>任务 #{Array.isArray(item) ? item[1] : item}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Pending */}
                  {queueInfo.queue_pending.length > 0 && (
                    <div>
                      <h3 className="text-lg font-semibold text-yellow-400 mb-3">等待中</h3>
                      <div className="space-y-2">
                        {queueInfo.queue_pending.map((item, idx) => (
                          <div key={idx} className="bg-gray-700 rounded-lg p-4 flex items-center gap-3">
                            <div className="w-3 h-3 bg-yellow-500 rounded-full"></div>
                            <span>任务 #{Array.isArray(item) ? item[1] : item}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {/* History Section */}
        {activeTab === 'history' && (
          <div className="bg-gray-800 rounded-xl border border-gray-700">
            <div className="p-6 border-b border-gray-700">
              <h2 className="text-xl font-semibold">历史记录</h2>
            </div>
            <div className="p-6">
              {!history || Object.keys(history).length === 0 ? (
                <div className="text-center py-12 text-gray-500">
                  <p className="text-4xl mb-4">📜</p>
                  <p>暂无历史记录</p>
                </div>
              ) : (
                <div className="space-y-4">
                  {Object.entries(history)
                    .sort(([, a]: [string, any], [, b]: [string, any]) => {
                      const timeA = a.status?.messages?.[0]?.[1]?.timestamp || 0;
                      const timeB = b.status?.messages?.[0]?.[1]?.timestamp || 0;
                      return timeB - timeA; // 降序，最新的在前
                    })
                    .slice(0, historyDisplayCount)
                    .map(([id, task]: [string, any]) => (
                    <div key={id} className="bg-gray-700 rounded-lg p-4">
                      <div className="flex items-start justify-between">
                        <div className="flex-1">
                          <p className="text-sm text-gray-400">任务 ID: {id}</p>
                          {task.outputs && (
                            <div className="mt-2">
                              {Object.entries(task.outputs).map(([nodeId, output]: [string, any]) => (
                                <div key={nodeId} className="text-sm">
                                  {output.images && output.images.length > 0 && (
                                    <div className="flex flex-wrap gap-3 mt-2">
                                      {output.images.map((img: any, idx: number) => {
                                        const imageUrl = `${serverUrl}/view?filename=${img.filename}&subfolder=${img.subfolder || ''}&type=${img.type}`;
                                        const handleImageClick = () => {
                                          console.log('Image clicked:', { url: imageUrl, filename: img.filename });
                                          setViewingImage({ url: imageUrl, filename: img.filename });
                                        };
                                        return (
                                          <div key={idx} className="relative group cursor-pointer" onClick={handleImageClick}>
                                            <img
                                              src={imageUrl}
                                              alt={img.filename}
                                              className="w-20 h-20 object-cover rounded border border-gray-600 group-hover:border-blue-500 transition-colors pointer-events-none"
                                            />
                                            <div className="absolute inset-0 bg-black bg-opacity-0 group-hover:bg-opacity-30 transition-all rounded flex items-center justify-center pointer-events-none">
                                              <span className="opacity-0 group-hover:opacity-100 text-white text-xs">🔍</span>
                                            </div>
                                          </div>
                                        );
                                      })}
                                    </div>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                  {/* 加载更多按钮 */}
                  {historyDisplayCount < Object.keys(history).length && (
                    <div className="text-center pt-4">
                      <button
                        onClick={() => setHistoryDisplayCount(prev => prev + 10)}
                        className="px-6 py-3 bg-blue-600 hover:bg-blue-700 rounded-lg text-white font-medium transition-colors"
                      >
                        加载更多 ({historyDisplayCount} / {Object.keys(history).length})
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {showPasswordDialog && (
          <div
            className="fixed inset-0 bg-black bg-opacity-75 flex items-center justify-center z-50 p-4"
            onClick={() => setShowPasswordDialog(false)}
          >
            <div onClick={(e) => e.stopPropagation()}>
              <PasswordChangePanel
                currentUser={currentUser}
                force={false}
                onSuccess={handleOwnPasswordChanged}
                onCancel={() => setShowPasswordDialog(false)}
              />
            </div>
          </div>
        )}

        {/* Image Viewer Modal */}
        {viewingImage && (() => {
          console.log('Rendering image viewer modal:', viewingImage);
          return (
            <div className="fixed inset-0 bg-black bg-opacity-90 flex items-center justify-center z-50 p-4" onClick={() => setViewingImage(null)}>
              <div className="relative max-w-5xl max-h-[90vh]" onClick={(e) => e.stopPropagation()}>
                <button
                  onClick={() => setViewingImage(null)}
                  className="absolute -top-12 right-0 text-white hover:text-gray-300 text-xl"
                >
                  ✕ 关闭
                </button>
                <img
                  src={viewingImage.url}
                  alt={viewingImage.filename}
                  className="max-w-full max-h-[85vh] object-contain rounded-lg"
                  onError={(e) => console.error('Image load error:', e)}
                  onLoad={() => console.log('Image loaded successfully')}
                />
                <div className="mt-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
                  <p className="text-white text-sm break-all">{viewingImage.filename}</p>
                  <div className="flex gap-3">
                    <button
                      onClick={() => {
                        navigator.clipboard.writeText(viewingImage.url);
                        alert('✅ 图片链接已复制到剪贴板');
                      }}
                      className="px-4 py-2 bg-gray-600 hover:bg-gray-500 rounded-lg text-white text-sm flex items-center gap-2 transition-colors"
                    >
                      <span>📋</span>
                      <span>复制链接</span>
                    </button>
                    <a
                      href={viewingImage.url}
                      download={viewingImage.filename}
                      className="px-4 py-2 bg-blue-600 hover:bg-blue-700 rounded-lg text-white text-sm flex items-center gap-2 transition-colors"
                    >
                      <span>📥</span>
                      <span>下载图片</span>
                    </a>
                  </div>
                </div>
              </div>
            </div>
          );
        })()}

        {/* Server Workflows Modal */}
        {showServerWorkflows && (
          <div className="fixed inset-0 bg-black bg-opacity-90 flex items-center justify-center z-50 p-4" onClick={() => setShowServerWorkflows(false)}>
            <div className="bg-gray-800 rounded-xl max-w-3xl w-full max-h-[80vh] overflow-hidden" onClick={(e) => e.stopPropagation()}>
              <div className="p-6 border-b border-gray-700">
                <h2 className="text-xl font-semibold text-white">服务器工作流列表</h2>
                <p className="text-sm text-gray-400 mt-1">从 ComfyUI 服务器导入已验证的工作流</p>
              </div>
              <div className="p-6 overflow-y-auto max-h-[60vh]">
                {!serverWorkflows || serverWorkflows.length === 0 ? (
                  <div className="text-center py-8 text-gray-500">
                    <p className="text-4xl mb-4">📁</p>
                    <p>没有找到工作流文件</p>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {serverWorkflows.map((file: any, idx: number) => (
                      <div
                        key={idx}
                        className="bg-gray-700 rounded-lg p-4 flex items-center justify-between hover:bg-gray-600 transition-colors"
                      >
                        <div className="flex-1">
                          <p className="text-white font-medium">{file.name}</p>
                          <p className="text-sm text-gray-400 mt-1">
                            {file.mtime ? new Date(file.mtime * 1000).toLocaleDateString() : ''}
                          </p>
                        </div>
                        <button
                          onClick={() => importServerWorkflow(file.name)}
                          className="px-4 py-2 bg-green-600 hover:bg-green-700 rounded-lg text-white text-sm flex items-center gap-2 transition-colors"
                        >
                          <span>📥</span>
                          <span>导入</span>
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div className="p-6 border-t border-gray-700">
                <button
                  onClick={() => setShowServerWorkflows(false)}
                  className="w-full px-4 py-2 bg-gray-600 hover:bg-gray-500 rounded-lg text-white transition-colors"
                >
                  关闭
                </button>
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

export default App;
