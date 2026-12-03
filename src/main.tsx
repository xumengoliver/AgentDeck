import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { WidgetApp } from "./widget/WidgetApp";
import { QuotaWidgetApp } from "./quota/QuotaWidgetApp";
import "./styles.css";

const windowKind = (window as Window & { __AGENTDECK_WINDOW_KIND__?: string }).__AGENTDECK_WINDOW_KIND__;
const queryWindow = new URLSearchParams(window.location.search).get("window");
const isWidgetWindow = windowKind === "widget" || queryWindow === "widget";
const isQuotaWindow = windowKind === "quota" || queryWindow === "quota";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    {isQuotaWindow ? <QuotaWidgetApp /> : isWidgetWindow ? <WidgetApp /> : <App />}
  </React.StrictMode>
);
