import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { WidgetApp } from "./widget/WidgetApp";
import "./styles.css";

const isWidgetWindow =
  (window as Window & { __AGENTDECK_WINDOW_KIND__?: string }).__AGENTDECK_WINDOW_KIND__ === "widget" ||
  new URLSearchParams(window.location.search).get("window") === "widget";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>{isWidgetWindow ? <WidgetApp /> : <App />}</React.StrictMode>
);
