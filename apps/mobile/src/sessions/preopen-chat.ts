import type { InnerMessageLooseOf } from "@shellbell/protocol";
import { opensFoundChat, type PreopenSession } from "../conversation/preopen";
import { connectionManager } from "../net/manager";

/** A found chat starts loading on the tap, while the session screen animates in. */
export function preopenChat(
  fp: string,
  session: PreopenSession,
  hello: InnerMessageLooseOf<"hello"> | undefined,
): void {
  if (fp && opensFoundChat(fp, session, hello)) connectionManager.preopenView(fp, session.id);
}
