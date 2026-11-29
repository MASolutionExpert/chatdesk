import { registerAppRoutes } from "./app.js";
import { registerAdminRoutes } from "./admin.js";
import { registerAuthRoutes } from "./auth.js";
import { registerChatRoutes } from "./chats.js";
import { registerHealthRoutes } from "./health.js";
import { registerMessageRoutes } from "./messages.js";
import { registerPushRoutes } from "./push.js";
import { registerPresenceRoutes } from "./presence.js";
import { registerProfileRoutes } from "./profile.js";
import { registerRemoteChannelRoutes } from "./remoteChannels.js";
import { registerCallRoutes } from "./calls.js";
import { registerRemoteChannelTickRoutes } from "./remoteChannelTick.js";
import { registerRemoteMirrorRoutes } from "./remoteMirror.js";
import { registerAdminPanelRoutes } from "./adminPanel.js";
import { registerBrandingRoutes } from "./branding.js";
import { registerDepartmentRoutes } from "./departments.js";
import { registerAdminRemoteChannelRoutes } from "./adminRemoteChannel.js";
import { registerRemoteUploadRoutes } from "./uploadsRemote.js";
import { registerTicketAiRoutes } from "./ticketAi.js";

function registerApiRoutes(app, deps) {
  registerHealthRoutes(app, deps);
  registerAppRoutes(app, deps);
  registerAuthRoutes(app, deps);
  registerPresenceRoutes(app, deps);
  registerProfileRoutes(app, deps);
  registerChatRoutes(app, deps);
  registerRemoteChannelRoutes(app, deps);
  registerRemoteChannelTickRoutes(app, deps);
  registerRemoteMirrorRoutes(app, deps);
  registerMessageRoutes(app, deps);
  registerRemoteUploadRoutes(app, deps);
  registerPushRoutes(app, deps);
  registerCallRoutes(app, deps);
  registerAdminPanelRoutes(app, deps);
  registerBrandingRoutes(app, deps);
  registerDepartmentRoutes(app, deps);
  registerTicketAiRoutes(app, deps);
  registerAdminRemoteChannelRoutes(app, deps);
  registerAdminRoutes(app, deps);
}

export { registerApiRoutes };
