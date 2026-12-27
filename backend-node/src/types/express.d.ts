import type { AuthenticatedUser } from "../core/rbac.js";

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

export {};
