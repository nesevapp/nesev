import { createRoute } from "@tanstack/react-router";
import { rootRoute } from "@/app/root-route";
import { PlaceholderPage } from "@/components/page";

const importRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/invoices/import",
  component: () => <PlaceholderPage title="Rechnungen importieren" milestone="Import" />,
});

export const documentImportRoutes = [importRoute] as const;
