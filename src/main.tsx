import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { WidgetApp } from "./widget/WidgetApp";
import { QuotaManagerApp } from "./quota/QuotaManagerApp";
import { QuotaCardWindow } from "./quota/QuotaCardWindow";
import "./styles.css";

const windowKind = (window as Window & { __AGENTDECK_WINDOW_KIND__?: string }).__AGENTDECK_WINDOW_KIND__;
const queryWindow = new URLSearchParams(window.location.search).get("window");
const isWidgetWindow = windowKind === "widget" || queryWindow === "widget";
const isQuotaWindow = windowKind === "quota" || queryWindow === "quota";
const isQuotaCard = windowKind === "quota-card" || queryWindow === "quota-card";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    {isQuotaCard ? <QuotaCardWindow /> : isQuotaWindow ? <QuotaManagerApp /> : isWidgetWindow ? <WidgetApp /> : <App />}
  </React.StrictMode>
);
