import { ConflictException, Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { randomBytes } from 'crypto';
import { existsSync } from 'fs';
import path from 'path';
import PDFDocument from 'pdfkit';
import { BillingPackage } from './entities/billing-package.entity';
import { BillingInvoice, InvoiceStatus } from './entities/billing-invoice.entity';
import { BillingPaymentSettings } from './entities/billing-payment-settings.entity';
import { Session } from '../session/entities/session.entity';
import { CreatePackageDto, UpdatePackageDto, CreateOrderDto, UpdateInvoiceStatusDto } from './dto/billing.dto';
import { createLogger } from '../../common/services/logger.service';
import { isUniqueConstraintError } from '../../common/utils/unique-constraint.util';
import { resolveSessionScope, sessionScopeVisible } from '../../common/security/session-scope';
import { formatDateID } from '../../common/utils/format-date-id';

const DEFAULT_PACKAGES: Array<Pick<BillingPackage, 'name' | 'monthlyPrice' | 'annualPrice' | 'currency'>> = [
  { name: 'Regular', monthlyPrice: 50000, annualPrice: 500000, currency: 'IDR' },
  { name: 'Master', monthlyPrice: 150000, annualPrice: 1500000, currency: 'IDR' },
];

/** Escape operator-controlled text before interpolating it into the downloadable invoice HTML. */
function escapeHtml(value: string | null | undefined): string {
  return (value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** PNG raster of the Goffi Beacon logo for the invoice header (pdfkit can't embed the SVG sources). */
const INVOICE_LOGO_FILE = 'goffi-beacon-logo.png';

function resolveInvoiceLogoPath(): string | null {
  const candidates = [
    path.resolve(__dirname, '..', '..', '..', 'dashboard', 'dist', INVOICE_LOGO_FILE),
    path.resolve(__dirname, '..', '..', '..', 'dashboard', 'public', INVOICE_LOGO_FILE),
  ];
  return candidates.find(candidate => existsSync(candidate)) ?? null;
}

@Injectable()
export class BillingService {
  private readonly logger = createLogger('BillingService');

  constructor(
    @InjectRepository(BillingPackage, 'data')
    private readonly packageRepository: Repository<BillingPackage>,
    @InjectRepository(BillingInvoice, 'data')
    private readonly invoiceRepository: Repository<BillingInvoice>,
    // Read-only session lookup: importing SessionModule would drag the whole engine
    // graph in, so the session table is queried directly instead.
    @InjectRepository(Session, 'data')
    private readonly sessionRepository: Repository<Session>,
    @InjectRepository(BillingPaymentSettings, 'data')
    private readonly paymentSettingsRepository: Repository<BillingPaymentSettings>,
  ) {}

  // --------------------------------------------------------- payment settings --

  async getPaymentSettings(): Promise<BillingPaymentSettings> {
    const existing = await this.paymentSettingsRepository.findOne({ where: { id: 'default' } });
    if (existing) return existing;
    return this.paymentSettingsRepository.save(
      this.paymentSettingsRepository.create({
        id: 'default',
        vaNumber: null,
        vaBank: null,
        vaName: null,
        vaNote: null,
      }),
    );
  }

  async updatePaymentSettings(dto: {
    vaNumber?: string | null;
    vaBank?: string | null;
    vaName?: string | null;
    vaNote?: string | null;
  }): Promise<BillingPaymentSettings> {
    const settings = await this.getPaymentSettings();
    for (const key of ['vaNumber', 'vaBank', 'vaName', 'vaNote'] as const) {
      const value = dto[key];
      if (value !== undefined) {
        const trimmed = value === null ? null : value.trim();
        settings[key] = trimmed === '' ? null : trimmed;
      }
    }
    const saved = await this.paymentSettingsRepository.save(settings);
    this.logger.log('Global payment settings updated');
    return saved;
  }

  /** Effective VA details for an invoice: invoice override wins, else the global settings. */
  private async resolvePaymentDetails(
    invoice: BillingInvoice,
  ): Promise<{ vaNumber: string | null; vaBank: string | null; vaName: string | null; vaNote: string | null }> {
    const hasOverride = invoice.vaNumber || invoice.vaBank || invoice.vaName || invoice.vaNote;
    if (hasOverride) {
      return { vaNumber: invoice.vaNumber, vaBank: invoice.vaBank, vaName: invoice.vaName, vaNote: invoice.vaNote };
    }
    const global = await this.getPaymentSettings();
    return { vaNumber: global.vaNumber, vaBank: global.vaBank, vaName: global.vaName, vaNote: global.vaNote };
  }

  // ---------------------------------------------------------------- packages --

  async listPackages(includeInactive = false): Promise<BillingPackage[]> {
    return this.packageRepository.find({
      where: includeInactive ? {} : { isActive: true },
      order: { monthlyPrice: 'ASC', createdAt: 'ASC' },
    });
  }

  async createPackage(dto: CreatePackageDto): Promise<BillingPackage> {
    const pkg = this.packageRepository.create({
      name: dto.name,
      monthlyPrice: dto.monthlyPrice,
      annualPrice: dto.annualPrice,
      currency: dto.currency ?? 'IDR',
      isActive: true,
    });
    try {
      const saved = await this.packageRepository.save(pkg);
      this.logger.log('Billing package created', { packageId: saved.id, name: saved.name });
      return saved;
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ConflictException(`A package named '${dto.name}' already exists`);
      }
      throw err;
    }
  }

  async updatePackage(id: string, dto: UpdatePackageDto): Promise<BillingPackage> {
    const pkg = await this.findPackage(id);
    if (dto.name !== undefined) pkg.name = dto.name;
    if (dto.monthlyPrice !== undefined) pkg.monthlyPrice = dto.monthlyPrice;
    if (dto.annualPrice !== undefined) pkg.annualPrice = dto.annualPrice;
    if (dto.currency !== undefined) pkg.currency = dto.currency;
    if (dto.isActive !== undefined) pkg.isActive = dto.isActive;
    try {
      return await this.packageRepository.save(pkg);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ConflictException(`A package named '${pkg.name}' already exists`);
      }
      throw err;
    }
  }

  async deletePackage(id: string): Promise<void> {
    const pkg = await this.findPackage(id);
    // Invoices keep their frozen package snapshot; the FK is SET NULL on delete.
    await this.packageRepository.remove(pkg);
    this.logger.log('Billing package deleted', { packageId: id });
  }

  /**
   * Idempotent first-run helper: inserts the default package set only when the
   * table is empty. Existing deployments are never touched.
   */
  async seedDefaultPackages(): Promise<BillingPackage[]> {
    const count = await this.packageRepository.count();
    if (count > 0) {
      return this.listPackages(true);
    }
    for (const seed of DEFAULT_PACKAGES) {
      await this.packageRepository.save(this.packageRepository.create({ ...seed, isActive: true }));
    }
    this.logger.log('Billing default packages seeded', { count: DEFAULT_PACKAGES.length });
    return this.listPackages(true);
  }

  private async findPackage(id: string): Promise<BillingPackage> {
    const pkg = await this.packageRepository.findOne({ where: { id } });
    if (!pkg) {
      throw new NotFoundException(`Package with id '${id}' not found`);
    }
    return pkg;
  }

  // ----------------------------------------------------------------- orders --

  /**
   * Order a package for a session (the "Order" button on the device list).
   * Creates an UNPAID invoice with the package price/period snapshotted.
   */
  async createOrder(sessionId: string, dto: CreateOrderDto): Promise<BillingInvoice> {
    const session = await this.sessionRepository.findOne({ where: { id: sessionId } });
    if (!session) {
      throw new NotFoundException(`Session with id '${sessionId}' not found`);
    }
    const pkg = await this.requireActivePackage(dto.packageId);
    return this.issueInvoice(pkg, this.resolvePricing(pkg, dto), {
      orderScope: 'device',
      sessionId: session.id,
      sessionName: session.name,
      notes: dto.notes ?? null,
    });
  }

  /**
   * Order a package for the whole account (no session). The invoice carries the
   * account label in place of a session name.
   */
  async createAccountOrder(dto: CreateOrderDto, accountLabel: string): Promise<BillingInvoice> {
    const pkg = await this.requireActivePackage(dto.packageId);
    return this.issueInvoice(pkg, this.resolvePricing(pkg, dto), {
      orderScope: 'account',
      sessionId: null,
      sessionName: accountLabel,
      notes: dto.notes ?? null,
    });
  }

  private async requireActivePackage(packageId: string): Promise<BillingPackage> {
    const pkg = await this.findPackage(packageId);
    if (!pkg.isActive) {
      throw new BadRequestException(`Package '${pkg.name}' is inactive and cannot be ordered`);
    }
    return pkg;
  }

  /**
   * Resolve the final price + coverage from the order-time duration
   * (`count` × `unit`, e.g. 1 Bulan). Month/year multiples use the package
   * prices; day/week fall back to monthly prorata. An explicit amount always wins.
   */
  private resolvePricing(
    pkg: BillingPackage,
    dto: { durationCount?: number; durationUnit?: 'day' | 'week' | 'month' | 'year'; amount?: number },
  ): { billingPeriod: string; durationDays: number; amount: number; periodStart: Date; periodEnd: Date } {
    const unitDays = { day: 1, week: 7, month: 30, year: 365 } as const;
    const count = dto.durationCount ?? 1;
    const unit = dto.durationUnit ?? 'month';
    const durationDays = count * unitDays[unit];
    const base =
      unit === 'month'
        ? pkg.monthlyPrice * count
        : unit === 'year'
          ? pkg.annualPrice * count
          : Math.round((pkg.monthlyPrice * durationDays) / 30);
    let periodStart = new Date();
    let periodEnd = new Date(periodStart.getTime() + durationDays * 24 * 60 * 60 * 1000);
    if (unit === 'month') {
      // Billing covers full calendar months of usage: an invoice created on 1 Oct
      // is for September. For multi-month orders the last covered month is the
      // month before the creation month.
      const now = new Date();
      periodStart = new Date(now.getFullYear(), now.getMonth() - count, 1);
      periodEnd = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
    }
    const calendarDays = Math.round((periodEnd.getTime() - periodStart.getTime()) / 86400000) + 1;
    const monthYear = (d: Date): string => {
      const label = d.toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: 'Asia/Jakarta' });
      return label.charAt(0).toUpperCase() + label.slice(1);
    };
    const billingPeriod =
      unit === 'month'
        ? count === 1
          ? monthYear(periodStart)
          : `${monthYear(periodStart)} – ${monthYear(new Date(periodEnd.getTime() - 1))}`
        : `${count} ${{ day: 'Hari', week: 'Minggu', month: 'Bulan', year: 'Tahun' }[unit]}`;
    return {
      billingPeriod,
      durationDays: unit === 'month' ? calendarDays : durationDays,
      amount: dto.amount ?? base,
      periodStart,
      periodEnd,
    };
  }

  private async issueInvoice(
    pkg: BillingPackage,
    pricing: { billingPeriod: string; durationDays: number; amount: number; periodStart?: Date; periodEnd?: Date },
    target: { orderScope: 'device' | 'account'; sessionId: string | null; sessionName: string; notes: string | null },
  ): Promise<BillingInvoice> {
    const periodStart = pricing.periodStart ?? new Date();
    const periodEnd = pricing.periodEnd ?? new Date(periodStart.getTime() + pricing.durationDays * 24 * 60 * 60 * 1000);
    const amount = pricing.amount;

    // Invoice numbers carry a random suffix; retry on the (unlikely) unique collision.
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      const invoice = this.invoiceRepository.create({
        invoiceNumber: this.generateInvoiceNumber(),
        orderScope: target.orderScope,
        sessionId: target.sessionId,
        sessionName: target.sessionName,
        packageId: pkg.id,
        packageName: pkg.name,
        amount,
        currency: pkg.currency,
        billingPeriod: pricing.billingPeriod,
        status: InvoiceStatus.UNPAID,
        periodStart,
        periodEnd,
        paidAt: null,
        notes: target.notes,
      });
      try {
        const saved = await this.invoiceRepository.save(invoice);
        this.logger.log('Order created', {
          invoiceId: saved.id,
          invoiceNumber: saved.invoiceNumber,
          orderScope: target.orderScope,
          sessionId: target.sessionId ?? undefined,
          packageId: pkg.id,
        });
        return saved;
      } catch (err) {
        if (!isUniqueConstraintError(err)) throw err;
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new ConflictException('Could not generate a unique invoice number');
  }

  private generateInvoiceNumber(): string {
    const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const suffix = randomBytes(3).toString('hex').toUpperCase();
    return `INV-${date}-${suffix}`;
  }

  // ---------------------------------------------------------------- invoices --

  async listInvoices(
    sessionId?: string,
    status?: InvoiceStatus,
    scope?: 'device' | 'account',
    allowedSessions?: string[] | null,
  ): Promise<BillingInvoice[]> {
    // The calling key's allowlist is authoritative: the sessionId query param may only narrow
    // within it, never broaden it (the ApiKeyGuard fence covers route params only). Account-scope
    // invoices carry sessionId=null, so the IN filter keeps them invisible to scoped keys.
    const sessionScope = resolveSessionScope(allowedSessions, sessionId);
    if (sessionScope !== null && sessionScope.length === 0) return []; // requested session outside the key's scope
    return this.invoiceRepository.find({
      where: {
        ...(sessionScope ? { sessionId: In(sessionScope) } : {}),
        ...(status ? { status } : {}),
        ...(scope ? { orderScope: scope } : {}),
      },
      order: { createdAt: 'DESC' },
    });
  }

  async findInvoice(id: string): Promise<BillingInvoice> {
    const invoice = await this.invoiceRepository.findOne({ where: { id } });
    if (!invoice) {
      throw new NotFoundException(`Invoice with id '${id}' not found`);
    }
    return invoice;
  }

  /**
   * findInvoice confined to the calling key's session scope: an invoice outside the scope (or an
   * account-scope invoice, whose sessionId is null) resolves to the same 404 as a missing one, so
   * a session-restricted key gets no cross-session existence oracle.
   */
  async findInvoiceVisible(id: string, allowedSessions?: string[] | null): Promise<BillingInvoice> {
    const invoice = await this.findInvoice(id);
    if (!sessionScopeVisible(allowedSessions, invoice.sessionId)) {
      throw new NotFoundException(`Invoice with id '${id}' not found`);
    }
    return invoice;
  }

  /**
   * Manual settlement: an admin marks an UNPAID invoice PAID or CANCELLED.
   * Paid invoices are terminal — they can no longer change.
   */
  async setInvoiceStatus(id: string, dto: UpdateInvoiceStatusDto): Promise<BillingInvoice> {
    const invoice = await this.findInvoice(id);
    if (invoice.status !== InvoiceStatus.UNPAID) {
      throw new BadRequestException(`Invoice ${invoice.invoiceNumber} is already ${invoice.status}`);
    }
    invoice.status = dto.status;
    invoice.paidAt = dto.status === InvoiceStatus.PAID ? new Date() : null;
    if (dto.notes !== undefined) invoice.notes = dto.notes;
    const saved = await this.invoiceRepository.save(invoice);
    this.logger.log('Invoice status updated', { invoiceId: id, status: saved.status });
    return saved;
  }

  /** Set or clear the VA payment details an admin enters for this invoice. */
  async setInvoicePayment(
    id: string,
    payment: { vaNumber?: string | null; vaBank?: string | null; vaName?: string | null; vaNote?: string | null },
  ): Promise<BillingInvoice> {
    const invoice = await this.findInvoice(id);
    for (const key of ['vaNumber', 'vaBank', 'vaName', 'vaNote'] as const) {
      const value = payment[key];
      if (value !== undefined) {
        const trimmed = value === null ? null : value.trim();
        invoice[key] = trimmed === '' ? null : trimmed;
      }
    }
    const saved = await this.invoiceRepository.save(invoice);
    this.logger.log('Invoice VA updated', { invoiceId: id });
    return saved;
  }

  /**
   * Resolve the client's WA number for an invoice, falling back to '-' when the
   * session is gone or has no phone yet. Invoices freeze only the session
   * id/name snapshot, so the live session row is the source of truth for the phone.
   */
  private async resolveInvoiceClientPhone(invoice: BillingInvoice): Promise<string> {
    if (!invoice.sessionId) return '-';
    try {
      const session = await this.sessionRepository.findOne({ where: { id: invoice.sessionId } });
      if (session?.phone) return session.phone;
    } catch {
      // A lookup failure must never break the PDF download — fall through to '-'.
    }
    return '-';
  }

  /**
   * Standalone printable invoice document (the downloadable invoice detail).
   * Self-contained HTML with inline styles so the file renders identically when
   * saved and opened later — no external assets, no JS.
   */
  async renderInvoiceHtml(invoice: BillingInvoice, clientPhone?: string | null): Promise<string> {
    const payment = await this.resolvePaymentDetails(invoice);
    // Invoice timestamps (Dibuat/Dibayar) are wall-clock moments - shown as WIB dates, no clock
    // time. Period boundaries are calendar days, derived in the server calendar (resolvePricing)
    // and stored as instants - rendered in UTC so a September period reads 1 - 30 September.
    const fmtStampDate = (d: Date | null): string => (d ? formatDateID(d) : '—');
    const fmtPeriodDate = (d: Date | null): string =>
      d
        ? new Date(d).toLocaleDateString('id-ID', {
            timeZone: 'UTC',
            day: 'numeric',
            month: 'long',
            year: 'numeric',
          })
        : '—';
    const fmtMoney = new Intl.NumberFormat('id-ID').format(invoice.amount);
    const statusLabel =
      invoice.status === InvoiceStatus.PAID
        ? 'LUNAS'
        : invoice.status === InvoiceStatus.CANCELLED
          ? 'BATAL'
          : 'BELUM BAYAR';
    const contactLine = invoice.orderScope === 'account' ? 'Account' : (clientPhone ?? invoice.sessionId ?? '-');
    return (
      `<!DOCTYPE html><html lang="id"><head><meta charset="utf-8">` +
      `<title>Invoice ${escapeHtml(invoice.invoiceNumber)}</title>` +
      `<style>body{font-family:Arial,Helvetica,sans-serif;max-width:640px;margin:32px auto;padding:0 16px;color:#111}` +
      `h1{font-size:22px}table{width:100%;border-collapse:collapse;margin:16px 0}` +
      `td,th{border:1px solid #ccc;padding:8px;text-align:left;font-size:14px}` +
      `th{background:#f5f5f5}.total{font-weight:bold;font-size:16px}` +
      `.status{display:inline-block;padding:4px 12px;border-radius:999px;background:#eee;font-weight:bold}` +
      `@media print{.no-print{display:none}}</style></head><body>` +
      `<h1>Invoice ${escapeHtml(invoice.invoiceNumber)}</h1>` +
      `<p>Status: <span class="status">${statusLabel}</span></p>` +
      `<table><tr><th>Item</th><th>Keterangan</th></tr>` +
      `<tr><td>No. HP Klien</td><td>${escapeHtml(invoice.sessionName)}<br><small>${escapeHtml(contactLine)}</small></td></tr>` +
      `<tr><td>Paket</td><td>${escapeHtml(invoice.packageName)} (${escapeHtml(invoice.billingPeriod)})</td></tr>` +
      `<tr><td>Periode</td><td>${escapeHtml(fmtPeriodDate(invoice.periodStart))} &ndash; ${escapeHtml(fmtPeriodDate(invoice.periodEnd))}</td></tr>` +
      `<tr><td>Dibuat</td><td>${escapeHtml(fmtStampDate(invoice.createdAt))}</td></tr>` +
      (invoice.paidAt ? `<tr><td>Dibayar</td><td>${escapeHtml(fmtStampDate(invoice.paidAt))}</td></tr>` : '') +
      (invoice.notes ? `<tr><td>Catatan</td><td>${escapeHtml(invoice.notes)}</td></tr>` : '') +
      (payment.vaNumber ? `<tr><td>VA</td><td>${escapeHtml(payment.vaNumber)}</td></tr>` : '') +
      (payment.vaBank ? `<tr><td>Bank</td><td>${escapeHtml(payment.vaBank)}</td></tr>` : '') +
      (payment.vaName ? `<tr><td>Atas Nama</td><td>${escapeHtml(payment.vaName)}</td></tr>` : '') +
      (payment.vaNote ? `<tr><td>Instruksi</td><td>${escapeHtml(payment.vaNote)}</td></tr>` : '') +
      `<tr><td class="total">Total Tagihan</td><td class="total">${escapeHtml(invoice.currency)} ${escapeHtml(fmtMoney)}</td></tr>` +
      `</table><button class="no-print" onclick="window.print()">Cetak / Simpan PDF</button>` +
      `</body></html>`
    );
  }

  /**
   * The downloadable invoice: a real PDF document (no HTML) styled after the
   * Fonnte invoice, but with Goffi Beacon branding (beacon-theme palette +
   * beacon mark). Built with the bundled Helvetica font only, so generation
   * needs no external assets.
   */
  async renderInvoicePdf(invoice: BillingInvoice): Promise<Buffer> {
    const payment = await this.resolvePaymentDetails(invoice);
    // Timestamps (Dibuat/Dibayar) are wall-clock moments: WIB, DATE only - the invoice must not
    // print a clock time next to the status.
    const fmtDay = (d: Date | null): string =>
      d
        ? new Date(d).toLocaleDateString('id-ID', {
            timeZone: 'Asia/Jakarta',
            day: 'numeric',
            month: 'long',
            year: 'numeric',
          })
        : '-';
    const fmtMoney = new Intl.NumberFormat('id-ID').format(invoice.amount);
    const totalLabel = invoice.currency === 'IDR' ? `Rp ${fmtMoney}` : `${invoice.currency} ${fmtMoney}`;
    const statusLabel =
      invoice.status === InvoiceStatus.PAID
        ? 'LUNAS'
        : invoice.status === InvoiceStatus.CANCELLED
          ? 'BATAL'
          : 'BELUM BAYAR';
    const statusColor =
      invoice.status === InvoiceStatus.PAID
        ? '#16a34a'
        : invoice.status === InvoiceStatus.CANCELLED
          ? '#6b7280'
          : '#e32127';
    const targetLabel = invoice.orderScope === 'account' ? 'Akun' : 'Perangkat / Sesi';
    const cap = (s: string | null | undefined): string => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '-');
    // Show the client's WA number instead of the raw session UUID (sessions carry
    // the phone; invoices only freeze the session id/name snapshot).
    const contactLine = invoice.orderScope === 'account' ? targetLabel : await this.resolveInvoiceClientPhone(invoice);

    return new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', margin: 56 });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      // Goffi Beacon brand palette (matches the dashboard beacon theme).
      const navy = '#0f172a';
      const beaconBlue = '#0085b5';
      const lime = '#a9cd38';
      const gold = '#d2ae34';
      const beaconRed = '#e32127';
      const slate = '#334155';
      const muted = '#64748b';
      const hairline = '#e5e7eb';
      const strip = '#f3f4f6';
      const pageW = doc.page.width;
      const left = doc.page.margins.left;
      const right = pageW - doc.page.margins.right;
      const contentWidth = right - left;
      const bottom = doc.page.height - doc.page.margins.bottom;

      // ---------- white band (full bleed) ----------
      const bandH = 160;
      doc.rect(0, 0, pageW, bandH).fill('#ffffff');

      // Goffi Beacon logo (PNG raster — the SVG sources can't embed in a PDF).
      const markSize = 88;
      const markX = 28;
      const markY = 36;
      let logoDrawn = false;
      const logoPath = resolveInvoiceLogoPath();
      if (logoPath) {
        try {
          doc.image(logoPath, markX, markY, { width: markSize, height: markSize });
          logoDrawn = true;
        } catch {
          logoDrawn = false;
        }
      }
      if (!logoDrawn) {
        // Fallback mark: blue disc + gold beam + white core.
        const markCx = left + 18;
        const markCy = 80;
        doc.circle(markCx, markCy, 18).fill(beaconBlue);
        doc.save();
        doc.fillColor(gold).fillOpacity(0.9);
        doc
          .moveTo(markCx, markCy)
          .lineTo(markCx + 19, markCy - 7)
          .lineTo(markCx + 19, markCy + 7)
          .closePath()
          .fill();
        doc.restore();
        doc.circle(markCx, markCy, 3.5).fill('#ffffff');
      }
      doc
        .fillColor(navy)
        .fontSize(30)
        .font('Helvetica-Bold')
        .text('Goffi Beacon', markX + markSize + 14, 63);

      // Rotated status stamp, top-right.
      const stampW = 140;
      const stampH = 46;
      const stampX = right - stampW;
      const stampY = 26;
      doc.save();
      doc.rotate(-8, { origin: [stampX + stampW / 2, stampY + stampH / 2] });
      doc.roundedRect(stampX, stampY, stampW, stampH, 5).fill('#ffffff');
      doc.lineWidth(3).strokeColor(statusColor).roundedRect(stampX, stampY, stampW, stampH, 5).stroke();
      doc
        .fillColor(statusColor)
        .fontSize(16)
        .font('Helvetica-Bold')
        .text(statusLabel, stampX, stampY + 14, { width: stampW, align: 'center' });
      doc.restore();

      doc
        .fillColor(navy)
        .fontSize(17)
        .font('Helvetica-Bold')
        .text(`INVOICE #${invoice.invoiceNumber}`, left, 98, { width: contentWidth, align: 'right' });
      doc
        .fillColor(slate)
        .fontSize(10)
        .font('Helvetica')
        .text(fmtDay(invoice.createdAt), left, doc.y + 2, {
          width: contentWidth,
          align: 'right',
        });

      // Tri-color brand bar (blue → lime → gold → red), straight from the logo.
      const barY = bandH;
      const segW = pageW / 4;
      [beaconBlue, lime, gold, beaconRed].forEach((c, i) => doc.rect(i * segW, barY, segW + 1, 4).fill(c));

      doc.y = barY + 24;

      // ---------- invoice to / detail ----------
      const infoTop = doc.y;
      doc.fillColor(slate).fontSize(11).font('Helvetica').text('Ditagihkan kepada', left, infoTop, { width: 290 });
      doc
        .fillColor(navy)
        .fontSize(20)
        .font('Helvetica-Bold')
        .text(invoice.sessionName ?? '-', { width: 290 });
      doc.fillColor(slate).fontSize(11).font('Helvetica').text(contactLine, { width: 290 });
      const leftBottom = doc.y;

      const detailW = 200;
      const detailX = right - detailW;
      let dy = infoTop;
      const dLine = (text: string, size: number, font: string, color: string): void => {
        doc.fillColor(color).fontSize(size).font(font).text(text, detailX, dy, { width: detailW, align: 'right' });
        dy = doc.y;
      };
      dLine('Rincian', 11, 'Helvetica', slate);
      dLine(`Status: ${statusLabel}`, 13, 'Helvetica-Bold', navy);
      dLine(`Dibuat: ${fmtDay(invoice.createdAt)}`, 10, 'Helvetica', slate);
      if (invoice.paidAt) {
        dLine(`Dibayar: ${fmtDay(invoice.paidAt)}`, 10, 'Helvetica', slate);
      }

      doc.y = Math.max(leftBottom, dy) + 18;

      // ---------- items table ----------
      const colDevice = 170;
      const colPack = 120;
      const colPeriod = 90;
      const colTotal = contentWidth - colDevice - colPack - colPeriod;
      const xPack = left + colDevice;
      const xPeriod = xPack + colPack;
      const xTotal = xPeriod + colPeriod;
      const headY = doc.y;
      doc.fillColor(slate).fontSize(9).font('Helvetica-Bold');
      doc.text('KLIEN / NO. HP', left, headY, { width: colDevice });
      doc.text('PAKET', xPack, headY, { width: colPack });
      doc.text('PERIODE', xPeriod, headY, { width: colPeriod });
      doc.text('TOTAL', xTotal, headY, { width: colTotal, align: 'right' });
      doc.y = headY + 16;
      doc.strokeColor(navy).lineWidth(2).moveTo(left, doc.y).lineTo(right, doc.y).stroke();
      doc.y += 10;

      const rowTop = doc.y;
      doc
        .fillColor(navy)
        .fontSize(11)
        .font('Helvetica-Bold')
        .text(invoice.sessionName ?? '-', left, rowTop, {
          width: colDevice - 8,
        });
      doc
        .fillColor(muted)
        .fontSize(9)
        .font('Helvetica')
        .text(contactLine, {
          width: colDevice - 8,
        });
      const deviceBottom = doc.y;
      doc
        .fillColor(slate)
        .fontSize(10)
        .font('Helvetica')
        .text(cap(invoice.packageName), xPack, rowTop, {
          width: colPack - 8,
        });
      doc.text(cap(invoice.billingPeriod), xPeriod, rowTop, { width: colPeriod - 8 });
      doc
        .fillColor(navy)
        .fontSize(12)
        .font('Helvetica-Bold')
        .text(totalLabel, xTotal, rowTop, { width: colTotal, align: 'right' });
      const rowBottom = Math.max(deviceBottom, doc.y);
      doc
        .strokeColor(hairline)
        .lineWidth(1)
        .moveTo(left, rowBottom + 8)
        .lineTo(right, rowBottom + 8)
        .stroke();
      doc.y = rowBottom + 22;

      // ---------- package detail (left-aligned; explicit x so it never inherits
      // the right-aligned cursor left behind by the totals row) ----------
      doc.fillColor(slate).fontSize(11).font('Helvetica').text('Rincian paket :', left, doc.y, {
        width: contentWidth,
      });
      doc.y += 4;
      const bullets = [`Paket : ${invoice.packageName ?? '-'}`, `Periode : ${cap(invoice.billingPeriod)}`];
      doc.fillColor(slate).fontSize(10).font('Helvetica');
      for (const bullet of bullets) {
        doc.text(`•  ${bullet}`, left + 16, doc.y, { width: contentWidth - 16 });
        doc.y += 2;
      }
      if (invoice.notes) {
        doc.y += 6;
        doc.fillColor(slate).fontSize(11).font('Helvetica').text('Catatan :');
        doc
          .fillColor(slate)
          .fontSize(10)
          .text(invoice.notes, left + 16, doc.y, { width: contentWidth - 16 });
      }

      // ---------- total + payment block ----------
      // The grey bar carries a VA column only once an admin has filled a VA number: with no VA there
      // is nothing to pay into yet, so the client invoice must not print the virtual-account
      // placeholder text that is shown while the VA is unset - the bar then carries the total alone.
      const hasVa = Boolean(payment.vaNumber);
      doc.y += 18;
      const totH = hasVa ? 100 : 76;
      const totY = doc.y;
      const boxW = 210;
      doc.rect(left, totY, contentWidth, totH).fill(strip);
      const vaPad = 20;
      const vaW = contentWidth - boxW - vaPad * 2 - 10;
      if (payment.vaNumber) {
        // Left accent strip marking the VA column.
        doc.rect(left, totY, 4, totH).fill(beaconBlue);
        // Left: VA info.
        doc
          .fillColor(slate)
          .fontSize(9)
          .font('Helvetica-Bold')
          .text('PEMBAYARAN MELALUI VIRTUAL ACCOUNT', left + vaPad, totY + 12, {
            width: vaW,
          });
        doc
          .fillColor(navy)
          .fontSize(16)
          .font('Helvetica-Bold')
          .text(payment.vaNumber, left + vaPad, totY + 28, { width: vaW });
        doc.fillColor(slate).fontSize(9).font('Helvetica');
        let infoY = doc.y + 2;
        if (payment.vaBank) {
          doc.text(`Bank: ${payment.vaBank}`, left + vaPad, infoY, { width: vaW });
          infoY = doc.y;
        }
        if (payment.vaName) {
          doc.text(`Atas nama: ${payment.vaName}`, left + vaPad, infoY, { width: vaW });
          infoY = doc.y;
        }
        if (payment.vaNote) {
          doc.text(payment.vaNote, left + vaPad, infoY, { width: vaW });
        } else {
          doc.text('Transfer tepat sesuai nominal total tagihan.', left + vaPad, infoY, { width: vaW });
        }
      }
      // Right: TOTAL box (subtotal and total are always identical, so only TOTAL). Without a VA
      // column the total sits centred in the shorter bar instead of hugging its top edge.
      const totalTop = hasVa ? totY + 10 : totY + 18;
      doc
        .fillColor(navy)
        .fontSize(11)
        .font('Helvetica-Bold')
        .text('TOTAL TAGIHAN', right - boxW + 14, totalTop, { width: boxW - 28, align: 'right' });
      doc.fontSize(20).text(totalLabel, right - boxW + 14, totalTop + 18, { width: boxW - 28, align: 'right' });
      doc.y = totY + totH + 20;

      // ---------- footer ----------
      const footRuleY = bottom - 36;
      doc.strokeColor(hairline).lineWidth(1).moveTo(left, footRuleY).lineTo(right, footRuleY).stroke();
      doc
        .fillColor(navy)
        .fontSize(11)
        .font('Helvetica-Bold')
        .text('Goffi Beacon', left, footRuleY + 8, {
          width: 200,
        });
      doc
        .fillColor(muted)
        .fontSize(10)
        .font('Helvetica')
        .text(invoice.invoiceNumber, left, footRuleY + 8, { width: contentWidth, align: 'right' });

      doc.end();
    });
  }
}
