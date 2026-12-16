import messages from "../../messages/en.json";
import { SITE_NAME } from "../site";
import { socialCard } from "../social-card";

export { contentType, size } from "../social-card";
export const alt = `${SITE_NAME}: ${messages.Pages.privacy.title}. ${messages.Site.imageDescription}`;

export default function Image() {
  return socialCard("privacy");
}
