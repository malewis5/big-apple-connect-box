import { getContent } from "../../../content";
import { CARD, PAGE_SHELL } from "../../../ui";
import { FinishClaim } from "./finish-claim";

export default async function FinishPage() {
  const { claim } = await getContent();
  const { finish, expired, failed, again, dashboard } = claim;
  return (
    <main id="main" className={`${PAGE_SHELL} items-center justify-center px-4 py-10`}>
      <div className={`${CARD} w-full max-w-md space-y-4 p-8`}>
        <FinishClaim labels={{ finish, expired, failed, again, dashboard }} />
        <noscript>{claim.noscript}</noscript>
      </div>
    </main>
  );
}
