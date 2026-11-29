import { apiFetch } from "./chatApi.js";

export const fetchAppInfo = () => apiFetch("/api/app/info");

// Owner-only: the server answers 403 (owner_only) for every non-owner
// session, so a failed call simply means "this user never sees what's new".
export const fetchWhatsNew = () => apiFetch("/api/app/whats-new");

// The update check runs entirely on the server (GET /api/app/update-check,
// owner-only): the browser never talks to api.github.com, so the running app
// keeps zero third-party dependencies and the instance IP stays private.
export const checkAppVersion = async () => {
  const payload = await apiFetch("/api/app/update-check");
  return {
    currentVersion: String(payload?.currentVersion || "").trim(),
    latestVersion: String(payload?.latestVersion || "").trim(),
    latestTag: String(payload?.latestTag || "").trim(),
    status:
      payload?.status === "update-available"
        ? "update-available"
        : "up-to-date",
    repository: payload?.repository || null,
  };
};
