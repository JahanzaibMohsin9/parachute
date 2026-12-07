import { cardAlt, cardSize, socialCard } from "@/lib/social-card";

export const alt = cardAlt;
export const size = cardSize;
export const contentType = "image/png";

export default function Image() {
  return socialCard();
}
