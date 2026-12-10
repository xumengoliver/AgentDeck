import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { WidgetApp } from "./widget/WidgetApp";
import { QuotaTrayApp } from "./quota/QuotaTrayApp";
import "./styles.css";

const windowKind = (window as Window & { __AGENTDECK_WINDOW_KIND__?: string }).__AGENTDECK_WINDOW_KIND__;
const queryWindow = new URLSearchParams(window.location.search).get("window");
const isWidgetWindow = windowKind === "widget" || queryWindow === "widget";
const isQuotaWindow = windowKind === "quota" || queryWindow === "quota";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      {isQuotaWindow ? <QuotaTrayApp /> : isWidgetWindow ? <WidgetApp /> : <App />}
    </ErrorBoundary>
  </React.StrictMode>
);

