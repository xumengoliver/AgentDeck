import type { ConfirmRequest } from "../components/confirm";

/** Shared by every entry point that clears the activity log, so the wording cannot drift apart. */
export const CLEAR_EVENTS_CONFIRM: ConfirmRequest = {
  title: "清空活动记录？",
  message: "会清除当前保存的全部事件，之后由各 Agent 的本地历史重新生成。",
  confirmLabel: "清空"
};
