import type { FormController } from "./forms.ts";
import type { PermissionController } from "./permission-controller.ts";
import { isAlreadySettledError } from "./opencode.ts";
import { describeError } from "./telegram.ts";
import type { FormInfo, PermissionRequest } from "./types.ts";
import type { GatewayServices } from "./gateway-services.ts";

interface Services extends GatewayServices {
  permissions: PermissionController;
  forms: FormController;
}

export class SessionCleanup {
  private readonly services: Services;

  constructor(services: Services) {
    this.services = services;
  }

  sessionTreeIDs(rootSessionID: string): string[] {
    const ids = [rootSessionID];
    for (const child of this.services.store.findChildren(rootSessionID)) {
      if (!ids.includes(child.sessionID)) ids.push(child.sessionID);
    }
    return ids;
  }

  async cancelPendingForms(sessionIDs: ReadonlyArray<string>, message: string): Promise<void> {
    try {
      await this.services.forms.cancelActiveFormsForSessions(sessionIDs, message);
    } catch (error) {
      this.services.logger.warn("gateway.cancel_forms.failed", { sessionIDs, error: describeError(error) });
    }
    for (const sessionID of sessionIDs) {
      let listed: FormInfo[] = [];
      try {
        listed = await this.services.opencode.listForms(sessionID);
      } catch (error) {
        this.services.logger.debug("gateway.list_forms.failed", { sessionID, error: describeError(error) });
        continue;
      }
      for (const form of listed) {
        if (this.services.forms.hasActiveForm(form.id)) continue;
        try {
          await this.services.opencode.cancelForm(sessionID, form.id, message);
        } catch (error) {
          if (!isAlreadySettledError(error)) {
            this.services.logger.debug("gateway.cancel_form.failed", { sessionID, formID: form.id, error: describeError(error) });
          }
        }
      }
    }
  }

  async rejectPendingPermissions(sessionIDs: ReadonlyArray<string>): Promise<void> {
    for (const sessionID of sessionIDs) {
      let permissions: PermissionRequest[] = [];
      await this.services.permissions.close(sessionID);
      try {
        permissions = await this.services.opencode.listPermissions(sessionID);
      } catch (error) {
        this.services.logger.debug("gateway.list_permissions.failed", { sessionID, error: describeError(error) });
        continue;
      }
      for (const permission of permissions) {
        try {
          await this.services.opencode.replyPermission(permission.sessionID ?? sessionID, permission.id, "reject");
        } catch (error) {
          this.services.logger.debug("gateway.reject_permission.failed", {
            sessionID,
            requestID: permission.id,
            error: describeError(error),
          });
        }
      }
    }
  }
}
