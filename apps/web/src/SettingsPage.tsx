/**
 * @file SettingsPage.tsx
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 设置页：提供者配置（生效 profile、密钥填写、连通性测试）、运行设置（并发/预算）、成本账本汇总。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { useEffect, useState } from "react";
import { KeyRound, Save, TestTube2 } from "lucide-react";
import { api, type ProvidersResponse } from "./api";
import { useToast } from "./ui";

/**
 * 功能：设置页：展示生效 profile / 各能力提供者，支持填写密钥、测试连通、调整并发与预算，并展示成本汇总。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export default function SettingsPage() {
  const toast = useToast();
  const [providers, setProviders] = useState<ProvidersResponse | null>(null);
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [settings, setSettings] = useState<Record<string, string>>({});
  const [testResults, setTestResults] = useState<Array<{ providerId: string; capability: string; ok: boolean; message: string }>>([]);
  const [costs, setCosts] = useState<{ totalUsd: number; byProvider: Array<Record<string, unknown>> } | null>(null);

  const reload = (): void => {
    api.providers().then(setProviders).catch((error: Error) => toast(`加载提供者失败：${error.message}`, "err"));
    api.settings().then((res) => setSettings(res.settings)).catch(() => undefined);
    api.costs().then(setCosts).catch(() => undefined);
  };

  useEffect(reload, []);

  const saveSecret = async (key: string): Promise<void> => {
    try {
      await api.setSecret(key, secrets[key] ?? "");
      toast(`已保存 ${key}`, "ok");
      setSecrets((prev) => ({ ...prev, [key]: "" }));
      reload();
    } catch (error) {
      toast((error as Error).message, "err");
    }
  };

  const saveSettings = async (): Promise<void> => {
    try {
      await api.saveSettings({
        concurrency: Number(settings.concurrency) || 1,
        budgetUsd: Number(settings.budgetUsd) || 0
      });
      toast("设置已保存", "ok");
    } catch (error) {
      toast((error as Error).message, "err");
    }
  };

  const runTest = async (live: boolean): Promise<void> => {
    try {
      const res = await api.testProviders(undefined, live);
      setTestResults(res.results);
      toast("测试完成", "ok");
    } catch (error) {
      toast((error as Error).message, "err");
    }
  };

  const keyEnvs = [...new Set((providers?.providers ?? []).map((provider) => provider.apiKeyEnv).filter(Boolean) as string[])];

  return (
    <div className="page">
      <div className="page-title">
        <h1>设置</h1>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="row wrap">
          <strong>当前提供者</strong>
          {providers && <span className="badge info">生效环境：{providers.activeEnv}</span>}
          <div className="spacer" />
          <button className="btn sm" onClick={() => void runTest(false)}>
            <TestTube2 size={13} /> 配置检查
          </button>
          <button className="btn sm" onClick={() => void runTest(true)}>
            <TestTube2 size={13} /> 在线探测（会产生网络请求）
          </button>
        </div>
        {providers && (
          <table className="table" style={{ marginTop: 10 }}>
            <thead>
              <tr>
                <th>能力</th>
                <th>生效提供者</th>
                <th>远端</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(providers.active).map(([capability, info]) => (
                <tr key={capability}>
                  <td>{capability}</td>
                  <td className="mono">{info?.id ?? "—"}</td>
                  <td>{info ? (info.remote ? <span className="badge warn">远端（计费）</span> : <span className="badge">本地/离线</span>) : <span className="badge">未配置</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {testResults.length > 0 && (
          <div style={{ marginTop: 12 }}>
            {testResults.map((result, index) => (
              <div key={index} className={`log-line ${result.ok ? "ok" : "err"}`}>
                {result.ok ? "✓" : "✗"} {result.providerId} [{result.capability}] {result.message}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="row" style={{ marginBottom: 8 }}>
          <KeyRound size={14} />
          <strong>模型密钥</strong>
          <span className="dim">写入 data/secrets.env（0600），环境变量优先</span>
        </div>
        {keyEnvs.length === 0 && <div className="muted">未包含需要密钥的提供者</div>}
        <div className="grid-2">
          {keyEnvs.map((envKey) => {
            const provider = providers?.providers.find((item) => item.apiKeyEnv === envKey);
            return (
              <div className="field" key={envKey}>
                <label>
                  {envKey} {provider?.keyConfigured ? <span className="badge ok">已配置</span> : <span className="badge">未配置</span>}
                </label>
                <div className="row">
                  <input
                    className="input"
                    type="password"
                    placeholder={provider?.keyConfigured ? "已配置（输入新值可覆盖）" : `填入 ${envKey}`}
                    value={secrets[envKey] ?? ""}
                    onChange={(event) => setSecrets((prev) => ({ ...prev, [envKey]: event.target.value }))}
                  />
                  <button className="btn sm" onClick={() => void saveSecret(envKey)}>
                    保存
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <strong>运行设置</strong>
        <div className="grid-2" style={{ marginTop: 10 }}>
          <div className="field">
            <label>并发运行数（同时执行的 run 数）</label>
            <input
              className="input"
              type="number"
              min={1}
              value={settings.concurrency ?? "1"}
              onChange={(event) => setSettings((prev) => ({ ...prev, concurrency: event.target.value }))}
            />
          </div>
          <div className="field">
            <label>月度预算（USD；0 = 不限；超限时拦截付费节点）</label>
            <input
              className="input"
              type="number"
              min={0}
              step={1}
              value={settings.budgetUsd ?? "0"}
              onChange={(event) => setSettings((prev) => ({ ...prev, budgetUsd: event.target.value }))}
            />
          </div>
        </div>
        <button className="btn sm primary" onClick={() => void saveSettings()}>
          <Save size={13} /> 保存设置
        </button>
        <div className="dim" style={{ marginTop: 8 }}>
          「并发运行数」改动在服务重启后生效；图内节点并发由环境变量 AIVIDEO_GRAPH_CONCURRENCY 控制（默认 4）。
        </div>
      </div>

      <div className="card">
        <div className="row">
          <strong>成本账本</strong>
          {costs && <span className="badge warn">累计 ${costs.totalUsd.toFixed(4)}</span>}
        </div>
        {costs && costs.byProvider.length > 0 ? (
          <table className="table" style={{ marginTop: 10 }}>
            <thead>
              <tr>
                <th>提供者</th>
                <th>单位</th>
                <th>用量</th>
                <th>金额</th>
                <th>调用</th>
              </tr>
            </thead>
            <tbody>
              {costs.byProvider.map((row, index) => (
                <tr key={index}>
                  <td className="mono">{String(row.provider)}</td>
                  <td>{String(row.unit)}</td>
                  <td>{String(row.amount)}</td>
                  <td>${Number(row.usd ?? 0).toFixed(4)}</td>
                  <td>{String(row.calls)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="muted" style={{ marginTop: 8 }}>
            暂无记账。在 aivideo.config.yaml 的提供者下配置 pricing.perUnitUsd 后，远端调用会按用量折算美元。
          </div>
        )}
      </div>
    </div>
  );
}
