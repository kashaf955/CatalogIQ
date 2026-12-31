import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { useAppSelector } from "../hooks";
import axios from "axios";
import ProcessingBar from "../components/ProcessingBar";
import { apiMessage } from "../utils/apiError";
import type { Catalog, ConnectionKind } from "../types/api";
import { connectionLabel, typeLabel } from "../utils/labels";

interface IngestResponse {
  message?: string;
  imported?: number;
  stopped?: boolean;
}

const fieldClass =
  "mt-2 w-full rounded-md border border-white/10 bg-canvas px-3 py-2.5 text-ink outline-none placeholder:text-mute focus:border-brand";

const CatalogDetail = () => {
  const { id } = useParams();
  const { role } = useAppSelector((state) => state.auth);
  const canManage =
    role === "owner" || role === "manager";
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [file, setFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [imported, setImported] = useState<number | null>(null);
  const ingestAbort = useRef<AbortController | null>(null);

  useEffect(() => {
    const loadCatalog = async () => {
      try {
        const response = await axios.get<Catalog>(`/api/v1/catalogs/${id}`, {
          withCredentials: true,
        });
        if (!response.data?._id) {
          setError("Catalog not found");
          return;
        }
        setCatalog(response.data);
      } catch (err) {
        setError(apiMessage(err, "Could not load catalog"));
      } finally {
        setLoading(false);
      }
    };

    loadCatalog();
  }, [id]);

  const kind: ConnectionKind | undefined =
    catalog?.connection?.kind ||
    (catalog?.type === "manufacturer" || catalog?.type === "our_catalog"
      ? "excel"
      : catalog?.type === "competitor"
        ? "website"
        : undefined);
  const isBigCommerce =
    kind === "api" &&
    String(catalog?.connection?.platform || "").toLowerCase() === "bigcommerce";

  const onIngest = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    setMessage(null);
    setImported(null);

    const isExcel = kind === "excel" || kind === "csv";
    if (isExcel && !file) {
      setError("Choose an Excel or CSV file to upload");
      return;
    }

    if (kind === "website" && !catalog?.url) {
      setError("Add a competitor website URL before ingesting");
      return;
    }

    if (kind === "api" && !isBigCommerce && !catalog?.url) {
      setError("Add an API URL before ingesting");
      return;
    }

    const controller = new AbortController();
    ingestAbort.current = controller;
    setSaving(true);
    setStopping(false);
    try {
      let response;
      if (isExcel && file) {
        const form = new FormData();
        form.append("file", file);
        response = await axios.post<IngestResponse>(`/api/v1/catalogs/${id}/ingest`, form, {
          withCredentials: true,
          signal: controller.signal,
        });
      } else {
        // API and website ingests can run for many minutes.
        response = await axios.post<IngestResponse>(
          `/api/v1/catalogs/${id}/ingest`,
          {},
          {
            withCredentials: true,
            signal: controller.signal,
            timeout: kind === "website" ? 60 * 60 * 1000 : 15 * 60 * 1000,
          }
        );
      }
      const count = response.data.imported ?? 0;
      setImported(count);
      setMessage(
        response.data.stopped
          ? `Ingest stopped. Saved ${count} product${count === 1 ? "" : "s"} found so far.`
          : response.data.message
            ? `${response.data.message}. Imported ${count} products.`
            : "Products imported"
      );
    } catch (err) {
      if (axios.isCancel(err)) {
        setImported(0);
        setMessage("Ingest stopped.");
      } else if (axios.isAxiosError(err) && !err.response) {
        // Timeout or network error: the server may still be working.
        setImported(0);
        setError(
          "The request timed out, but the server may still be importing. Open this catalog's products to check."
        );
      } else {
        setError(apiMessage(err, "Ingest failed"));
      }
    } finally {
      ingestAbort.current = null;
      setSaving(false);
      setStopping(false);
    }
  };

  const onStop = async () => {
    if (!saving || stopping) return;
    setStopping(true);
    setError(null);
    try {
      await axios.post(
        `/api/v1/catalogs/${id}/ingest/abort`,
        {},
        { withCredentials: true }
      );
    } catch {
      // still cancel the waiting request
    }
    ingestAbort.current?.abort();
  };

  if (loading) {
    return <p className="text-sm text-mute">Loading catalog...</p>;
  }

  if (!catalog) {
    return (
      <div>
        <p className="text-sm text-red-300">{error || "Catalog not found"}</p>
        <Link
          to="/dashboard/catalogs"
          className="mt-4 inline-block text-brand hover:text-brand-hover"
        >
          Back to catalogs
        </Link>
      </div>
    );
  }

  return (
    <div>
      <div className="mb-8 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="mb-1 text-sm uppercase tracking-[0.18em] text-brand">
            Catalog
          </p>
          <h1 className="text-3xl font-semibold text-ink">{catalog.name}</h1>
          <p className="mt-2 text-mute">
            {typeLabel[catalog.type] || catalog.type}
            {" · "}
            {connectionLabel(kind) || "No connection"}
            {catalog.connection?.platform ? ` · ${catalog.connection.platform}` : ""}
          </p>
        </div>
        <div className="flex flex-wrap gap-3">
          {canManage ? (
            <Link
              to={`/dashboard/catalogs/${catalog._id}/edit`}
              className="rounded-md border border-white/20 px-4 py-2.5 text-center text-sm text-ink hover:border-brand"
            >
              Edit source
            </Link>
          ) : null}
          <Link
            to={`/dashboard/products?source=${catalog._id}`}
            className="rounded-md bg-brand px-4 py-2.5 text-center text-sm font-medium text-white hover:bg-brand-hover"
          >
            View catalog products
          </Link>
        </div>
      </div>

      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        <div className="rounded-2xl border border-brand/20 bg-panel p-5">
          <p className="text-sm text-mute">Status</p>
          <p className="mt-1 capitalize text-ink">{catalog.status}</p>
        </div>
        <div className="rounded-2xl border border-brand/20 bg-panel p-5">
          <p className="text-sm text-mute">
            {kind === "api" ? "API" : kind === "excel" ? "File source" : "Website"}
          </p>
          <p className="mt-1 truncate text-ink">
            {kind === "api"
              ? catalog.connection?.platform || catalog.url || "Generic API"
              : catalog.url || "Excel upload on ingest"}
          </p>
        </div>
        <div className="rounded-2xl border border-brand/20 bg-panel p-5">
          <p className="text-sm text-mute">Brands</p>
          <p className="mt-1 text-ink">
            {(catalog.brands || []).join(", ") || "—"}
          </p>
        </div>
      </div>

      {canManage ? (
      <form
        onSubmit={onIngest}
        className="rounded-2xl border border-brand/20 bg-panel p-6 shadow-sm"
      >
        <h2 className="text-xl font-semibold text-ink">Ingest</h2>
        <p className="mt-2 text-sm text-mute">
          Pull this source into products. Run matching afterward against your
          company catalog.
        </p>

        {error ? (
          <p className="mt-4 rounded-md bg-red-500/15 px-3 py-2 text-sm text-red-300">
            {error}
          </p>
        ) : null}
        {message ? (
          <p className="mt-4 rounded-md bg-emerald-500/15 px-3 py-2 text-sm text-emerald-300">
            {message}
          </p>
        ) : null}

        {imported != null && !saving ? (
          <Link
            to={`/dashboard/products?source=${catalog._id}`}
            className="mt-4 inline-flex rounded-md bg-brand px-4 py-2.5 text-sm font-medium text-white hover:bg-brand-hover"
          >
            View products
          </Link>
        ) : null}

        {kind === "excel" || kind === "csv" ? (
          <label className="mt-6 block text-sm text-ink">
            File
            <input
              type="file"
              accept=".xlsx,.xls,.csv"
              required
              className={`${fieldClass} file:mr-3 file:rounded-md file:border-0 file:bg-brand file:px-3 file:py-1.5 file:text-sm file:text-white`}
              onChange={(event) => setFile(event.target.files?.[0] || null)}
            />
            {file ? (
              <span className="mt-2 block text-xs text-mute">{file.name}</span>
            ) : null}
          </label>
        ) : null}

        {kind === "api" ? (
          <p className="mt-6 text-sm text-mute">
            {isBigCommerce
              ? `Fetch from the BigCommerce adapter (store ${catalog.connection?.storeHash || "hash missing"}).`
              : `GET ${catalog.url || "the saved API URL"} with the stored token. The response should be a JSON product list.`}
          </p>
        ) : null}

        {kind === "website" ? (
          <p className="mt-6 text-sm text-mute">
            Map {catalog.url || "the competitor website"} with Olostep (its
            sitemap and catalog pages if the map finds nothing), then scrape
            the pages and save their products here. Matching runs locally
            afterward. Stop anytime — products found so far are saved. A run
            visits up to 1,500 pages, fewer if your Olostep credits run lower.
          </p>
        ) : null}

        {kind === "excel" ? (
          <p className="mt-2 text-sm text-mute">
            {catalog.type === "manufacturer"
              ? "Upload the manufacturer Excel sheet. First row should be column headers."
              : "Upload the company catalog Excel file. First row should be column headers."}
          </p>
        ) : null}

        {!kind ? (
          <p className="mt-6 text-sm text-mute">
            Edit this source and choose a connection before ingesting.
          </p>
        ) : null}

        {saving ? (
          <ProcessingBar
            label={
              stopping
                ? "Stopping ingest..."
                : kind === "website"
                  ? "Scraping competitor catalog with Olostep. Products save as they are found."
                  : kind === "api"
                    ? "Fetching products. Keep this page open."
                    : "Uploading and importing products..."
            }
          />
        ) : null}

        <div className="mt-6 flex flex-wrap gap-3">
          <button
            type="submit"
            disabled={
              !kind ||
              saving ||
              ((kind === "excel" || kind === "csv") && !file) ||
              (kind === "website" && !catalog.url) ||
              (kind === "api" && !isBigCommerce && !catalog.url)
            }
            className="rounded-md bg-brand px-4 py-2.5 font-medium text-white hover:bg-brand-hover disabled:opacity-50"
          >
            {saving
              ? kind === "website"
                ? "Crawling catalog..."
                : kind === "api"
                  ? "Fetching API..."
                  : "Uploading..."
              : kind === "excel" || kind === "csv"
                ? "Upload and ingest"
                : kind === "website"
                  ? "Ingest competitor catalog"
                  : kind === "api"
                    ? "Fetch products"
                    : "Run ingest"}
          </button>
          {saving ? (
            <button
              type="button"
              onClick={onStop}
              disabled={stopping}
              className="rounded-md border border-red-400/50 px-4 py-2.5 font-medium text-red-300 hover:border-red-400 hover:text-red-200 disabled:opacity-50"
            >
              {stopping ? "Stopping..." : "Stop"}
            </button>
          ) : null}
          <Link
            to="/dashboard/catalogs"
            className="rounded-md px-4 py-2.5 text-sm text-brand hover:text-brand-hover"
          >
            Back to catalogs
          </Link>
        </div>
      </form>
      ) : (
        <p className="rounded-2xl border border-brand/20 bg-panel p-6 text-sm text-mute">
          Only an owner or manager can ingest this source.
        </p>
      )}
    </div>
  );
};

export default CatalogDetail;
