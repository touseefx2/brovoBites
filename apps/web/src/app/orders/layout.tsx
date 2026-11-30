import type { Metadata } from "next";

/** A customer's own order pages: private (secret per device), never indexed. */
export const metadata: Metadata = {
  title: "My orders · Brovo Bites",
  robots: { index: false, follow: false },
};

export default function OrdersLayout({ children }: { children: React.ReactNode }) {
  return children;
}
