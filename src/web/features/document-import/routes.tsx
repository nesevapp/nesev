import { createRoute } from "@tanstack/react-router";
import { rootRoute } from "@/app/root-route";
import { documentImportQuery, documentImportsQuery } from "@/sdk";
import { ImportListPage } from "./import-list-page";
import { ImportReviewPage } from "./import-review-page";

// Import of earlier invoices from PDF: list of staged PDFs (/invoices/import) and the review of one (/invoices/import/$id).

const importRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/invoices/import",
  loader: ({ context }) => context.queryClient.ensureQueryData(documentImportsQuery("open")),
  component: ImportListPage,
});

const reviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/invoices/import/$id",
  params: { parse: (p: { id: string }) => ({ id: Number(p.id) }), stringify: (p: { id: number }) => ({ id: String(p.id) }) },
  loader: ({ context, params }) => context.queryClient.ensureQueryData(documentImportQuery(params.id)),
  component: function Review() {
    const { id } = reviewRoute.useParams();
    return <ImportReviewPage key={id} id={id} />;
  },
});

export const documentImportRoutes = [importRoute, reviewRoute] as const;
