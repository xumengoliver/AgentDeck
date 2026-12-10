import { Component, type ErrorInfo, type ReactNode } from "react";
import { copyToClipboard } from "../lib/deckClient";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
  componentStack: string;
  copied: boolean;
}

/**
 * Last line of defence for a render crash: a single malformed snapshot must
 * never leave the user with a blank window. The screen offers a reload and a
 * copyable diagnostic, while the raw (possibly English) error stays folded
 * into "技术信息" instead of being the headline.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, componentStack: "", copied: false };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    this.setState({ componentStack: info.componentStack ?? "" });
    console.error("[AgentDeck] 界面渲染失败", error);
  }

  private diagnostics(): string {
    const { error, componentStack } = this.state;
    return [
      `时间：${new Date().toISOString()}`,
      `地址：${typeof window !== "undefined" ? window.location.href : ""}`,
      `环境：${typeof navigator !== "undefined" ? navigator.userAgent : ""}`,
      `错误：${error?.message ?? "未知错误"}`,
      error?.stack ? `堆栈：\n${error.stack}` : "",
      componentStack ? `组件栈：${componentStack}` : ""
    ]
      .filter(Boolean)
      .join("\n");
  }

  private copy = async (): Promise<void> => {
    try {
      await copyToClipboard(this.diagnostics());
      this.setState({ copied: true });
      window.setTimeout(() => this.setState({ copied: false }), 2_000);
    } catch {
      this.setState({ copied: false });
    }
  };

  render(): ReactNode {
    const { error, componentStack } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="fatal-screen" role="alert">
        <div className="fatal-card">
          <span className="fatal-mark">!</span>
          <h1>界面遇到问题</h1>
          <p>页面渲染时出错了，可能是某条数据异常或临时故障。重新加载即可恢复，已保存的设置不会丢失。</p>
          <div className="fatal-actions">
            <button type="button" className="button button-primary" onClick={() => window.location.reload()}>
              重新加载
            </button>
            <button type="button" className="button" onClick={() => void this.copy()}>
              {this.state.copied ? "已复制" : "复制错误信息"}
            </button>
          </div>
          <details className="fatal-details">
            <summary>技术信息（用于反馈问题）</summary>
            <pre>
              {error.message}
              {componentStack ? `\n${componentStack}` : ""}
            </pre>
          </details>
          <span className="fatal-hint">如果反复出现，请把技术信息反馈给开发者。</span>
        </div>
      </div>
    );
  }
}
